// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Workbench "API & Feature Presets" page:
//   Section 1: Quick Assignment (Main chat, Global auxiliary model/preset, Per-feature overrides)
//   Section 2: Saved Connections (mode filter, Quick-Add, Connection Manager link, Delete)
//   Section 3: Feature Presets (plugin-only / agent-director, Local JSON, Import from URL)

import { i18n, i18nFormat } from '../i18n.js';
import { h, put, clear } from '../../../lens-shared/util.js';
import { confirmDialog } from '../../../lens-shared/ui.js';
import { icon } from '../icons.js';
import { button, dot, helpButton, pillTag, select } from '../ui/components.js';
import { BUILTIN_PRESET_IDS } from '../../../lib/builtin-presets.js';
import { buildPluginGroupedPresetModel } from '../../../lens-shared/preset-selectors.js';
import { createGroupedPresetSelect } from '../../../lens-shared/grouped-preset-select.js';
import { isLukerSelectActive } from '../../../lens-shared/select.js';
import { createApiQuickAddForm } from './api-quick-add.js';
import { createFeaturePresetsSection } from './feature-presets.js';

const FILTER_MODES = [
    { id: 'all', label: () => i18n('All') },
    { id: 'chat', label: () => i18n('Chat') },
    { id: 'embed', label: () => i18n('Embedding') },
    { id: 'rerank', label: () => i18n('Rerank') },
];

function profileOptionLabel(p) {
    const name = String(p?.name || '').trim() || i18n('Unnamed connection');
    const details = [
        p?.responsesAuth === 'chatgpt' ? i18n('ChatGPT plan') : '',
        String(p?.model || '').trim(),
    ].filter(Boolean);
    return details.length ? i18nFormat('${0} (${1})', name, details.join(' · ')) : name;
}

function formatHostPreview(rawUrl) {
    const str = String(rawUrl || '').trim();
    if (!str) return '';
    try {
        return new URL(str).host || str;
    } catch {
        return str;
    }
}

function normalizeCardMode(rawMode) {
    const m = String(rawMode || '').trim().toLowerCase();
    if (m === 'embed' || m === 'rerank') return m;
    return 'chat';
}

function modeBadgeLabel(mode) {
    if (mode === 'embed') return i18n('Embedding');
    if (mode === 'rerank') return i18n('Rerank');
    return i18n('Chat');
}

function normalizeWriteResult(res, fallbackError, { acceptVoid = false } = {}) {
    if (res && typeof res === 'object' && 'ok' in res) {
        return res.ok ? { ...res, ok: true } : { ...res, ok: false, error: String(res.error || fallbackError) };
    }
    if (res === true || (acceptVoid && res === undefined)) {
        return { ok: true };
    }
    return { ok: false, error: fallbackError };
}

