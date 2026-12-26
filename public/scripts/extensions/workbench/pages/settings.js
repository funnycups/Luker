// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings: AI connections (connection profile and generation preset chosen
// separately, a shared block plus per-target overrides with resolved sources),
// Ask sources, window, and suggestions rules (core + SuggestRuleProviders).

import { i18n, i18nFormat, translate } from '../i18n.js';
import { h, put, clear, prefersReducedMotion, scrollChildIntoView } from '../../../lens-shared/util.js';
import { createBehaviorSummary } from '../../../lens-shared/behavior-summary.js';
import { button, link, dot, checkRow, segmented, select, sectionTitle, loading } from '../ui/components.js';
import { listRules } from '../model/suggest.js';
import { resolveAiRow } from '../model/ai-source.js';
import { buildWorkbenchAiSummary, buildWorkbenchQaSummary } from '../model/behavior-summary-models.js';
import { BUILTIN_PRESET_IDS, BUILTIN_PRESET_REFS, parseBuiltinPresetId } from '../../../lib/builtin-presets.js';
import { buildPluginGroupedPresetModel, formatPluginPresetDisplayName } from '../../../lens-shared/preset-selectors.js';
import { createGroupedPresetSelect } from '../../../lens-shared/grouped-preset-select.js';
import { destroyLukerSelectsIn, isLukerSelectActive } from '../../../lens-shared/select.js';
import { openBuiltinPresetViewer, openPresetDerivation } from '../../../lens-shared/preset-examples.js';
import { saveSettingsChecked } from '../../../lens-shared/model/patch.js';
import { getRunDockPrefs, setRunDockPrefs, resetRunDockPosition, subscribeRunDockPrefs } from '../../../run-panel/index.js';
import { restoreDefaultCustomTools, sanitizeCustomTools } from '../model/custom-tools.js';
import { normalizeWorkbenchSkillsConfig } from '../model/ask.js';
import { openCustomToolEditor } from '../ui/custom-tool-editor.js';
import { defaultRegistry } from '../registry.js';
import { mountSkillChips } from '../../../skills/skill-chips.js';
import { openSkillManagerPanel } from '../../../skills/skill-manager-panel.js';

function fieldKey(key, node) {
    if (node instanceof Element) node.dataset.fieldKey = key;
    return node;
}

export function knownRoles() {
    return [
        { key: 'ask', label: translate('AI Assistant', 'wb_ai_assistant'), tone: 'other' },
    ];
}

