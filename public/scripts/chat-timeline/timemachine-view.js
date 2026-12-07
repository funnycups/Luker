// SPDX-License-Identifier: AGPL-3.0-or-later

import { t } from '../i18n.js';
import {
    cleanBranchDisplayName,
    cleanStoryText,
    escapeHtml,
    formatOpLabel,
    formatRelativeTime,
    formatTimestamp,
    formatTrackShortLabel,
} from './helpers.js';

const WINDOW_CACHE_MAX = 32;
const INITIAL_WINDOW_LIMIT = 12;
const PAGE_STEP_LIMIT = 15;
const MAX_RENDERED_MESSAGES = 45;
const MAX_BUBBLE_CHARS = 8000;
const AUTO_SCROLL_COOLDOWN_MS = 500;
const SCROLL_SILENCE_MS = 260;
const RULER_DRAG_DEBOUNCE_MS = 80;
const WHEEL_THROTTLE_MS = 120;
const MAX_ALL_RULER_TICKS = 80;

/**
 * 合并双向有界滑动窗口消息并按方向裁剪多余楼层，保证 DOM 消息数严格不超过 maxCount。
 * @param {Array<object>} existing 当前窗口消息数组
 * @param {Array<object>} incoming 新拉取的消息数组
 * @param {'older'|'newer'} direction 翻页方向
 * @param {number} [maxCount=45] 窗口硬上限
 * @param {number} [targetFloor=0] 当前快照终点楼层
 * @returns {{
 *   messages: Array<object>,
 *   addedMessages: Array<object>,
 *   droppedFloors: Array<number>,
 *   page: { startFloor: number, endFloor: number, hasMoreBefore: boolean, remainingBefore: number, hasMoreAfter: boolean, remainingAfter: number },
 * }}
 */
export function mergeBoundedWindow(existing, incoming, direction, maxCount = MAX_RENDERED_MESSAGES, targetFloor = 0) {
    const limit = Math.max(1, Math.floor(Number(maxCount) || MAX_RENDERED_MESSAGES));
    const curList = Array.isArray(existing) ? existing : [];
    const newList = Array.isArray(incoming) ? incoming : [];
    const existingSet = new Set(curList.map(m => Number(m.floor)));

    const byFloor = new Map();
    for (const m of curList) {
        const fl = Number(m?.floor);
        if (Number.isFinite(fl)) byFloor.set(fl, m);
    }
    for (const m of newList) {
        const fl = Number(m?.floor);
        if (Number.isFinite(fl)) byFloor.set(fl, m);
    }

    const sorted = [...byFloor.values()].sort((a, b) => Number(a.floor) - Number(b.floor));
    let kept = sorted;
    let dropped = [];
    if (sorted.length > limit) {
        if (direction === 'older') {
            kept = sorted.slice(0, limit);
            dropped = sorted.slice(limit);
        } else {
            const cutIdx = sorted.length - limit;
            kept = sorted.slice(cutIdx);
            dropped = sorted.slice(0, cutIdx);
        }
    }

    const addedMessages = kept.filter(m => !existingSet.has(Number(m.floor)));
    const droppedFloors = dropped
        .map(m => Number(m.floor))
        .filter(fl => existingSet.has(fl));

    if (kept.length === 0) {
        return {
            messages: [],
            addedMessages: [],
            droppedFloors,
            page: { startFloor: 0, endFloor: 0, hasMoreBefore: false, remainingBefore: 0, hasMoreAfter: false, remainingAfter: 0 },
        };
    }

    const startFloor = Number(kept[0].floor);
    const endFloor = Number(kept[kept.length - 1].floor);
    const safeTarget = Math.max(endFloor, Math.floor(Number(targetFloor) || endFloor));
    const remainingBefore = Math.max(0, startFloor - 1);
    const remainingAfter = Math.max(0, safeTarget - endFloor);

    return {
        messages: kept,
        addedMessages,
        droppedFloors,
        page: {
            startFloor,
            endFloor,
            hasMoreBefore: remainingBefore > 0,
            remainingBefore,
            hasMoreAfter: remainingAfter > 0,
            remainingAfter,
        },
    };
}

function createFragmentFromHtml(html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    return tpl.content;
}

function formatLargeTextHint(text) {
    const len = text.length;
    const kb = Math.max(1, Math.round(len / 1024));
    return len >= 10000
        ? t`${(len / 10000).toFixed(1)}w chars / ${kb} KB`
        : t`${len} chars / ${kb} KB`;
}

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

/**
 * 构建右侧 Time Machine 刻度尺数组（按 floor 升序：顶部为更早、底部为最新）。
 * @param {object|null|undefined} track 当前剧情线索引
 * @param {{ mode?: 'all'|'key', currentFloor?: number }} [options={}]
 * @returns {Array<object>} 刻度节点列表
 */
export function buildRulerTicks(track, { mode = 'all', currentFloor = 1, maxAllTicks = MAX_ALL_RULER_TICKS } = {}) {
    const snapshots = Array.isArray(track?.snapshots) ? track.snapshots : [];
    if (snapshots.length === 0) return [];

    const totalFloors = Math.max(1, Number(track?.totalFloors) || snapshots[snapshots.length - 1]?.floor || 1);
    const activeFloor = Math.max(1, Math.min(totalFloors, Math.floor(Number(currentFloor) || 1)));
    const sorted = [...snapshots].sort((a, b) => Number(a.floor) - Number(b.floor));

    let list = mode === 'key'
        ? sorted.filter(s => (
            Boolean(s.isKey)
            || Boolean(s.checkpointName)
            || Boolean(s.pinned)
            || Number(s.forkCount || 0) >= 2
            || Number(s.floor) === 1
            || Number(s.floor) === totalFloors
            || Number(s.floor) === activeFloor
        ))
        : [...sorted];

    // 若抽样索引或关键过滤结果未包含 activeFloor，补入当前虚拟刻度并保持升序
    if (!list.some(s => Number(s.floor) === activeFloor)) {
        list.push({
            floor: activeFloor,
            commitId: '',
            kind: 'normal',
            isKey: false,
            pinned: false,
            checkpointName: null,
            label: '',
            createdAt: null,
            opReason: '',
            hasSwipes: false,
            swipeCount: 1,
            forkCount: 0,
            excerpt: '',
        });
        list.sort((a, b) => Number(a.floor) - Number(b.floor));
    }

    // 千层以上在「全部」视图抽样封顶 <= maxAllTicks（保底首、尾、当前及里程碑节点）
    const tickCap = Math.max(3, Math.floor(Number(maxAllTicks) || MAX_ALL_RULER_TICKS));
    if (mode === 'all' && list.length > tickCap) {
        const isPrioritySnap = s => (
            Boolean(s.checkpointName)
            || Boolean(s.pinned)
            || Boolean(s.isKey)
            || Number(s.forkCount || 0) >= 2
            || s.kind === 'checkpoint'
            || s.kind === 'fork'
            || s.kind === 'regen'
            || s.kind === 'deleted'
        );
        const selectedIdx = new Set([0, list.length - 1]);
        const activeIdx = list.findIndex(s => Number(s.floor) === activeFloor);
        if (activeIdx >= 0) selectedIdx.add(activeIdx);

        const priorityIdx = [];
        const normalIdx = [];
        for (let i = 0; i < list.length; i++) {
            if (selectedIdx.has(i)) continue;
            if (isPrioritySnap(list[i])) priorityIdx.push(i);
            else normalIdx.push(i);
        }

        const pickEvenly = (pool, quota) => {
            if (quota <= 0 || pool.length === 0) return;
            if (pool.length <= quota) {
                for (const idx of pool) selectedIdx.add(idx);
                return;
            }
            for (let k = 0; k < quota; k++) {
                const pos = quota === 1
                    ? Math.floor((pool.length - 1) / 2)
                    : Math.round((k * (pool.length - 1)) / (quota - 1));
                selectedIdx.add(pool[pos]);
            }
        };

        const remainingAfterEssential = Math.max(0, tickCap - selectedIdx.size);
        if (priorityIdx.length <= remainingAfterEssential) {
            for (const idx of priorityIdx) selectedIdx.add(idx);
            const normalQuota = Math.max(0, tickCap - selectedIdx.size);
            pickEvenly(normalIdx, normalQuota);
        } else {
            pickEvenly(priorityIdx, remainingAfterEssential);
        }

        list = [...selectedIdx].sort((a, b) => a - b).map(i => list[i]);
    }

    return list.map((s) => {
        const floor = Number(s.floor) || 1;
        let tier = 'normal';
        if (floor === activeFloor) tier = 'current';
        else if (s.checkpointName || s.kind === 'checkpoint' || s.pinned) tier = 'checkpoint';
        else if (s.kind === 'deleted' || (track?.isDeleted && floor === totalFloors)) tier = 'deleted';
        else if (s.kind === 'regen') tier = 'regen';
        else if (Number(s.forkCount || 0) >= 2 || s.kind === 'fork') tier = 'fork';

        return {
            floor,
            commitId: String(s.commitId || ''),
            kind: String(s.kind || 'normal'),
            tier,
            isKey: Boolean(s.isKey),
            isCurrent: floor === activeFloor,
            pinned: Boolean(s.pinned),
            checkpointName: s.checkpointName || null,
            label: s.label || '',
            createdAt: s.createdAt || null,
            opReason: String(s.opReason || ''),
            hasSwipes: Boolean(s.hasSwipes),
            swipeCount: Number(s.swipeCount || 1),
            forkCount: Number(s.forkCount || 0),
            excerpt: cleanStoryText(s.excerpt || '', 44),
        };
    });
}