function createApiBridge(app) {
    const callRead = (name, ...args) => {
        if (typeof app?.[name] === 'function') return app[name](...args);
        if (typeof app?.source?.[name] === 'function') return app.source[name](...args);
        return null;
    };

    const callWrite = async (name, fallbackError, ...args) => {
        try {
            if (typeof app?.[name] === 'function') {
                return normalizeWriteResult(await app[name](...args), fallbackError);
            }
            if (typeof app?.source?.[name] === 'function') {
                if (typeof app?.runExclusiveWrite === 'function') {
                    const run = await app.runExclusiveWrite(() => app.source[name](...args));
                    if (run.busy) {
                        return { ok: false, busy: true, error: i18n('Another change is in progress — please wait a moment') };
                    }
                    return normalizeWriteResult(run.value, fallbackError);
                }
                return normalizeWriteResult(await app.source[name](...args), fallbackError);
            }
            return { ok: false, error: i18n('Connection Manager is not available yet') };
        } catch (err) {
            return { ok: false, error: String(err?.message || err || fallbackError) };
        }
    };

    return {
        readApiState: () => {
            const raw = callRead('readApiState');
            if (!raw || typeof raw !== 'object') {
                return {
                    available: false,
                    selectedProfileId: '',
                    auxiliaryProfile: '',
                    auxiliaryPreset: '',
                    profiles: [],
                    embedProfiles: [],
                    rerankProfiles: [],
                };
            }
            return {
                available: Boolean(raw.available),
                selectedProfileId: String(raw.selectedProfileId || ''),
                auxiliaryProfile: String(raw.auxiliaryProfile || ''),
                auxiliaryPreset: String(raw.auxiliaryPreset || ''),
                profiles: Array.isArray(raw.profiles) ? raw.profiles : [],
                embedProfiles: Array.isArray(raw.embedProfiles) ? raw.embedProfiles : [],
                rerankProfiles: Array.isArray(raw.rerankProfiles) ? raw.rerankProfiles : [],
            };
        },
        listOpenAIPresetNames: () => {
            const list = callRead('listOpenAIPresetNames');
            return Array.isArray(list) ? list : [];
        },
        listAiSlots: () => {
            const list = callRead('listAiSlots');
            return Array.isArray(list) ? list : [];
        },
        selectMainApiProfile: (id) => callWrite('selectMainApiProfile', i18n('Failed to switch main chat connection'), id),
        setAuxiliaryApiConfig: (cfg) => callWrite('setAuxiliaryApiConfig', i18n('Failed to update global auxiliary config'), cfg),
        writeAiSlot: (slotId, part, val) => callWrite('writeAiSlot', i18n('Failed to save per-feature assignment'), slotId, part, val),
        deleteApiProfile: (target) => callWrite('deleteApiProfile', i18n('Failed to delete API connection'), target),
        updateWorkbenchDefaultAi: async (part, val) => {
            const fallbackError = i18n('Failed to save Workbench AI setting');
            try {
                if (typeof app?.updateWorkbenchDefaultAi === 'function') {
                    return normalizeWriteResult(await app.updateWorkbenchDefaultAi({ [part]: val }), fallbackError);
                }
                const runMutation = async () => {
                    if (typeof app?.saveSettings !== 'function') {
                        return { ok: false, error: fallbackError };
                    }
                    const cur = app?.settings?.() || {};
                    const next = JSON.parse(JSON.stringify(cur));
                    next.ai = next.ai && typeof next.ai === 'object' ? next.ai : {};
                    next.ai.default = next.ai.default && typeof next.ai.default === 'object' ? next.ai.default : {};
                    next.ai.default[part] = String(val || '').trim();
                    const res = await app.saveSettings(next);
                    return normalizeWriteResult(res, fallbackError, { acceptVoid: true });
                };
                if (typeof app?.runExclusiveWrite === 'function') {
                    const run = await app.runExclusiveWrite(runMutation);
                    if (run.busy) {
                        return { ok: false, busy: true, error: i18n('Another change is in progress — please wait a moment') };
                    }
                    return run.value;
                }
                return await runMutation();
            } catch (err) {
                return { ok: false, error: String(err?.message || err || fallbackError) };
            }
        },
        openPlugDrawer: (mode = 'chat', profileId = '') => {
            const target = mode === 'embed' || mode === 'rerank' ? mode : 'chat';
            if (typeof app?.openPlugDrawer === 'function') {
                return profileId ? app.openPlugDrawer(target, profileId) : app.openPlugDrawer(target);
            }
            if (typeof app?.openConnectionManager === 'function') return app.openConnectionManager();
            return false;
        },
        openSecretManager: (secretKey = null) => callRead('openSecretManager', secretKey) ?? Promise.resolve(false),
    };
}

/**
 * Create the Workbench core `'api'` page.
 *
 * @param {object} app
 */