export function createSettingsPage(app) {
    const el = h('div', { class: 'wb-page' });
    let choices = null;
    let choicesVersion = 0;
    let testing = '';
    let prompts = null;
    let promptsVersion = 0;
    let availableSkills = null;
    let skillsVersion = 0;
    let targetsOpen = false;
    let liveSettings = null;
    const currentSettings = () => liveSettings ?? app.settings() ?? {};
    const resolvedEntryMode = () => {
        if (typeof app.entryMode === 'function') return app.entryMode();
        const s = currentSettings();
        if (s.entryMode === 'topbar' || s.entryMode === 'pill' || s.entryMode === 'menu') return s.entryMode;
        if (s.pill === false) return 'menu';
        return 'topbar';
    };
    const unsubDockPrefs = subscribeRunDockPrefs(() => {
        if (el.isConnected) paint();
    });
    let lastGlobalNotifEnabled = null;
    const readGlobalNotif = () => app.globalNotificationSettings?.() ?? { enabled: false, detailMode: 'content' };
    const onGlobalNotificationControlEvent = (event) => {
        if (event?.target?.id !== 'message_complete_notification') return;
        queueMicrotask(() => {
            if (!el.isConnected || isLukerSelectActive(el)) return;
            paint();
        });
    };
    const hostDoc = globalThis.document;
    hostDoc?.addEventListener?.('change', onGlobalNotificationControlEvent);
    hostDoc?.addEventListener?.('input', onGlobalNotificationControlEvent);

    function activeRows() {
        return knownRoles();
    }

    const aiSummary = createBehaviorSummary({
        id: 'wb-ai-settings',
        ariaLabel: i18n('AI & editing behavior summary'),
        onTokenActivate: (fields) => {
            if (fields.includes('targetOverrides')) {
                const details = el.querySelector('.wb-ai-targets');
                if (details) {
                    details.open = true;
                    targetsOpen = true;
                }
            }
            return false;
        },
        build: () => {
            const s = currentSettings();
            const shared = s.ai?.default || {};
            const rows = activeRows();
            let targetOverrideCount = 0;
            for (const row of rows) {
                const own = s.ai?.[row.key];
                if (String(own?.connection || '').trim() || String(own?.preset || '').trim()) {
                    targetOverrideCount += 1;
                }
            }
            const sharedConnection = String(shared.connection || '').trim()
                || String(choices?.auxiliary?.connection || '').trim();
            const sharedPreset = String(shared.preset || '').trim()
                || String(choices?.auxiliary?.preset || '').trim();
            return buildWorkbenchAiSummary({
                sharedConnection,
                sharedPreset,
                userPresets: choices ? (choices.presets || []) : null,
                targetOverrideCount,
            });
        },
    });

    const qaSummary = createBehaviorSummary({
        id: 'wb-qa-settings',
        ariaLabel: i18n('Workbench Assistant summary'),
        build: () => {
            const s = currentSettings();
            return buildWorkbenchQaSummary({
                hasCustomPrompt: Boolean(String(s.ask?.systemPrompt || '').trim()),
            });
        },
    });

    async function ensureChoices() {
        if (choices) return;
        const ver = ++choicesVersion;
        try {
            const loaded = await app.source.listAiChoices();
            if (ver !== choicesVersion) return;
            choices = loaded;
            const errs = Object.values(choices?.errors || {}).filter(Boolean);
            if (errs.length) {
                app.toast(errs.join(' · '), { error: true, duration: 5000 });
            }
        } catch (err) {
            if (ver !== choicesVersion) return;
            const msg = String(err?.message || err);
            choices = { connections: [], presets: [], errors: { load: msg } };
            app.toast(msg, { error: true, duration: 5000 });
        }
        paint();
    }

    function edit(mutate, summary = null) {
        const next = JSON.parse(JSON.stringify(currentSettings()));
        mutate(next);
        liveSettings = next;
        app.saveSettings(next);
        summary?.update();
    }

    async function loadAvailableSkills({ force = false } = {}) {
        if (!force && availableSkills !== null) return;
        const ver = ++skillsVersion;
        const ctx = app.source?.getContext?.() ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
        if (!ctx?.skills || typeof ctx.skills.list !== 'function') {
            if (ver !== skillsVersion) return;
            availableSkills = [];
            return;
        }
        try {
            const list = await ctx.skills.list({ scope: 'all' });
            if (ver !== skillsVersion) return;
            const byName = new Map();
            for (const entry of Array.isArray(list) ? list : []) {
                if (!entry || typeof entry.name !== 'string' || !entry.name.trim()) continue;
                const kind = entry.scope?.kind;
                if (kind === 'workbench') {
                    byName.set(entry.name, { name: entry.name, description: String(entry.description || '') });
                } else if (kind === 'global' && !byName.has(entry.name)) {
                    byName.set(entry.name, { name: entry.name, description: String(entry.description || '') });
                }
            }
            availableSkills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
        } catch (err) {
            if (ver !== skillsVersion) return;
            availableSkills = [];
            app.toast?.(String(err?.message || err), { error: true, duration: 5000 });
        }
        if (el.isConnected) paint();
    }

    async function persistSkillsEdit(nextValue) {
        const prev = JSON.parse(JSON.stringify(currentSettings()));
        const next = JSON.parse(JSON.stringify(prev));
        next.skills = normalizeWorkbenchSkillsConfig(nextValue);
        liveSettings = next;
        app.saveSettings(next);
        const ctx = app.source?.getContext?.() ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
        if (typeof ctx?.saveSettings === 'function') {
            try {
                await saveSettingsChecked(ctx);
            } catch (err) {
                liveSettings = prev;
                app.saveSettings(prev);
                paint();
                app.toast?.(String(err?.message || err), { error: true, duration: 5000 });
                return false;
            }
        }
        prompts = null;
        void loadPrompts();
        return true;
    }

    function skillsSection() {
        const s = currentSettings();
        const skillsValue = normalizeWorkbenchSkillsConfig(s.skills);
        const manageBtn = button(i18n('Manage skills...'), async () => {
            const ctx = app.source?.getContext?.() ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
            if (!ctx?.skills) {
                app.toast?.(i18n('Skill manager is unavailable.'), { error: true });
                return;
            }
            try {
                await openSkillManagerPanel({
                    context: ctx,
                    initialScope: { kind: 'workbench' },
                    t: i18n,
                });
            } catch (err) {
                app.toast?.(String(err?.message || err), { error: true, duration: 5000 });
                return;
            }
            await loadAvailableSkills({ force: true });
            prompts = null;
            void loadPrompts();
        }, { ghost: true, small: true });
        manageBtn.dataset.wbManageSkills = 'true';

        const chipsHost = h('div', { class: 'wb-skills-chips-host', dataset: { wbSkillsChips: 'true' } });
        const chipInventory = [
            { name: '*', description: i18n('All workbench-scoped skills') },
            ...(Array.isArray(availableSkills) ? availableSkills : []),
        ];
        mountSkillChips(chipsHost, {
            value: skillsValue,
            availableSkills: chipInventory,
            t: i18n,
            onChange: (nextVal) => {
                void persistSkillsEdit(nextVal);
            },
        });

        return h('section', { class: 'wb-skills-section', dataset: { wbSkillsSection: 'true' } },
            sectionTitle(i18n('Skills'), manageBtn),
            h('p', {
                class: 'wb-sub wb-rules-intro',
                text: i18n('Wildcard "*" loads all workbench-scoped skills by default. Add global skills explicitly or click a chip to deny it.'),
            }),
            chipsHost);
    }

    async function persistCustomToolsEdit(mutate, { toastMessage = '' } = {}) {
        const prev = JSON.parse(JSON.stringify(currentSettings()));
        const next = JSON.parse(JSON.stringify(prev));
        mutate(next);
        next.customTools = sanitizeCustomTools(next.customTools);
        next.seededDefaultCustomTools = true;
        liveSettings = next;
        app.saveSettings(next);
        const ctx = app.source?.getContext?.() ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
        if (typeof ctx?.saveSettings === 'function') {
            try {
                await saveSettingsChecked(ctx);
            } catch (err) {
                liveSettings = prev;
                app.saveSettings(prev);
                paint();
                app.toast?.(String(err?.message || err), { error: true, duration: 5000 });
                return false;
            }
        }
        paint();
        if (toastMessage) {
            app.toast?.(toastMessage);
        }
        return true;
    }

    function customToolsSection() {
        const s = currentSettings();
        const tools = sanitizeCustomTools(s.customTools);
        const extTools = typeof app.listAgentTools === 'function'
            ? app.listAgentTools()
            : defaultRegistry.listAgentTools();

        const openEditorFor = async (existing = null) => {
            const ctx = app.source?.getContext?.() ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;
            const currentNames = new Set(tools.map(t => t.name));
            if (existing?.name) currentNames.delete(existing.name);
            try {
                const saved = await openCustomToolEditor({
                    initial: existing,
                    nameInUse: (name) => currentNames.has(name),
                    context: ctx,
                });
                if (!saved) return;
                await persistCustomToolsEdit((n) => {
                    const list = sanitizeCustomTools(n.customTools);
                    if (existing?.name) {
                        const idx = list.findIndex(item => item.name === existing.name);
                        if (idx >= 0) list[idx] = saved;
                        else list.push(saved);
                    } else {
                        list.push(saved);
                    }
                    n.customTools = list;
                }, { toastMessage: i18nFormat('Saved custom tool "${0}"', saved.name) });
            } catch (err) {
                app.toast?.(String(err?.message || err), { error: true, duration: 5000 });
            }
        };

        const addBtn = button(i18n('Add custom tool'), () => { void openEditorFor(null); }, { primary: true, small: true });
        addBtn.dataset.wbCtAdd = 'true';
        const restoreBtn = button(i18n('Restore built-in example tools'), () => {
            void persistCustomToolsEdit((n) => {
                const outcome = restoreDefaultCustomTools(n.customTools, { overwrite: true });
                n.customTools = outcome.customTools;
            }, { toastMessage: i18n('Restored built-in example tools') });
        }, { ghost: true, small: true });
        restoreBtn.dataset.wbCtRestore = 'true';

        const headerActions = h('div', { class: 'wb-ct-head-acts' }, restoreBtn, addBtn);

        const rows = tools.map((tool) => {
            const toggle = checkRow({
                checked: tool.enabled !== false,
                ariaLabel: i18nFormat('Toggle ${0}', tool.name),
                className: 'wb-ct-toggle',
                onChange: (checked) => {
                    void persistCustomToolsEdit((n) => {
                        const list = sanitizeCustomTools(n.customTools);
                        const idx = list.findIndex(item => item.name === tool.name);
                        if (idx >= 0) list[idx].enabled = Boolean(checked);
                        n.customTools = list;
                    });
                },
            });
            toggle.dataset.wbCtToggle = tool.name;

            const editBtn = button(i18n('Edit'), () => { void openEditorFor(tool); }, { ghost: true, small: true });
            editBtn.dataset.wbCtEdit = tool.name;

            const delBtn = button(i18n('Delete'), () => {
                void persistCustomToolsEdit((n) => {
                    n.customTools = sanitizeCustomTools(n.customTools).filter(item => item.name !== tool.name);
                }, { toastMessage: i18nFormat('Deleted custom tool "${0}"', tool.name) });
            }, { ghost: true, danger: true, small: true });
            delBtn.dataset.wbCtDelete = tool.name;

            return h('div', { class: 'wb-ct-row', dataset: { wbCtRow: tool.name } },
                toggle,
                h('div', { class: 'wb-ct-main' },
                    h('div', { class: 'wb-ct-name-line' },
                        h('code', { class: 'wb-ct-code', text: tool.name }),
                        tool.displayName ? h('span', { class: 'wb-ct-display', text: tool.displayName }) : null),
                    tool.description ? h('div', { class: 'wb-note wb-ct-desc', text: tool.description }) : null),
                h('div', { class: 'wb-ct-acts' }, editBtn, delBtn));
        });

        const extBlock = extTools.length > 0
            ? h('div', { class: 'wb-ct-ext-list' },
                h('div', { class: 'wb-ct-ext-title', text: i18n('Extension-registered tools') }),
                h('div', { class: 'wb-list' }, extTools.map(tool => h('div', { class: 'wb-ct-row is-ext' },
                    h('div', { class: 'wb-ct-main' },
                        h('div', { class: 'wb-ct-name-line' },
                            h('code', { class: 'wb-ct-code', text: tool.name }),
                            tool.displayName ? h('span', { class: 'wb-ct-display', text: tool.displayName }) : null,
                            h('span', { class: 'wb-note', text: i18n('Registered by extension') })),
                        tool.description ? h('div', { class: 'wb-note wb-ct-desc', text: tool.description }) : null)))))
            : null;

        return h('section', { class: 'wb-ct-section', dataset: { wbCustomToolsSection: 'true' } },
            sectionTitle(i18n('Custom tools'), headerActions),
            h('p', { class: 'wb-sub wb-rules-intro', text: i18n('Enabled custom tools are mounted alongside built-in Workbench Assistant tools.') }),
            tools.length > 0
                ? h('div', { class: 'wb-list wb-ct-list' }, rows)
                : h('div', { class: 'wb-note wb-ct-empty', text: i18n('No custom tools configured. Add one or restore built-in example tools.') }),
            extBlock);
    }

    async function viewBuiltinPluginOnly() {
        try {
            await openBuiltinPresetViewer(BUILTIN_PRESET_REFS.pluginOnly, {
                deriveMode: 'jailbreak-only',
                onCopied: async (savedName) => {
                    edit(n => {
                        n.ai = n.ai || {};
                        n.ai.default = n.ai.default || {};
                        n.ai.default.preset = savedName;
                    }, aiSummary);
                    choices = null;
                    await ensureChoices();
                },
            });
        } catch (err) {
            app.toast(String(err?.message || err), { error: true });
        }
    }

    async function derivePreset(mode) {
        try {
            await openPresetDerivation(mode, { referencePreset: BUILTIN_PRESET_REFS.pluginOnly });
        } catch (err) {
            app.toast(String(err?.message || err), { error: true });
        }
    }

    function aiLabel(row) {
        if (row.key === 'ask') return translate('AI Assistant', 'wb_ai_assistant');
        return i18n(row.label || row.key);
    }

    function inheritLabelFor(field, isShared) {
        if (isShared) {
            if (field === 'connection') {
                return choices.auxiliary?.connection
                    ? i18nFormat('Follow global auxiliary model (${0})', choices.auxiliary.connection)
                    : i18n('Not selected, using Luker\'s current connection');
            }
            if (choices.auxiliary?.preset) {
                return i18nFormat('Follow global auxiliary preset (${0})', choices.auxiliary.preset);
            }
            return '';
        }
        return i18n('Follow shared settings');
    }

    function formatPresetSourceValue(rawValue) {
        return formatPluginPresetDisplayName(rawValue, {
            defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
            userNames: choices?.presets ?? null,
            translate: i18n,
        }).text;
    }

    function sourceDetail(source, field) {
        if (!source) return i18n('Not set');
        if (source.scope === 'current') {
            return field === 'connection'
                ? i18n('Luker\'s current connection')
                : i18n('Luker\'s current preset');
        }
        if (source.scope === 'auxiliary') {
            const auxDisplay = field === 'preset' ? formatPresetSourceValue(source.value) : source.value;
            return i18nFormat('Global auxiliary model · ${0}', auxDisplay);
        }
        if (source.scope === 'builtin') {
            if (field !== 'preset') return i18n('Luker\'s current connection');
            return formatPluginPresetDisplayName('', {
                defaultBuiltin: parseBuiltinPresetId(source.value) || BUILTIN_PRESET_IDS.pluginOnly,
                translate: i18n,
            }).text;
        }
        const displayValue = field === 'preset' ? formatPresetSourceValue(source.value) : source.value;
        if (source.scope === 'target') return i18nFormat('Set for this target · ${0}', displayValue);
        return i18nFormat('${0} · ${1}', i18n('Shared settings'), displayValue);
    }

    function sourceLines(sources) {
        const line = (field, label) => h('div', { class: 'wb-api-source-line' },
            h('span', { class: 'wb-api-source-key', text: label }),
            h('span', { text: sourceDetail(sources[field], field) }));
        return [line('connection', i18n('Connection')), line('preset', i18n('Preset slot'))];
    }

    function aiSelect(key, field, isShared, ariaLabel) {
        const cur = currentSettings().ai?.[key] || {};
        const selected = String(cur[field] || '').trim();
        const commitChoice = (v) => edit(n => {
            n.ai = n.ai || {};
            n.ai[key] = n.ai[key] || {};
            n.ai[key][field] = v;
        }, aiSummary);
        if (field === 'connection') {
            const options = [{ value: '', label: inheritLabelFor(field, isShared) }, ...(choices.connections || []).map(name => ({ value: name, label: name }))];
            return select(options, selected, commitChoice, { ariaLabel, follow: true });
        }
        return createGroupedPresetSelect({
            resolveModel: (val) => buildPluginGroupedPresetModel(
                globalThis.Luker?.getContext?.() ?? null,
                choices?.presets || [],
                {
                    selectedName: val,
                    mode: isShared ? 'root' : 'inherit',
                    defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
                    inheritLabel: inheritLabelFor(field, isShared),
                    ...(isShared ? {} : { includeBuiltinOverrides: [BUILTIN_PRESET_IDS.pluginOnly] }),
                    translate: i18n,
                },
            ),
            value: selected,
            onChange: commitChoice,
            ariaLabel,
            follow: true,
            translate: i18n,
        });
    }

    function aiActions() {
        return h('div', { class: 'wb-ai-actions' },
            link(i18n('View built-in plugin-only'), viewBuiltinPluginOnly),
            h('span', { class: 'wb-ai-actions-sep', text: '·' }),
            link(i18n('Derive from an existing preset'), () => derivePreset('jailbreak-only')));
    }

    function sharedBlock() {
        return h('div', { class: 'wb-ai-shared' },
            h('div', { class: 'wb-ai-block-title', text: i18n('Shared') }),
            h('div', { class: 'wb-ai-shared-grid' },
                fieldKey('sharedConnection', h('label', { class: 'wb-ai-field' },
                    h('span', { class: 'wb-ai-field-label', text: i18n('Connection profile') }),
                    aiSelect('default', 'connection', true, i18n('Shared connection profile')))),
                fieldKey('sharedPreset', h('label', { class: 'wb-ai-field' },
                    h('span', { class: 'wb-ai-field-label', text: i18n('Generation preset') }),
                    aiSelect('default', 'preset', true, i18n('Shared generation preset'))))),
            aiActions());
    }

    function aiRow(row) {
        const s = currentSettings();
        const own = s.ai?.[row.key] || {};
        const shared = s.ai?.default || {};
        const auxiliary = choices.auxiliary || {};
        const sources = resolveAiRow({
            own,
            shared,
            auxiliary,
            fallbackConnection: { scope: 'current' },
            fallbackPreset: { scope: 'builtin', value: BUILTIN_PRESET_REFS.pluginOnly },
        });
        const label = aiLabel(row);
        return h('tr', null,
            h('td', null,
                dot(row.tone),
                h('span', { text: label }),
                h('div', { class: 'wb-api-source-inline' }, sourceLines(sources))),
            h('td', null, aiSelect(row.key, 'connection', false, i18nFormat('${0} connection profile', label))),
            h('td', null, aiSelect(row.key, 'preset', false, i18nFormat('${0} generation preset', label))),
            h('td', { class: 'wb-api-source' }, sourceLines(sources)));
    }

    function targetsBlock() {
        const rows = activeRows();
        if (!rows.length) return null;
        return fieldKey('targetOverrides', h('details', {
            class: 'wb-ai-targets',
            open: targetsOpen || null,
            onToggle: (event) => { targetsOpen = event.target.open; },
        },
        h('summary', { class: 'wb-ai-targets-summary' },
            h('span', { text: rows.length === 1 ? i18n('Set individually (1 target)') : i18nFormat('Set individually (${0} targets)', rows.length) })),
        h('table', { class: 'wb-api wb-api-targets' },
            h('thead', null, h('tr', null,
                h('th', { text: i18n('Used for') }),
                h('th', { text: i18n('Connection profile') }),
                h('th', { text: i18n('Generation preset') }),
                h('th', { text: i18n('Current source') }))),
            h('tbody', null, rows.map(aiRow)))));
    }

    function auxiliaryCard() {
        const auxConn = String(choices?.auxiliary?.connection || '').trim();
        const auxPreset = String(choices?.auxiliary?.preset || '').trim();
        const curConn = String(choices?.currentConnection || '').trim();
        const hasNamedCur = Boolean(curConn) && Array.isArray(choices?.connections) && choices.connections.includes(curConn);
        const connText = auxConn
            ? i18nFormat('Global auxiliary model: ${0}', auxConn)
            : (hasNamedCur
                ? i18nFormat('Following current connection (${0})', curConn)
                : i18n('Follow current main chat model'));
        const presetText = auxPreset
            ? i18nFormat('Auxiliary preset override: ${0}', auxPreset)
            : i18n('Built-in clean tool template (zero setup)');
        const hasApiPage = typeof app.hasPage === 'function' ? app.hasPage('api') : typeof app.go === 'function';
        return h('div', { class: 'wb-aux-card' },
            h('div', { class: 'wb-aux-card-body' },
                h('div', { class: 'wb-aux-card-title', text: i18n('Global auxiliary model source') }),
                h('div', { class: 'wb-aux-card-meta', text: `${connText} · ${presetText}` })),
            hasApiPage && typeof app.go === 'function'
                ? h('div', { class: 'wb-aux-card-acts' },
                    button(i18n('Manage in API Settings'), () => app.go('api'), { iconName: 'plug', className: 'is-sm' }))
                : (typeof app.openConnectionManager === 'function'
                    ? h('div', { class: 'wb-aux-card-acts' },
                        button(i18n('Open Connection Manager'), () => app.openConnectionManager(), { iconName: 'plug', className: 'is-sm' }))
                    : null));
    }

    function aiSection() {
        const errs = Object.values(choices?.errors || {}).filter(Boolean);
        return h('section', null,
            sectionTitle(i18n('AI used inside Workbench'), testing ? h('span', { class: 'wb-note', text: i18n('Testing…') }) : link(i18n('Test default'), () => test())),
            aiSummary.el,
            errs.length ? h('p', { class: 'wb-msg-error', text: errs.join(' · ') }) : null,
            !choices
                ? loading(i18n('Reading connection profiles…'))
                : h('div', null, auxiliaryCard(), sharedBlock(), targetsBlock()));
    }

    async function test() {
        testing = 'running';
        paint();
        try {
            const ms = await app.source.aiTest('ask');
            app.toast(i18nFormat('Connection OK, took ${0}s', (ms / 1000).toFixed(1)));
        } catch (err) {
            app.toast(i18nFormat('Connection failed: ${0}', String(err?.message || err)), { error: true, duration: 6000 });
        }
        testing = '';
        paint();
    }

    function qaSection() {
        const s = currentSettings();
        const customPrompt = String(s.ask?.systemPrompt || '');
        const promptInput = h('textarea', {
            class: 'wb-input',
            rows: 3,
            value: customPrompt,
            placeholder: i18n('Leave blank to use the built-in Workbench Assistant prompt'),
            'aria-label': i18n('Custom system prompt override'),
            onChange: (event) => {
                const nextVal = String(event.target.value || '');
                edit(n => {
                    n.ask = n.ask || {};
                    n.ask.systemPrompt = nextVal;
                }, qaSummary);
                prompts = null;
                void loadPrompts();
            },
        });
        promptInput.value = customPrompt;
        return h('section', null,
            sectionTitle(translate('AI Assistant', 'wb_ai_assistant')),
            qaSummary.el,
            h('div', { class: 'wb-list' },
                fieldKey('qaSystemPrompt', setRow(
                    i18n('Custom system prompt override'),
                    i18n('Leave empty to always use the live built-in system prompt.'),
                    promptInput,
                ))));
    }

    function modeAndEntrySection() {
        const entry = resolvedEntryMode();
        const uiMode = typeof app.uiMode === 'function'
            ? app.uiMode()
            : (currentSettings().uiMode === 'simple' ? 'simple' : 'advanced');
        return h('section', null,
            sectionTitle(i18n('Interface & entry')),
            h('div', { class: 'wb-list' },
                setRow(
                    i18n('Interface mode'),
                    i18n('Simple keeps everyday setups up front. Switching modes never changes your feature settings'),
                    segmented(
                        [
                            { value: 'simple', label: i18n('Easy') },
                            { value: 'advanced', label: i18n('Expert') },
                        ],
                        uiMode,
                        (v) => {
                            if (typeof app.setUiMode === 'function') {
                                void Promise.resolve(app.setUiMode(v))
                                    .catch((err) => {
                                        app.toast?.(String(err?.message || err), { error: true });
                                    })
                                    .finally(() => {
                                        if (el.isConnected) paint();
                                    });
                            } else {
                                edit(n => { n.uiMode = v === 'simple' ? 'simple' : 'advanced'; });
                                paint();
                            }
                        },
                        { ariaLabel: i18n('Interface mode') },
                    ),
                ),
                setRow(
                    i18n('Quick entry style'),
                    i18n('Switch immediately without reload. Wand menu and shortcut always remain available'),
                    select(
                        [
                            { value: 'topbar', label: i18n('Top bar icon') },
                            { value: 'pill', label: i18n('Bottom-right floating pill') },
                            { value: 'menu', label: i18n('Wand menu and shortcut only') },
                        ],
                        entry,
                        (v) => {
                            if (typeof app.setEntryMode === 'function') app.setEntryMode(v);
                            else edit(n => { n.entryMode = v; n.pill = v === 'pill'; });
                            paint();
                        },
                        { ariaLabel: i18n('Quick entry style') },
                    ),
                )));
    }

    function paint() {
        destroyLukerSelectsIn(el);
        clear(el);
        liveSettings = JSON.parse(JSON.stringify(app.settings() || {}));
        const s = currentSettings();
        const aiSec = aiSection();
        const qaSec = qaSection();
        const packsBtn = typeof app.openPresetPackModal === 'function'
            ? (() => {
                const btn = button(i18n('Preset packs'), () => { void app.openPresetPackModal({ kind: 'bundle' }); }, { ghost: true, small: true, iconName: 'download' });
                btn.dataset.wbOpenPresetPacks = 'true';
                return btn;
            })()
            : null;
        put(el,
            h('div', { class: 'wb-home-title-row' },
                h('h2', { class: 'wb-h2', text: i18n('Settings') }),
                packsBtn),
            modeAndEntrySection(),
            aiSec,
            promptSection(),
            qaSec,
            skillsSection(),
            customToolsSection(),
            h('section', null,
                sectionTitle(i18n('Window')),
                h('div', { class: 'wb-list' },
                    setRow(i18n('Workbench default size'), null, select([{ value: 'small', label: i18n('Small window') }, { value: 'large', label: i18n('Large window') }], s.defaultSize === 'large' ? 'large' : 'small', (v) => { const next = v === 'large' ? 'large' : 'small'; edit(n => { n.defaultSize = next; }); app.setWindowSize?.(next); paint(); }, { ariaLabel: i18n('Workbench default size') })),
                    setRow(i18n('Run panel'), null, checkRow({ checked: getRunDockPrefs().autoOpen !== false, label: i18n('Open automatically on run'), onChange: (v) => { setRunDockPrefs({ autoOpen: Boolean(v) }); paint(); } })),
                    setRow(i18n('Run panel default size'), null, select([{ value: 'small', label: i18n('Small window') }, { value: 'large', label: i18n('Large window') }], getRunDockPrefs().defaultSize === 'large' ? 'large' : 'small', (v) => { setRunDockPrefs({ defaultSize: v === 'large' ? 'large' : 'small' }); paint(); }, { ariaLabel: i18n('Run panel default size') })),
                    (() => {
                        const globalNotif = readGlobalNotif();
                        lastGlobalNotifEnabled = Boolean(globalNotif.enabled);
                        const checked = s.backgroundSystemNotification !== false;
                        const toggle = checkRow({
                            checked,
                            disabled: !globalNotif.enabled,
                            label: i18n('Notify in background'),
                            onChange: (v) => {
                                edit(n => { n.backgroundSystemNotification = Boolean(v); });
                                paint();
                            },
                        });
                        toggle.dataset.wbSetting = 'background-system-notification';
                        const noteContent = globalNotif.enabled
                            ? i18n('Send a system notification when AI Assistant or Image Studio finishes while Luker is in the background. In-app notices always remain active.')
                            : (() => {
                                const guideLink = link(i18n('Open User Settings'), () => {
                                    app.openUserSettingsNotifications?.();
                                });
                                guideLink.dataset.wbAction = 'open-user-settings-notifications';
                                return h('span', null,
                                    i18n('Enable "Generation Complete Notification" in User Settings first to allow system notifications. In-app notices always remain active.'),
                                    ' ',
                                    guideLink);
                            })();
                        return setRow(i18n('Background system notifications'), noteContent, toggle);
                    })(),
                    setRow(i18n('Shortcut'), i18n('Can also be opened from the wand menu'), select([{ value: 'alt+w', label: 'Alt + W' }, { value: '', label: i18n('No shortcut') }], s.hotkey ?? 'alt+w', (v) => edit(n => { n.hotkey = v; }), { ariaLabel: i18n('Shortcut') })),
                    setRow(i18n('Window and entry position'), i18n('Drag the title bar to move, the bottom-right corner to resize, double-click the title bar to maximize'), button(i18n('Reset position'), () => { app.resetWindowPosition?.(); resetRunDockPosition(); app.toast(i18n('Window position restored')); }, { className: 'is-sm' })))),
            rulesSection());
        aiSummary.bindScope(aiSec);
        aiSummary.update();
        qaSummary.bindScope(qaSec);
        qaSummary.update();
    }

    function rulesSection() {
        const s = app.settings();
        const dismissedCount = Object.keys(s.dismissed || {}).length;
        const rules = listRules(app.suggestRuleProviders?.() || []);
        return h('section', { id: 'wb-rules' },
            sectionTitle(i18n('Suggestions'), dismissedCount ? link(i18nFormat('Restore ${0} ignored', dismissedCount), () => { edit(n => { n.dismissed = {}; }); paint(); }) : null),
            h('p', { class: 'wb-sub wb-rules-intro' }, i18n('These are fixed rules that check memory graph, orchestration, preset and character card data locally. '), h('b', { text: i18n('No AI call, no tokens spent') }), i18n('. Checked when the workbench opens and after every reply. The AI is only called when you click "Have the AI look".')),
            h('div', { class: 'wb-list' }, rules.map(rule => h('div', { class: 'wb-rule' },
                dot(rule.tone),
                h('div', { class: 'wb-rule-main' }, h('div', { text: rule.name }), h('div', { class: 'wb-note', text: rule.when })),
                checkRow({ checked: s.rules?.[rule.id] ?? rule.defaultOn, ariaLabel: rule.name, onChange: (v) => edit(n => { n.rules = n.rules || {}; n.rules[rule.id] = v; }) })))));
    }

    async function loadPrompts() {
        const ver = ++promptsVersion;
        const rows = activeRows();
        const out = {};
        for (const r of rows) {
            try {
                const info = await app.source.promptInfo(r.key);
                if (ver !== promptsVersion) return;
                out[r.key] = info;
            } catch (err) {
                if (ver !== promptsVersion) return;
                out[r.key] = { from: i18n('Unreadable'), custom: false, text: String(err?.message || err) };
            }
        }
        if (ver !== promptsVersion) return;
        prompts = out;
        paint();
    }

    function promptSection() {
        const rows = activeRows().map(r => {
            const p = prompts?.[r.key];
            return h('details', { class: 'wb-prompt' },
                h('summary', null,
                    dot(r.tone),
                    h('span', { class: 'wb-prompt-name', text: r.label }),
                    h('span', { class: 'wb-note wb-prompt-from', text: p ? `${p.from}${p.custom ? i18n(' (edited by you)') : ''}` : i18n('Reading data…') })),
                p ? h('pre', { class: 'wb-prompt-text', text: p.text || i18n('(empty)') }) : null);
        });
        return h('section', null,
            sectionTitle(i18n('Prompts')),
            h('div', { class: 'wb-list' }, rows));
    }

    function setRow(name, note, control) {
        const noteEl = note instanceof Node
            ? h('div', { class: 'wb-note' }, note)
            : (note ? h('div', { class: 'wb-note', text: note }) : null);
        return h('div', { class: 'wb-setrow' }, h('div', null, h('div', { class: 'wb-setrow-name', text: name }), noteEl), control);
    }

    return {
        el,
        show(opts = {}) {
            liveSettings = null;
            paint();
            ensureChoices();
            void loadAvailableSkills({ force: true });
            void loadPrompts();
            if (opts.scrollTo === 'rules') {
                requestAnimationFrame(() => {
                    scrollChildIntoView(el.closest('.wb-main'), el.querySelector('#wb-rules'), {
                        block: 'start',
                        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
                    });
                });
            }
        },
        onSnapshot() {
            if (isLukerSelectActive(el)) {
                return;
            }
            liveSettings = null;
            choicesVersion++;
            choices = null;
            if (el.isConnected) {
                const nextGlobalNotifEnabled = Boolean(readGlobalNotif().enabled);
                if (lastGlobalNotifEnabled !== nextGlobalNotifEnabled) {
                    paint();
                }
                void ensureChoices();
            }
        },
        onRegistryUpdate() {
            if (isLukerSelectActive(el)) {
                return;
            }
            liveSettings = null;
            promptsVersion++;
            choicesVersion++;
            skillsVersion++;
            prompts = null;
            choices = null;
            availableSkills = null;
            if (el.isConnected) {
                ensureChoices();
                void loadAvailableSkills();
                loadPrompts();
                paint();
            }
        },
        onUiModeChange() {
            if (!el.isConnected) return;
            if (!prompts) loadPrompts();
            paint();
        },
        destroy() {
            hostDoc?.removeEventListener?.('change', onGlobalNotificationControlEvent);
            hostDoc?.removeEventListener?.('input', onGlobalNotificationControlEvent);
            destroyLukerSelectsIn(el);
            unsubDockPrefs?.();
            aiSummary.destroy();
            qaSummary.destroy();
        },
    };
}