/**
 * 计算 macOS Time Machine 磁性鱼眼横向放大倍数（余弦平滑衰减，不依赖 DOM）。
 * @param {number} tickIndex 刻度索引
 * @param {number|null|undefined} hoverIndex 悬停中心索引
 * @param {{ radius?: number, maxScale?: number, baseScale?: number }} [options={}]
 * @returns {number} X 轴缩放倍率
 */
export function computeFisheyeScale(tickIndex, hoverIndex, { radius = 3, maxScale = 1.5, baseScale = 1.0 } = {}) {
    if (hoverIndex === null || hoverIndex === undefined || hoverIndex < 0) return baseScale;
    const dist = Math.abs(Number(tickIndex) - Number(hoverIndex));
    if (!Number.isFinite(dist) || dist > radius) return baseScale;
    const weight = 0.5 * (1 + Math.cos((Math.PI * dist) / (radius + 1)));
    return Number((baseScale + (maxScale - baseScale) * weight).toFixed(3));
}

/**
 * 计算上下穿梭（▲ 更早 / ▼ 更新）的下一目标楼层。
 * @param {object|Array<object>} trackOrTicks 剧情线对象或刻度数组
 * @param {number} currentFloor 当前楼层
 * @param {number} delta 步进方向（负数=更早，正数=更新）
 * @param {{ keyOnly?: boolean }} [options={}]
 * @returns {number|null} 目标楼层；已在边界返回 null
 */
export function resolveNeighborFloor(trackOrTicks, currentFloor, delta, { keyOnly = false } = {}) {
    const dir = delta < 0 ? -1 : 1;
    const cur = Math.floor(Number(currentFloor) || 1);
    const ticks = Array.isArray(trackOrTicks)
        ? trackOrTicks
        : buildRulerTicks(trackOrTicks, { mode: keyOnly ? 'key' : 'all', currentFloor: cur });
    const totalFloors = Array.isArray(trackOrTicks)
        ? (ticks[ticks.length - 1]?.floor || cur)
        : Math.max(1, Number(trackOrTicks?.totalFloors) || ticks[ticks.length - 1]?.floor || 1);

    if (keyOnly && ticks.length > 0) {
        if (dir < 0) {
            for (let i = ticks.length - 1; i >= 0; i--) {
                if (Number(ticks[i].floor) < cur) return Number(ticks[i].floor);
            }
            return null;
        }
        for (let i = 0; i < ticks.length; i++) {
            if (Number(ticks[i].floor) > cur) return Number(ticks[i].floor);
        }
        return null;
    }

    const next = cur + dir;
    if (next < 1 || next > totalFloors) return null;
    return next;
}

/**
 * 选出后方叠影窗口卡片列表（最多 count 张，按楼层降序：近 -> 远）。
 * 优先保证第 1 层是紧邻上一快照，其余层优先呈现更早的星标/分叉里程碑。
 * @param {object|null|undefined} track 当前剧情线
 * @param {number} currentFloor 当前快照楼层
 * @param {number} [count=3] 最大叠影张数
 * @returns {Array<{ floor: number, commitId: string, title: string, timeLabel: string, checkpointName: string|null, isKey: boolean }>}
 */
export function pickBackdropSnapshots(track, currentFloor, count = 3) {
    const snapshots = Array.isArray(track?.snapshots) ? track.snapshots : [];
    const cur = Math.floor(Number(currentFloor) || 1);
    const maxLayers = Math.max(0, Math.floor(Number(count) || 0));
    if (maxLayers === 0 || cur <= 1) return [];

    const earlier = snapshots
        .filter(s => Number(s.floor) < cur)
        .sort((a, b) => Number(b.floor) - Number(a.floor));
    if (earlier.length === 0) return [];

    const chosen = [earlier[0]];
    const usedFloors = new Set([Number(earlier[0].floor)]);

    const restKey = earlier.slice(1).filter(s => Boolean(s.checkpointName || s.isKey || s.pinned));
    for (const s of restKey) {
        if (chosen.length >= maxLayers) break;
        const fl = Number(s.floor);
        if (!usedFloors.has(fl)) {
            chosen.push(s);
            usedFloors.add(fl);
        }
    }

    for (const s of earlier.slice(1)) {
        if (chosen.length >= maxLayers) break;
        const fl = Number(s.floor);
        if (!usedFloors.has(fl)) {
            chosen.push(s);
            usedFloors.add(fl);
        }
    }

    chosen.sort((a, b) => Number(b.floor) - Number(a.floor));
    return chosen.map(s => ({
        floor: Number(s.floor),
        commitId: String(s.commitId || ''),
        title: s.checkpointName
            ? `⭐ ${s.checkpointName}`
            : (s.label || s.excerpt || t`Floor ${Number(s.floor)}`),
        timeLabel: formatRelativeTime(s.createdAt),
        checkpointName: s.checkpointName || null,
        isKey: Boolean(s.isKey),
    }));
}

/**
 * 格式化 Time Machine 快照时间与楼层摘要标签。
 * @param {unknown} ts 时间戳
 * @param {number} floor 当前楼层
 * @param {number} totalFloors 总楼层
 * @param {number} [nowMs] 可选当前毫秒时间戳（测试用）
 * @returns {{ dateTimeLabel: string, floorLabel: string, combined: string }}
 */
export function formatSnapshotClock(ts, floor, totalFloors, nowMs = undefined) {
    const f = Math.max(1, Math.floor(Number(floor) || 1));
    const total = Math.max(f, Math.floor(Number(totalFloors) || f));
    const dateTimeLabel = ts ? formatRelativeTime(ts, nowMs) : '-';
    const floorLabel = `${f} / ${total}`;
    return {
        dateTimeLabel,
        floorLabel,
        combined: `${dateTimeLabel} · ${t`Floor ${f}`} / ${total}`,
    };
}

/**
 * macOS Time Machine 整体快照叠层穿梭视图控制器。
 */
export class TimeMachineView {
    /**
     * @param {{
     *   getTarget: () => object|null,
     *   getStatus: () => object|null,
     *   onCloseDialog: () => void,
     *   onEnableAndCapture: () => Promise<void>,
     *   onRestoreNew: (ref: object) => Promise<void>,
     *   onOverwriteCurrent: (ref: object) => Promise<void>,
     *   onExportCommit: (ref: object, format: 'jsonl'|'zip') => Promise<void>,
     *   onCreateCheckpoint: (ref: object) => Promise<void>,
     * }} callbacks
     */
    constructor(callbacks) {
        this.cb = callbacks;
        this.hostEl = null;
        this.indexData = { defaultTrackId: null, tracks: [], stats: {} };
        this.selectedTrackId = null;
        this.targetFloor = 1;
        this.selectedSwipeId = null;
        this.selectedVersionCommitId = null;
        this.rulerMode = 'all'; // 'all' | 'key'
        this.previewMode = 'clean'; // 'clean' | 'raw'
        this.windowData = null;

        this.windowCache = new Map();
        this.expandedLongFloors = new Set();
        this._windowSeq = 0;
        this._animDir = 'none'; // 'back' | 'forward' | 'side' | 'none'
        this._rulerTimer = null;
        this._lastWheelAt = 0;
        this._loadingWindowPage = false;
        this._suppressScrollUntil = 0;
        this._lastAutoLoadAt = 0;
        this._lastScrollTop = 0;
        this._draggingRuler = false;
        this._pendingDragFloor = null;
        this._scrollRaf = null;
        this._abortController = null;
        this._hoverTickIndex = -1;
        this._currentTicks = [];
    }

    setIndexData(data, focusRef = null) {
        this.indexData = {
            defaultTrackId: data?.defaultTrackId || null,
            tracks: Array.isArray(data?.tracks) ? data.tracks : [],
            stats: data?.stats || {},
        };
        this.windowCache.clear();

        let track = null;
        if (focusRef?.headCommitId) {
            track = this.indexData.tracks.find(tr => tr.headCommitId === focusRef.headCommitId) || null;
        }
        if (!track && this.selectedTrackId) {
            track = this.indexData.tracks.find(tr => tr.trackId === this.selectedTrackId) || null;
        }
        if (!track && this.indexData.defaultTrackId) {
            track = this.indexData.tracks.find(tr => tr.trackId === this.indexData.defaultTrackId) || null;
        }
        if (!track) {
            track = this.indexData.tracks[0] || null;
        }

        if (track) {
            this.selectedTrackId = track.trackId;
            const requestedFloor = focusRef?.targetFloor ? Number(focusRef.targetFloor) : track.totalFloors;
            this.targetFloor = Math.max(1, Math.min(Math.max(1, track.totalFloors), Math.floor(requestedFloor || 1)));
            this.rulerMode = track.totalFloors > 60 ? 'key' : 'all';
        } else {
            this.selectedTrackId = null;
            this.targetFloor = 1;
        }
        this.selectedSwipeId = focusRef?.targetSwipeId ?? null;
        this.selectedVersionCommitId = null;
        this.expandedLongFloors.clear();
        this._animDir = 'none';
    }

    getSelectedTrack() {
        return this.indexData.tracks.find(tr => tr.trackId === this.selectedTrackId) || null;
    }

