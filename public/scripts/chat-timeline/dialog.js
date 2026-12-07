// SPDX-License-Identifier: AGPL-3.0-or-later

import { t } from '../i18n.js';
import { getContext } from '../st-context.js';
import { syncToastContainerForDialogs } from '../luker-toast.js';
import { getGroups } from '../group-chats.js';
import {
    TimelineApiError,
    createCheckpoint,
    createSnapshot,
    deleteTargetTimeline,
    exportCommit,
    exportTimelineDb,
    getFloorPreview,
    getPolicyOverview,
    getSnapshotWindow,
    getTimeMachineIndex,
    getTimelineMindmap,
    resolveActiveTimelineTarget,
    restoreAsNewChat,
    restoreInPlace,
    runTargetGc,
    stripChatExtension,
    updatePolicy,
} from './api.js';
import { setTargetTimelineBackupEnabled } from './card-policy.js';
import {
    buildRollbackPreviewSummary,
    cleanBranchDisplayName,
    cleanStoryText,
    escapeHtml,
    formatBytes,
    formatOpLabel,
    formatRelativeTime,
    formatTimestamp,
} from './helpers.js';
import { computeMindmapLayout } from './mindmap-layout.js';
import { TimeMachineView } from './timemachine-view.js';

const PREVIEW_CACHE_MAX = 32;
const HEAVY_CHAT_THRESHOLD = 15;
const MIN_ZOOM = 0.45;
const MAX_ZOOM = 1.6;

function lruGet(cache, key) {
    if (!cache.has(key)) return undefined;
    const val = cache.get(key);
    cache.delete(key);
    cache.set(key, val);
    return val;
}

function lruSet(cache, key, value, maxSize) {
    if (cache.has(key)) cache.delete(key);
    else if (cache.size >= maxSize) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, value);
}

