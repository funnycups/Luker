// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Change history page (shared by Simple and Advanced modes):
//   - Lists undoable Workbench changes (Quick Setup bundles, feature tier edits,
//     Q&A fixes, and AI iteration edits) with category filters and inline Undo.
//   - In Simple mode, offers a standalone "Restore recommended setup" button with
//     confirmation dialog that applies the recommended setup as an undoable entry.

import { BACKUP_STATE_NAMESPACE } from '../model/config-backups.js';
import { i18n, i18nFormat, translate } from '../i18n.js';
import { h, put, clear, relativeTime } from '../../../lens-shared/util.js';
import {
    button,
    confirmDialog,
    helpButton,
    pillTag,
} from '../ui/components.js';

const NAME_KEYS = {
    simple: 'Quick Setup',
    ask: 'AI Assistant',
    cli: 'CLI',
    mcp: 'MCP',
    'preset-pack': 'Preset Packs',
    memory: 'Memory graph config',
    memory_graph: 'Memory graph content',
    orch: 'Orchestration',
    preset: 'Preset',
    card: 'Character card',
    world: 'World book',
    sd: 'Image Generation',
    'search-tools': 'Web Search',
};

const TONE_FALLBACK = {
    simple: 'other',
    ask: 'other',
    cli: 'other',
    mcp: 'other',
    'preset-pack': 'other',
    memory_graph: 'memory',
    'search-tools': 'other',
};

export function nameMap() {
    return Object.fromEntries(Object.entries(NAME_KEYS).map(([k, v]) => [
        k,
        k === 'ask' ? translate('AI Assistant', 'wb_ai_assistant') : i18n(v),
    ]));
}

export function formatChangeName(ws) {
    if (ws === 'ask') return translate('AI Assistant', 'wb_ai_assistant');
    const key = NAME_KEYS[ws];
    return key ? i18n(key) : '';
}

const TRIGGER_LABELS = {
    manual: 'Manual',
    'auto-bundle': 'Auto · Scenario',
    'auto-pack': 'Auto · Pack',
    'auto-ask': 'Auto · Q&A',
    'auto-pre-restore': 'Auto · Before restore',
    imported: 'Imported',
};

function triggerJsonDownload(filename, jsonText) {
    if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
        return false;
    }
    const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
}