    mount(hostEl) {
        this._abortController?.abort();
        this._abortController = null;
        this.hostEl = hostEl;
        if (!hostEl) return;
        this._abortController = new AbortController();
        this.bindHostEvents(hostEl, this._abortController.signal);
    }

    destroy() {
        this._abortController?.abort();
        this._abortController = null;
        clearTimeout(this._rulerTimer);
        this._rulerTimer = null;
        if (this._scrollRaf !== null) {
            cancelAnimationFrame(this._scrollRaf);
            this._scrollRaf = null;
        }
        this._pendingDragFloor = null;
        this._draggingRuler = false;
        this._loadingWindowPage = false;
        this._windowSeq++;
        this.windowCache.clear();
        this.expandedLongFloors.clear();
        this.hostEl = null;
    }

    async renderInitial() {
        this.renderScaffold();
        const track = this.getSelectedTrack();
        if (track) {
            await this.loadSnapshotWindow({ scrollToBottom: true });
        }
    }

    async focusTarget({ headCommitId, targetFloor, targetSwipeId = null } = {}) {
        const track = (headCommitId && this.indexData.tracks.find(tr => tr.headCommitId === headCommitId))
            || this.getSelectedTrack()
            || this.indexData.tracks[0]
            || null;
        if (!track) {
            this.renderScaffold();
            return;
        }
        this.selectedTrackId = track.trackId;
        this.targetFloor = Math.max(1, Math.min(Math.max(1, track.totalFloors), Math.floor(Number(targetFloor) || track.totalFloors || 1)));
        this.selectedSwipeId = targetSwipeId;
        this.selectedVersionCommitId = null;
        this.expandedLongFloors.clear();
        this._animDir = 'side';
        this.renderScaffold();
        await this.loadSnapshotWindow({ scrollToBottom: true });
    }

    bindHostEvents(host, signal) {
        const listenerOpts = signal ? { signal } : undefined;

        host.addEventListener('click', (e) => {
            if (!e.target.closest('.ctl-tm-more-wrap')) {
                const menu = host.querySelector('[data-tm-more-menu]');
                if (menu) menu.hidden = true;
            }
            const actEl = e.target.closest('[data-tm-act]');
            if (!actEl) return;
            if (actEl.dataset.tmAct !== 'toggle-more-menu') {
                const menu = host.querySelector('[data-tm-more-menu]');
                if (menu) menu.hidden = true;
            }
            void this.handleAction(actEl);
        }, listenerOpts);

        host.addEventListener('keydown', (e) => {
            if (e.target.matches('[data-tm-floor-jump]') && e.key === 'Enter') {
                e.preventDefault();
                const val = Number(e.target.value);
                if (Number.isFinite(val)) void this.jumpToFloor(val);
            }
        }, listenerOpts);

        // 手机端横向滑轨（仅更新预览显示，松手/防抖后再正式跳楼，防止提前改写 targetFloor 导致 jumpToFloor 短路）
        host.addEventListener('input', (e) => {
            if (e.target.matches('[data-tm-mobile-range]')) {
                const maxF = Math.max(1, Number(this.getSelectedTrack()?.totalFloors) || 1);
                const floor = Math.max(1, Math.min(maxF, Math.floor(Number(e.target.value) || 1)));
                this._pendingDragFloor = floor;
                this.updateClockDisplayOnly(floor);
                clearTimeout(this._rulerTimer);
                this._rulerTimer = setTimeout(() => {
                    const pending = this._pendingDragFloor;
                    this._pendingDragFloor = null;
                    if (pending !== null) void this.jumpToFloor(pending);
                }, RULER_DRAG_DEBOUNCE_MS);
            }
        }, listenerOpts);

        host.addEventListener('change', (e) => {
            if (e.target.matches('[data-tm-mobile-range]')) {
                clearTimeout(this._rulerTimer);
                const maxF = Math.max(1, Number(this.getSelectedTrack()?.totalFloors) || 1);
                const floor = Math.max(1, Math.min(maxF, Math.floor(Number(e.target.value) || 1)));
                this._pendingDragFloor = null;
                void this.jumpToFloor(floor);
            }
        }, listenerOpts);

        // 右侧磁性鱼眼刻度尺指针追踪与拖动穿梭
        const resolveTickAtPointer = (trackEl, clientY) => {
            if (!trackEl || this._currentTicks.length === 0) return -1;
            const rect = trackEl.getBoundingClientRect();
            if (rect.height <= 0) return -1;
            const ratio = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
            return Math.max(0, Math.min(this._currentTicks.length - 1, Math.round(ratio * (this._currentTicks.length - 1))));
        };

        const applyFisheyeHover = (trackEl, hoverIdx) => {
            this._hoverTickIndex = hoverIdx;
            const tickEls = trackEl.querySelectorAll('.ctl-tm-tick');
            tickEls.forEach((el, idx) => {
                const scale = computeFisheyeScale(idx, hoverIdx);
                el.style.setProperty('--tm-scale', String(scale));
                el.classList.toggle('is-hover', idx === hoverIdx);
            });
            const tip = host.querySelector('[data-tm-ruler-tip]');
            const tick = hoverIdx >= 0 ? this._currentTicks[hoverIdx] : null;
            if (!tip || !tick) {
                if (tip) tip.hidden = true;
                return;
            }
            tip.hidden = false;
            const rect = trackEl.getBoundingClientRect();
            const trackHeight = rect.height || 200;
            const rawY = this._currentTicks.length > 1
                ? (hoverIdx / (this._currentTicks.length - 1)) * trackHeight
                : trackHeight / 2;
            const clampedY = Math.max(18, Math.min(Math.max(18, trackHeight - 18), rawY));
            tip.style.top = `${Math.round(clampedY)}px`;

            const icon = tick.checkpointName ? '⭐ ' : (tick.forkCount >= 2 ? '🌿 ' : (tick.tier === 'deleted' ? '🗑 ' : ''));
            const tag = tick.checkpointName || tick.excerpt || '';
            const timeStr = formatRelativeTime(tick.createdAt);
            tip.textContent = tag ? `${timeStr} · #${tick.floor} · ${icon}${tag}` : `${timeStr} · #${tick.floor}`;
        };

        host.addEventListener('pointerdown', (e) => {
            const trackEl = e.target.closest('[data-tm-ruler-track]');
            if (!trackEl || e.button !== 0) return;
            clearTimeout(this._rulerTimer);
            this._pendingDragFloor = null;
            this._draggingRuler = true;
            trackEl.setPointerCapture?.(e.pointerId);
            const idx = resolveTickAtPointer(trackEl, e.clientY);
            applyFisheyeHover(trackEl, idx);
            const tick = idx >= 0 ? this._currentTicks[idx] : null;
            if (tick) void this.jumpToFloor(tick.floor);
        }, listenerOpts);

        host.addEventListener('pointermove', (e) => {
            const trackEl = e.target.closest('[data-tm-ruler-track]') || (this._draggingRuler ? host.querySelector('[data-tm-ruler-track]') : null);
            if (!trackEl) return;
            const idx = resolveTickAtPointer(trackEl, e.clientY);
            applyFisheyeHover(trackEl, idx);
            if (this._draggingRuler && idx >= 0) {
                const tick = this._currentTicks[idx];
                const previewFloor = tick ? Number(tick.floor) : null;
                const activePreview = this._pendingDragFloor ?? this.targetFloor;
                if (previewFloor && previewFloor !== activePreview) {
                    this._pendingDragFloor = previewFloor;
                    this.updateClockDisplayOnly(previewFloor);
                    clearTimeout(this._rulerTimer);
                    this._rulerTimer = setTimeout(() => {
                        const pending = this._pendingDragFloor;
                        this._pendingDragFloor = null;
                        if (pending !== null) void this.jumpToFloor(pending);
                    }, RULER_DRAG_DEBOUNCE_MS);
                }
            }
        }, listenerOpts);

        host.addEventListener('pointerup', (e) => {
            const wasDragging = this._draggingRuler;
            this._draggingRuler = false;
            const trackEl = host.querySelector('[data-tm-ruler-track]');
            if (trackEl && !e.target.closest?.('[data-tm-ruler-track]')) {
                applyFisheyeHover(trackEl, -1);
            }
            if (wasDragging) {
                clearTimeout(this._rulerTimer);
                const pending = this._pendingDragFloor;
                this._pendingDragFloor = null;
                if (pending !== null && pending !== this.targetFloor) {
                    void this.jumpToFloor(pending);
                } else {
                    this.updateClockDisplayOnly(this.targetFloor);
                }
            }
        }, listenerOpts);

        host.addEventListener('pointercancel', () => {
            this._draggingRuler = false;
            clearTimeout(this._rulerTimer);
            this._pendingDragFloor = null;
            this.updateClockDisplayOnly(this.targetFloor);
            const trackEl = host.querySelector('[data-tm-ruler-track]');
            if (trackEl) applyFisheyeHover(trackEl, -1);
        }, listenerOpts);

        host.addEventListener('pointerleave', (e) => {
            const trackEl = e.target.closest?.('[data-tm-ruler-track]');
            if (trackEl && !this._draggingRuler) {
                applyFisheyeHover(trackEl, -1);
            }
        }, signal ? { capture: true, signal } : true);

        // 滚轮严格隔离：剧情线栏横滚，消息气泡内正常上下读聊天，仅舞台空白/叠影/刻度尺上穿梭快照
        host.addEventListener('wheel', (e) => {
            const tracksEl = e.target.closest('.ctl-tm-tracks');
            if (tracksEl) {
                if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                    tracksEl.scrollLeft += e.deltaY;
                    e.preventDefault();
                }
                return;
            }
            if (e.target.closest('[data-tm-messages]')) return;
            if (!e.target.closest('.ctl-tm-stage-wrap, .ctl-tm-ruler-col')) return;
            const track = this.getSelectedTrack();
            if (!track) return;
            e.preventDefault();
            const now = Date.now();
            if (now - this._lastWheelAt < WHEEL_THROTTLE_MS) return;
            this._lastWheelAt = now;
            const delta = e.deltaY < 0 ? -1 : 1;
            const nextFloor = resolveNeighborFloor(track, this.targetFloor, delta, { keyOnly: this.rulerMode === 'key' });
            if (nextFloor !== null) void this.jumpToFloor(nextFloor);
        }, signal ? { passive: false, signal } : { passive: false });

