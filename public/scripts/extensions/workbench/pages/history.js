// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 备份与改动记录页（奶人版 & 高级版共用）：
//   1. 上半区：设置快照备份（手动备份、自动留档、跨刷新永久保留、一键无损还原、安全导出/导入 .json）
//   2. 下半区：本次会话改动明细（筛选条 + 单条独立撤回）

import { i18n, i18nFormat } from '../i18n.js';
import { h, put, clear, relativeTime } from '../../../lens-shared/util.js';
import {
    button,
    helpButton,
    iconButton,
    pillTag,
} from '../ui/components.js';

const NAME_KEYS = {
    memory: 'Memory graph config',
    memory_graph: 'Memory graph content',
    orch: 'Orchestration',
    preset: 'Preset',
    card: 'Character card',
    world: 'World book',
    sd: 'Image Generation',
};

const TONE_FALLBACK = {
    memory_graph: 'memory',
};

export function nameMap() {
    return Object.fromEntries(Object.entries(NAME_KEYS).map(([k, v]) => [k, i18n(v)]));
}

export function formatChangeName(ws) {
    const key = NAME_KEYS[ws];
    return key ? i18n(key) : '';
}

function triggerJsonDownload(filename, text) {
    if (typeof document === 'undefined' || typeof Blob === 'undefined') return;
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL?.(url), 1000);
}