export function createApiSettingsPage(app) {
    const bridge = createApiBridge(app);
    const el = h('div', { class: 'wb-page wb-api-page' });
    const assignHost = h('section', { class: 'wb-api-sec', dataset: { apiSection: 'assign' } });
    const profilesHeadHost = h('div', { class: 'wb-api-sec-head' });
    const profilesFilterHost = h('div');
    const profilesCardsHost = h('div');
    const profilesHost = h('section', { class: 'wb-api-sec', dataset: { apiSection: 'profiles' } });

    let filterMode = 'all';
    let overridesOpen = false;
    let deletingId = '';
    let destroyed = false;
    let groupedPresetSelects = [];
    let assignSelects = [];
    let assignDirty = false;
    let profilesDirty = false;
    let flushDirtyScheduled = false;
    const lifecycleAbort = typeof AbortController === 'function' ? new AbortController() : null;
    const resolveContext = () => app?.source?.getContext?.() ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

    function destroyAssignSelects() {
        for (const sel of groupedPresetSelects.splice(0)) {
            sel.destroy?.();
        }
        for (const sel of assignSelects.splice(0)) {
            sel.destroy?.();
        }
    }

    const quickAdd = createApiQuickAddForm(app, {
        hasChatProfiles: () => bridge.readApiState().profiles.length > 0,
        onCreated: () => {
            if (!destroyed) paint();
        },
        onCancel: () => {
            if (!destroyed) paintProfiles(bridge.readApiState());
        },
    });

    const editForm = createApiQuickAddForm(app, {
        onUpdated: () => {
            if (!destroyed) paint();
        },
        onCancel: () => {
            if (!destroyed) paintProfiles(bridge.readApiState());
        },
    });

    const featurePresets = createFeaturePresetsSection(app, {
        onImported: () => {
            if (!destroyed) paintAssign(bridge.readApiState());
        },
    });

    function createFeaturePresetSelect({
        value,
        defaultBuiltin = BUILTIN_PRESET_IDS.pluginOnly,
        inheritLabel,
        includeBuiltinOverrides = [BUILTIN_PRESET_IDS.pluginOnly, BUILTIN_PRESET_IDS.agentDirector],
        onChange,
        ariaLabel,
        dataset = null,
    }) {
        const handle = createGroupedPresetSelect({
            resolveModel: (val) => buildPluginGroupedPresetModel(
                resolveContext(),
                bridge.listOpenAIPresetNames(),
                {
                    selectedName: val,
                    mode: 'inherit',
                    defaultBuiltin,
                    inheritLabel,
                    includeBuiltinOverrides,
                    translate: i18n,
                },
            ),
            value,
            onChange,
            ariaLabel,
            follow: true,
            dataset,
            translate: i18n,
        });
        groupedPresetSelects.push(handle);
        return handle;
    }

    function syncFailedSelect(control, liveVal, repaintFn) {
        const target = String(liveVal ?? '');
        const nativeSelect = control?.select || control;
        const hasOption = Array.from(nativeSelect?.options || []).some(o => o.value === target);
        if (!hasOption) {
            repaintFn();
            return;
        }
        if (typeof control?.sync === 'function') {
            control.sync(target);
        } else {
            nativeSelect.value = target;
            nativeSelect.classList.toggle('is-follow', Boolean(nativeSelect.options?.[0] && nativeSelect.value === nativeSelect.options[0].value));
        }
    }

    function buildOverridesSection(state) {
        const slots = bridge.listAiSlots();
        const wbDefault = app?.settings?.()?.ai?.default || {};
        const wbConn = String(wbDefault.connection || '').trim();
        const wbPreset = String(wbDefault.preset || '').trim();

        let overrideCount = 0;
        for (const s of slots) {
            if (s.connection?.value) overrideCount++;
            if (s.preset?.value) overrideCount++;
        }
        if (wbConn) overrideCount++;
        if (wbPreset) overrideCount++;

        const slotRows = slots.map((slot) => {
            let connEl = null;
            if (slot.connection) {
                const curConn = String(slot.connection.value || '').trim();
                const kind = slot.connection.kind || 'chat';
                let connOpts;
                if (kind === 'embedding') {
                    connOpts = [
                        { value: '', label: i18n('Not configured (do not use vector embedding)') },
                        ...state.embedProfiles.map(p => ({ value: p.id, label: profileOptionLabel(p) })),
                    ];
                    if (curConn && !state.embedProfiles.some(p => p.id === curConn)) {
                        connOpts.push({ value: curConn, label: `${curConn} ${i18n('(missing)')}` });
                    }
                } else if (kind === 'rerank') {
                    connOpts = [
                        { value: '', label: i18n('Do not use (optional)') },
                        ...state.rerankProfiles.map(p => ({ value: p.id, label: profileOptionLabel(p) })),
                    ];
                    if (curConn && !state.rerankProfiles.some(p => p.id === curConn)) {
                        connOpts.push({ value: curConn, label: `${curConn} ${i18n('(missing)')}` });
                    }
                } else {
                    connOpts = [
                        { value: '', label: slot.connection.emptyLabel || i18n('Follow global auxiliary model') },
                        ...state.profiles.map(p => ({ value: p.name, label: profileOptionLabel(p) })),
                    ];
                    if (curConn && !state.profiles.some(p => p.name === curConn)) {
                        connOpts.push({ value: curConn, label: `${curConn} ${i18n('(missing)')}` });
                    }
                }
                const sel = select(connOpts, curConn, async (val) => {
                    const res = await bridge.writeAiSlot(slot.id, 'connection', val);
                    if (!res.ok) {
                        app?.toast?.(res.error || i18n('Failed to save per-feature assignment'), { error: true });
                        const liveSlot = bridge.listAiSlots().find(s => s.id === slot.id);
                        syncFailedSelect(sel, liveSlot?.connection?.value ?? curConn, () => paintAssign(bridge.readApiState()));
                        return;
                    }
                    app?.toast?.(i18n('Per-feature assignment saved'));
                    paintAssign(bridge.readApiState());
                }, {
                    ariaLabel: i18nFormat('${0} connection', slot.label || slot.id),
                    follow: true,
                    dataset: { slotPart: 'connection' },
                });
                assignSelects.push(sel);
                connEl = h('div', { class: 'wb-api-split-field' },
                    h('span', { class: 'wb-api-split-sublabel', text: i18n('Model') }),
                    sel);
            }

            let presetEl = null;
            if (slot.preset) {
                const curPreset = String(slot.preset.value || '').trim();
                const isDirectorDefault = slot.presetDefault === 'agent-director';
                const defaultLabel = slot.preset.emptyLabel || (isDirectorDefault
                    ? i18n('Follow global / built-in agent-director')
                    : i18n('Follow global / built-in plugin-only'));
                const pSel = createFeaturePresetSelect({
                    value: curPreset,
                    defaultBuiltin: isDirectorDefault ? BUILTIN_PRESET_IDS.agentDirector : BUILTIN_PRESET_IDS.pluginOnly,
                    inheritLabel: defaultLabel,
                    dataset: { slotPart: 'preset' },
                    ariaLabel: i18nFormat('${0} preset', slot.label || slot.id),
                    onChange: async (val) => {
                        const res = await bridge.writeAiSlot(slot.id, 'preset', val);
                        if (!res.ok) {
                            app?.toast?.(res.error || i18n('Failed to save per-feature assignment'), { error: true });
                            const liveSlot = bridge.listAiSlots().find(s => s.id === slot.id);
                            syncFailedSelect(pSel, liveSlot?.preset?.value ?? curPreset, () => paintAssign(bridge.readApiState()));
                            return;
                        }
                        app?.toast?.(i18n('Per-feature preset saved'));
                        paintAssign(bridge.readApiState());
                    },
                });
                presetEl = h('div', { class: 'wb-api-split-field' },
                    h('span', { class: 'wb-api-split-sublabel', text: i18n('Preset') }),
                    pSel);
            }

            return h('div', {
                class: 'wb-api-split-item',
                dataset: { overrideSlot: slot.id },
            },
            h('div', { class: 'wb-api-field-head' },
                h('div', { class: 'wb-api-title-line' },
                    dot(slot.tone || 'other'),
                    h('span', { class: 'wb-api-split-name', text: slot.label || slot.id })),
                slot.note ? h('span', { class: 'wb-note', text: slot.note }) : null),
            connEl,
            presetEl);
        });

        // Single shared Workbench AI row for `workbench.ai.default`.
        const wbConnOpts = [
            { value: '', label: i18n('Follow global auxiliary model') },
            ...state.profiles.map(p => ({ value: p.name, label: profileOptionLabel(p) })),
        ];
        if (wbConn && !state.profiles.some(p => p.name === wbConn)) {
            wbConnOpts.push({ value: wbConn, label: `${wbConn} ${i18n('(missing)')}` });
        }
        const wbConnSel = select(wbConnOpts, wbConn, async (val) => {
            const res = await bridge.updateWorkbenchDefaultAi('connection', val);
            if (!res.ok) {
                app?.toast?.(res.error || i18n('Failed to save Workbench AI setting'), { error: true });
                const liveConn = app?.settings?.()?.ai?.default?.connection ?? wbConn;
                syncFailedSelect(wbConnSel, liveConn, () => paintAssign(bridge.readApiState()));
                return;
            }
            app?.toast?.(i18n('Workbench AI setting saved'));
            paintAssign(bridge.readApiState());
        }, {
            ariaLabel: i18n('Workbench AI connection'),
            follow: true,
            dataset: { slotPart: 'connection' },
        });
        assignSelects.push(wbConnSel);

        const wbPresetSel = createFeaturePresetSelect({
            value: wbPreset,
            defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
            inheritLabel: i18n('Follow global / built-in plugin-only'),
            dataset: { slotPart: 'preset' },
            ariaLabel: i18n('Workbench AI preset'),
            onChange: async (val) => {
                const res = await bridge.updateWorkbenchDefaultAi('preset', val);
                if (!res.ok) {
                    app?.toast?.(res.error || i18n('Failed to save Workbench AI setting'), { error: true });
                    const livePreset = app?.settings?.()?.ai?.default?.preset ?? wbPreset;
                    syncFailedSelect(wbPresetSel, livePreset, () => paintAssign(bridge.readApiState()));
                    return;
                }
                app?.toast?.(i18n('Workbench AI setting saved'));
                paintAssign(bridge.readApiState());
            },
        });

        const wbRow = h('div', {
            class: 'wb-api-split-item',
            dataset: { overrideSlot: 'workbench.ai.default' },
        },
        h('div', { class: 'wb-api-field-head' },
            h('div', { class: 'wb-api-title-line' },
                dot('card'),
                h('span', { class: 'wb-api-split-name', text: i18n('Workbench AI') })),
            h('span', { class: 'wb-note', text: i18n('Shared default for Workbench Q&A and AI iteration') })),
        h('div', { class: 'wb-api-split-field' },
            h('span', { class: 'wb-api-split-sublabel', text: i18n('Model') }),
            wbConnSel),
        h('div', { class: 'wb-api-split-field' },
            h('span', { class: 'wb-api-split-sublabel', text: i18n('Preset') }),
            wbPresetSel));

        return h('details', {
            class: 'wb-api-aux-details',
            open: overridesOpen || null,
            dataset: { perFeatureOverrides: 'true' },
            onToggle: (e) => { overridesOpen = Boolean(e.target.open); },
        },
        h('summary', { class: 'wb-api-aux-summary' },
            icon('chevronRight', { size: 13, className: 'wb-api-aux-chev' }),
            h('span', { text: i18n('Per-feature overrides') }),
            overrideCount > 0 ? pillTag(i18nFormat('${0} custom', overrideCount), 'ok') : null),
        h('div', { class: 'wb-api-split-grid' }, slotRows, wbRow));
    }

    function paintAssign(state) {
        assignDirty = false;
        destroyAssignSelects();
        clear(assignHost);

        const mainOpts = [
            { value: '', label: i18n('Unbound (use current manual connection)') },
            ...state.profiles.map(p => ({ value: p.id, label: profileOptionLabel(p) })),
        ];
        if (state.selectedProfileId && !state.profiles.some(p => p.id === state.selectedProfileId)) {
            mainOpts.push({ value: state.selectedProfileId, label: `${state.selectedProfileId} ${i18n('(missing)')}` });
        }

        const auxOpts = [
            { value: '', label: i18n('Follow current main chat model') },
            ...state.profiles.map(p => ({ value: p.name, label: profileOptionLabel(p) })),
        ];
        if (state.auxiliaryProfile && !state.profiles.some(p => p.name === state.auxiliaryProfile)) {
            auxOpts.push({ value: state.auxiliaryProfile, label: `${state.auxiliaryProfile} ${i18n('(missing)')}` });
        }

        const mainSelect = select(mainOpts, state.selectedProfileId, async (val) => {
            const res = await bridge.selectMainApiProfile(val);
            if (!res.ok) {
                app?.toast?.(res.error || i18n('Failed to switch main chat connection'), { error: true });
                syncFailedSelect(mainSelect, bridge.readApiState().selectedProfileId, paint);
                return;
            }
            app?.toast?.(val ? i18n('Main chat connection updated') : i18n('Main chat connection binding cleared'));
            paint();
        }, { ariaLabel: i18n('Main chat connection'), follow: true });
        assignSelects.push(mainSelect);

        const auxSelect = select(auxOpts, state.auxiliaryProfile, async (val) => {
            const res = await bridge.setAuxiliaryApiConfig({ profileName: val });
            if (!res.ok) {
                app?.toast?.(res.error || i18n('Failed to update global auxiliary model'), { error: true });
                syncFailedSelect(auxSelect, bridge.readApiState().auxiliaryProfile, paint);
                return;
            }
            app?.toast?.(i18n('Global auxiliary model updated'));
            paint();
        }, { ariaLabel: i18n('Global auxiliary model'), follow: true });
        assignSelects.push(auxSelect);

        const auxPresetSelect = createFeaturePresetSelect({
            value: state.auxiliaryPreset,
            defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
            inheritLabel: i18n('Official built-in default (Tools: plugin-only · Director: agent-director)'),
            ariaLabel: i18n('Global auxiliary feature preset'),
            onChange: async (val) => {
                const res = await bridge.setAuxiliaryApiConfig({ presetName: val });
                if (!res.ok) {
                    app?.toast?.(res.error || i18n('Failed to update global auxiliary preset'), { error: true });
                    syncFailedSelect(auxPresetSelect, bridge.readApiState().auxiliaryPreset, paint);
                    return;
                }
                app?.toast?.(i18n('Global auxiliary preset updated'));
                paint();
            },
        });

        put(assignHost,
            h('div', { class: 'wb-api-sec-head' },
                h('div', { class: 'wb-title-with-help' },
                    h('h2', { class: 'wb-h2', text: i18n('Quick assignment') }),
                    helpButton(i18n('Quick assignment'), () => [
                        i18n('Assign your main chat model, global auxiliary model, and default feature preset in real-time sync with Connection Manager.'),
                        i18n('Expand Per-feature overrides to customize individual extensions or Workbench AI.'),
                    ]))),
            !state.available
                ? h('div', { class: 'wb-note', text: i18n('Connection Manager is not available yet') })
                : null,
            h('div', { class: 'wb-api-panel' },
                h('div', { class: 'wb-api-assign-grid' },
                    h('div', { class: 'wb-api-assign-item', dataset: { assignField: 'main' } },
                        h('div', { class: 'wb-api-field-head' },
                            h('span', { class: 'wb-setrow-name', text: i18n('Main chat connection') })),
                        mainSelect),
                    h('div', { class: 'wb-api-assign-item', dataset: { assignField: 'auxiliary' } },
                        h('div', { class: 'wb-api-field-head' },
                            h('span', { class: 'wb-setrow-name', text: i18n('Global auxiliary model') })),
                        auxSelect)),
                h('div', { class: 'wb-api-preset-row', dataset: { assignField: 'aux-preset' } },
                    h('div', { class: 'wb-title-with-help' },
                        h('span', { class: 'wb-setrow-name', text: i18n('Global auxiliary feature preset') }),
                        helpButton(i18n('Global auxiliary feature preset'), () => [
                            i18n('Background tasks default to official built-in presets (plugin-only for tools, agent-director for Director orchestration).'),
                            i18n('Select a custom preset here if needed. Imported presets appear immediately without altering your active main chat preset.'),
                        ])),
                    auxPresetSelect),
                buildOverridesSection(state)));
    }

    async function handleDeleteProfile(profile, mode) {
        if (deletingId) return;
        const host = app?.layer || el.closest?.('.wbench') || document.body;
        const confirmed = await confirmDialog(host, {
            title: i18n('Delete connection'),
            message: i18nFormat('Delete "${0}"? Any background slots referencing it will fall back to global defaults.', profile.name || profile.id),
            okLabel: i18n('Delete'),
            cancelLabel: i18n('Cancel'),
            danger: true,
        });
        if (!confirmed || destroyed) return;

        deletingId = profile.id;
        paintProfiles(bridge.readApiState());
        try {
            const res = await bridge.deleteApiProfile({ mode, id: profile.id });
            if (destroyed) return;
            if (!res.ok) {
                app?.toast?.(res.error || i18n('Failed to delete API connection'), { error: true });
            } else {
                app?.toast?.(i18nFormat('Deleted connection "${0}"', profile.name || profile.id));
            }
        } finally {
            deletingId = '';
            if (!destroyed) paint();
        }
    }

    function buildProfileCard(profile, mode) {
        const usesPlan = profile.responsesAuth === 'chatgpt';
        const providerStr = String(profile.api || profile.source || '').trim();
        const metaParts = [
            providerStr === 'openai_responses' ? 'OpenAI Responses' : providerStr,
            usesPlan ? i18n('ChatGPT plan') : formatHostPreview(profile.apiUrl),
            String(profile.model || '').trim(),
            !usesPlan && profile.hasSecret ? i18n('Key saved') : '',
        ].filter(Boolean);

        const isEditing = editForm.getEditingId() === profile.id;
        const editBtn = button(
            isEditing ? i18n('Close') : i18n('Edit'),
            () => {
                if (isEditing) {
                    editForm.close();
                } else {
                    quickAdd.close();
                    editForm.openEdit(profile, mode);
                }
                paintProfiles(bridge.readApiState());
            },
            { iconName: isEditing ? 'x' : 'edit', small: true, ghost: true },
        );
        editBtn.dataset.apiEdit = profile.id;

        const openCmBtn = button(
            i18n('Connection Manager'),
            () => {
                bridge.openPlugDrawer(mode, profile.id);
            },
            { iconName: 'plug', small: true, ghost: true },
        );
        openCmBtn.dataset.apiOpenCm = profile.id;

        const delBtn = button(
            deletingId === profile.id ? i18n('Deleting…') : i18n('Delete'),
            () => { void handleDeleteProfile(profile, mode); },
            { iconName: 'trash', small: true, ghost: true, danger: true, disabled: Boolean(deletingId) },
        );
        delBtn.dataset.apiDelete = profile.id;

        const cardEl = h('div', {
            class: `wb-api-card ${profile.isMain || profile.isAuxiliary ? 'is-active' : ''} ${isEditing ? 'is-editing' : ''}`.trim(),
            dataset: { profileId: profile.id, profileMode: mode },
        },
        h('div', { class: 'wb-api-card-main' },
            h('div', { class: 'wb-api-card-head' },
                h('span', { class: 'wb-api-card-name', text: String(profile.name || i18n('Unnamed connection')) }),
                h('div', { class: 'wb-api-card-badges' },
                    h('span', { class: `wb-api-mode-tag is-${mode === 'chat' ? 'cc' : mode}`, text: modeBadgeLabel(mode) }),
                    profile.isMain ? pillTag(i18n('Main chat'), 'ok') : null,
                    profile.isAuxiliary ? pillTag(i18n('Global auxiliary'), 'ok') : null,
                    mode === 'chat' && profile.plainTextFunctionCalling ? pillTag(i18n('Plain-text FC'), '') : null)),
            metaParts.length ? h('div', { class: 'wb-api-card-meta', text: metaParts.join(' · ') }) : null),
        h('div', { class: 'wb-api-card-acts' }, editBtn, openCmBtn, delBtn));

        if (!isEditing) {
            return cardEl;
        }
        return h('div', { class: 'wb-api-card-wrap is-editing' }, cardEl, editForm.el);
    }

    function paintProfiles(state) {
        profilesDirty = false;
        const allItems = [
            ...state.profiles.map(p => ({ profile: p, mode: normalizeCardMode(p.mode) })),
            ...state.embedProfiles.map(p => ({ profile: p, mode: 'embed' })),
            ...state.rerankProfiles.map(p => ({ profile: p, mode: 'rerank' })),
        ];
        const editingId = editForm.getEditingId();
        if (editingId && !allItems.some(item => item.profile.id === editingId)) {
            editForm.close();
        }
        const visibleItems = filterMode === 'all'
            ? allItems
            : allItems.filter(item => item.mode === filterMode);

        const filterBar = h('div', {
            class: 'lw-seg wb-api-filter-seg',
            role: 'group',
            'aria-label': i18n('Filter connections by type'),
            dataset: { modeFilter: 'true' },
        }, FILTER_MODES.map((m) => {
            const btn = h('button', {
                type: 'button',
                class: 'lw-seg-btn',
                'aria-pressed': String(filterMode === m.id),
                dataset: { mode: m.id },
                onClick: () => {
                    filterMode = m.id;
                    paintProfiles(bridge.readApiState());
                },
            }, h('span', { class: 'lw-seg-label', text: m.label() }));
            return btn;
        }));

        const keysBtn = button(i18n('Manage API keys'), async () => {
            await bridge.openSecretManager(null);
            if (!destroyed) paint();
        }, { iconName: 'key', small: true, ghost: true, className: 'wb-api-keys-btn' });
        keysBtn.dataset.openSecretManager = 'true';

        const cmBtn = button(i18n('Open Connection Manager'), () => {
            bridge.openPlugDrawer(filterMode === 'all' ? 'chat' : filterMode);
        }, { iconName: 'plug', small: true, ghost: true, className: 'wb-api-plug-btn' });
        cmBtn.dataset.openConnectionManager = 'true';

        const addBtn = button(
            quickAdd.isOpen() ? i18n('Close Quick-Add') : i18n('Add connection'),
            () => {
                if (quickAdd.isOpen()) {
                    quickAdd.close();
                } else {
                    editForm.close();
                    quickAdd.open(filterMode === 'all' ? 'chat' : filterMode);
                }
                paintProfiles(bridge.readApiState());
            },
            { iconName: quickAdd.isOpen() ? 'x' : 'plus', small: true, primary: !quickAdd.isOpen(), ghost: quickAdd.isOpen(), className: 'wb-api-add-toggle' },
        );
        addBtn.dataset.apiAddToggle = 'true';

        const cardsEl = visibleItems.length > 0
            ? h('div', { class: 'wb-api-cards' }, visibleItems.map(item => buildProfileCard(item.profile, item.mode)))
            : h('div', { class: 'wb-api-empty' },
                h('div', { class: 'wb-api-empty-icon', 'aria-hidden': 'true' }, icon('plug', { size: 18 })),
                h('div', { class: 'wb-api-empty-title', text: i18n('No saved connections in this view') }),
                h('div', { class: 'wb-note', text: i18n('Click "Add connection" above or open Connection Manager for full provider settings.') }));

        clear(profilesHeadHost);
        put(profilesHeadHost,
            h('div', { class: 'wb-api-title-line' },
                h('h2', { class: 'wb-h2', text: i18n('Saved connections') }),
                pillTag(i18nFormat('${0} connections', allItems.length), allItems.length > 0 ? 'ok' : '')),
            h('div', { class: 'wb-api-sec-actions' }, keysBtn, cmBtn, addBtn));

        clear(profilesFilterHost);
        put(profilesFilterHost, filterBar);

        clear(profilesCardsHost);
        put(profilesCardsHost, cardsEl);
    }

    function paint() {
        const state = bridge.readApiState();
        paintAssign(state);
        paintProfiles(state);
        featurePresets.refresh();
    }

    function activeDocElement() {
        const doc = el.ownerDocument || globalThis.document;
        return doc?.activeElement instanceof Element ? doc.activeElement : null;
    }

    function isAssignBlocked() {
        if (isLukerSelectActive(assignHost)) {
            return true;
        }
        const activeEl = activeDocElement();
        return Boolean(activeEl && assignHost.contains(activeEl) && activeEl.tagName === 'SELECT');
    }

    function isProfilesBlocked() {
        const activeEl = activeDocElement();
        if (!activeEl) return false;
        return Boolean(
            (quickAdd.isOpen() && quickAdd.el.contains(activeEl))
            || (editForm.isOpen() && editForm.el.contains(activeEl)),
        );
    }

    function flushDirtyExternalUpdates() {
        if (destroyed || !el.isConnected) return;
        if (assignDirty && !isAssignBlocked()) {
            paintAssign(bridge.readApiState());
        }
        if (profilesDirty && !isProfilesBlocked()) {
            paintProfiles(bridge.readApiState());
        }
    }

    function scheduleFlushDirty() {
        if (destroyed || (!assignDirty && !profilesDirty) || flushDirtyScheduled) return;
        flushDirtyScheduled = true;
        queueMicrotask(() => {
            flushDirtyScheduled = false;
            flushDirtyExternalUpdates();
        });
    }

    const doc = el.ownerDocument || globalThis.document;
    if (doc?.addEventListener && lifecycleAbort) {
        const listenerOpts = { signal: lifecycleAbort.signal, capture: true };
        doc.addEventListener('focusout', scheduleFlushDirty, listenerOpts);
        doc.addEventListener('click', scheduleFlushDirty, listenerOpts);
        doc.addEventListener('keydown', scheduleFlushDirty, listenerOpts);
    }

    function paintFromExternalUpdate() {
        if (destroyed || !el.isConnected) return;
        const state = bridge.readApiState();
        if (isAssignBlocked()) {
            assignDirty = true;
        } else {
            assignDirty = false;
            paintAssign(state);
        }
        if (isProfilesBlocked()) {
            profilesDirty = true;
        } else {
            profilesDirty = false;
            paintProfiles(state);
        }
        featurePresets.refresh();
    }

    put(profilesHost, profilesHeadHost, profilesFilterHost, quickAdd.el, profilesCardsHost);

    put(el,
        h('div', null,
            h('h2', { class: 'wb-h2', text: i18n('API & Feature Presets') }),
            h('p', { class: 'wb-sub', text: i18n('Manage your main chat connection, background models, and clean feature presets in one place.') })),
        assignHost,
        profilesHost,
        featurePresets.el);

    return {
        el,
        show() {
            paint();
        },
        hide() {
            destroyAssignSelects();
            quickAdd.close();
            editForm.close();
            featurePresets.hide?.();
        },
        onSnapshot() {
            paintFromExternalUpdate();
        },
        onRegistryUpdate() {
            paintFromExternalUpdate();
        },
        onUiModeChange() {
            if (el.isConnected) paint();
        },
        onEscape() {
            if (editForm.isOpen()) {
                editForm.close();
                paintProfiles(bridge.readApiState());
                return true;
            }
            if (quickAdd.isOpen()) {
                quickAdd.close();
                paintProfiles(bridge.readApiState());
                return true;
            }
            return false;
        },
        destroy() {
            destroyed = true;
            lifecycleAbort?.abort();
            destroyAssignSelects();
            quickAdd.destroy();
            editForm.destroy();
            featurePresets.destroy();
        },
    };
}