        // 双向滑动窗口边界自动加载 + 滚动联动右上角楼层框（rAF 节流）
        host.addEventListener('scroll', (e) => {
            const msgScroll = e.target;
            if (!(msgScroll instanceof HTMLElement) || !msgScroll.matches('[data-tm-messages]')) return;
            this.scheduleScrollFloorSync(msgScroll);

            const curTop = msgScroll.scrollTop;
            const prevTop = this._lastScrollTop;
            this._lastScrollTop = curTop;

            const now = Date.now();
            if (this._loadingWindowPage || now < this._suppressScrollUntil) return;
            if (now - this._lastAutoLoadAt < AUTO_SCROLL_COOLDOWN_MS) return;

            if (curTop <= 24 && curTop < prevTop && this.windowData?.page?.hasMoreBefore) {
                this._lastAutoLoadAt = now;
                void this.loadOlderMessages();
                return;
            }
            const distBottom = msgScroll.scrollHeight - msgScroll.clientHeight - curTop;
            if (distBottom <= 24 && curTop > prevTop && this.windowData?.page?.hasMoreAfter) {
                this._lastAutoLoadAt = now;
                void this.loadNewerMessages();
            }
        }, signal ? { capture: true, signal } : true);
    }

    /** 供 dialog.js 在焦点不在输入框时委派键盘穿梭 */
    handleKeyDown(e) {
        if (!this.hostEl || !this.getSelectedTrack()) return false;
        const track = this.getSelectedTrack();
        if (e.key === 'ArrowUp') {
            e.preventDefault();
            const next = resolveNeighborFloor(track, this.targetFloor, -1, { keyOnly: this.rulerMode === 'key' });
            if (next !== null) void this.jumpToFloor(next);
            return true;
        }
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            const next = resolveNeighborFloor(track, this.targetFloor, 1, { keyOnly: this.rulerMode === 'key' });
            if (next !== null) void this.jumpToFloor(next);
            return true;
        }
        if (e.key === 'Home') {
            e.preventDefault();
            void this.jumpToFloor(1);
            return true;
        }
        if (e.key === 'End') {
            e.preventDefault();
            void this.jumpToFloor(track.totalFloors);
            return true;
        }
        return false;
    }

    async handleAction(btn) {
        const act = btn.dataset.tmAct;
        const track = this.getSelectedTrack();

        if (act === 'close') return this.cb.onCloseDialog();
        if (act === 'enable-and-capture') return this.cb.onEnableAndCapture();

        if (act === 'pick-track') {
            const nextTrackId = btn.dataset.trackId;
            if (!nextTrackId || nextTrackId === this.selectedTrackId) return;
            const nextTrack = this.indexData.tracks.find(tr => tr.trackId === nextTrackId);
            if (!nextTrack) return;
            this.selectedTrackId = nextTrack.trackId;
            this.targetFloor = Math.max(1, nextTrack.totalFloors || 1);
            this.selectedSwipeId = null;
            this.selectedVersionCommitId = null;
            this.expandedLongFloors.clear();
            this.rulerMode = nextTrack.totalFloors > 60 ? 'key' : 'all';
            this._animDir = 'side';
            this.renderScaffold();
            await this.loadSnapshotWindow({ scrollToBottom: true });
            return;
        }

        if (act === 'goto-floor' || act === 'ghost-floor') {
            const fl = Number(btn.dataset.floor);
            if (Number.isFinite(fl)) await this.jumpToFloor(fl);
            return;
        }
        if (act === 'step-earlier' && track) {
            const next = resolveNeighborFloor(track, this.targetFloor, -1, { keyOnly: this.rulerMode === 'key' });
            if (next !== null) await this.jumpToFloor(next);
            return;
        }
        if (act === 'step-newer' && track) {
            const next = resolveNeighborFloor(track, this.targetFloor, 1, { keyOnly: this.rulerMode === 'key' });
            if (next !== null) await this.jumpToFloor(next);
            return;
        }
        if (act === 'ruler-mode') {
            this.rulerMode = btn.dataset.mode === 'key' ? 'key' : 'all';
            this.renderRulerAndBackdrops();
            return;
        }
        if (act === 'preview-mode') {
            const nextMode = btn.dataset.mode === 'raw' ? 'raw' : 'clean';
            if (nextMode === this.previewMode) return;
            this.previewMode = nextMode;
            const frontWin = this.hostEl?.querySelector('[data-tm-front-win]');
            frontWin?.querySelectorAll('[data-tm-act="preview-mode"]').forEach((modeBtn) => {
                modeBtn.classList.toggle('is-active', modeBtn.dataset.mode === nextMode);
            });
            const msgScroll = frontWin?.querySelector('[data-tm-messages]');
            const prevTop = msgScroll ? msgScroll.scrollTop : 0;
            const wasAtBottom = msgScroll
                ? (msgScroll.scrollHeight - msgScroll.clientHeight - prevTop <= 12)
                : false;
            this.renderMessageListOnly();
            if (msgScroll) {
                this._suppressScrollUntil = Date.now() + SCROLL_SILENCE_MS;
                msgScroll.scrollTop = wasAtBottom ? msgScroll.scrollHeight : prevTop;
                this._lastScrollTop = msgScroll.scrollTop;
            }
            return;
        }
        if (act === 'load-older') {
            return this.loadOlderMessages();
        }
        if (act === 'load-newer') {
            return this.loadNewerMessages();
        }
        if (act === 'jump-snapshot-end') {
            return this.loadSnapshotWindow({ scrollToBottom: true });
        }
        if (act === 'expand-msg') {
            const fl = Number(btn.dataset.floor);
            if (!Number.isFinite(fl)) return;
            this.expandedLongFloors.add(fl);
            const msg = (this.windowData?.messages || []).find(m => Number(m.floor) === fl);
            const article = btn.closest('article.ctl-tm-bubble');
            if (msg && article) {
                article.outerHTML = this.buildSingleBubbleHtml(msg);
            }
            return;
        }
        if (act === 'pick-version') {
            const verKey = btn.dataset.verKey;
            const ver = (this.windowData?.versions || []).find(v => v.key === verKey);
            if (!ver) return;
            // 若属于另一条平行分支，横向切换过去
            if (ver.trackHeadCommitId && track && ver.trackHeadCommitId !== track.headCommitId) {
                const targetTrack = this.indexData.tracks.find(tr => tr.headCommitId === ver.trackHeadCommitId);
                if (targetTrack) {
                    this.selectedTrackId = targetTrack.trackId;
                    this.targetFloor = Math.max(1, Math.min(Math.max(1, targetTrack.totalFloors || 1), Math.floor(Number(this.targetFloor) || 1)));
                    this.selectedSwipeId = ver.swipeId ?? null;
                    this.selectedVersionCommitId = ver.commitId ?? null;
                    this.expandedLongFloors.clear();
                    this.rulerMode = targetTrack.totalFloors > 60 ? 'key' : 'all';
                    this._animDir = 'side';
                    this.renderScaffold();
                    await this.loadSnapshotWindow({ scrollToBottom: true });
                    return;
                }
            }
            this.selectedSwipeId = ver.swipeId ?? null;
            this.selectedVersionCommitId = ver.commitId ?? null;
            const targetMsg = this.getTargetMessage();
            const currentExactCommitId = this.windowData?.snapshot?.exactCommitId;
            const isSameCommit = !ver.commitId || ver.commitId === currentExactCommitId;
            const hasSwipe = isSameCommit
                && ver.swipeId != null
                && targetMsg?.swipes?.some(sw => Number(sw.swipeId) === Number(ver.swipeId));
            if (!hasSwipe && ver.commitId && ver.commitId !== currentExactCommitId) {
                const reqSeq = ++this._windowSeq;
                this._loadingWindowPage = false;
                try {
                    const altWin = await this.cb.getSnapshotWindow({
                        headCommitId: ver.commitId,
                        targetFloor: this.targetFloor,
                        limit: INITIAL_WINDOW_LIMIT,
                        includeVersions: false,
                    });
                    if (reqSeq !== this._windowSeq || !this.hostEl) return;
                    if (altWin?.messages) {
                        this.windowData = {
                            ...altWin,
                            versions: this.windowData?.versions || [],
                        };
                    }
                } catch {
                    if (reqSeq !== this._windowSeq || !this.hostEl) return;
                }
            }
            this.renderForegroundWindow({ scrollToBottom: true });
            return;
        }
        if (act === 'swipe-prev' || act === 'swipe-next') {
            const targetMsg = this.getTargetMessage();
            const swipes = Array.isArray(targetMsg?.swipes) ? targetMsg.swipes : [];
            if (swipes.length <= 1) return;
            const curSwipe = this.selectedSwipeId !== null ? Number(this.selectedSwipeId) : Number(targetMsg.swipeId || 0);
            const curIdx = Math.max(0, swipes.findIndex(s => Number(s.swipeId) === curSwipe));
            const nextIdx = (curIdx + (act === 'swipe-next' ? 1 : swipes.length - 1)) % swipes.length;
            this.selectedSwipeId = Number(swipes[nextIdx].swipeId);
            const targetFloorNum = Number(targetMsg.floor);
            const article = this.hostEl?.querySelector(`[data-tm-messages-inner] article.ctl-tm-bubble[data-floor="${targetFloorNum}"]`);
            if (article) {
                article.outerHTML = this.buildSingleBubbleHtml(targetMsg);
                const versions = Array.isArray(this.windowData?.versions) ? this.windowData.versions : [];
                const activeSwipe = Number(this.selectedSwipeId);
                this.hostEl?.querySelectorAll('.ctl-tm-ver-pills [data-tm-act="pick-version"]').forEach((pill) => {
                    const ver = versions.find(v => v.key === pill.dataset.verKey);
                    const active = Boolean(ver) && (
                        (this.selectedVersionCommitId && ver.commitId === this.selectedVersionCommitId && (ver.swipeId == null || Number(ver.swipeId) === activeSwipe))
                        || (!this.selectedVersionCommitId && ver.swipeId != null && Number(ver.swipeId) === activeSwipe)
                    );
                    pill.classList.toggle('is-active', active);
                });
            } else {
                this.renderForegroundWindow();
            }
            return;
        }

        const ref = this.resolveActionRef();
        if (!ref) return;
        if (act === 'restore-new') return this.cb.onRestoreNew(ref);
        if (act === 'overwrite-current') return this.cb.onOverwriteCurrent(ref);
        if (act === 'export-jsonl') return this.cb.onExportCommit(ref, 'jsonl');
        if (act === 'export-zip') return this.cb.onExportCommit(ref, 'zip');
        if (act === 'checkpoint') return this.cb.onCreateCheckpoint(ref);
        if (act === 'toggle-more-menu') {
            const menu = this.hostEl?.querySelector('[data-tm-more-menu]');
            if (menu) menu.hidden = !menu.hidden;
        }
    }

    resolveActionRef() {
        const track = this.getSelectedTrack();
        const snap = this.windowData?.snapshot;
        if (!track) return null;
        return {
            commitId: this.selectedVersionCommitId || snap?.exactCommitId || track.headCommitId,
            headCommitId: track.headCommitId,
            targetFloor: this.targetFloor,
            targetSwipeId: this.selectedSwipeId,
        };
    }

    getTargetMessage() {
        const msgs = Array.isArray(this.windowData?.messages) ? this.windowData.messages : [];
        return msgs.find(m => Number(m.floor) === Number(this.targetFloor)) || msgs[msgs.length - 1] || null;
    }

    async jumpToFloor(nextFloor) {
        clearTimeout(this._rulerTimer);
        this._pendingDragFloor = null;
        const track = this.getSelectedTrack();
        if (!track) return;
        const clamped = Math.max(1, Math.min(Math.max(1, track.totalFloors || 1), Math.floor(Number(nextFloor) || 1)));
        if (clamped === this.targetFloor && this.windowData) {
            this.updateClockDisplayOnly(this.targetFloor);
            return;
        }
        this._animDir = clamped < this.targetFloor ? 'back' : 'forward';
        this.targetFloor = clamped;
        this.selectedSwipeId = null;
        this.selectedVersionCommitId = null;
        this.expandedLongFloors.clear();
        this.renderRulerAndBackdrops();
        this.updateClockDisplayOnly(this.targetFloor);
        await this.loadSnapshotWindow({ scrollToBottom: true });
    }

    async loadSnapshotWindow({ scrollToBottom = true } = {}) {
        const target = this.cb.getTarget();
        const track = this.getSelectedTrack();
        if (!target || !track) return;

        const reqSeq = ++this._windowSeq;
        this._loadingWindowPage = false;
        const effectiveHeadCommitId = this.selectedVersionCommitId || track.headCommitId;
        const key = `${effectiveHeadCommitId}:${this.targetFloor}`;
        const cached = lruGet(this.windowCache, key);
        if (cached) {
            if (reqSeq !== this._windowSeq) return;
            this.windowData = cached;
            this.renderForegroundWindow({ scrollToBottom });
            this.updateClockDisplayOnly();
            return;
        }

        try {
            let res = await this.cb.getSnapshotWindow({
                headCommitId: effectiveHeadCommitId,
                targetFloor: this.targetFloor,
                limit: INITIAL_WINDOW_LIMIT,
                includeVersions: true,
            });
            const preservedVersions = this.windowData?.versions;
            if (res && effectiveHeadCommitId !== track.headCommitId && Array.isArray(preservedVersions) && preservedVersions.length > (res.versions?.length || 0)) {
                res = { ...res, versions: preservedVersions };
            }
            if (res) lruSet(this.windowCache, key, res, WINDOW_CACHE_MAX);
            if (reqSeq !== this._windowSeq) return;
            this.windowData = res;
            this.renderForegroundWindow({ scrollToBottom });
            this.updateClockDisplayOnly();
        } catch (err) {
            if (reqSeq !== this._windowSeq) return;
            const win = this.hostEl?.querySelector('[data-tm-front-win]');
            if (win) win.innerHTML = `<div class="ctl-empty">${escapeHtml(String(err?.message || err))}</div>`;
        }
    }

    async loadOlderMessages() {
        const target = this.cb.getTarget();
        const track = this.getSelectedTrack();
        const page = this.windowData?.page;
        const msgScroll = this.hostEl?.querySelector('[data-tm-messages]');
        const inner = this.hostEl?.querySelector('[data-tm-messages-inner]');
        if (!target || !track || !page?.hasMoreBefore || this._loadingWindowPage || !msgScroll || !inner) return;

        const pageSeq = this._windowSeq;
        this._loadingWindowPage = true;
        const loadBtn = inner.querySelector('[data-tm-act="load-older"]');
        if (loadBtn) {
            loadBtn.disabled = true;
            loadBtn.textContent = t`Loading…`;
        }
        const endFloor = Math.max(1, Number(page.startFloor) - 1);
        const expectedTrack = track.trackId;
        const expectedFloor = this.targetFloor;
        const headCommitId = this.selectedVersionCommitId || track.headCommitId;

        try {
            const older = await this.cb.getSnapshotWindow({
                headCommitId,
                targetFloor: this.targetFloor,
                endFloor,
                limit: PAGE_STEP_LIMIT,
                includeVersions: false,
            });
            if (pageSeq !== this._windowSeq || this.selectedTrackId !== expectedTrack || this.targetFloor !== expectedFloor || !msgScroll.isConnected) return;

            const existing = Array.isArray(this.windowData.messages) ? this.windowData.messages : [];
            const merged = mergeBoundedWindow(existing, older?.messages || [], 'older', MAX_RENDERED_MESSAGES, this.targetFloor);

            const anchorFloor = existing[0] ? Number(existing[0].floor) : null;
            const anchorEl = anchorFloor !== null ? inner.querySelector(`article.ctl-tm-bubble[data-floor="${anchorFloor}"]`) : null;
            const anchorOffsetTop = anchorEl ? anchorEl.offsetTop : 0;
            const prevScrollTop = msgScroll.scrollTop;

            this.windowData = { ...this.windowData, page: merged.page, messages: merged.messages };

            for (const fl of merged.droppedFloors) {
                inner.querySelector(`article.ctl-tm-bubble[data-floor="${fl}"]`)?.remove();
            }
            if (merged.addedMessages.length > 0) {
                const frag = createFragmentFromHtml(merged.addedMessages.map(m => this.buildSingleBubbleHtml(m)).join(''));
                const topBtn = inner.querySelector('[data-tm-act="load-older"]');
                if (topBtn) topBtn.after(frag);
                else inner.prepend(frag);
            }
            this.syncPagingBars(inner, merged.page);

            this._suppressScrollUntil = Date.now() + SCROLL_SILENCE_MS;
            if (anchorEl && anchorEl.isConnected) {
                msgScroll.scrollTop = prevScrollTop + (anchorEl.offsetTop - anchorOffsetTop);
            }
            this._lastScrollTop = msgScroll.scrollTop;
        } catch (err) {
            if (pageSeq === this._windowSeq && msgScroll.isConnected) {
                toastr?.warning?.(String(err?.message || err), t`Failed to load earlier messages`);
                this.syncPagingBars(inner, this.windowData?.page || {});
            }
        } finally {
            if (pageSeq === this._windowSeq) {
                this._loadingWindowPage = false;
            }
        }
    }

    async loadNewerMessages() {
        const target = this.cb.getTarget();
        const track = this.getSelectedTrack();
        const page = this.windowData?.page;
        const msgScroll = this.hostEl?.querySelector('[data-tm-messages]');
        const inner = this.hostEl?.querySelector('[data-tm-messages-inner]');
        if (!target || !track || !page?.hasMoreAfter || this._loadingWindowPage || !msgScroll || !inner) return;

        const curEnd = Number(page.endFloor) || 0;
        const stepCount = Math.min(PAGE_STEP_LIMIT, Math.max(0, this.targetFloor - curEnd));
        if (stepCount <= 0) return;

        const pageSeq = this._windowSeq;
        this._loadingWindowPage = true;
        const newerBtn = inner.querySelector('[data-tm-act="load-newer"]');
        if (newerBtn) {
            newerBtn.disabled = true;
            newerBtn.textContent = t`Loading…`;
        }
        const expectedTrack = track.trackId;
        const expectedFloor = this.targetFloor;
        const headCommitId = this.selectedVersionCommitId || track.headCommitId;

        try {
            const newer = await this.cb.getSnapshotWindow({
                headCommitId,
                targetFloor: this.targetFloor,
                endFloor: curEnd + stepCount,
                limit: stepCount,
                includeVersions: false,
            });
            if (pageSeq !== this._windowSeq || this.selectedTrackId !== expectedTrack || this.targetFloor !== expectedFloor || !msgScroll.isConnected) return;

            const existing = Array.isArray(this.windowData.messages) ? this.windowData.messages : [];
            const merged = mergeBoundedWindow(existing, newer?.messages || [], 'newer', MAX_RENDERED_MESSAGES, this.targetFloor);

            const anchorFloor = existing.length > 0 ? Number(existing[existing.length - 1].floor) : null;
            const anchorEl = anchorFloor !== null ? inner.querySelector(`article.ctl-tm-bubble[data-floor="${anchorFloor}"]`) : null;
            const anchorOffsetTop = anchorEl ? anchorEl.offsetTop : 0;
            const prevScrollTop = msgScroll.scrollTop;

            this.windowData = { ...this.windowData, page: merged.page, messages: merged.messages };

            for (const fl of merged.droppedFloors) {
                inner.querySelector(`article.ctl-tm-bubble[data-floor="${fl}"]`)?.remove();
            }
            if (merged.addedMessages.length > 0) {
                const frag = createFragmentFromHtml(merged.addedMessages.map(m => this.buildSingleBubbleHtml(m)).join(''));
                const newerBar = inner.querySelector('[data-tm-newer-bar]');
                if (newerBar) inner.insertBefore(frag, newerBar);
                else inner.appendChild(frag);
            }
            this.syncPagingBars(inner, merged.page);

            this._suppressScrollUntil = Date.now() + SCROLL_SILENCE_MS;
            if (anchorEl && anchorEl.isConnected) {
                msgScroll.scrollTop = prevScrollTop + (anchorEl.offsetTop - anchorOffsetTop);
            }
            this._lastScrollTop = msgScroll.scrollTop;
        } catch (err) {
            if (pageSeq === this._windowSeq && msgScroll.isConnected) {
                toastr?.warning?.(String(err?.message || err), t`Failed to load newer messages`);
                this.syncPagingBars(inner, this.windowData?.page || {});
            }
        } finally {
            if (pageSeq === this._windowSeq) {
                this._loadingWindowPage = false;
            }
        }
    }

    renderScaffold() {
        if (!this.hostEl) return;
        const status = this.cb.getStatus();
        const tracks = this.indexData.tracks;
        const track = this.getSelectedTrack();

        if (!track) {
            const disabled = !status?.enabled;
            this.hostEl.innerHTML = `<div class="ctl-tm-empty-stage">
                <div class="ctl-tm-onboard-card">
                    <div class="ctl-tm-onboard-icon"><i class="fa-solid fa-clock-rotate-left fa-fw"></i></div>
                    <h3>${escapeHtml(disabled ? t`Time Machine Backup is not enabled yet` : t`No snapshots recorded yet`)}</h3>
                    <p>${escapeHtml(t`Once enabled, every floor is incrementally backed up with 90%+ space savings so you can glide back to any moment like macOS Time Machine.`)}</p>
                    <button type="button" class="menu_button ctl-btn-primary ctl-tm-onboard-btn" data-tm-act="enable-and-capture">
                        <i class="fa-solid fa-wand-magic-sparkles fa-fw"></i>
                        <span>${escapeHtml(t`Enable & capture first snapshot`)}</span>
                    </button>
                </div>
            </div>`;
            return;
        }

        const charName = this.cb.getTarget()?.displayName || this.cb.getTarget()?.chName || '';
        const trackPills = tracks.map((tr) => {
            const active = tr.trackId === track.trackId;
            const icon = tr.isDeleted ? '🗑' : (tr.kind === 'regen' ? '↻' : (tr.kind === 'manual' ? '🌿' : (tr.kind === 'checkpoint' ? '⭐' : '●')));
            const rawTitle = tr.label || cleanBranchDisplayName(tr.chatName, charName);
            const title = formatTrackShortLabel(tr.label || tr.chatName, charName);
            const forkTag = tr.forkFloor ? ` · ${t`#${tr.forkFloor} forked`}` : '';
            return `<button type="button" class="ctl-tm-track-pill ${active ? 'is-active' : ''}" data-tm-act="pick-track" data-track-id="${escapeHtml(tr.trackId)}" data-kind="${escapeHtml(tr.kind)}" title="${escapeHtml(tr.chatName || rawTitle)}">
                <span>${icon}</span>
                <span>${escapeHtml(title)}</span>
                <span class="ctl-tm-track-count">(${t`${tr.totalFloors} floor(s)`}${escapeHtml(forkTag)})</span>
            </button>`;
        }).join('');

        this.hostEl.innerHTML = `<div class="ctl-tm-layout">
            <div class="ctl-tm-tracks">${trackPills}</div>

            <div class="ctl-tm-main">
                <div class="ctl-tm-stage-wrap">
                    <div class="ctl-tm-stage">
                        <div class="ctl-tm-backdrops" data-tm-backdrops></div>
                        <section class="ctl-tm-front-win" data-tm-front-win>
                            <div class="ctl-empty">${escapeHtml(t`Loading…`)}</div>
                        </section>
                    </div>
                </div>

                <aside class="ctl-tm-ruler-col" data-tm-ruler-col></aside>
            </div>

            <div class="ctl-tm-mobile-scrubber" data-tm-mobile-scrubber></div>

            <footer class="ctl-tm-bottom-bar">
                <button type="button" class="menu_button" data-tm-act="close">${escapeHtml(t`Close`)}</button>
                <div class="ctl-tm-clock" data-tm-clock></div>
                <div class="ctl-tm-bottom-actions">
                    <button type="button" class="menu_button ctl-btn-primary" data-tm-act="restore-new"><i class="fa-solid fa-code-branch fa-fw"></i><span>${escapeHtml(t`Restore to this snapshot`)}</span></button>
                    <button type="button" class="menu_button ctl-btn-warn" data-tm-act="overwrite-current">${escapeHtml(t`Overwrite current`)}</button>
                    <div class="ctl-tm-more-wrap">
                        <button type="button" class="menu_button" data-tm-act="toggle-more-menu" title="${escapeHtml(t`More actions`)}">···</button>
                        <div class="ctl-tm-more-menu" data-tm-more-menu hidden>
                            <button type="button" class="ctl-tm-more-item" data-tm-act="checkpoint">★ ${escapeHtml(t`Set as checkpoint`)}</button>
                            <button type="button" class="ctl-tm-more-item" data-tm-act="export-jsonl">${escapeHtml(t`Download .jsonl`)}</button>
                            <button type="button" class="ctl-tm-more-item" data-tm-act="export-zip">${escapeHtml(t`Download .zip`)}</button>
                        </div>
                    </div>
                </div>
            </footer>
        </div>`;

        this.renderRulerAndBackdrops();
        this.updateClockDisplayOnly();
    }

    renderRulerAndBackdrops() {
        const track = this.getSelectedTrack();
        if (!track || !this.hostEl) return;

        // 1. 后方 3 张轻量景深叠影卡（只显示窗顶栏，绝不渲染消息）
        const backdropHost = this.hostEl.querySelector('[data-tm-backdrops]');
        if (backdropHost) {
            const ghosts = pickBackdropSnapshots(track, this.targetFloor, 3);
            backdropHost.innerHTML = ghosts.map((g, idx) => `<button type="button" class="ctl-tm-ghost is-layer-${idx + 1}" data-tm-act="ghost-floor" data-floor="${g.floor}" title="${escapeHtml(t`Click to rewind to floor ${g.floor}`)}">
                <span class="ctl-tm-ghost-dots"><i></i><i></i><i></i></span>
                <span class="ctl-tm-ghost-title">${escapeHtml(g.title)}</span>
                <span class="ctl-tm-ghost-meta">${escapeHtml(g.timeLabel)} · #${g.floor}</span>
            </button>`).join('');
        }

        // 2. 右侧垂直时间刻度尺 + 圆形 ▲/▼ 穿梭按钮
        const rulerCol = this.hostEl.querySelector('[data-tm-ruler-col]');
        if (rulerCol) {
            const ticks = buildRulerTicks(track, { mode: this.rulerMode, currentFloor: this.targetFloor });
            this._currentTicks = ticks;
            const prevAvail = resolveNeighborFloor(track, this.targetFloor, -1, { keyOnly: this.rulerMode === 'key' }) !== null;
            const nextAvail = resolveNeighborFloor(track, this.targetFloor, 1, { keyOnly: this.rulerMode === 'key' }) !== null;

            const ticksHtml = ticks.map((tk) => {
                const badge = tk.isCurrent ? `<span class="ctl-tm-tick-floor">#${tk.floor}</span>` : '';
                return `<div class="ctl-tm-tick is-${escapeHtml(tk.tier)} ${tk.isCurrent ? 'is-current' : ''}" data-floor="${tk.floor}">${badge}<span class="ctl-tm-tick-bar-slot"><span class="ctl-tm-tick-line"></span></span></div>`;
            }).join('');

            rulerCol.innerHTML = `
                <div class="ctl-tm-ruler-switch">
                    <button type="button" class="ctl-tm-mode-chip ${this.rulerMode === 'all' ? 'is-active' : ''}" data-tm-act="ruler-mode" data-mode="all">${escapeHtml(t`All`)}</button>
                    <button type="button" class="ctl-tm-mode-chip ${this.rulerMode === 'key' ? 'is-active' : ''}" data-tm-act="ruler-mode" data-mode="key">${escapeHtml(t`Key nodes`)}</button>
                </div>
                <div class="ctl-tm-ruler-track" data-tm-ruler-track>
                    ${ticksHtml}
                    <div class="ctl-tm-ruler-tip" data-tm-ruler-tip hidden></div>
                </div>
                <div class="ctl-tm-arrows">
                    <button type="button" class="ctl-tm-arrow-btn" data-tm-act="step-earlier" ${prevAvail ? '' : 'disabled'} title="${escapeHtml(t`Earlier snapshot`)}">▲</button>
                    <button type="button" class="ctl-tm-arrow-btn" data-tm-act="step-newer" ${nextAvail ? '' : 'disabled'} title="${escapeHtml(t`Newer snapshot`)}">▼</button>
                </div>
            `;
        }

        // 3. 手机端横向滑轨
        const mobileScrubber = this.hostEl.querySelector('[data-tm-mobile-scrubber]');
        if (mobileScrubber) {
            const total = Math.max(1, Number(track.totalFloors) || 1);
            mobileScrubber.innerHTML = `
                <button type="button" class="menu_button" data-tm-act="step-earlier" ${this.targetFloor <= 1 ? 'disabled' : ''}>◀</button>
                <input type="range" data-tm-mobile-range min="1" max="${total}" value="${this.targetFloor}">
                <button type="button" class="menu_button" data-tm-act="step-newer" ${this.targetFloor >= total ? 'disabled' : ''}>▶</button>
                <button type="button" class="menu_button" data-tm-act="ruler-mode" data-mode="${this.rulerMode === 'all' ? 'key' : 'all'}">${escapeHtml(this.rulerMode === 'all' ? t`All` : t`Key nodes`)}</button>
            `;
        }
    }

    syncJumpInputFloor(displayFloor) {
        const jumpInput = this.hostEl?.querySelector('[data-tm-floor-jump]');
        if (!jumpInput || document.activeElement === jumpInput) return;
        const fl = Math.max(1, Math.floor(Number(displayFloor) || this.targetFloor || 1));
        jumpInput.value = String(fl);
        const isBrowsing = fl !== Number(this.targetFloor);
        jumpInput.classList.toggle('is-browsing', isBrowsing);
        jumpInput.title = isBrowsing
            ? t`Browsing floor #${fl} (snapshot #${this.targetFloor}); enter floor & press Enter`
            : t`Enter floor number & press Enter`;
    }

    scheduleScrollFloorSync(msgScroll) {
        if (this._scrollRaf !== null) return;
        this._scrollRaf = requestAnimationFrame(() => {
            this._scrollRaf = null;
            if (!msgScroll?.isConnected || this._draggingRuler || this._pendingDragFloor !== null) return;
            const distBottom = msgScroll.scrollHeight - msgScroll.clientHeight - msgScroll.scrollTop;
            let visibleFloor = null;
            if (distBottom <= 8) {
                visibleFloor = Number(this.windowData?.page?.endFloor || this.targetFloor);
            } else {
                const rect = msgScroll.getBoundingClientRect();
                const focusY = rect.top + rect.height * 0.75;
                const bubbles = msgScroll.querySelectorAll('article.ctl-tm-bubble[data-floor]');
                let fallbackFloor = null;
                let bestDist = Infinity;
                for (const b of bubbles) {
                    const bRect = b.getBoundingClientRect();
                    const fl = Number(b.dataset.floor);
                    if (!Number.isFinite(fl)) continue;
                    if (bRect.bottom >= rect.top + 8 && bRect.top <= focusY) {
                        visibleFloor = fl;
                    }
                    const mid = (bRect.top + bRect.bottom) / 2;
                    const dist = Math.abs(mid - focusY);
                    if (dist < bestDist) {
                        bestDist = dist;
                        fallbackFloor = fl;
                    }
                }
                if (visibleFloor === null) visibleFloor = fallbackFloor;
            }
            if (visibleFloor !== null && Number.isFinite(visibleFloor)) {
                this.syncJumpInputFloor(visibleFloor);
            }
        });
    }

    updateClockDisplayOnly(previewFloor = this.targetFloor) {
        const track = this.getSelectedTrack();
        const clockEl = this.hostEl?.querySelector('[data-tm-clock]');
        if (!clockEl || !track) return;

        const displayFloor = Math.max(1, Math.min(Math.max(1, track.totalFloors || 1), Math.floor(Number(previewFloor) || this.targetFloor || 1)));
        const isCurrentTarget = displayFloor === Number(this.targetFloor);
        const snap = isCurrentTarget ? this.windowData?.snapshot : null;
        const tick = (track.snapshots || []).find(s => Number(s.floor) === displayFloor);
        const ts = snap?.commitCreatedAt || tick?.createdAt || track.updatedAt;
        const clock = formatSnapshotClock(ts, displayFloor, track.totalFloors);
        const subNote = snap?.checkpointName
            ? `⭐ ${snap.checkpointName}`
            : (tick?.checkpointName
                ? `⭐ ${tick.checkpointName}`
                : (snap?.label || tick?.label || formatOpLabel(snap?.opReason || tick?.opReason || 'ai_reply')));

        clockEl.innerHTML = `<div class="ctl-tm-clock-main">${escapeHtml(clock.combined)}</div><div class="ctl-tm-clock-sub">${escapeHtml(subNote)}</div>`;
        this.syncJumpInputFloor(displayFloor);

        // 拖动预览时同步高亮刻度尺目标刻度（不重绘整个刻度 DOM）
        const rulerTrack = this.hostEl?.querySelector('[data-tm-ruler-track]');
        if (rulerTrack) {
            let bestTick = null;
            let bestDiff = Infinity;
            for (const el of rulerTrack.querySelectorAll('.ctl-tm-tick[data-floor]')) {
                const diff = Math.abs(Number(el.dataset.floor) - displayFloor);
                if (diff < bestDiff) {
                    bestDiff = diff;
                    bestTick = el;
                }
                el.classList.remove('is-current');
            }
            bestTick?.classList.add('is-current');
        }
    }

    renderForegroundWindow({ scrollToBottom = false } = {}) {
        const win = this.hostEl?.querySelector('[data-tm-front-win]');
        const track = this.getSelectedTrack();
        if (!win || !track) return;

        if (this._scrollRaf !== null) {
            cancelAnimationFrame(this._scrollRaf);
            this._scrollRaf = null;
        }

        if (this._animDir !== 'none') {
            win.classList.remove('is-anim-back', 'is-anim-forward', 'is-anim-side');
            void win.offsetWidth; // trigger GPU transition restart
            win.classList.add(`is-anim-${this._animDir}`);
            this._animDir = 'none';
        }

        const snap = this.windowData?.snapshot || {};
        const total = Math.max(1, Number(snap.totalFloors || track.totalFloors || 1));
        const charName = this.cb.getTarget()?.displayName || this.cb.getTarget()?.chName || '';
        const winTitle = formatTrackShortLabel(track.label || snap.branchName || track.chatName, charName);
        const clock = formatSnapshotClock(snap.commitCreatedAt || track.updatedAt, this.targetFloor, total);

        let badgeHtml = '';
        if (snap.checkpointName) badgeHtml = `<span class="ctl-seg-badge is-cp">⭐ ${escapeHtml(snap.checkpointName)}</span>`;
        else if (track.isDeleted) badgeHtml = `<span class="ctl-seg-badge is-deleted">🗑 ${escapeHtml(t`Deleted guard`)}</span>`;
        else if (this.targetFloor === total && track.isCurrent) badgeHtml = `<span class="ctl-seg-badge is-current">${escapeHtml(t`Latest`)}</span>`;

        const versions = Array.isArray(this.windowData?.versions) ? this.windowData.versions : [];
        const activeSwipe = this.selectedSwipeId !== null ? Number(this.selectedSwipeId) : null;
        const versionsBar = versions.length > 1
            ? `<div class="ctl-tm-versions">
                <span class="ctl-tm-ver-title">🌿 ${escapeHtml(t`Floor ${this.targetFloor} has ${versions.length} variations`)}</span>
                <div class="ctl-tm-ver-pills">${versions.map((v, idx) => {
        const active = (this.selectedVersionCommitId && v.commitId === this.selectedVersionCommitId && (v.swipeId == null || Number(v.swipeId) === activeSwipe))
            || (!this.selectedVersionCommitId && (activeSwipe !== null ? (v.swipeId != null && Number(v.swipeId) === activeSwipe) : v.isActive));
        return `<button type="button" class="ctl-pill ${active ? 'is-active' : ''}" data-tm-act="pick-version" data-ver-key="${escapeHtml(v.key)}" title="${escapeHtml(cleanStoryText(v.preview, 72))}">${escapeHtml(v.label || t`Version ${idx + 1}`)}</button>`;
    }).join('')}</div>
            </div>`
            : '';

        const matchHint = snap.isExactCommit
            ? `<span class="ctl-tm-exact-ok">✓ ${escapeHtml(t`Full historical snapshot`)}</span>`
            : `<span>≈ ${escapeHtml(t`Restored along storyline prefix`)}</span>`;
        const metaInfo = Number(snap.metaKeyCount || 0) > 0 ? ` · ${escapeHtml(t`Settings (${snap.metaKeyCount})`)}` : '';
        const sidecarList = Array.isArray(snap.sidecarNames) ? snap.sidecarNames.join(', ') : '';
        const sidecarInfo = Number(snap.sidecarCount || 0) > 0
            ? ` · <span title="${escapeHtml(sidecarList)}">${escapeHtml(t`${snap.sidecarCount} ext state(s)`)}</span>`
            : '';

        win.innerHTML = `
            <div class="ctl-tm-win-bar">
                <div class="ctl-tm-win-left">
                    <span class="ctl-tm-traffic" aria-hidden="true"><i></i><i></i><i></i></span>
                    <span class="ctl-tm-win-title" title="${escapeHtml(snap.chatName || winTitle)}">${escapeHtml(winTitle)}</span>
                    <span class="ctl-tm-win-clock">${escapeHtml(clock.dateTimeLabel)} · ${escapeHtml(t`Floor ${this.targetFloor}`)}/${total}</span>
                    ${badgeHtml}
                </div>
                <div class="ctl-tm-win-right">
                    <div class="ctl-mode-toggle">
                        <button type="button" class="ctl-mode-btn ${this.previewMode === 'clean' ? 'is-active' : ''}" data-tm-act="preview-mode" data-mode="clean">${escapeHtml(t`Clean text`)}</button>
                        <button type="button" class="ctl-mode-btn ${this.previewMode === 'raw' ? 'is-active' : ''}" data-tm-act="preview-mode" data-mode="raw">${escapeHtml(t`Raw text`)}</button>
                    </div>
                    <input type="number" class="ctl-tm-jump-input" data-tm-floor-jump min="1" max="${total}" value="${this.targetFloor}" title="${escapeHtml(t`Enter floor number & press Enter`)}">
                </div>
            </div>
            ${versionsBar}
            <div class="ctl-tm-messages" data-tm-messages>
                <div class="ctl-tm-messages-inner" data-tm-messages-inner></div>
            </div>
            <div class="ctl-tm-win-status">
                <div class="ctl-tm-win-meta">${matchHint}${metaInfo}${sidecarInfo}</div>
                <button type="button" class="ctl-tm-pin-link" data-tm-act="checkpoint">★ ${escapeHtml(t`Bookmark this floor`)}</button>
            </div>
        `;

        this.renderMessageListOnly();
        if (scrollToBottom) {
            const msgScroll = win.querySelector('[data-tm-messages]');
            if (msgScroll) {
                this._suppressScrollUntil = Date.now() + SCROLL_SILENCE_MS;
                msgScroll.scrollTop = msgScroll.scrollHeight;
                this._lastScrollTop = msgScroll.scrollTop;
            }
        }
    }

    buildTopPagerHtml(page) {
        if (!page?.hasMoreBefore) return '';
        return `<button type="button" class="menu_button ctl-tm-load-older" data-tm-act="load-older">↑ ${escapeHtml(t`Load earlier ${PAGE_STEP_LIMIT} (${page.remainingBefore} left)`)}</button>`;
    }

    buildBottomPagerHtml(page) {
        if (!page?.hasMoreAfter) return '';
        return `<div class="ctl-tm-newer-bar" data-tm-newer-bar>
            <button type="button" class="menu_button" data-tm-act="load-newer">↓ ${escapeHtml(t`Load newer ${PAGE_STEP_LIMIT} (${page.remainingAfter} left)`)}</button>
            <button type="button" class="menu_button ctl-btn-accent" data-tm-act="jump-snapshot-end">⤓ ${escapeHtml(t`Back to snapshot end #${this.targetFloor}`)}</button>
        </div>`;
    }

    syncPagingBars(inner, page) {
        const existingTop = inner.querySelector('[data-tm-act="load-older"]');
        const topHtml = this.buildTopPagerHtml(page);
        if (topHtml) {
            if (existingTop) existingTop.outerHTML = topHtml;
            else inner.prepend(createFragmentFromHtml(topHtml));
        } else {
            existingTop?.remove();
        }

        const existingBottom = inner.querySelector('[data-tm-newer-bar]');
        const bottomHtml = this.buildBottomPagerHtml(page);
        if (bottomHtml) {
            if (existingBottom) existingBottom.outerHTML = bottomHtml;
            else inner.append(createFragmentFromHtml(bottomHtml));
        } else {
            existingBottom?.remove();
        }
    }

    buildSingleBubbleHtml(m) {
        const fl = Number(m.floor);
        const isTarget = fl === Number(this.targetFloor);
        const roleClass = m.isSystem ? 'is-system' : (m.isUser ? 'is-user' : 'is-assistant');
        const speaker = String(m.name || (m.isSystem ? t`Note` : (m.isUser ? t`You` : t`Character`)));
        const timeText = m.sendDate ? formatTimestamp(m.sendDate) : '';

        let rawText = String(m.mes || '');
        let cleanText = String(m.cleanText || cleanStoryText(rawText));
        if (this.previewMode === 'clean') {
            cleanText = cleanStoryText(rawText || cleanText);
        }

        let activeSwipe = Number(m.swipeId || 0);
        if (isTarget && this.selectedSwipeId !== null && Array.isArray(m.swipes)) {
            const matched = m.swipes.find(sw => Number(sw.swipeId) === Number(this.selectedSwipeId));
            if (matched) {
                activeSwipe = Number(matched.swipeId);
                rawText = String(matched.text ?? rawText);
                cleanText = String(matched.cleanText || cleanStoryText(rawText));
            }
        }

        const swipeNav = isTarget && Array.isArray(m.swipes) && m.swipes.length > 1
            ? `<span class="ctl-tm-swipe-nav">
                <button type="button" class="ctl-tm-mini-btn" data-tm-act="swipe-prev">◀</button>
                <span>${activeSwipe + 1}/${m.swipes.length}</span>
                <button type="button" class="ctl-tm-mini-btn" data-tm-act="swipe-next">▶</button>
            </span>`
            : '';

        const rewindChip = !isTarget
            ? `<button type="button" class="ctl-tm-rewind-btn" data-tm-act="goto-floor" data-floor="${fl}">${escapeHtml(t`Rewind here`)}</button>`
            : `<span class="ctl-tm-target-tag">${escapeHtml(t`Snapshot end`)}</span>`;

        const fullDisplay = this.previewMode === 'raw'
            ? (rawText || t`(Empty message)`)
            : (cleanText || t`(Empty message)`);
        const isTruncated = fullDisplay.length > MAX_BUBBLE_CHARS && !this.expandedLongFloors.has(fl);
        const shownDisplay = isTruncated ? `${fullDisplay.slice(0, MAX_BUBBLE_CHARS)}…` : fullDisplay;
        const expandBtn = isTruncated
            ? `<button type="button" class="menu_button ctl-tm-expand-msg" data-tm-act="expand-msg" data-floor="${fl}">${escapeHtml(t`Expand full content (${formatLargeTextHint(fullDisplay)})`)}</button>`
            : '';

        const bodyHtml = this.previewMode === 'raw'
            ? `<pre class="ctl-raw-pre">${escapeHtml(shownDisplay)}</pre>${expandBtn}`
            : `<div class="ctl-tm-bubble-text">${escapeHtml(shownDisplay)}</div>${expandBtn}`;

        return `<article class="ctl-tm-bubble ${roleClass} ${isTarget ? 'is-target' : ''}" data-floor="${fl}">
            <header class="ctl-tm-bubble-head">
                <span class="ctl-tm-speaker">${escapeHtml(speaker)}</span>
                <span class="ctl-tm-floor">#${fl}</span>
                ${timeText ? `<span class="ctl-tm-senddate">${escapeHtml(timeText)}</span>` : ''}
                ${swipeNav}
                ${rewindChip}
            </header>
            ${bodyHtml}
        </article>`;
    }

    renderMessageListOnly() {
        const inner = this.hostEl?.querySelector('[data-tm-messages-inner]');
        if (!inner || !this.windowData) return;

        const page = this.windowData.page || {};
        const messages = Array.isArray(this.windowData.messages) ? this.windowData.messages : [];
        const bubblesHtml = messages.length === 0
            ? `<div class="ctl-empty">${escapeHtml(t`No dialogue yet in this save.`)}</div>`
            : messages.map(m => this.buildSingleBubbleHtml(m)).join('');

        inner.innerHTML = `${this.buildTopPagerHtml(page)}${bubblesHtml}${this.buildBottomPagerHtml(page)}`;
    }
}