export function createHistoryPage(app) {
    const el = h('div', { class: 'wb-page wb-hist-page' });
    let filter = '';
    let undoingId = '';
    let resettingRecommended = false;
    const expandedHistoryIds = new Set();

    // Config snapshot backups state
    let backupList = [];
    let backupsLoading = false;
    let backupsError = '';
    let backupNoteDraft = '';
    let backupBusy = '';
    let armedBackupDeleteId = '';
    let backupRefreshSeq = 0;

    function safePaint() {
        if (el.isConnected) paint();
    }

    async function refreshBackups() {
        if (!app.backups || typeof app.backups.list !== 'function') return;
        const seq = ++backupRefreshSeq;
        backupsLoading = true;
        backupsError = '';
        safePaint();
        try {
            const items = await app.backups.list();
            if (seq !== backupRefreshSeq) return;
            backupList = items;
        } catch (err) {
            if (seq !== backupRefreshSeq) return;
            backupsError = String(err?.message || err);
        } finally {
            if (seq === backupRefreshSeq) {
                backupsLoading = false;
                safePaint();
            }
        }
    }

    async function handleCreateManualBackup() {
        if (!app.backups || backupBusy) return;
        const liveInput = el.querySelector('[data-wb-backup-note]');
        if (liveInput) backupNoteDraft = String(liveInput.value || '');
        backupBusy = 'create';
        backupsError = '';
        safePaint();
        try {
            const snap = await app.backups.createManual(backupNoteDraft);
            backupNoteDraft = '';
            app.toast?.(i18nFormat('Saved config snapshot "${0}"', snap.note || snap.summary || snap.id));
            await refreshBackups();
        } catch (err) {
            backupsError = String(err?.message || err);
            app.toast?.(i18nFormat('Could not save snapshot: ${0}', err?.message || err), { error: true });
        } finally {
            backupBusy = '';
            safePaint();
        }
    }

    async function handleImportBackupFile(file) {
        if (!file || !app.backups || backupBusy) return;
        backupBusy = 'import';
        backupsError = '';
        safePaint();
        try {
            const text = await file.text();
            const res = await app.backups.importJson(text);
            app.toast?.(i18nFormat('Imported backup snapshot "${0}"', res.snapshot.note || res.snapshot.summary || res.snapshot.id));
            if (res.warnings?.length) {
                for (const w of res.warnings) app.toast?.(w, { warn: true });
            }
            await refreshBackups();
        } catch (err) {
            backupsError = String(err?.message || err);
            app.toast?.(i18nFormat('Could not import backup: ${0}', err?.message || err), { error: true });
        } finally {
            backupBusy = '';
            safePaint();
        }
    }

    async function handleRestoreBackup(snap) {
        if (!snap || !app.backups || backupBusy || undoingId || resettingRecommended || app.isWriteBusy?.()) return;
        backupBusy = `restore:${snap.id}`;
        backupsError = '';
        safePaint();
        try {
            const host = app.layer || el.closest?.('.wbench') || document.body;
            const confirmed = await confirmDialog(host, {
                title: i18n('Restore config snapshot'),
                message: i18n('Restore settings from this snapshot in place? A safety snapshot of your current configuration will be created first, and your local API keys, endpoints, and connection profiles are preserved.'),
                okLabel: i18n('Restore'),
                cancelLabel: i18n('Cancel'),
            });
            if (!confirmed) return;

            const runExclusive = typeof app.runExclusiveWrite === 'function'
                ? app.runExclusiveWrite.bind(app)
                : async (fn) => ({ busy: false, value: await fn() });
            const run = await runExclusive(() => app.backups.restore(snap.id));
            if (run?.busy) {
                app.toast?.(i18n('Another change is in progress — please wait a moment'), { warn: true });
                return;
            }
            app.toast?.(i18n('Configuration snapshot restored'));
            app.reload?.();
            await refreshBackups();
        } catch (err) {
            backupsError = String(err?.message || err);
            app.toast?.(i18nFormat('Could not restore snapshot: ${0}', err?.message || err), { error: true });
        } finally {
            backupBusy = '';
            safePaint();
        }
    }

    async function handleExportBackup(snap) {
        if (!snap || !app.backups || backupBusy) return;
        backupBusy = `export:${snap.id}`;
        safePaint();
        try {
            const json = await app.backups.exportJson(snap.id);
            const ts = String(snap.createdAt || '').replace(/[:.]/g, '-').slice(0, 19) || snap.id;
            triggerJsonDownload(`luker-backup-${ts}.json`, json);
            app.toast?.(i18n('Backup snapshot exported'));
        } catch (err) {
            app.toast?.(i18nFormat('Could not export backup: ${0}', err?.message || err), { error: true });
        } finally {
            backupBusy = '';
            safePaint();
        }
    }

    async function handleDeleteBackup(id) {
        if (!id || !app.backups || backupBusy) return;
        if (armedBackupDeleteId !== id) {
            armedBackupDeleteId = id;
            safePaint();
            return;
        }
        armedBackupDeleteId = '';
        backupBusy = `delete:${id}`;
        backupsError = '';
        safePaint();
        try {
            await app.backups.remove(id);
            app.toast?.(i18n('Snapshot deleted'));
            await refreshBackups();
        } catch (err) {
            backupsError = String(err?.message || err);
            app.toast?.(i18nFormat('Could not delete snapshot: ${0}', err?.message || err), { error: true });
        } finally {
            backupBusy = '';
            safePaint();
        }
    }

    function renderBackupsSection(writeBusy = false) {
        if (!app.backups) return null;
        const backupLocked = Boolean(backupBusy || undoingId || resettingRecommended || writeBusy);

        const fileInput = h('input', {
            type: 'file',
            accept: '.json,application/json',
            class: 'wb-pp-file-input',
            dataset: { wbBackupImportFile: 'true' },
            onChange: (ev) => {
                const file = ev.target?.files?.[0];
                if (file) void handleImportBackupFile(file);
            },
        });
        const importBtn = button(i18n('Import backup'), () => fileInput.click(), {
            ghost: true,
            small: true,
            iconName: 'upload',
            disabled: backupLocked,
        });
        importBtn.dataset.wbBackupImport = 'true';

        const noteInput = h('input', {
            type: 'text',
            class: 'wb-bk-note-input',
            value: backupNoteDraft,
            placeholder: i18n('Optional note for this snapshot…'),
            dataset: { wbBackupNote: 'true' },
            onInput: (ev) => { backupNoteDraft = ev.target.value; },
            onKeydown: (ev) => {
                if (ev.key === 'Enter') {
                    ev.preventDefault();
                    void handleCreateManualBackup();
                }
            },
        });
        const saveBtn = button(i18n('Save snapshot'), () => handleCreateManualBackup(), {
            primary: true,
            small: true,
            disabled: backupLocked,
        });
        saveBtn.dataset.wbBackupCreate = 'true';

        return h('section', { class: 'wb-bk-section', dataset: { wbBackupsSection: 'true' } },
            h('div', { class: 'wb-bk-head' },
                h('div', { class: 'wb-title-with-help' },
                    h('h2', { class: 'wb-h2', text: i18n('Config snapshot backups') }),
                    helpButton(i18n('Config snapshot backups'), () => [
                        i18n('Point-in-time sanitized snapshots saved on your server, independent of settings.json.'),
                        i18n('Restoring updates extensions in place while keeping your local API keys, endpoints, and connection profiles intact.'),
                    ])),
                h('div', { class: 'wb-bk-toolbar' }, fileInput, importBtn)),
            h('div', { class: 'wb-bk-form' }, noteInput, saveBtn),
            backupsError
                ? h('div', { class: 'wb-pp-alert is-error', dataset: { wbBackupsError: 'true' }, text: backupsError })
                : null,
            backupsLoading && backupList.length === 0
                ? h('p', { class: 'wb-note', text: i18n('Loading config snapshots…') })
                : (backupList.length === 0
                    ? h('p', { class: 'wb-note', text: i18n('No snapshots yet. Save a manual checkpoint or one will be created automatically before major changes.') })
                    : h('div', { class: 'wb-bk-list' },
                        ...backupList.map((snap) => {
                            const isArmed = armedBackupDeleteId === snap.id;
                            const triggerText = i18n(TRIGGER_LABELS[snap.trigger] || 'Manual');
                            const restoreBtn = button(i18n('Restore'), () => handleRestoreBackup(snap), {
                                primary: true,
                                small: true,
                                disabled: backupLocked,
                            });
                            restoreBtn.dataset.wbBackupRestore = snap.id;

                            const exportBtn = button(i18n('Export'), () => handleExportBackup(snap), {
                                ghost: true,
                                small: true,
                                disabled: backupLocked,
                            });
                            exportBtn.dataset.wbBackupExport = snap.id;

                            const delBtn = button(
                                isArmed ? i18n('Confirm delete') : i18n('Delete'),
                                () => handleDeleteBackup(snap.id),
                                {
                                    small: true,
                                    ghost: !isArmed,
                                    danger: isArmed,
                                    disabled: backupLocked,
                                    className: isArmed ? 'is-danger' : '',
                                },
                            );
                            delBtn.dataset.wbBackupDelete = snap.id;

                            return h('article', { class: 'wb-bk-card', dataset: { wbBackupCard: snap.id } },
                                h('div', { class: 'wb-bk-card-head' },
                                    h('div', { class: 'wb-bk-card-title-wrap' },
                                        pillTag(triggerText, snap.trigger === 'manual' ? 'ok' : ''),
                                        snap.note ? h('strong', { class: 'wb-bk-card-note', text: snap.note }) : null),
                                    h('span', {
                                        class: 'wb-note',
                                        title: snap.createdAt || '',
                                        text: snap.createdAt ? relativeTime(Date.parse(snap.createdAt)) : '',
                                    })),
                                h('div', { class: 'wb-note', text: snap.summary || i18n('Workbench configuration') }),
                                h('div', { class: 'wb-bk-card-acts' }, restoreBtn, exportBtn, delBtn));
                        }))));
    }

    function buildFilterEntries(allRecords) {
        const workspaces = app.workspaces?.() || [];
        const labelById = new Map();
        for (const ws of workspaces) {
            if (ws?.id) labelById.set(ws.id, ws.title || ws.id);
        }
        const orderedIds = [];
        const seen = new Set();
        const addId = (id) => {
            const key = String(id || '').trim();
            if (!key || seen.has(key)) return;
            seen.add(key);
            orderedIds.push(key);
        };
        for (const ws of workspaces) addId(ws?.id);
        for (const rec of allRecords) addId(rec?.ws);
        if (!orderedIds.length) {
            for (const key of Object.keys(NAME_KEYS)) addId(key);
        }
        return orderedIds.map(id => [id, labelById.get(id) || formatChangeName(id) || id]);
    }

    function resolveChangeLabel(ws) {
        const hit = (app.workspaces?.() || []).find(w => w?.id === ws);
        if (hit?.title) return String(hit.title);
        return formatChangeName(ws) || String(ws || '');
    }

    async function handleRestoreRecommended() {
        if (resettingRecommended || undoingId || backupBusy || app.isWriteBusy?.() || typeof app.restoreRecommended !== 'function') return;
        resettingRecommended = true;
        safePaint();
        try {
            const host = app.layer || el.closest?.('.wbench') || document.body;
            const confirmed = await confirmDialog(host, {
                title: i18n('Restore recommended setup'),
                message: i18n('Switch to "Long story memory" (balanced Memory Graph) and turn other helpers back to Off? Your previous configuration is saved in Change history and can be undone.'),
                okLabel: i18n('Confirm'),
                cancelLabel: i18n('Cancel'),
            });
            if (!confirmed) return;

            const res = await app.restoreRecommended();
            if (res === null) {
                app.toast?.(i18n('Another change is in progress — please wait a moment'), { warn: true });
                return;
            }
            app.toast?.(
                i18n('Recommended setup restored — you can undo this change in Change history'),
                res?.historyId
                    ? {
                        action: translate('Undo', 'wb_undo'),
                        onAction: () => { void undoById(res.historyId); },
                    }
                    : undefined,
            );
            app.reload?.();
        } catch (err) {
            app.toast?.(String(err?.message || err), { error: true });
        } finally {
            resettingRecommended = false;
            safePaint();
        }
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
        const turnsErr = app.history.getTurnsError?.();
        const loadingTurns = Boolean(app.history.isLoadingTurns?.());
        const isSimple = (app.uiMode?.() || 'advanced') === 'simple';

        const writeBusy = Boolean(app.isWriteBusy?.());
        const actionLocked = Boolean(undoingId || resettingRecommended || backupBusy || writeBusy);

        const refreshHistoryBtn = typeof app.history.refresh === 'function'
            ? button(
                i18n('Refresh'),
                () => { void app.history.refresh(); },
                {
                    small: true,
                    ghost: true,
                    disabled: loadingTurns,
                },
            )
            : null;
        if (refreshHistoryBtn) refreshHistoryBtn.dataset.action = 'refresh-history';

        const recommendedBtn = isSimple && typeof app.restoreRecommended === 'function'
            ? button(
                i18n('Restore recommended setup'),
                () => handleRestoreRecommended(),
                {
                    iconName: 'undo',
                    small: true,
                    ghost: true,
                    disabled: actionLocked,
                },
            )
            : null;
        if (recommendedBtn) recommendedBtn.dataset.action = 'restore-recommended';

        const toolbarButtons = [refreshHistoryBtn, recommendedBtn].filter(Boolean);

        put(
            el,
            renderBackupsSection(writeBusy),
            h('section', { class: 'wb-hist-sec', dataset: { historySection: 'changes' } },
                h('div', { class: 'wb-bk-head wb-hist-head' },
                    h('div', { class: 'wb-title-with-help' },
                        h('h2', { class: 'wb-h2', text: i18n('Change history') }),
                        helpButton(i18n('Change history'), () => [
                            i18n('Changes applied from the workbench, AI Assistant, CLI, or MCP are stored on your server and synced across devices.'),
                            i18n('Supported entries can be undone even after reloading the page.'),
                        ])),
                    toolbarButtons.length ? h('div', { class: 'wb-bk-toolbar' }, ...toolbarButtons) : null),
                storageErr ? h('p', { class: 'wb-msg-error', text: storageErr.message }) : null,
                turnsErr
                    ? h('div', { class: 'wb-pp-alert is-error', dataset: { wbTurnsError: 'true' } },
                        h('span', { text: i18nFormat('Could not load server transaction history: ${0}', turnsErr.message) }),
                        button(i18n('Retry'), () => { void app.history.refresh?.(); }, { ghost: true, small: true }))
                    : null,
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
                        text: loadingTurns
                            ? i18n('Loading change history…')
                            : (filter
                                ? i18n('No changes for this workbench yet.')
                                : i18n('No changes yet. Changes applied via Quick Setup, AI Assistant, CLI, or MCP appear here.')),
                    })
                    : (() => {
                        const toneOf = (ws) => (app.workspaces?.() || []).find(w => w.id === ws)?.tone || TONE_FALLBACK[ws] || ws;
                        return h('div', { class: 'wb-hist' }, list.map(e => h('div', {
                            class: `wb-hist-item ${e.undone ? 'is-undone' : ''}`,
                            style: { '--tone': `var(--wb-t-${toneOf(e.ws)})` },
                            dataset: {
                                histId: e.id,
                                ...(e.turnId ? { turnId: e.turnId } : {}),
                            },
                        },
                        h('span', { class: 'wb-hist-dot', 'aria-hidden': 'true' }),
                        h('div', { class: 'wb-hist-card' },
                            h('div', { class: 'wb-hist-top' },
                                h('div', { class: 'wb-hist-title' },
                                    h('span', { text: e.title }),
                                    e.turnStatus === 'in_progress' ? pillTag(i18n('In progress')) : null,
                                    e.turnStatus === 'partially_reverted' ? pillTag(i18n('Partially reverted')) : null),
                                e.undone
                                    ? h('span', { class: 'wb-note', text: i18n('Undone') })
                                    : (app.history.canUndo(e.id) || undoingId === e.id || app.history.isUndoing?.(e.id)
                                        ? button(translate('Undo', 'wb_undo'), () => undo(e), {
                                            iconName: 'undo',
                                            className: 'is-ghost is-sm',
                                            disabled: actionLocked || Boolean(app.history.isUndoing?.(e.id)),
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

    async function undoById(id) {
        if (!id || undoingId || resettingRecommended || backupBusy || app.isWriteBusy?.()) return;
        undoingId = id;
        safePaint();
        try {
            const runExclusive = typeof app.runExclusiveWrite === 'function'
                ? app.runExclusiveWrite.bind(app)
                : async (fn) => ({ busy: false, value: await fn() });
            const run = await runExclusive(() => app.history.undo(id));
            if (run?.busy) {
                app.toast?.(i18n('Another change is in progress — please wait a moment'), { warn: true });
                return;
            }
            const res = run?.value;
            if (res === null) return;
            const skippedCount = Array.isArray(res?.skipped) ? res.skipped.length : Number(res?.skipped || 0);
            app.toast?.(skippedCount > 0
                ? i18nFormat('Undone · ${0} item(s) changed again later were kept', skippedCount)
                : i18n('Undone'));
            app.reload?.();
        } catch (err) {
            app.toast?.(i18nFormat('Could not undo: ${0}', err?.message || err), { error: true });
        } finally {
            undoingId = '';
            safePaint();
        }
    }

    function undo(e) {
        return undoById(e?.id);
    }

    const unsubHistory = app.history.subscribe(() => {
        safePaint();
    }) || (() => {});
    const unsubBackups = app.backups?.subscribe?.(() => {
        if (el.isConnected && !backupBusy) void refreshBackups();
    }) || (() => {});
    const unsubWriteBusy = app.subscribeWriteBusy?.(() => {
        safePaint();
    }) || (() => {});

    const liveCtxForVfs = app.source?.getContext?.() ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
    const vfsEventName = liveCtxForVfs?.eventTypes?.VFS_MUTATED;
    const onVfsMutated = (payload) => {
        if (!el.isConnected || backupBusy) return;
        const mutations = Array.isArray(payload?.mutations) ? payload.mutations : [];
        const touchedBackups = mutations.some((m) => {
            const domain = String(m?.domain || '').trim().toLowerCase();
            return (domain === 'global_state' && String(m?.target || '').trim() === BACKUP_STATE_NAMESPACE)
                || (domain === 'settings' && String(m?.target || '').trim() === `global-state:${BACKUP_STATE_NAMESPACE}`);
        });
        if (touchedBackups) {
            void refreshBackups();
        }
    };
    if (liveCtxForVfs?.eventSource && vfsEventName) {
        liveCtxForVfs.eventSource.on(vfsEventName, onVfsMutated);
    }

    return {
        el,
        show() {
            paint();
            void refreshBackups();
            void app.history.refresh?.();
        },
        onRegistryUpdate: () => { if (el.isConnected) paint(); },
        onUiModeChange: () => { if (el.isConnected) paint(); },
        onEscape: () => false,
        destroy() {
            unsubHistory();
            unsubBackups();
            unsubWriteBusy();
            if (liveCtxForVfs?.eventSource && vfsEventName) {
                liveCtxForVfs.eventSource.removeListener?.(vfsEventName, onVfsMutated)
                    ?? liveCtxForVfs.eventSource.off?.(vfsEventName, onVfsMutated);
            }
        },
    };
}