export function createHistoryPage(app) {
    const el = h('div', { class: 'wb-page wb-hist-page' });
    let filter = '';
    let noteDraft = '';
    let confirmDeleteId = '';
    let confirmDeleteTimer = 0;
    let restoringId = '';
    let undoingId = '';
    let resettingRecommended = false;
    let subPainted = false;
    const expandedHistoryIds = new Set();

    function safePaint() {
        if (el.isConnected) paint();
    }

    function clearDeleteConfirm() {
        if (confirmDeleteTimer) {
            clearTimeout(confirmDeleteTimer);
            confirmDeleteTimer = 0;
        }
        confirmDeleteId = '';
    }

    function buildFilterEntries(allRecords) {
        const allTargets = app.iterateTargets?.({ enabledOnly: false }) || [];
        const enabledTargets = app.iterateTargets?.({ enabledOnly: true }) || [];
        const labelById = new Map();
        for (const t of allTargets) {
            if (t?.id) labelById.set(t.id, typeof t.label === 'function' ? t.label() : (t.label || t.id));
        }
        const orderedIds = [];
        const seen = new Set();
        const addId = (id) => {
            const key = String(id || '').trim();
            if (!key || seen.has(key)) return;
            seen.add(key);
            orderedIds.push(key);
        };
        // 动态生成筛选条：当前已启用目标 ∪ 已有历史记录的目标
        for (const t of enabledTargets) addId(t?.id);
        for (const rec of allRecords) addId(rec?.ws);
        if (!orderedIds.length) {
            for (const key of Object.keys(NAME_KEYS)) addId(key);
        }
        return orderedIds.map(id => [id, labelById.get(id) || formatChangeName(id) || id]);
    }

    function resolveChangeLabel(ws) {
        const hit = (app.iterateTargets?.({ enabledOnly: false }) || []).find(t => t?.id === ws);
        if (hit?.label) return typeof hit.label === 'function' ? hit.label() : String(hit.label);
        return formatChangeName(ws) || String(ws || '');
    }

    function handleCreateManual() {
        if (!app.backups) return;
        const nextNote = noteDraft.trim();
        noteDraft = '';
        subPainted = false;
        try {
            const created = app.backups.createManual({ note: nextNote });
            app.toast?.(i18nFormat('Saved backup "${0}"', created.title));
            if (!subPainted) safePaint();
        } catch (err) {
            noteDraft = nextNote;
            app.toast?.(String(err?.message || err), { error: true });
            if (!subPainted) safePaint();
        }
    }

    function renderBackupsSection() {
        if (!app.backups) return null;
        const entries = app.backups.list();

        const noteInput = h('input', {
            type: 'text',
            class: 'lw-input wb-bk-input',
            value: noteDraft,
            maxlength: 120,
            placeholder: i18n('Optional note, e.g. Before tweaking memory'),
            'aria-label': i18n('Backup note'),
            onInput: (e) => { noteDraft = e.target.value; },
            onKeydown: (e) => {
                if (e.key === 'Enter' && !e.isComposing) {
                    e.preventDefault();
                    handleCreateManual();
                }
            },
        });

        const fileInput = h('input', {
            type: 'file',
            accept: '.json,application/json',
            hidden: true,
            onChange: async (e) => {
                const file = e.target?.files?.[0];
                e.target.value = '';
                if (!file) return;
                try {
                    const rawText = await file.text();
                    subPainted = false;
                    const imported = await app.backups.importJson(rawText);
                    app.toast?.(i18nFormat('Imported backup "${0}"', imported.title));
                    if (!subPainted) safePaint();
                } catch (err) {
                    app.toast?.(String(err?.message || err), { error: true });
                }
            },
        });

        const createBtn = button(
            i18n('Backup current setup'),
            () => handleCreateManual(),
            { iconName: 'plus', primary: true, small: true, className: 'wb-bk-create-btn' },
        );
        createBtn.dataset.bkAction = 'create-manual';

        const importBtn = button(
            i18n('Import .json'),
            () => fileInput.click(),
            { iconName: 'upload', small: true, ghost: true, className: 'wb-bk-import-btn' },
        );
        importBtn.dataset.bkAction = 'import-json';

        const recommendedBtn = typeof app.restoreRecommended === 'function'
            ? button(
                i18n('Back to recommended setup'),
                async () => {
                    if (resettingRecommended) return;
                    resettingRecommended = true;
                    subPainted = false;
                    safePaint();
                    try {
                        const res = await app.restoreRecommended();
                        if (res === null) {
                            app.toast?.(i18n('Another change is in progress — please wait a moment'), { warn: true });
                            return;
                        }
                        app.toast?.(i18n('Recommended setup restored — the previous setup was backed up and can be undone below'));
                        app.reload?.();
                    } catch (err) {
                        app.toast?.(String(err?.message || err), { error: true });
                    } finally {
                        resettingRecommended = false;
                        safePaint();
                    }
                },
                { iconName: 'undo', small: true, ghost: true, disabled: resettingRecommended || Boolean(restoringId), className: 'wb-bk-recommended-btn' },
            )
            : null;
        if (recommendedBtn) recommendedBtn.dataset.bkAction = 'restore-recommended';

        const head = h('div', { class: 'wb-bk-head' },
            h('div', { class: 'wb-title-with-help' },
                h('h2', { class: 'wb-h2', text: i18n('Setup backups') }),
                entries.length ? pillTag(String(entries.length), 'ok') : null,
                helpButton(i18n('Setup backups'), () => [
                    { label: i18n('Manual & auto snapshots:'), text: i18n('Back up anytime manually, or let Workbench automatically save a snapshot before switching presets or applying Q&A fixes.') },
                    { label: i18n('Survives reloads:'), text: i18n('Stored persistently per account across page reloads. Restoring an older backup automatically saves an unsaved current state first.') },
                    { label: i18n('Zero secrets stored:'), text: i18n('API keys and credentials are physically stripped and never written into backup files.') },
                    { label: i18n('Back to recommended setup:'), text: i18n('Switches to "Long Story Memory" and turns the other features back to their clean defaults. Your current setup is backed up first, and the switch can be undone in Change history.') },
                ])),
            h('div', { class: 'wb-bk-toolbar' }, noteInput, createBtn, importBtn, recommendedBtn, fileInput));

        const listNode = entries.length === 0
            ? h('div', { class: 'wb-bk-empty' },
                h('span', { text: i18n('No backups yet. Click "Backup current setup" or switch any preset to save a restore point automatically.') }))
            : h('div', { class: 'wb-bk-list' }, entries.map((item) => {
                const isConfirming = confirmDeleteId === item.id;
                const isRestoring = restoringId === item.id;

                const restoreBtn = button(
                    item.isCurrent ? i18n('Re-apply') : i18n('Restore'),
                    async () => {
                        if (restoringId) return;
                        clearDeleteConfirm();
                        restoringId = item.id;
                        paint();
                        try {
                            const runExclusive = typeof app.runExclusiveWrite === 'function'
                                ? app.runExclusiveWrite
                                : async (fn) => ({ busy: false, value: await fn() });
                            const run = await runExclusive(() => app.backups.restore(item.id));
                            if (run.busy) {
                                app.toast?.(i18n('Another change is in progress — please wait a moment'), { warn: true });
                                return;
                            }
                            app.toast?.(i18nFormat('Restored backup "${0}"', item.title));
                            app.reload?.();
                        } catch (err) {
                            app.toast?.(String(err?.message || err), { error: true });
                        } finally {
                            restoringId = '';
                            safePaint();
                        }
                    },
                    {
                        iconName: 'undo',
                        small: true,
                        primary: !item.isCurrent,
                        disabled: Boolean(restoringId),
                        className: 'wb-bk-restore-btn',
                    },
                );
                restoreBtn.dataset.bkRestore = item.id;

                const exportBtn = iconButton(
                    'download',
                    i18n('Export .json'),
                    async () => {
                        try {
                            const { filename, json } = typeof app.backups.exportJsonAsync === 'function'
                                ? await app.backups.exportJsonAsync(item.id)
                                : app.backups.exportJson(item.id);
                            triggerJsonDownload(filename, json);
                            app.toast?.(i18nFormat('Exported backup "${0}"', item.title));
                        } catch (err) {
                            app.toast?.(String(err?.message || err), { error: true });
                        }
                    },
                    { size: 14, className: 'wb-bk-export-btn', disabled: isRestoring },
                );
                exportBtn.dataset.bkExport = item.id;

                const delBtn = isConfirming
                    ? button(
                        i18n('Confirm delete'),
                        () => {
                            clearDeleteConfirm();
                            subPainted = false;
                            app.backups.remove(item.id);
                            app.toast?.(i18n('Backup deleted'));
                            if (!subPainted) safePaint();
                        },
                        { small: true, danger: true, className: 'wb-bk-del-confirm' },
                    )
                    : iconButton(
                        'trash',
                        i18n('Delete'),
                        () => {
                            clearDeleteConfirm();
                            confirmDeleteId = item.id;
                            paint();
                            confirmDeleteTimer = setTimeout(() => {
                                if (confirmDeleteId === item.id) {
                                    confirmDeleteId = '';
                                    if (el.isConnected) paint();
                                }
                            }, 3000);
                        },
                        { size: 14, className: 'wb-bk-del-btn', disabled: isRestoring },
                    );
                delBtn.dataset.bkDelete = item.id;

                return h('div', {
                    class: `wb-bk-item ${item.isCurrent ? 'is-current' : ''}`.trim(),
                    dataset: { backupId: item.id, backupKind: item.kind },
                },
                h('div', { class: 'wb-bk-main' },
                    h('div', { class: 'wb-bk-title-row' },
                        h('span', { class: 'wb-bk-title', text: item.title }),
                        pillTag(item.kind === 'auto' ? i18n('Auto') : i18n('Manual'), item.kind === 'auto' ? '' : 'ok'),
                        item.isCurrent ? pillTag(i18n('Matches current'), 'ok') : null,
                        h('span', { class: 'wb-bk-time', text: relativeTime(item.at) })),
                    item.note ? h('div', { class: 'wb-bk-note', text: item.note }) : null,
                    item.tags?.length
                        ? h('div', { class: 'wb-bk-tags' }, item.tags.map(tag => h('span', { class: 'wb-sh-tag', text: tag })))
                        : null),
                h('div', { class: 'wb-bk-acts' }, restoreBtn, exportBtn, delBtn));
            }));

        return h('section', { class: 'wb-bk-sec', dataset: { historySection: 'backups' } }, head, listNode);
    }

    function paint() {
        clear(el);
        const allRecords = app.history.list();
        const filterEntries = buildFilterEntries(allRecords);
        if (filter && !filterEntries.some(([k]) => k === filter)) {
            filter = '';
        }
        const list = allRecords.filter(e => !filter || e.ws === filter);
        const storageErr = app.history.getStorageError?.();

        put(
            el,
            renderBackupsSection(),
            h('section', { class: 'wb-hist-sec', dataset: { historySection: 'changes' } },
                h('div', { class: 'wb-title-with-help' },
                    h('h2', { class: 'wb-h2', text: i18n('Change history') }),
                    helpButton(i18n('Change history'), () => [
                        i18n('Everything applied from the workbench in this session (AI edits, Q&A fixes, or rule suggestions).'),
                        i18n('Each entry can be undone independently until the page is reloaded.'),
                    ])),
                storageErr ? h('p', { class: 'wb-msg-error', text: storageErr.message }) : null,
                h('div', { class: 'wb-filters' },
                    [['', i18n('All')], ...filterEntries].map(([k, n]) => h('button', {
                        type: 'button',
                        class: 'wb-chip',
                        'aria-pressed': String(filter === k),
                        onClick: () => { filter = k; paint(); },
                    }, n))),
                !list.length
                    ? h('p', {
                        class: 'wb-note',
                        text: filter
                            ? i18n('No changes for this workbench yet.')
                            : i18n('No changes yet. Changes applied in AI iteration or through a suggestion button are recorded here.'),
                    })
                    : (() => {
                        const toneOf = (ws) => (app.iterateTargets?.({ enabledOnly: false }) || []).find(t => t.id === ws)?.tone || TONE_FALLBACK[ws] || ws;
                        return h('div', { class: 'wb-hist' }, list.map(e => h('div', {
                            class: `wb-hist-item ${e.undone ? 'is-undone' : ''}`,
                            style: { '--tone': `var(--wb-t-${toneOf(e.ws)})` },
                        },
                        h('span', { class: 'wb-hist-dot', 'aria-hidden': 'true' }),
                        h('div', { class: 'wb-hist-card' },
                            h('div', { class: 'wb-hist-top' },
                                h('div', { class: 'wb-hist-title', text: e.title }),
                                e.undone
                                    ? h('span', { class: 'wb-note', text: i18n('Undone') })
                                    : (app.history.canUndo(e.id) || undoingId === e.id
                                        ? button(i18n('Undo'), () => undo(e), {
                                            iconName: 'undo',
                                            className: 'is-ghost is-sm',
                                            disabled: Boolean(undoingId),
                                        })
                                        : null)),
                            h('div', {
                                class: 'wb-note',
                                text: [resolveChangeLabel(e.ws), e.scope, relativeTime(e.at), i18nFormat('From ${0}', e.from)].filter(Boolean).join(' · '),
                            }),
                            e.lines?.length
                                ? (() => {
                                    const expanded = expandedHistoryIds.has(e.id);
                                    const visibleLines = expanded ? e.lines : e.lines.slice(0, 8);
                                    return h('ul', { class: 'wb-hist-lines' },
                                        ...visibleLines.map(l => h('li', { text: l })),
                                        e.lines.length > 8
                                            ? h('li', { class: 'wb-hist-more' },
                                                h('button', {
                                                    type: 'button',
                                                    class: 'wb-link-btn wb-hist-toggle-lines',
                                                    dataset: { histToggleLines: e.id },
                                                    'aria-expanded': String(expanded),
                                                    onClick: () => {
                                                        if (expanded) expandedHistoryIds.delete(e.id);
                                                        else expandedHistoryIds.add(e.id);
                                                        paint();
                                                    },
                                                    text: expanded
                                                        ? i18n('Show less')
                                                        : i18nFormat('…${0} more', e.lines.length - 8),
                                                }))
                                            : null);
                                })()
                                : null))));
                    })()),
        );
    }

    async function undo(e) {
        if (undoingId) return;
        undoingId = e.id;
        subPainted = false;
        try {
            const runExclusive = typeof app.runExclusiveWrite === 'function'
                ? app.runExclusiveWrite
                : async (fn) => ({ busy: false, value: await fn() });
            const run = await runExclusive(() => app.history.undo(e.id));
            if (run.busy) {
                app.toast?.(i18n('Another change is in progress — please wait a moment'), { warn: true });
                return;
            }
            const res = run.value;
            if (res === null) return;
            app.toast(res?.skipped > 0
                ? i18nFormat('Undone · ${0} item(s) changed again later were kept', res.skipped)
                : i18n('Undone'));
            app.reload();
        } catch (err) {
            app.toast(i18nFormat('Could not undo: ${0}', err?.message || err), { error: true });
        } finally {
            undoingId = '';
            safePaint();
        }
    }

    const unsubHistory = app.history.subscribe(() => {
        subPainted = true;
        safePaint();
    }) || (() => {});
    const unsubBackups = app.backups?.subscribe?.(() => {
        subPainted = true;
        safePaint();
    }) || (() => {});

    return {
        el,
        show: paint,
        onRegistryUpdate: () => { if (el.isConnected) paint(); },
        onUiModeChange: () => { if (el.isConnected) paint(); },
        onEscape: () => {
            if (confirmDeleteId) {
                clearDeleteConfirm();
                paint();
                return true;
            }
            return false;
        },
        destroy() {
            clearDeleteConfirm();
            unsubHistory();
            unsubBackups();
        },
    };
}