function escapeCssSelector(val) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
        return CSS.escape(String(val));
    }
    return String(val).replace(/["\\]/g, '\\$&');
}

function formatFloorRangeTitle(startFloor, endFloor) {
    const s = Number(startFloor) || 1;
    const e = Number(endFloor) || s;
    return s === e ? t`Floor ${s}` : t`Floors ${s} ~ ${e}`;
}

/** 创建并挂载统一处理关闭与 Esc 的子弹窗 */
function mountSubDialog(sizeClass, innerHtml, onCancel = null) {
    const dlg = document.createElement('dialog');
    dlg.className = `ctl-dialog ${sizeClass}`;
    dlg.innerHTML = innerHtml;
    const close = () => {
        if (dlg.open) dlg.close();
        dlg.remove();
        syncToastContainerForDialogs();
    };
    dlg.addEventListener('cancel', (e) => {
        e.preventDefault();
        if (onCancel) onCancel();
        else close();
    });
    document.body.appendChild(dlg);
    dlg.showModal();
    syncToastContainerForDialogs();
    return { dlg, close };
}

function openSubInputDialog({ title, label, defaultValue = '', placeholder = '' }) {
    return new Promise((resolve) => {
        let settled = false;
        const { dlg, close } = mountSubDialog(
            'ctl-dialog-sub',
            `<form method="dialog" class="ctl-sub-shell">
                <div class="ctl-sub-header"><span>${escapeHtml(title)}</span><button type="button" class="menu_button" data-sub-cancel><i class="fa-solid fa-xmark fa-fw"></i></button></div>
                <div class="ctl-sub-body"><label class="ctl-field"><span>${escapeHtml(label)}</span><input type="text" class="ctl-sub-input" value="${escapeHtml(defaultValue)}" placeholder="${escapeHtml(placeholder)}"></label></div>
                <div class="ctl-sub-footer"><button type="button" class="menu_button" data-sub-cancel>${escapeHtml(t`Cancel`)}</button><button type="submit" class="menu_button ctl-btn-accent">${escapeHtml(t`Confirm`)}</button></div>
            </form>`,
            () => finish(null),
        );
        const finish = (val) => {
            if (settled) return;
            settled = true;
            close();
            resolve(val);
        };
        dlg.addEventListener('click', (e) => {
            if (e.target === dlg || e.target.closest('[data-sub-cancel]')) finish(null);
        });
        dlg.querySelector('form')?.addEventListener('submit', (e) => {
            e.preventDefault();
            finish(String(dlg.querySelector('.ctl-sub-input')?.value ?? '').trim());
        });
        const input = dlg.querySelector('.ctl-sub-input');
        input?.focus?.();
        input?.select?.();
    });
}

function showRollbackUndoToast(target, safetyCommitId, onUndone) {
    if (typeof toastr === 'undefined' || !safetyCommitId) return;
    const toast = toastr.success(
        `<div><div>${escapeHtml(t`Returned to selected save. Previous progress was kept safely.`)}</div><div style="margin-top:6px;"><button type="button" class="menu_button ctl-undo-btn">${escapeHtml(t`Undo`)}</button></div></div>`,
        escapeHtml(t`Story Time Machine`),
        { timeOut: 15000, extendedTimeOut: 5000, escapeHtml: false, tapToDismiss: false, closeButton: true },
    );
    const btn = toast?.find?.('.ctl-undo-btn')?.[0];
    btn?.addEventListener('click', async () => {
        btn.disabled = true;
        try {
            await restoreInPlace(target, { commitId: safetyCommitId });
            await getContext()?.reloadCurrentChat?.();
            toastr.clear(toast);
            toastr.success(t`Returned to your previous progress.`);
            await onUndone?.();
        } catch (err) {
            btn.disabled = false;
            toastr.error(String(err?.message || err), t`Undo failed`);
        }
    });
}

/**
 * 「连续段压缩思维导图 + 右侧滑块选楼恢复」弹窗控制器。
 */
export class ChatTimelineDialog {
    constructor(hooks = {}) {
        this.hooks = hooks;
        this.dialog = null;
        this.target = null;
        this.status = null;
        this.mindmap = { roots: [], nodes: [], edges: [], stats: {} };
        this.layout = null;

        this.direction = 'lr'; // 'lr' | 'tb'
        this.activeView = 'timemachine'; // 'timemachine' | 'mindmap'
        this.hideDeleted = false;
        this.searchQuery = '';
        this.mobileTab = 'map'; // 'map' | 'picker'
        this.previewMode = 'clean'; // 'clean' | 'raw'

        this.timeMachineView = null;
        this._mindmapLoaded = false;
        this._tmDirty = false;
        this._onPointerCancel = null;

        this.selectedNodeId = null;
        this.selectedFloor = 1;
        this.selectedVersionKey = null;
        this.selectedSwipeId = null;
        this.selectedVersionCommitId = null;
        this.currentPreview = null;

        this.zoom = 1;
        this.panX = 0;
        this.panY = 0;

        this.previewCache = new Map();
        this._previewSeq = 0;
        this._sliderTimer = null;
        this._savedChatScrollTop = null;
    }

    suspendBackgroundChatIfHeavy() {
        const chatEl = document.getElementById('chat');
        if (!chatEl || (chatEl.children?.length || 0) <= HEAVY_CHAT_THRESHOLD) return;
        this._savedChatScrollTop = chatEl.scrollTop;
        chatEl.classList.add('ctl-bg-chat-suspended');
    }

    restoreBackgroundChat({ skipScrollRestore = false } = {}) {
        const chatEl = document.getElementById('chat');
        const savedTop = this._savedChatScrollTop;
        this._savedChatScrollTop = null;
        if (!chatEl) return;
        chatEl.classList.remove('ctl-bg-chat-suspended');
        if (!skipScrollRestore && typeof savedTop === 'number') {
            requestAnimationFrame(() => {
                const cur = document.getElementById('chat');
                if (cur) cur.scrollTop = savedTop;
            });
        }
    }

    async open(targetOverride = null) {
        if (this.dialog?.open) this.close();
        const resolved = resolveActiveTimelineTarget(targetOverride);
        if (!resolved) {
            toastr.info(t`Open a character or group chat first to view Story Saves.`);
            return;
        }
        this.target = resolved;
        this.activeView = 'timemachine';
        this._mindmapLoaded = false;
        this._tmDirty = false;
        this.selectedNodeId = null;
        this.currentPreview = null;
        this.mobileTab = 'map';

        const dlg = document.createElement('dialog');
        dlg.className = 'ctl-dialog ctl-dialog-main';
        dlg.innerHTML = `<div class="ctl-shell">
            <header class="ctl-topbar">
                <div class="ctl-topbar-left">
                    <span class="ctl-title" data-ctl-title></span>
                    <label class="ctl-switch" title="${escapeHtml(t`Automatically save story progress in background`)}"><input type="checkbox" data-ctl-toggle-enabled><span class="ctl-switch-text">${escapeHtml(t`Auto backup`)}</span></label>
                    <span class="ctl-status-pill" data-ctl-status-pill><span class="ctl-dot"></span><span class="ctl-status-full" data-ctl-status-text>${escapeHtml(t`Loading…`)}</span><span class="ctl-status-short" data-ctl-status-short>${escapeHtml(t`Loading…`)}</span></span>
                </div>
                <span class="ctl-mobile-break" aria-hidden="true"></span>
                <div class="ctl-top-segmented" role="tablist">
                    <button type="button" class="ctl-top-seg is-active" data-ctl-main-view="timemachine"><i class="fa-solid fa-clock-rotate-left fa-fw"></i><span>${escapeHtml(t`Time Machine`)}</span></button>
                    <button type="button" class="ctl-top-seg" data-ctl-main-view="mindmap"><i class="fa-solid fa-diagram-project fa-fw"></i><span>${escapeHtml(t`Mind map`)}</span></button>
                </div>
                <div class="ctl-topbar-actions">
                    <button type="button" class="menu_button ctl-btn-primary" data-ctl-btn="snapshot" title="${escapeHtml(t`Set checkpoint`)}" aria-label="${escapeHtml(t`Set checkpoint`)}"><i class="fa-solid fa-star fa-fw"></i><span class="ctl-btn-label">${escapeHtml(t`Set checkpoint`)}</span></button>
                    <button type="button" class="menu_button" data-ctl-btn="download-db" title="${escapeHtml(t`Download database (.sqlite)`)}" aria-label="${escapeHtml(t`Download database (.sqlite)`)}"><i class="fa-solid fa-database fa-fw"></i><span class="ctl-btn-label">${escapeHtml(t`Download database`)}</span></button>
                    <button type="button" class="menu_button" data-ctl-btn="settings" title="${escapeHtml(t`Settings`)}" aria-label="${escapeHtml(t`Settings`)}"><i class="fa-solid fa-gear fa-fw"></i></button>
                    <button type="button" class="menu_button ctl-close-btn" data-ctl-btn="close" title="${escapeHtml(t`Close`)}" aria-label="${escapeHtml(t`Close`)}"><i class="fa-solid fa-xmark fa-fw"></i></button>
                </div>
            </header>

            <div class="ctl-tm-host" data-ctl-tm-host></div>

            <div class="ctl-mm-shell" data-ctl-mm-shell hidden>
                <div class="ctl-mobile-tabs">
                    <button type="button" class="ctl-mobile-tab is-active" data-ctl-mobile-tab="map">${escapeHtml(t`Mind map`)}</button>
                    <button type="button" class="ctl-mobile-tab" data-ctl-mobile-tab="picker">${escapeHtml(t`Pick floor & restore`)}</button>
                </div>

                <div class="ctl-workspace" data-mobile-tab="map">
                    <section class="ctl-canvas-pane" data-ctl-canvas>
                        <div class="ctl-stage" data-ctl-stage></div>

                        <div class="ctl-canvas-filter" data-ctl-canvas-filter hidden>
                            <button type="button" class="ctl-pill is-active" data-ctl-hide-deleted="0">${escapeHtml(t`All`)}</button>
                            <button type="button" class="ctl-pill" data-ctl-hide-deleted="1">${escapeHtml(t`Hide deleted`)}</button>
                            <input type="search" class="ctl-search" data-ctl-search placeholder="${escapeHtml(t`Search segment…`)}" autocomplete="off">
                        </div>

                        <div class="ctl-legend" data-ctl-legend>
                            <span class="ctl-legend-item"><span class="ctl-dot" style="background:var(--ctl-blue)"></span>${escapeHtml(t`Main story`)}</span>
                            <span class="ctl-legend-item"><span class="ctl-dot" style="background:var(--ctl-green)"></span>${escapeHtml(t`Story branch`)}</span>
                            <span class="ctl-legend-item"><span class="ctl-dot" style="background:var(--ctl-purple)"></span>${escapeHtml(t`Reroll`)}</span>
                            <span class="ctl-legend-item"><span class="ctl-dot" style="background:var(--ctl-gold)"></span>${escapeHtml(t`Starred`)}</span>
                            <span class="ctl-legend-item"><span class="ctl-legend-dash"></span>${escapeHtml(t`Deleted guard`)}</span>
                        </div>

                        <div class="ctl-canvas-controls">
                            <button type="button" class="menu_button" data-ctl-canvas-act="toggle-dir" title="${escapeHtml(t`Switch horizontal / vertical`)}"><i class="fa-solid fa-arrows-left-right fa-fw" data-ctl-dir-icon></i></button>
                            <button type="button" class="menu_button" data-ctl-canvas-act="zoom-out" title="${escapeHtml(t`Zoom out`)}">−</button>
                            <button type="button" class="menu_button" data-ctl-canvas-act="zoom-in" title="${escapeHtml(t`Zoom in`)}">+</button>
                            <button type="button" class="menu_button" data-ctl-canvas-act="fit" title="${escapeHtml(t`Fit view`)}"><i class="fa-solid fa-maximize fa-fw"></i></button>
                        </div>

                        <button type="button" class="ctl-mobile-jump" data-ctl-mobile-jump hidden></button>
                    </section>

                    <aside class="ctl-inspector" data-ctl-inspector></aside>
                </div>
            </div>
        </div>`;

        this.dialog = dlg;
        this.timeMachineView = new TimeMachineView({
            getTarget: () => this.target,
            getStatus: () => this.status,
            getSnapshotWindow: args => getSnapshotWindow(this.target, args),
            onCloseDialog: () => this.close(),
            onEnableAndCapture: () => this.handleEnableAndCapture(),
            onRestoreNew: ref => this.handleRestoreAsNew(ref),
            onOverwriteCurrent: ref => this.openRollbackConfirmDialog(ref),
            onExportCommit: (ref, fmt) => this.handleExportRef(ref, fmt),
            onCreateCheckpoint: ref => this.handleCheckpointAtRef(ref),
        });
        this.timeMachineView.mount(dlg.querySelector('[data-ctl-tm-host]'));
        this.bindEvents(dlg);
        this.suspendBackgroundChatIfHeavy();
        try {
            document.body.appendChild(dlg);
            dlg.showModal();
            syncToastContainerForDialogs();
        } catch (err) {
            this.close({ skipScrollRestore: true });
            throw err;
        }
        await this.refreshAll();
    }

    close({ skipScrollRestore = false } = {}) {
        clearTimeout(this._sliderTimer);
        if (this._onPointerMove) {
            window.removeEventListener('pointermove', this._onPointerMove);
            this._onPointerMove = null;
        }
        if (this._onPointerUp) {
            window.removeEventListener('pointerup', this._onPointerUp);
            this._onPointerUp = null;
        }
        if (this._onPointerCancel) {
            window.removeEventListener('pointercancel', this._onPointerCancel);
            this._onPointerCancel = null;
        }
        try {
            this.timeMachineView?.destroy();
            this.timeMachineView = null;
            if (this.dialog) {
                if (this.dialog.open) this.dialog.close();
                this.dialog.remove();
                this.dialog = null;
                syncToastContainerForDialogs();
            }
        } finally {
            this.restoreBackgroundChat({ skipScrollRestore });
        }
    }

    bindEvents(dlg) {
        const canvas = dlg.querySelector('[data-ctl-canvas]');
        let dragState = null;
        let suppressNextCardClick = false;

        canvas?.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            if (e.target.closest('.ctl-canvas-filter, .ctl-canvas-controls, .ctl-mobile-jump')) return;
            dragState = {
                pointerId: e.pointerId,
                startX: e.clientX,
                startY: e.clientY,
                origPanX: this.panX,
                origPanY: this.panY,
                moved: false,
            };
        });
        window.addEventListener('pointermove', this._onPointerMove = (e) => {
            if (!dragState || e.pointerId !== dragState.pointerId) return;
            const dx = e.clientX - dragState.startX;
            const dy = e.clientY - dragState.startY;
            if (!dragState.moved && Math.hypot(dx, dy) > 4) {
                dragState.moved = true;
                canvas?.classList.add('is-dragging');
            }
            if (dragState.moved) {
                this.panX = dragState.origPanX + dx;
                this.panY = dragState.origPanY + dy;
                this.applyStageTransform();
            }
        });
        window.addEventListener('pointerup', this._onPointerUp = (e) => {
            if (!dragState || e.pointerId !== dragState.pointerId) return;
            if (dragState.moved) {
                suppressNextCardClick = true;
                setTimeout(() => { suppressNextCardClick = false; }, 0);
            }
            dragState = null;
            canvas?.classList.remove('is-dragging');
        });
        window.addEventListener('pointercancel', this._onPointerCancel = (e) => {
            if (!dragState || e.pointerId !== dragState.pointerId) return;
            dragState = null;
            canvas?.classList.remove('is-dragging');
        });
        canvas?.addEventListener('wheel', (e) => {
            if (e.target.closest('.ctl-canvas-filter, .ctl-canvas-controls')) return;
            e.preventDefault();
            const factor = e.deltaY < 0 ? 1.12 : 0.89;
            const rect = canvas.getBoundingClientRect();
            this.zoomAt(this.zoom * factor, e.clientX - rect.left, e.clientY - rect.top);
        }, { passive: false });

        dlg.addEventListener('click', (e) => {
            if (e.target === dlg) return this.close();
            if (e.target.closest('[data-ctl-status-pill].is-error')) return void this.handleCreateSnapshot(true);

            const topBtn = e.target.closest('[data-ctl-btn]');
            if (topBtn) {
                const act = topBtn.dataset.ctlBtn;
                if (act === 'close') this.close();
                else if (act === 'snapshot') void this.handleCreateSnapshot(false);
                else if (act === 'download-db') void this.handleDownloadDb(this.target);
                else if (act === 'settings') void this.openSettingsDialog();
                return;
            }

            const mainViewBtn = e.target.closest('[data-ctl-main-view]');
            if (mainViewBtn) {
                const nextView = mainViewBtn.dataset.ctlMainView === 'mindmap' ? 'mindmap' : 'timemachine';
                void this.switchMainView(nextView);
                return;
            }

            const mobileBtn = e.target.closest('[data-ctl-mobile-tab]');
            if (mobileBtn) {
                this.setMobileTab(mobileBtn.dataset.ctlMobileTab === 'picker' ? 'picker' : 'map');
                return;
            }
            if (e.target.closest('[data-ctl-mobile-jump]')) {
                this.setMobileTab('picker');
                return;
            }

            const hideBtn = e.target.closest('[data-ctl-hide-deleted]');
            if (hideBtn) {
                this.hideDeleted = hideBtn.dataset.ctlHideDeleted === '1';
                dlg.querySelectorAll('[data-ctl-hide-deleted]').forEach(el => el.classList.toggle('is-active', el === hideBtn));
                this.renderMindmapCanvas();
                requestAnimationFrame(() => this.fitToView());
                return;
            }

            const canvasAct = e.target.closest('[data-ctl-canvas-act]');
            if (canvasAct) {
                const kind = canvasAct.dataset.ctlCanvasAct;
                const rect = canvas?.getBoundingClientRect();
                const cx = (rect?.width || 600) / 2;
                const cy = (rect?.height || 400) / 2;
                if (kind === 'zoom-in') this.zoomAt(this.zoom * 1.18, cx, cy);
                else if (kind === 'zoom-out') this.zoomAt(this.zoom / 1.18, cx, cy);
                else if (kind === 'fit') this.fitToView();
                else if (kind === 'toggle-dir') {
                    this.direction = this.direction === 'lr' ? 'tb' : 'lr';
                    const icon = dlg.querySelector('[data-ctl-dir-icon]');
                    if (icon) icon.className = `fa-solid ${this.direction === 'lr' ? 'fa-arrows-left-right' : 'fa-arrows-up-down'} fa-fw`;
                    this.renderMindmapCanvas();
                    requestAnimationFrame(() => this.fitToView());
                }
                return;
            }

            const segCard = e.target.closest('[data-ctl-seg-id]');
            if (segCard) {
                if (suppressNextCardClick) return;
                void this.selectSegment(segCard.dataset.ctlSegId);
                return;
            }

            const actBtn = e.target.closest('[data-ctl-act]');
            if (actBtn) {
                void this.handleInspectorAction(actBtn);
            }
        });

        dlg.addEventListener('dblclick', (e) => {
            const segCard = e.target.closest('[data-ctl-seg-id]');
            if (!segCard || suppressNextCardClick) return;
            const seg = this.mindmap.nodes.find(n => n.id === segCard.dataset.ctlSegId);
            if (!seg) return;
            const floor = seg.id === this.selectedNodeId ? this.selectedFloor : seg.endFloor;
            void this.switchMainView('timemachine', {
                headCommitId: seg.headCommitId,
                targetFloor: floor,
            });
        });

        dlg.addEventListener('keydown', (e) => {
            if (this.activeView !== 'timemachine') return;
            if (document.querySelector('dialog.ctl-dialog-sub[open], dialog.ctl-dialog-wide[open]')) return;
            if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return;
            if (e.key === 'Escape') {
                const tmMenu = dlg.querySelector('[data-tm-more-menu]');
                if (tmMenu && !tmMenu.hidden) {
                    e.preventDefault();
                    tmMenu.hidden = true;
                    return;
                }
            }
            this.timeMachineView?.handleKeyDown(e);
        });

        dlg.addEventListener('cancel', (e) => {
            e.preventDefault();
            const tmMenu = dlg.querySelector('[data-tm-more-menu]');
            if (tmMenu && !tmMenu.hidden) {
                tmMenu.hidden = true;
                return;
            }
            this.close();
        });
        dlg.querySelector('[data-ctl-toggle-enabled]')?.addEventListener('change', (e) => {
            void this.handleToggleEnabled(Boolean(e.target.checked));
        });

        let searchTimer = null;
        dlg.querySelector('[data-ctl-search]')?.addEventListener('input', (e) => {
            this.searchQuery = String(e.target.value || '').trim().toLowerCase();
            clearTimeout(searchTimer);
            searchTimer = setTimeout(() => this.applySearchHighlight(), 120);
        });

        const insp = dlg.querySelector('[data-ctl-inspector]');
        insp?.addEventListener('input', (e) => {
            if (e.target.matches('[data-ctl-floor-range]')) {
                const nextFloor = this.clampToSelectedSegment(Number(e.target.value));
                this.selectedFloor = nextFloor;
                this.selectedVersionKey = null;
                this.selectedSwipeId = null;
                this.selectedVersionCommitId = null;
                const numInput = insp.querySelector('[data-ctl-floor-number]');
                if (numInput) numInput.value = String(nextFloor);
                clearTimeout(this._sliderTimer);
                this._sliderTimer = setTimeout(() => void this.loadSelectedFloorPreview(nextFloor), 120);
            }
        });
        insp?.addEventListener('change', (e) => {
            if (e.target.matches('[data-ctl-floor-number]')) {
                const nextFloor = this.clampToSelectedSegment(Number(e.target.value));
                this.jumpToFloor(nextFloor);
            }
        });
    }

    setMobileTab(tab) {
        this.mobileTab = tab;
        const ws = this.dialog?.querySelector('.ctl-workspace');
        if (ws) ws.setAttribute('data-mobile-tab', tab);
        this.dialog?.querySelectorAll('[data-ctl-mobile-tab]').forEach(btn => {
            btn.classList.toggle('is-active', btn.dataset.ctlMobileTab === tab);
        });
        if (tab === 'map') {
            requestAnimationFrame(() => this.fitToView());
        }
    }

    async switchMainView(nextView, focusRef = null) {
        if (!this.dialog) return;
        this.activeView = nextView === 'mindmap' ? 'mindmap' : 'timemachine';

        this.dialog.querySelectorAll('[data-ctl-main-view]').forEach(btn => {
            btn.classList.toggle('is-active', btn.dataset.ctlMainView === this.activeView);
        });
        const tmHost = this.dialog.querySelector('[data-ctl-tm-host]');
        const mmShell = this.dialog.querySelector('[data-ctl-mm-shell]');
        if (tmHost) tmHost.hidden = this.activeView !== 'timemachine';
        if (mmShell) mmShell.hidden = this.activeView !== 'mindmap';

        if (this.activeView === 'mindmap') {
            if (!this._mindmapLoaded) {
                await this.loadMindmapData();
                this._mindmapLoaded = true;
            } else {
                requestAnimationFrame(() => this.fitToView());
            }
        } else if (focusRef) {
            this._tmDirty = false;
            await this.timeMachineView?.focusTarget(focusRef);
        } else if (this._tmDirty) {
            this._tmDirty = false;
            await this.timeMachineView?.renderInitial();
        }
        this.renderTopbar();
    }

    async refreshAll(focusRef = null) {
        if (!this.dialog || !this.target) return;
        this.previewCache.clear();
        this._mindmapLoaded = false;
        this.renderTopbar();

        const tmHost = this.dialog.querySelector('[data-ctl-tm-host]');
        const mmShell = this.dialog.querySelector('[data-ctl-mm-shell]');
        if (tmHost) tmHost.hidden = this.activeView !== 'timemachine';
        if (mmShell) mmShell.hidden = this.activeView !== 'mindmap';
        this.dialog.querySelectorAll('[data-ctl-main-view]').forEach(btn => {
            btn.classList.toggle('is-active', btn.dataset.ctlMainView === this.activeView);
        });

        if (this.activeView === 'timemachine') {
            try {
                const tmRes = await getTimeMachineIndex(this.target);
                if (tmRes) {
                    this.status = tmRes.status || this.status;
                    this.timeMachineView?.setIndexData(tmRes, focusRef);
                }
            } catch (err) {
                toastr.warning(String(err?.message || err), t`Story Time Machine`);
            }
            this.renderTopbar();
            await this.timeMachineView?.renderInitial();
        } else {
            this._tmDirty = true;
            await this.loadMindmapData();
            this._mindmapLoaded = true;
            // 同步更新时光机索引数据，确保跳转切换随时就绪
            void getTimeMachineIndex(this.target).then(tmRes => {
                if (tmRes) this.timeMachineView?.setIndexData(tmRes);
            }).catch(() => {});
        }
        this.hooks.onPolicyOrStatusChanged?.();
    }

    async loadMindmapData() {
        let data = null;
        try {
            data = await getTimelineMindmap(this.target);
        } catch (err) {
            toastr.warning(String(err?.message || err), t`Story Time Machine`);
        }
        if (data) {
            this.status = data.status || this.status;
            this.mindmap = {
                roots: Array.isArray(data.roots) ? data.roots : [],
                nodes: Array.isArray(data.nodes) ? data.nodes : [],
                edges: Array.isArray(data.edges) ? data.edges : [],
                stats: data.stats || {},
            };
        }
        this.renderTopbar();
        this.renderMindmapCanvas();
        requestAnimationFrame(() => this.fitToView());

        const nodes = this.mindmap.nodes;
        const preferred = (this.selectedNodeId && nodes.find(n => n.id === this.selectedNodeId))
            || nodes.find(n => n.isCurrent)
            || [...nodes].sort((a, b) => (b.endFloor || 0) - (a.endFloor || 0))[0]
            || null;

        if (preferred) {
            await this.selectSegment(preferred.id);
        } else {
            this.selectedNodeId = null;
            this.currentPreview = null;
            this.renderInspector();
        }
    }

    renderTopbar() {
        if (!this.dialog || !this.target) return;
        const titleEl = this.dialog.querySelector('[data-ctl-title]');
        const toggleEl = this.dialog.querySelector('[data-ctl-toggle-enabled]');
        const pillEl = this.dialog.querySelector('[data-ctl-status-pill]');
        const statusText = this.dialog.querySelector('[data-ctl-status-text]');
        const statusShort = this.dialog.querySelector('[data-ctl-status-short]');

        if (titleEl) titleEl.textContent = this.target.displayName || this.target.chName || this.target.groupId;
        if (toggleEl) toggleEl.checked = Boolean(this.status?.enabled);

        if (pillEl && statusText) {
            const dot = pillEl.querySelector('.ctl-dot');
            const unhealthy = Boolean(
                this.status?.health?.ok === false
                || this.status?.health?.circuitOpen
                || (this.status?.enabled && this.status?.fallbackToNative),
            );
            pillEl.classList.toggle('is-error', unhealthy);
            dot?.classList.remove('is-on', 'is-err');

            if (unhealthy) {
                dot?.classList.add('is-err');
                const errLabel = this.status?.fallbackToNative ? t`Degraded · retry` : t`Backup error · retry`;
                statusText.textContent = errLabel;
                if (statusShort) statusShort.textContent = errLabel;
            } else if (this.status?.enabled) {
                dot?.classList.add('is-on');
                const maxFloor = Number(
                    this.timeMachineView?.indexData?.stats?.maxFloors
                    || this.mindmap?.stats?.maxFloor
                    || 0,
                );
                const sizeText = formatBytes(this.status.dbBytes || 0);
                const ratio = Number(this.status.savedRatio);
                const pctNum = Number.isFinite(ratio) && ratio > 0 ? Math.round(ratio * 100) : 0;
                const pct = pctNum > 0 ? ` · ${t`Space saved ${pctNum}%`}` : '';
                statusText.textContent = `${t`Protected ${maxFloor} floor(s)`} · ${sizeText}${pct}`;
                if (statusShort) {
                    statusShort.textContent = pctNum > 0
                        ? `${t`${maxFloor}F`} · ${t`Saved ${pctNum}%`}`
                        : `${t`${maxFloor}F`} · ${sizeText}`;
                }
            } else if (this.status) {
                statusText.textContent = t`Not enabled`;
                if (statusShort) statusShort.textContent = t`Not enabled`;
            } else {
                statusText.textContent = t`Loading…`;
                if (statusShort) statusShort.textContent = t`Loading…`;
            }
        }
    }

    renderMindmapCanvas() {
        const stage = this.dialog?.querySelector('[data-ctl-stage]');
        const filterBar = this.dialog?.querySelector('[data-ctl-canvas-filter]');
        if (!stage) return;

        if (filterBar) {
            filterBar.hidden = (this.mindmap.nodes?.length || 0) <= 1;
        }

        const charName = this.target?.displayName || this.target?.chName || '';
        const layout = computeMindmapLayout(this.mindmap, {
            direction: this.direction,
            rootTitle: charName || t`Story`,
            hideDeleted: this.hideDeleted,
        });
        this.layout = layout;

        if (layout.nodes.length === 0) {
            stage.style.width = '100%';
            stage.style.height = '100%';
            stage.innerHTML = `<div class="ctl-empty">${escapeHtml(t`No backups saved for this story yet. Send a message or click Set checkpoint.`)}</div>`;
            return;
        }

        stage.style.width = `${layout.width}px`;
        stage.style.height = `${layout.height}px`;

        const svgPaths = layout.edges.map(edge => `<path class="ctl-edge is-${escapeHtml(edge.kind)}" d="${edge.path}" />`).join('');
        const forkPills = layout.edges
            .filter(edge => edge.showForkLabel)
            .map(edge => `<span class="ctl-fork-pill" style="left:${edge.labelX}px; top:${edge.labelY}px;">${escapeHtml(t`Floor ${edge.forkFloor}`)}</span>`)
            .join('');

        const vRootHtml = layout.virtualRoot
            ? `<div class="ctl-virtual-root" style="left:${layout.virtualRoot.x}px; top:${layout.virtualRoot.y}px; width:${layout.virtualRoot.width}px; height:${layout.virtualRoot.height}px;" title="${escapeHtml(layout.virtualRoot.label)}">${escapeHtml(layout.virtualRoot.label)}</div>`
            : '';

        const nowMs = Date.now();
        const cardsHtml = layout.nodes.map(node => {
            const rangeText = formatFloorRangeTitle(node.startFloor, node.endFloor);
            let badgeHtml = '';
            if (node.isCurrent) badgeHtml = `<span class="ctl-seg-badge is-current">${escapeHtml(t`Current`)}</span>`;
            else if (node.kind === 'checkpoint' || node.checkpointName) badgeHtml = `<span class="ctl-seg-badge is-cp">⭐ ${escapeHtml(node.checkpointName || t`Starred`)}</span>`;
            else if (node.kind === 'branch') badgeHtml = `<span class="ctl-seg-badge is-branch">🌿 ${escapeHtml(t`Story branch`)}</span>`;
            else if (node.kind === 'regen') badgeHtml = `<span class="ctl-seg-badge is-regen">↻ ${escapeHtml(t`Reroll`)}</span>`;
            else if (node.isDeleted || node.kind === 'deleted' || node.kind === 'truncated') badgeHtml = `<span class="ctl-seg-badge is-deleted">🗑 ${escapeHtml(t`Deleted guard`)}</span>`;

            const excerpt = cleanStoryText(node.endExcerpt || node.startExcerpt || node.label, 88) || formatOpLabel(node.kind);
            const verPill = Number(node.altVersionCount) > 0
                ? `<span class="ctl-seg-badge">${escapeHtml(t`${node.altVersionCount} version(s)`)}</span>`
                : '';
            const singleHint = layout.isSingleLinear
                ? `<div class="ctl-seg-single-hint">${escapeHtml(t`Linear story · all floors backed up`)}</div>`
                : '';
            const selected = node.id === this.selectedNodeId ? 'is-selected' : '';

            return `<button type="button" class="ctl-seg-card ${selected}" data-ctl-seg-id="${escapeHtml(node.id)}" data-kind="${escapeHtml(node.kind)}" style="left:${node.x}px; top:${node.y}px; width:${node.width}px; min-height:${node.height}px;">
                <div class="ctl-seg-head"><span class="ctl-seg-range">${escapeHtml(rangeText)}</span>${badgeHtml}</div>
                <div class="ctl-seg-excerpt">${escapeHtml(excerpt)}</div>
                <div class="ctl-seg-foot"><span class="ctl-seg-meta" title="${escapeHtml(formatTimestamp(node.updatedAt))}">${escapeHtml(t`${node.floorCount} floor(s)`)} · ${escapeHtml(formatRelativeTime(node.updatedAt, nowMs))}</span>${verPill}</div>
                ${singleHint}
            </button>`;
        }).join('');

        stage.innerHTML = `<svg class="ctl-svg-layer" width="${layout.width}" height="${layout.height}">${svgPaths}</svg>${forkPills}${vRootHtml}${cardsHtml}`;
        this.applySearchHighlight();
    }

    applySearchHighlight() {
        const stage = this.dialog?.querySelector('[data-ctl-stage]');
        if (!stage || !this.layout) return;
        const q = this.searchQuery;
        let firstMatch = null;
        for (const node of this.layout.nodes) {
            const card = stage.querySelector(`[data-ctl-seg-id="${escapeCssSelector(node.id)}"]`);
            if (!card) continue;
            const hit = Boolean(q) && (
                String(node.endExcerpt || '').toLowerCase().includes(q)
                || String(node.startExcerpt || '').toLowerCase().includes(q)
                || String(node.label || '').toLowerCase().includes(q)
                || String(node.checkpointName || '').toLowerCase().includes(q)
                || String(node.branchName || '').toLowerCase().includes(q)
                || formatFloorRangeTitle(node.startFloor, node.endFloor).toLowerCase().includes(q)
            );
            card.classList.toggle('is-match', hit);
            if (hit && !firstMatch) firstMatch = node;
        }
        if (firstMatch) this.panToNode(firstMatch);
    }

    applyStageTransform() {
        const stage = this.dialog?.querySelector('[data-ctl-stage]');
        if (stage) stage.style.transform = `translate(${Math.round(this.panX)}px, ${Math.round(this.panY)}px) scale(${this.zoom})`;
    }

    zoomAt(nextZoom, cx, cy) {
        const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoom));
        const ratio = clamped / this.zoom;
        this.panX = cx - (cx - this.panX) * ratio;
        this.panY = cy - (cy - this.panY) * ratio;
        this.zoom = clamped;
        this.applyStageTransform();
    }

    fitToView() {
        const canvas = this.dialog?.querySelector('[data-ctl-canvas]');
        if (!canvas || !this.layout || this.layout.nodes.length === 0) return;
        const vw = canvas.clientWidth || 680;
        const vh = canvas.clientHeight || 520;
        const maxAuto = this.layout.isSingleLinear ? 1.15 : 1.0;
        const scale = Math.max(MIN_ZOOM, Math.min(maxAuto, (vw - 40) / this.layout.width, (vh - 40) / this.layout.height));
        this.zoom = Number(scale.toFixed(3));
        this.panX = (vw - this.layout.width * this.zoom) / 2;
        this.panY = (vh - this.layout.height * this.zoom) / 2;
        this.applyStageTransform();
    }

    panToNode(node) {
        const canvas = this.dialog?.querySelector('[data-ctl-canvas]');
        if (!canvas || !node) return;
        const vw = canvas.clientWidth || 680;
        const vh = canvas.clientHeight || 520;
        this.panX = vw / 2 - (node.x + node.width / 2) * this.zoom;
        this.panY = vh / 2 - (node.y + node.height / 2) * this.zoom;
        this.applyStageTransform();
    }

    getSelectedNode() {
        return this.mindmap.nodes.find(n => n.id === this.selectedNodeId) || null;
    }

    clampToSelectedSegment(floor) {
        const seg = this.getSelectedNode();
        if (!seg) return Math.max(1, Math.floor(Number(floor) || 1));
        const min = Number(seg.startFloor) || 1;
        const max = Math.max(min, Number(seg.endFloor) || min);
        return Math.max(min, Math.min(max, Math.floor(Number(floor) || max)));
    }

    async selectSegment(segmentId) {
        const seg = this.mindmap.nodes.find(n => n.id === segmentId);
        if (!seg) return;
        this.selectedNodeId = seg.id;
        this.selectedFloor = Number(seg.endFloor) || 1;
        this.selectedVersionKey = null;
        this.selectedSwipeId = null;
        this.selectedVersionCommitId = null;

        this.dialog?.querySelectorAll('.ctl-seg-card.is-selected').forEach(el => el.classList.remove('is-selected'));
        this.dialog?.querySelector(`.ctl-seg-card[data-ctl-seg-id="${escapeCssSelector(seg.id)}"]`)?.classList.add('is-selected');

        const jumpBtn = this.dialog?.querySelector('[data-ctl-mobile-jump]');
        if (jumpBtn) {
            jumpBtn.hidden = false;
            jumpBtn.textContent = `${formatFloorRangeTitle(seg.startFloor, seg.endFloor)} · ${t`View / restore →`}`;
        }

        this.renderInspector();
        await this.loadSelectedFloorPreview(this.selectedFloor);
    }

    jumpToFloor(nextFloor) {
        const clamped = this.clampToSelectedSegment(nextFloor);
        this.selectedFloor = clamped;
        this.selectedVersionKey = null;
        this.selectedSwipeId = null;
        this.selectedVersionCommitId = null;
        void this.loadSelectedFloorPreview(clamped);
    }

    async loadSelectedFloorPreview(targetFloor, headOverride = null) {
        const seg = this.getSelectedNode();
        if (!seg || !this.target) return;
        const headCommitId = headOverride || seg.headCommitId;
        const reqSeq = ++this._previewSeq;
        const cacheKey = `${headCommitId}:${targetFloor}`;
        const preservedVersions = headOverride
            && Array.isArray(this.currentPreview?.versions)
            && this.currentPreview.versions.length > 0
            ? this.currentPreview.versions
            : null;

        const cached = lruGet(this.previewCache, cacheKey);
        if (cached) {
            if (reqSeq !== this._previewSeq) return;
            const resolved = preservedVersions ? { ...cached, versions: preservedVersions } : cached;
            this.currentPreview = resolved;
            this.syncDefaultVersionFromPreview(resolved);
            this.renderInspector();
            return;
        }

        try {
            const preview = await getFloorPreview(this.target, {
                headCommitId,
                targetFloor,
                contextRadius: 1,
            });
            if (preview) lruSet(this.previewCache, cacheKey, preview, PREVIEW_CACHE_MAX);
            if (reqSeq !== this._previewSeq) return;
            const resolved = preview && preservedVersions ? { ...preview, versions: preservedVersions } : preview;
            this.currentPreview = resolved;
            this.syncDefaultVersionFromPreview(resolved);
            this.renderInspector();
        } catch (err) {
            if (reqSeq !== this._previewSeq) return;
            toastr.warning(String(err?.message || err), t`Failed to load save`);
        }
    }

    syncDefaultVersionFromPreview(preview) {
        const versions = Array.isArray(preview?.versions) ? preview.versions : [];
        if (versions.length === 0) {
            this.selectedVersionKey = null;
            this.selectedSwipeId = null;
            this.selectedVersionCommitId = null;
            return;
        }
        if (this.selectedVersionKey && versions.some(v => v.key === this.selectedVersionKey)) return;
        const active = versions.find(v => v.isActive) || versions[0];
        this.selectedVersionKey = active?.key ?? null;
        this.selectedSwipeId = active?.swipeId ?? null;
        this.selectedVersionCommitId = active?.commitId ?? null;
    }

    renderInspector() {
        const insp = this.dialog?.querySelector('[data-ctl-inspector]');
        if (!insp) return;
        const seg = this.getSelectedNode();
        if (!seg) {
            insp.innerHTML = `<div class="ctl-empty">${escapeHtml(t`Pick a segment on the left mind map to jump to any floor.`)}</div>`;
            return;
        }

        const charName = this.target?.displayName || this.target?.chName || '';
        const branchTitle = cleanBranchDisplayName(seg.branchName || seg.chatName, charName);
        const rangeTitle = formatFloorRangeTitle(seg.startFloor, seg.endFloor);
        const cpChips = Array.isArray(seg.checkpointFloors) ? seg.checkpointFloors : [];
        const preview = this.currentPreview;
        const floors = Array.isArray(preview?.floors) ? preview.floors : [];
        const targetObj = floors.find(f => Number(f.floor) === Number(this.selectedFloor)) || floors[0] || null;
        const prevObj = floors.find(f => Number(f.floor) === Number(this.selectedFloor) - 1) || null;
        const nextObj = floors.find(f => Number(f.floor) === Number(this.selectedFloor) + 1) || null;
        const versions = Array.isArray(preview?.versions) ? preview.versions : [];

        // 按选中版本解析当前展示正文（优先匹配 swipes[]，并始终经前端增强清洗器剥除思考链/状态栏）
        let activeRawText = String(targetObj?.mes || '');
        let activeCleanText = cleanStoryText(activeRawText || targetObj?.cleanText || '');
        if (this.selectedSwipeId !== null && Array.isArray(targetObj?.swipes)) {
            const matchedSwipe = targetObj.swipes.find(sw => Number(sw.swipeId) === Number(this.selectedSwipeId));
            if (matchedSwipe?.text !== undefined) {
                activeRawText = String(matchedSwipe.text);
                activeCleanText = cleanStoryText(activeRawText);
            }
        }

        const jumperHtml = seg.floorCount > 1 || cpChips.length > 0
            ? `<div class="ctl-slider-panel">
                ${seg.floorCount > 1 ? `<div class="ctl-slider-row">
                    <button type="button" class="menu_button" data-ctl-act="prev-floor" ${this.selectedFloor <= seg.startFloor ? 'disabled' : ''}>◀</button>
                    <input type="range" data-ctl-floor-range min="${seg.startFloor}" max="${seg.endFloor}" value="${this.selectedFloor}">
                    <button type="button" class="menu_button" data-ctl-act="next-floor" ${this.selectedFloor >= seg.endFloor ? 'disabled' : ''}>▶</button>
                    <label class="ctl-floor-input-wrap">${escapeHtml(t`Floor`)} <input type="number" class="ctl-floor-num-input" data-ctl-floor-number min="${seg.startFloor}" max="${seg.endFloor}" value="${this.selectedFloor}"></label>
                </div>` : ''}
                ${cpChips.length > 0 ? `<div class="ctl-cp-chips">${cpChips.map(cp => `<button type="button" class="ctl-cp-chip" data-ctl-act="jump-floor" data-floor="${cp.floor}">⭐ ${escapeHtml(cp.name || t`Starred`)} (F${cp.floor})</button>`).join('')}</div>` : ''}
            </div>`
            : '';

        const versionsHtml = versions.length > 1
            ? `<div class="ctl-version-strip">${versions.map((v, idx) => {
                const isActive = v.key === this.selectedVersionKey;
                const tip = cleanStoryText(v.preview, 80) || formatOpLabel(v.opReason);
                return `<button type="button" class="ctl-pill ${isActive ? 'is-active' : ''}" data-ctl-act="pick-version" data-ver-key="${escapeHtml(v.key)}" title="${escapeHtml(tip)}">${escapeHtml(v.label || t`Version ${idx + 1}`)}</button>`;
            }).join('')}</div>`
            : '';

        const speaker = targetObj ? String(targetObj.name || (targetObj.isUser ? t`You` : t`Character`)) : '';
        const prevStrip = prevObj
            ? `<button type="button" class="ctl-adj-strip" data-ctl-act="jump-floor" data-floor="${prevObj.floor}">${escapeHtml(t`Prev #${prevObj.floor}`)} · ${escapeHtml(prevObj.name || '')}: ${escapeHtml(cleanStoryText(prevObj.mes || prevObj.cleanText, 48))}</button>`
            : '';
        const nextStrip = nextObj
            ? `<button type="button" class="ctl-adj-strip" data-ctl-act="jump-floor" data-floor="${nextObj.floor}">${escapeHtml(t`Next #${nextObj.floor}`)} · ${escapeHtml(nextObj.name || '')}: ${escapeHtml(cleanStoryText(nextObj.mes || nextObj.cleanText, 48))}</button>`
            : '';

        const heroBodyHtml = targetObj
            ? (this.previewMode === 'raw'
                ? `<pre class="ctl-raw-pre">${escapeHtml(activeRawText || t`(Empty message)`)}</pre>`
                : `<div class="ctl-story-body">${escapeHtml(activeCleanText || t`(Empty message)`)}</div>`)
            : `<div class="ctl-empty">${escapeHtml(t`Loading…`)}</div>`;

        const exactHint = preview
            ? (preview.isExactCommit
                ? `<div class="ctl-snap-hint is-exact">${escapeHtml(t`Matched exact state snapshot at this floor`)}</div>`
                : `<div class="ctl-snap-hint">${escapeHtml(t`Will restore by truncating at floor ${this.selectedFloor}`)}</div>`)
            : '';

        insp.innerHTML = `
            <div class="ctl-insp-head">
                <div class="ctl-insp-title-row">
                    <span class="ctl-insp-title">${escapeHtml(rangeTitle)}</span>
                    ${seg.isCurrent ? `<span class="ctl-seg-badge is-current">${escapeHtml(t`Current`)}</span>` : ''}
                </div>
                <div class="ctl-insp-branch" title="${escapeHtml(seg.chatName || seg.branchName || '')}">${escapeHtml(branchTitle)}</div>
            </div>
            ${jumperHtml}
            ${versionsHtml}
            <div class="ctl-preview-scroll">
                ${prevStrip}
                <article class="ctl-hero-floor">
                    <div class="ctl-hero-head">
                        <span class="ctl-hero-speaker">${escapeHtml(speaker)} <span>#${this.selectedFloor}</span></span>
                        <div class="ctl-mode-toggle">
                            <button type="button" class="ctl-mode-btn ${this.previewMode === 'clean' ? 'is-active' : ''}" data-ctl-act="mode-clean">${escapeHtml(t`Clean text`)}</button>
                            <button type="button" class="ctl-mode-btn ${this.previewMode === 'raw' ? 'is-active' : ''}" data-ctl-act="mode-raw">${escapeHtml(t`Raw text`)}</button>
                        </div>
                    </div>
                    ${heroBodyHtml}
                </article>
                ${nextStrip}
            </div>
            <div class="ctl-insp-footer">
                ${exactHint}
                <div class="ctl-action-row">
                    <button type="button" class="menu_button ctl-btn-accent" data-ctl-act="enter-timemachine"><i class="fa-solid fa-clock-rotate-left fa-fw"></i><span>${escapeHtml(t`Enter Time Machine snapshot`)}</span></button>
                </div>
                <div class="ctl-action-row">
                    <button type="button" class="menu_button ctl-btn-primary" data-ctl-act="restore-new"><i class="fa-solid fa-code-branch fa-fw"></i><span>${escapeHtml(t`Restore as new chat`)}</span></button>
                    <button type="button" class="menu_button ctl-btn-warn" data-ctl-act="restore-in-place"><i class="fa-solid fa-clock-rotate-left fa-fw"></i><span>${escapeHtml(t`Overwrite current chat`)}</span></button>
                </div>
                <div class="ctl-action-row">
                    <button type="button" class="menu_button" data-ctl-act="checkpoint">★ ${escapeHtml(t`Set as checkpoint`)}</button>
                    <button type="button" class="menu_button" data-ctl-act="export-jsonl">${escapeHtml(t`Download .jsonl`)}</button>
                    <button type="button" class="menu_button" data-ctl-act="export-zip">${escapeHtml(t`Download .zip`)}</button>
                </div>
            </div>
        `;
    }

    resolveActionTargetRef() {
        const seg = this.getSelectedNode();
        const commitId = this.selectedVersionCommitId || this.currentPreview?.exactCommitId || seg?.headCommitId || '';
        return {
            commitId,
            headCommitId: seg?.headCommitId || commitId,
            targetFloor: this.selectedFloor,
            targetSwipeId: this.selectedSwipeId,
        };
    }

    async handleInspectorAction(btn) {
        const act = btn.dataset.ctlAct;
        const seg = this.getSelectedNode();
        if (!act || !seg || !this.target) return;

        if (act === 'prev-floor') return this.jumpToFloor(this.selectedFloor - 1);
        if (act === 'next-floor') return this.jumpToFloor(this.selectedFloor + 1);
        if (act === 'jump-floor') return this.jumpToFloor(Number(btn.dataset.floor));
        if (act === 'mode-clean' || act === 'mode-raw') {
            this.previewMode = act === 'mode-raw' ? 'raw' : 'clean';
            return this.renderInspector();
        }
        if (act === 'pick-version') {
            const verKey = btn.dataset.verKey;
            const ver = (this.currentPreview?.versions || []).find(v => v.key === verKey);
            if (!ver) return;
            this.selectedVersionKey = ver.key;
            this.selectedSwipeId = ver.swipeId ?? null;
            this.selectedVersionCommitId = ver.commitId ?? null;

            const floors = this.currentPreview?.floors || [];
            const targetObj = floors.find(f => Number(f.floor) === Number(this.selectedFloor));
            const currentExactCommitId = this.currentPreview?.exactCommitId;
            const isSameCommit = !ver.commitId || ver.commitId === currentExactCommitId;
            const hasSwipeText = isSameCommit
                && ver.swipeId != null
                && targetObj?.swipes?.some(sw => Number(sw.swipeId) === Number(ver.swipeId));
            if (!hasSwipeText && ver.commitId && ver.commitId !== currentExactCommitId) {
                await this.loadSelectedFloorPreview(this.selectedFloor, ver.commitId);
            } else {
                this.renderInspector();
            }
            return;
        }

        const ref = this.resolveActionTargetRef();
        if (act === 'enter-timemachine') {
            return this.switchMainView('timemachine', {
                headCommitId: ref.headCommitId,
                targetFloor: ref.targetFloor,
                targetSwipeId: ref.targetSwipeId,
            });
        }
        if (act === 'restore-new') return this.handleRestoreAsNew(ref);
        if (act === 'restore-in-place') return this.openRollbackConfirmDialog(ref);
        if (act === 'export-jsonl' || act === 'export-zip') return this.handleExportRef(ref, act === 'export-zip' ? 'zip' : 'jsonl');
        if (act === 'checkpoint') return this.handleCheckpointAtRef(ref);
    }

    async handleEnableAndCapture() {
        if (!this.target) return;
        try {
            const res = await setTargetTimelineBackupEnabled(this.target, true, { captureInitial: true });
            this.status = res?.status || this.status;
            await this.refreshAll();
            toastr.success(t`Auto backup turned on.`);
        } catch (err) {
            toastr.error(String(err?.message || err), t`Failed to update setting`);
        }
    }

    async handleExportRef(ref, format = 'jsonl') {
        try {
            const fileName = await exportCommit(this.target, { ...ref, format });
            toastr.success(t`Exported ${fileName}`);
        } catch (err) {
            toastr.error(String(err?.message || err), t`Export failed`);
        }
    }

    async handleCheckpointAtRef(ref) {
        const cpName = await openSubInputDialog({
            title: t`Set as checkpoint`,
            label: t`Give this save point a name`,
            placeholder: t`e.g. Key turning point`,
        });
        if (!cpName) return;
        try {
            await createCheckpoint(this.target, { ...ref, floorIndex: Math.max(0, ref.targetFloor - 1), name: cpName });
            await this.refreshAll({
                headCommitId: ref.headCommitId,
                targetFloor: ref.targetFloor,
                targetSwipeId: ref.targetSwipeId,
            });
            toastr.success(t`Starred save created.`);
        } catch (err) {
            toastr.error(String(err?.message || err), t`Save failed`);
        }
    }

    async handleToggleEnabled(enabled) {
        if (!this.target) return;
        try {
            const res = await setTargetTimelineBackupEnabled(this.target, enabled, { captureInitial: enabled });
            this.status = res?.status || this.status;
            await this.refreshAll();
            toastr.success(enabled ? t`Auto backup turned on.` : t`Auto backup turned off.`);
        } catch (err) {
            toastr.error(String(err?.message || err), t`Failed to update setting`);
            this.renderTopbar();
        }
    }

    async handleCreateSnapshot(isRetry = false) {
        if (!this.target?.chatName) return toastr.info(t`No active chat session selected.`);
        let label = '';
        if (!isRetry) {
            const input = await openSubInputDialog({
                title: t`Save a Starred Bookmark`,
                label: t`Give this moment a short name (or leave blank)`,
                placeholder: t`e.g. Before entering the manor`,
            });
            if (input === null) return;
            label = input;
        }
        try {
            await createSnapshot(this.target, { label, isCheckpoint: !isRetry });
            await this.refreshAll();
            toastr.success(t`Saved successfully.`);
        } catch (err) {
            toastr.error(String(err?.message || err), t`Save failed`);
        }
    }

    async handleDownloadDb(target) {
        if (!target) return;
        try {
            toastr.success(t`Exported ${await exportTimelineDb(target)}`);
        } catch (err) {
            toastr.error(String(err?.message || err), t`Export failed`);
        }
    }

    async handleRestoreAsNew(ref) {
        const name = await openSubInputDialog({
            title: t`Restore as new chat`,
            label: t`Optional chat name (leave blank to auto-name)`,
            placeholder: t`Auto-generated chat name`,
        });
        if (name === null) return;
        try {
            const res = await restoreAsNewChat(this.target, { ...ref, newChatName: name });
            const fileId = res?.fileId || stripChatExtension(res?.fileName);
            this.close({ skipScrollRestore: true });
            const ctx = getContext();
            if (fileId) {
                if (this.target.isGroup) {
                    await getGroups?.();
                    await ctx?.openGroupChat?.(this.target.groupId, fileId, { skipSwitchGuard: true });
                } else {
                    await ctx?.openCharacterChat?.(fileId, { skipSwitchGuard: true });
                }
            }
            toastr.success(t`Opened in new chat: ${res?.fileName || fileId || ''}`);
        } catch (err) {
            this.restoreBackgroundChat();
            toastr.error(String(err?.message || err), t`Could not create new chat`);
        }
    }

    async openRollbackConfirmDialog(ref) {
        const ctx = getContext();
        const targetFloor = Number(ref.targetFloor) || 0;
        const summary = buildRollbackPreviewSummary(ctx?.chat, targetFloor);
        const removedHtml = summary.previewItems.length > 0
            ? `<div style="display:flex;flex-direction:column;gap:4px;">${summary.previewItems.map(it => (it.isEllipsis
                ? `<div class="ctl-usage">… ${escapeHtml(t`${it.omittedCount} more message(s) omitted (total ${summary.removedCount})`)} …</div>`
                : `<div class="ctl-removed-item"><strong>#${Number(it.floorIndex) + 1} ${escapeHtml(it.speaker)}:</strong> ${escapeHtml(it.preview)}</div>`
            )).join('')}</div>`
            : '';

        const { dlg, close: closeSub } = mountSubDialog(
            'ctl-dialog-sub',
            `<div class="ctl-sub-shell">
                <div class="ctl-sub-header"><span>${escapeHtml(t`Go back to floor ${targetFloor}?`)}</span><button type="button" class="menu_button" data-rb-close><i class="fa-solid fa-xmark fa-fw"></i></button></div>
                <div class="ctl-sub-body">
                    <div class="ctl-preview-box"><strong>${escapeHtml(summary.headline)}</strong>${removedHtml}</div>
                    <div class="ctl-warn-box">
                        <div>${escapeHtml(t`Your current progress is saved automatically before going back, and you can undo within 15 seconds.`)}</div>
                        <div>${escapeHtml(t`Shared global World Info (e.g. __MEMORY_GRAPH__) and vector indexes will not revert automatically.`)}</div>
                    </div>
                    <div data-rb-error hidden class="ctl-warn-box"></div>
                </div>
                <div class="ctl-sub-footer">
                    <button type="button" class="menu_button" data-rb-close>${escapeHtml(t`Cancel`)}</button>
                    <button type="button" class="menu_button ctl-btn-accent" data-rb-new>${escapeHtml(t`Save as new chat (safer)`)}</button>
                    <button type="button" class="menu_button ctl-btn-warn" data-rb-confirm>${escapeHtml(t`Confirm go back`)}</button>
                </div>
            </div>`,
        );

        const runRollback = async (integrityOverride = null) => {
            const btn = dlg.querySelector('[data-rb-confirm]');
            const errBox = dlg.querySelector('[data-rb-error]');
            if (btn) btn.disabled = true;
            try {
                const res = await restoreInPlace(this.target, { ...ref, expectedIntegrity: integrityOverride ?? ctx?.chatMetadata?.integrity ?? null });
                closeSub();
                this.close({ skipScrollRestore: true });
                try {
                    await ctx?.reloadCurrentChat?.();
                } finally {
                    this.restoreBackgroundChat({ skipScrollRestore: true });
                }
                showRollbackUndoToast(this.target, res?.safetyCommitId, async () => this.hooks.onPolicyOrStatusChanged?.());
            } catch (err) {
                if (btn) btn.disabled = false;
                if (err instanceof TimelineApiError && err.status === 409 && errBox) {
                    errBox.hidden = false;
                    errBox.innerHTML = `<div>${escapeHtml(t`The chat changed since this window opened.`)}</div><button type="button" class="menu_button" data-rb-retry>${escapeHtml(t`Refresh & retry`)}</button>`;
                    errBox.querySelector('[data-rb-retry]')?.addEventListener('click', () => void runRollback(err.currentIntegrity || ''));
                } else {
                    toastr.error(String(err?.message || err), t`Could not go back`);
                }
            }
        };

        dlg.addEventListener('click', (e) => {
            if (e.target === dlg || e.target.closest('[data-rb-close]')) closeSub();
            else if (e.target.closest('[data-rb-new]')) {
                closeSub();
                void this.handleRestoreAsNew(ref);
            } else if (e.target.closest('[data-rb-confirm]')) {
                void runRollback();
            }
        });
    }

    async openSettingsDialog() {
        let overview;
        try {
            overview = await getPolicyOverview();
        } catch (err) {
            return toastr.error(String(err?.message || err), t`Failed to load settings`);
        }
        const pol = overview?.policy || {};
        const targets = Array.isArray(overview?.targets) ? overview.targets : [];
        const rowsHtml = targets.map(item => {
            const meta = escapeHtml(JSON.stringify({
                isGroup: Boolean(item.isGroup),
                ...(item.avatarUrl ? { avatarUrl: item.avatarUrl } : {}),
                chName: item.chName || item.familyKey || '',
                groupId: item.groupId || item.familyKey || '',
                displayName: item.displayName || item.familyKey || '',
            }));
            return `<tr><td>${escapeHtml(item.displayName || item.familyKey || item.fileName)}</td><td>${Number(item.commitCount || 0)}</td><td>${escapeHtml(formatBytes(item.dbBytes || 0))}</td><td class="ctl-table-actions"><button type="button" class="menu_button" data-set-dl="${meta}">${escapeHtml(t`Download .sqlite`)}</button><button type="button" class="menu_button ctl-btn-warn" data-set-del="${meta}">${escapeHtml(t`Move to trash`)}</button></td></tr>`;
        }).join('');

        const { dlg, close: closeSub } = mountSubDialog(
            'ctl-dialog-wide',
            `<div class="ctl-sub-shell">
                <div class="ctl-sub-header"><span>${escapeHtml(t`Backup Settings`)}</span><button type="button" class="menu_button" data-set-close><i class="fa-solid fa-xmark fa-fw"></i></button></div>
                <div class="ctl-sub-body">
                    <div class="ctl-form-grid">
                        <label class="ctl-field"><span>${escapeHtml(t`Default scope`)}</span><select data-set-field="defaultMode"><option value="whitelist" ${pol.defaultMode !== 'all' ? 'selected' : ''}>${escapeHtml(t`Only enabled characters`)}</option><option value="all" ${pol.defaultMode === 'all' ? 'selected' : ''}>${escapeHtml(t`Auto-enable for all`)}</option></select></label>
                        <label class="ctl-field"><span>${escapeHtml(t`Keep days`)}</span><input type="number" min="1" data-set-field="warmDays" value="${Number(pol.warmDays) || 30}"></label>
                        <label class="ctl-field"><span>${escapeHtml(t`Per-card limit (MB)`)}</span><input type="number" min="10" step="10" data-set-field="maxPerCardMb" value="${Math.round((Number(pol.maxPerCardBytes) || 200 * 1024 * 1024) / (1024 * 1024))}"></label>
                        <label class="ctl-field"><span>${escapeHtml(t`Total limit (MB)`)}</span><input type="number" min="50" step="50" data-set-field="maxTotalMb" value="${Math.round((Number(pol.maxTotalBytes) || 2048 * 1024 * 1024) / (1024 * 1024))}"></label>
                    </div>
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
                        <span class="ctl-usage">${escapeHtml(t`Storage & cleanup (${formatBytes(overview?.totalBytes || 0)})`)}</span>
                        <button type="button" class="menu_button" data-set-gc><i class="fa-solid fa-broom fa-fw"></i><span>${escapeHtml(t`Clean up old space`)}</span></button>
                    </div>
                    ${targets.length === 0 ? `<div class="ctl-empty">${escapeHtml(t`No backup history created yet.`)}</div>` : `<table class="ctl-table"><thead><tr><th>${escapeHtml(t`Story`)}</th><th>${escapeHtml(t`Saves`)}</th><th>${escapeHtml(t`Size`)}</th><th>${escapeHtml(t`Actions`)}</th></tr></thead><tbody>${rowsHtml}</tbody></table>`}
                </div>
                <div class="ctl-sub-footer"><button type="button" class="menu_button" data-set-close>${escapeHtml(t`Cancel`)}</button><button type="button" class="menu_button ctl-btn-accent" data-set-save>${escapeHtml(t`Save settings`)}</button></div>
            </div>`,
        );

        dlg.addEventListener('click', async (e) => {
            if (e.target === dlg || e.target.closest('[data-set-close]')) return closeSub();
            const dlBtn = e.target.closest('[data-set-dl]');
            if (dlBtn) return this.handleDownloadDb(JSON.parse(dlBtn.dataset.setDl || '{}'));
            const gcBtn = e.target.closest('[data-set-gc]');
            if (gcBtn && this.target) {
                gcBtn.disabled = true;
                try {
                    const res = await runTargetGc(this.target, { aggressive: false });
                    toastr.success(t`Cleanup finished. Freed ${formatBytes(res?.freedBytes ?? res?.bytesFreed ?? 0)}.`);
                    await this.refreshAll();
                } catch (err) {
                    toastr.error(String(err?.message || err), t`Cleanup failed`);
                } finally {
                    gcBtn.disabled = false;
                }
                return;
            }
            const delBtn = e.target.closest('[data-set-del]');
            if (delBtn) {
                try {
                    await deleteTargetTimeline(JSON.parse(delBtn.dataset.setDel || '{}'), { softDelete: true });
                    delBtn.closest('tr')?.remove();
                    toastr.success(t`Moved to trash.`);
                    await this.refreshAll();
                } catch (err) {
                    toastr.error(String(err?.message || err), t`Delete failed`);
                }
                return;
            }
            if (e.target.closest('[data-set-save]')) {
                try {
                    const getVal = sel => dlg.querySelector(`[data-set-field="${sel}"]`);
                    const days = Math.max(1, Number(getVal('warmDays')?.value) || 30);
                    await updatePolicy({
                        defaultMode: getVal('defaultMode')?.value === 'all' ? 'all' : 'whitelist',
                        maxPerCardBytes: Math.max(10, Number(getVal('maxPerCardMb')?.value) || 200) * 1024 * 1024,
                        maxTotalBytes: Math.max(50, Number(getVal('maxTotalMb')?.value) || 2048) * 1024 * 1024,
                        warmDays: days,
                        coldDays: days,
                    });
                    closeSub();
                    await this.refreshAll();
                    toastr.success(t`Settings saved.`);
                } catch (err) {
                    toastr.error(String(err?.message || err), t`Failed to save settings`);
                }
            }
        });
    }
}
