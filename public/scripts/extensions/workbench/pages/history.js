// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Change history page (shared by Simple and Advanced modes):
//   - Lists undoable Workbench changes (Quick Setup bundles, feature tier edits,
//     Q&A fixes, and AI iteration edits) with category filters and inline Undo.
//   - In Simple mode, offers a standalone "Restore recommended setup" button with
//     confirmation dialog that applies the recommended setup as an undoable entry.

import { i18n, i18nFormat, translate } from '../i18n.js';
import { h, put, clear, relativeTime } from '../../../lens-shared/util.js';
import {
    button,
    confirmDialog,
    helpButton,
} from '../ui/components.js';

const NAME_KEYS = {
    simple: 'Quick Setup',
    ask: 'Q&A',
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
    memory_graph: 'memory',
    'search-tools': 'other',
};

export function nameMap() {
    return Object.fromEntries(Object.entries(NAME_KEYS).map(([k, v]) => [k, i18n(v)]));
}

export function formatChangeName(ws) {
    const key = NAME_KEYS[ws];
    return key ? i18n(key) : '';
}

export function createHistoryPage(app) {
    const el = h('div', { class: 'wb-page wb-hist-page' });
    let filter = '';
    let undoingId = '';
    let resettingRecommended = false;
    const expandedHistoryIds = new Set();

    function safePaint() {
        if (el.isConnected) paint();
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

    async function handleRestoreRecommended() {
        if (resettingRecommended || typeof app.restoreRecommended !== 'function') return;
        const host = app.layer || el.closest?.('.wbench') || document.body;
        const confirmed = await confirmDialog(host, {
            title: i18n('Restore recommended setup'),
            message: i18n('Switch to "Long story memory" (balanced Memory Graph) and turn other helpers back to Off? Your previous configuration is saved in Change history and can be undone.'),
            okLabel: i18n('Confirm'),
            cancelLabel: i18n('Cancel'),
        });
        if (!confirmed) return;

        resettingRecommended = true;
        safePaint();
        try {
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
        const isSimple = (app.uiMode?.() || 'advanced') === 'simple';

        const recommendedBtn = isSimple && typeof app.restoreRecommended === 'function'
            ? button(
                i18n('Restore recommended setup'),
                () => { void handleRestoreRecommended(); },
                {
                    iconName: 'undo',
                    small: true,
                    ghost: true,
                    disabled: resettingRecommended || Boolean(undoingId),
                },
            )
            : null;
        if (recommendedBtn) recommendedBtn.dataset.action = 'restore-recommended';

        put(
            el,
            h('section', { class: 'wb-hist-sec', dataset: { historySection: 'changes' } },
                h('div', { class: 'wb-bk-head' },
                    h('div', { class: 'wb-title-with-help' },
                        h('h2', { class: 'wb-h2', text: i18n('Change history') }),
                        helpButton(i18n('Change history'), () => [
                            i18n('Everything applied from the workbench (quick setups, AI edits, Q&A fixes, or rule suggestions).'),
                            i18n('Supported entries can be undone even after reloading the page.'),
                        ])),
                    recommendedBtn ? h('div', { class: 'wb-bk-toolbar' }, recommendedBtn) : null),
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
                                        ? button(translate('Undo', 'wb_undo'), () => undo(e), {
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

    async function undoById(id) {
        if (!id || undoingId) return;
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

    return {
        el,
        show: paint,
        onRegistryUpdate: () => { if (el.isConnected) paint(); },
        onUiModeChange: () => { if (el.isConnected) paint(); },
        onEscape: () => false,
        destroy() {
            unsubHistory();
        },
    };
}
