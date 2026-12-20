// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Profile setup: preset library, workflow structure, tools, skills and the
// lorebook filter. Structure edits go into the draft; preset actions and
// custom tools apply right away, like their counterparts in the orchestrator.

import { h, clear, put } from '../../../../lens-shared/util.js';
import { selectInput as sharedSelectInput } from '../../../../lens-shared/ui.js';
import { createLukerSelect, destroyLukerSelectsIn, isLukerSelectActive } from '../../../../lens-shared/select.js';
import { createBehaviorSummary } from '../../../../lens-shared/behavior-summary.js';
import { i18n, i18nFormat, modeInfo, MODE_IDS, toolGroupName, toolName } from '../i18n.js';
import { button, iconButton, checkRow, switchControl, sectionTitle, emptyState } from '../ui/components.js';
import {
    PROFILE, addAgendaAgent, addNode, addPresetEntry, addStage, addSubAgent,
    buildAgendaFinalAgentSelectModel, moveNode, moveStage,
    removeAgendaAgent, removeNode, removePresetEntry, removeStage, removeSubAgent, setDefaultTools,
    setNodeProp, setStageProp, withToolFlag,
} from '../model/edit.js';
import { buildOrchToolsSummary, buildOrchLorebookFilterSummary } from '../model/behavior-summary-models.js';
import { renderMemoryConflictCard } from './conflict-guard.js';

const TOOL_GROUPS = [
    { id: 'note', verbs: ['open', 'close'] },
    { id: 'chat', verbs: ['read_range', 'search'] },
    { id: 'lorebook', verbs: ['world_book_list', 'list', 'search', 'get'] },
];
const DIRECTOR_GROUPS = [
    { id: 'collab', verbs: ['dispatch_subagent', 'dispatch_inline_subagent'] },
    { id: 'message', verbs: ['write_message', 'apply_message_patches'] },
];

export const isEditing = (el) => isLukerSelectActive(el, { includeFocus: true })
    || (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '') && el.contains(document.activeElement));

export function textInput(value, onCommit, { placeholder = '', type = 'text', disabled = false, onInput = null } = {}) {
    return h('input', {
        class: 'ol-input',
        type,
        value: value ?? '',
        placeholder,
        disabled,
        ...(typeof onInput === 'function' ? { onInput: (event) => onInput(event.target.value) } : {}),
        onChange: (event) => onCommit(event.target.value),
    });
}

export function textArea(value, onCommit, { rows = 4, disabled = false, onInput = false } = {}) {
    const props = { class: 'ol-textarea', rows, disabled };
    if (typeof onInput === 'function') {
        props.onInput = (event) => onInput(event.target.value);
        props.onChange = (event) => onCommit(event.target.value);
    } else {
        props[onInput ? 'onInput' : 'onChange'] = (event) => onCommit(event.target.value);
    }
    const el = h('textarea', props);
    el.value = value ?? '';
    return el;
}

export function selectInput(options, value, onChange, { disabled = false, ariaLabel = '' } = {}) {
    return sharedSelectInput(options, value, onChange, {
        className: 'ol-select',
        disabled,
        ariaLabel,
        translate: i18n,
    });
}

export const formRow = (label, control) => h('label', { class: 'ol-form-row' }, h('span', { text: label }), control);

export function createSetupView(app) {
    const el = h('div', { class: 'ol-setup' });
    let quiet = false;
    let inventory = null;

    const target = () => app.snapshot()?.target || null;
    const profile = () => app.drafts.profile();
    const mode = () => target()?.mode || '';
    const editable = () => app.canEdit();
    const fail = (err) => app.notify(String(err?.message || err), { error: true });

    function structure(fn) {
        try {
            app.drafts.setProfile(fn(profile()));
        } catch (err) {
            fail(err);
        }
    }
    /** Text commits leave the DOM alone, so the control the user clicked next still exists. */
    function commit(agentId, field, value) {
        quiet = true;
        try {
            app.drafts.set(agentId, field, value);
        } catch (err) {
            fail(err);
        } finally {
            quiet = false;
        }
    }
    const jsonOf = (agentId, field) => {
        const text = app.drafts.get(agentId, field);
        return text ? JSON.parse(text) : null;
    };

    async function action(fn, done = '', { reloadAfter = true } = {}) {
        try {
            const result = await fn();
            if (result === false) return;
            if (done) app.notify(done);
            if (reloadAfter) await app.reload();
        } catch (err) {
            fail(err);
        }
    }
    function cleanDrafts() {
        if (!app.drafts.count()) return true;
        app.notify(i18n('Save or discard your edits first.'), { error: true });
        return false;
    }
    const confirmDanger = async (title, text, label) => Boolean(await app.dialog.ask(title, h('p', { class: 'ol-dialog-text', text }), [{ label: i18n('Cancel'), value: '' }, { label, value: 'yes', danger: true }]));

    function pickFile() {
        return new Promise((resolve) => {
            const input = h('input', { type: 'file', accept: '.json,application/json', hidden: true });
            let settled = false;
            let focusTimer = 0;
            const settle = (value) => {
                if (settled) return;
                settled = true;
                clearTimeout(focusTimer);
                globalThis.removeEventListener('focus', onFocus, true);
                input.remove();
                resolve(value);
            };
            const onFocus = () => {
                clearTimeout(focusTimer);
                focusTimer = setTimeout(() => settle(null), 300);
            };
            input.addEventListener('change', async () => {
                try {
                    settle(input.files?.[0] ? await input.files[0].text() : null);
                } catch {
                    settle(null);
                }
            });
            input.addEventListener('cancel', () => settle(null));
            globalThis.addEventListener('focus', onFocus, true);
            document.body?.appendChild(input);
            input.click();
        });
    }

    function invalidateInventory() {
        inventory = null;
    }

    // ----- Preset bar -------------------------------------------------------
    function presetBar(t) {
        const presets = app.source.presets;
        if (t.mode === 'single') {
            return h('div', { class: 'ol-setup-bar' }, button(i18n('Reset Prompts to Defaults'), async () => {
                if (await confirmDanger(i18n('Reset Prompts to Defaults'), i18n('Reset the single-agent system prompt and user prompt template to defaults? This will overwrite the current values.'), i18n('Reset'))) {
                    await action(() => presets.resetSingle(), i18n('Single-agent prompts reset to defaults.'));
                }
            }, { className: 'ol-btn-sm' }));
        }
        if (t.scope === 'chat') return null;
        const list = presets.list(t);
        const encode = (scope, id) => `${scope}:${id}`;
        const runLibraryAction = async (fn, done = '') => {
            let reloaded = false;
            let actionFailed = false;
            const dispose = presets.onDesiredChange?.(async () => {
                reloaded = true;
                await app.reload();
            });
            try {
                await action(async () => {
                    try {
                        return await fn();
                    } catch (err) {
                        actionFailed = true;
                        throw err;
                    }
                }, done, { reloadAfter: false });
                if (!reloaded || actionFailed) await app.reload();
            } finally {
                if (typeof dispose === 'function') dispose();
                else presets.onDesiredChange?.(null);
            }
        };
        const presetOptions = [
            ...list.character.map(p => ({ value: encode('character', p.id), label: p.name, group: i18n('This character') })),
            ...list.global.map(p => ({ value: encode('global', p.id), label: p.name, group: i18n('General') })),
        ];
        const select = createLukerSelect({
            options: presetOptions,
            value: encode(t.scope, t.presetId),
            className: 'ol-select',
            selectClassName: '',
            ariaLabel: i18n('Orchestration profile'),
            translate: i18n,
            onChange: async (rawVal) => {
                const str = String(rawVal || '');
                const sep = str.indexOf(':');
                const selScope = sep >= 0 ? str.slice(0, sep) : 'global';
                const selId = sep >= 0 ? str.slice(sep + 1) : str;
                await runLibraryAction(() => presets.select(t, selScope, selId));
            },
        });
        const named = (titleText, initial, run) => async () => {
            const name = await app.promptText(titleText, initial);
            if (!name) return;
            await runLibraryAction(() => run(name));
        };
        const onCard = t.scope === 'character';
        return h('div', { class: 'ol-setup-bar' }, select,
            iconButton('plus', i18n('New'), named(i18n('Enter a name for the new preset'), '', name => presets.create(t, name)), { className: 'ol-iconbtn-sm' }),
            iconButton('copy', i18n('Duplicate'), named(i18n('Enter a name for the new preset'), '', name => presets.duplicate(t, name)), { className: 'ol-iconbtn-sm' }),
            iconButton('pen', i18n('Rename'), named(i18n('Rename'), app.snapshot().presetName, name => presets.rename(t, name)), { className: 'ol-iconbtn-sm' }),
            iconButton('trash', i18n('Delete'), async () => {
                if (!await confirmDanger(i18n('Delete'), i18nFormat('Delete preset "${0}"?', app.snapshot().presetName), i18n('Delete'))) return;
                await runLibraryAction(async () => {
                    await presets.remove(t);
                    app.drafts.discardTarget?.(t);
                });
            }, { className: 'ol-iconbtn-sm' }),
            button(i18n('Import'), async () => {
                try {
                    const text = await pickFile();
                    if (!text) return;
                    const parsed = presets.parseImport(t, text);
                    const name = await app.promptText(i18n('Enter a name for the imported preset'), parsed.defaultName);
                    if (!name) return;
                    await runLibraryAction(() => presets.importParsed(t, parsed, name), i18n('Imported preset.'));
                } catch (err) { fail(err); }
            }, { className: 'ol-btn-sm ol-btn-ghost' }),
            button(i18n('Export'), () => action(() => presets.exportActive(t), i18n('Exported preset.')), { className: 'ol-btn-sm ol-btn-ghost' }),
            onCard ? button(i18n('Save To Global'), () => action(async () => {
                const screenProfile = profile();
                await presets.saveToGlobal(t, screenProfile);
                app.drafts.discardTarget?.(t);
            }, i18n('Global orchestration profile saved.')), { className: 'ol-btn-sm ol-btn-ghost' }) : null,
            !onCard && t.avatar ? button(i18n('Save To Character Override'), () => action(async () => {
                const screenProfile = profile();
                const saved = await presets.saveToCharacter(t, screenProfile);
                if (saved === false) return false;
                app.drafts.discardTarget?.(t);
                return true;
            }, i18n('Character orchestration override saved.')), { className: 'ol-btn-sm ol-btn-ghost' }) : null,
            onCard ? button(i18n('Clear presets from this card'), async () => {
                if (await confirmDanger(i18n('Clear presets from this card'), i18n('Clear presets from this card'), i18n('Delete'))) {
                    await action(async () => {
                        await presets.clearCharacter(t);
                        app.drafts.discardTarget?.(t);
                    }, i18n('Character orchestration override removed.'));
                }
            }, { className: 'ol-btn-sm ol-btn-ghost' }) : null,
            app.canAi?.() ? button(i18n('Open AI Iteration Studio'), () => { if (cleanDrafts()) app.openAi?.(); }, { className: 'ol-btn-sm ol-btn-ghost', iconName: 'sparkle' }) : null,
            app.source.openSkillManager ? button(i18n('Manage skills...'), async () => {
                await app.source.openSkillManager();
                invalidateInventory();
                render(true);
            }, { className: 'ol-btn-sm ol-btn-ghost' }) : null);
    }

    function pinRow(t) {
        if (!t.avatar) return null;
        const options = [{ value: '', label: i18n('None') }, ...MODE_IDS.filter(id => id !== 'single').map(id => ({ value: id, label: modeInfo(id).label }))];
        return formRow(i18n('Mode pinned to this card'), selectInput(options, app.snapshot().cardPinnedMode || '', value => action(() => app.source.presets.pinMode(t, value))));
    }

    // ----- Tools ------------------------------------------------------------
    function customNames() {
        const own = customTools().map(tool => String(tool?.name || ''));
        const registry = (app.source.customToolEditor?.registry() || []).map(tool => String(tool?.name || tool));
        return [...new Set([...own, ...registry])].filter(Boolean);
    }

    function toolGrid(tools, onChange, m) {
        const value = tools || {};
        const flag = (id, label, checked) => checkRow({ checked, label, onChange: (on) => onChange(id, on) });
        const groups = [...TOOL_GROUPS, ...(m === 'director' ? DIRECTOR_GROUPS : [])];
        return h('div', { class: 'ol-setup-tools' },
            groups.map(group => h('div', { class: 'ol-setup-toolgroup' },
                h('span', { class: 'ol-setup-toolhead', text: toolGroupName(group.id) }),
                group.verbs.map(verb => flag(`${group.id}.${verb}`, toolName(`${group.id}_${verb}`), Boolean(value[group.id]?.[verb]))))),
            customNames().length ? h('div', { class: 'ol-setup-toolgroup' },
                h('span', { class: 'ol-setup-toolhead', text: i18n('Custom tools') }),
                customNames().map(name => flag(`custom.${name}`, name, value.custom?.[name] !== false))) : null);
    }

    function countToolOverrides(m, p) {
        const ids = [];
        if (m === 'spec') {
            for (const stage of Array.isArray(p?.spec?.stages) ? p.spec.stages : []) {
                for (const node of Array.isArray(stage?.nodes) ? stage.nodes : []) {
                    const id = typeof node === 'string' ? node : String(node?.id || node?.preset || '');
                    if (id && !ids.includes(id)) ids.push(id);
                }
            }
        } else if (m === 'agenda') {
            for (const id of Object.keys(p?.agents || {})) {
                if (id) ids.push(id);
            }
        } else if (m === 'director') {
            ids.push('main');
            for (const sub of Array.isArray(p?.subAgents) ? p.subAgents : []) {
                const id = String(sub?.id || '');
                if (id) ids.push(id);
            }
        }
        const agentOverrideCount = ids.filter(id => jsonOf(id, 'tools') !== null).length;
        return { agentOverrideCount, totalAgents: ids.length };
    }

    const toolsSummary = createBehaviorSummary({
        id: 'orch-default-tools',
        ariaLabel: i18n('Default tools summary'),
        build: () => {
            const t = target();
            if (!t || t.mode === 'loop' || t.mode === 'single') {
                return { tone: 'dormant', rows: [] };
            }
            const m = t.mode;
            const slot = m === 'spec' ? 'spec/defaultTools' : m === 'agenda' ? 'defaultTools' : 'tools';
            const { agentOverrideCount, totalAgents } = countToolOverrides(m, profile() || {});
            return buildOrchToolsSummary({
                mode: m,
                defaultTools: jsonOf(PROFILE, slot),
                agentOverrideCount,
                totalAgents,
                customToolNames: customNames(),
            });
        },
    });

    const lorebookSummary = createBehaviorSummary({
        id: 'orch-lorebook-filter',
        ariaLabel: i18n('Lorebook filter summary'),
        build: () => {
            const t = target();
            if (!t || t.mode === 'single') {
                return { tone: 'dormant', rows: [] };
            }
            const slot = t.mode === 'spec' ? 'spec/lorebookFilter' : 'lorebookFilter';
            const value = jsonOf(PROFILE, slot) || {};
            return buildOrchLorebookFilterSummary({
                bookPattern: value.bookPattern,
                entryPattern: value.entryPattern,
            });
        },
    });

    function defaultToolsSection(t) {
        const m = t.mode;
        if (m === 'loop' || m === 'single') return null;
        const slot = m === 'spec' ? 'spec/defaultTools' : m === 'agenda' ? 'defaultTools' : 'tools';
        const tools = jsonOf(PROFILE, slot);
        const clearOverrides = m !== 'director';
        const edit = app.source.edit;
        const grid = toolGrid(tools || {}, (id, on) => {
            commit(PROFILE, slot, JSON.stringify(withToolFlag(jsonOf(PROFILE, slot) || {}, id, on)));
            toolsSummary.update();
        }, m);
        grid.dataset.fieldKey = 'defaultTools';
        return h('section', { class: 'ol-setup-section' },
            sectionTitle(i18n('Default tools'), h('span', { class: 'ol-insp-actions' },
                button(i18n('Enable all'), () => structure(p => setDefaultTools(m, p, edit.allTools(m, true))), { className: 'ol-btn-sm ol-btn-ghost' }),
                button(i18n('Disable all'), () => structure(p => setDefaultTools(m, p, m === 'director' ? edit.allTools(m, false) : null, { clearOverrides })), { className: 'ol-btn-sm ol-btn-ghost' }))),
            toolsSummary.el,
            grid);
    }

    function agentExtras(agentIdOrGetter, t, { tools = true, skills = true, inherit = null } = {}) {
        const getId = typeof agentIdOrGetter === 'function' ? agentIdOrGetter : () => agentIdOrGetter;
        const current = tools ? jsonOf(getId(), 'tools') : null;
        return [
            tools ? h('div', { class: 'ol-setup-override' },
                switchControl(i18n('Override default tools'), current !== null, (on) => {
                    const seed = inherit?.() || app.source.edit.baseTools();
                    app.drafts.set(getId(), 'tools', on ? JSON.stringify(seed) : '');
                }),
                current ? toolGrid(current, (id, on) => commit(getId(), 'tools', JSON.stringify(withToolFlag(jsonOf(getId(), 'tools') || {}, id, on))), t.mode) : null) : null,
            skills ? skillChips(getId, 'skills', t) : null,
        ];
    }

    function modeSkillSlot(m) {
        return m === 'spec' ? 'spec/skills' : 'skills';
    }

    function skillChips(agentIdOrGetter, field, t) {
        const getId = typeof agentIdOrGetter === 'function' ? agentIdOrGetter : () => agentIdOrGetter;
        const skills = app.source.skills;
        if (!skills) return null;
        const host = h('div', { class: 'ol-setup-chips' });
        inventory ||= Promise.resolve(skills.inventory({ force: true }));
        const slot = modeSkillSlot(t.mode);
        const read = (id, key) => {
            const value = jsonOf(id, key);
            return { visible: Array.isArray(value?.visible) ? value.visible : [], deny: Array.isArray(value?.deny) ? value.deny : [] };
        };
        inventory.then((list) => {
            if (!host.isConnected) return;
            skills.mount(host, {
                value: read(getId(), field),
                inheritFrom: getId() === PROFILE ? undefined : read(PROFILE, slot),
                availableSkills: list,
                onChange: next => commit(getId(), field, JSON.stringify({ visible: next.visible, deny: next.deny })),
            });
        }).catch(fail);
        return host;
    }

    // ----- Spec ------------------------------------------------------------
    function specSection(t) {
        const p = profile();
        const stages = Array.isArray(p.spec?.stages) ? p.spec.stages : [];
        const presetIds = Object.keys(p.presets || {});
        const presetOptions = presetIds.map(id => ({ value: id, label: id }));
        const disabled = !editable();
        const moveButtons = (index, length, fn) => [
            iconButton('chevronUp', i18n('Move up'), () => structure(q => fn(q, -1)), { className: 'ol-iconbtn-sm', disabled: disabled || index === 0 }),
            iconButton('chevronDown', i18n('Move down'), () => structure(q => fn(q, 1)), { className: 'ol-iconbtn-sm', disabled: disabled || index === length - 1 }),
        ];
        const nodeEl = (node, si, ni, nodes) => {
            const raw = typeof node === 'string' ? { id: node, preset: node, type: 'worker', userPromptTemplate: '' } : node;
            const nodeRef = { id: raw.id };
            const nameSpan = h('span', { class: 'ol-setup-name', text: raw.id });
            const set = (key, value) => {
                if (key === 'id') {
                    const prevId = nodeRef.id;
                    nodeRef.id = value;
                    nameSpan.textContent = value;
                    quiet = true;
                    structure(q => setNodeProp(q, si, ni, key, value));
                    quiet = false;
                    if (prevId !== value && !isEditing(el)) render(true);
                    return;
                }
                quiet = true;
                structure(q => setNodeProp(q, si, ni, key, value));
                quiet = false;
            };
            return h('details', { class: 'ol-setup-node', dataset: { detailKey: `spec-node:${si}:${ni}` } },
                h('summary', null, nameSpan, h('span', { class: 'ol-spacer' }),
                    moveButtons(ni, nodes.length, (q, d) => moveNode(q, si, ni, d)),
                    iconButton('trash', i18n('Delete'), () => structure(q => removeNode(q, si, ni)), { className: 'ol-iconbtn-sm', disabled })),
                h('div', { class: 'ol-form' },
                    formRow(i18n('Node ID'), textInput(raw.id, v => set('id', v), { disabled })),
                    formRow(i18n('Agent preset'), selectInput(presetOptions, raw.preset, v => set('preset', v), { disabled })),
                    formRow(i18n('Node type'), selectInput([{ value: 'worker', label: i18n('Worker') }, { value: 'review', label: i18n('Review') }], raw.type || 'worker', v => set('type', v), { disabled })),
                    formRow(i18n('Task template'), textArea(raw.userPromptTemplate, v => set('userPromptTemplate', v), { disabled })),
                    agentExtras(() => nodeRef.id, t, { inherit: () => jsonOf(PROFILE, 'spec/defaultTools') })));
        };
        const stageEl = (stage, si) => {
            const nodes = Array.isArray(stage.nodes) ? stage.nodes : [];
            const set = (key, value) => { quiet = true; structure(q => setStageProp(q, si, key, value)); quiet = false; };
            return h('div', { class: 'ol-setup-stage' },
                h('div', { class: 'ol-setup-stagehead' },
                    textInput(stage.id, v => set('id', v), { disabled }),
                    selectInput([{ value: 'serial', label: i18n('In order') }, { value: 'parallel', label: i18n('At once') }], stage.mode || 'serial', v => set('mode', v), { disabled }),
                    h('span', { class: 'ol-spacer' }),
                    moveButtons(si, stages.length, (q, d) => moveStage(q, si, d)),
                    iconButton('trash', i18n('Delete'), () => structure(q => removeStage(q, si)), { className: 'ol-iconbtn-sm', disabled })),
                nodes.map((node, ni) => nodeEl(node, si, ni, nodes)),
                button(i18n('Add node'), () => structure(q => addNode(q, si)), { iconName: 'plus', className: 'ol-btn-sm ol-btn-ghost', disabled }));
        };
        const library = presetIds.map(id => h('details', { class: 'ol-setup-node', dataset: { detailKey: `spec-preset:${id}` } },
            h('summary', null, h('span', { class: 'ol-setup-name', text: id }), h('span', { class: 'ol-spacer' }),
                iconButton('trash', i18n('Delete'), () => structure(q => removePresetEntry(q, id)), { className: 'ol-iconbtn-sm', disabled })),
            h('div', { class: 'ol-form' },
                formRow(i18n('Role prompt'), textArea(p.presets[id]?.systemPrompt, v => commitPreset(id, 'systemPrompt', v), { disabled })),
                formRow(i18n('Task template'), textArea(p.presets[id]?.userPromptTemplate, v => commitPreset(id, 'userPromptTemplate', v), { disabled })))));
        return [
            h('section', { class: 'ol-setup-section' }, sectionTitle(i18n('Workflow stages')), stages.map(stageEl),
                button(i18n('Add stage'), () => structure(addStage), { iconName: 'plus', className: 'ol-btn-sm', disabled })),
            h('section', { class: 'ol-setup-section' }, sectionTitle(i18n('Agent presets')), library,
                button(i18n('Add agent preset'), () => askId(id => structure(q => addPresetEntry(q, id))), { iconName: 'plus', className: 'ol-btn-sm', disabled })),
        ];
    }

    // A preset that no node uses has no agent field; a preset that one uses does.
    function commitPreset(id, key, value) {
        quiet = true;
        structure(q => ({ ...q, presets: { ...q.presets, [id]: { ...q.presets[id], [key]: value } } }));
        quiet = false;
    }

    async function askId(run) {
        const id = await app.promptText(i18n('New ID'), '');
        if (id) run(id);
    }

    // ----- Agenda / director / loop -----------------------------------------
    function agendaSection(t) {
        const p = profile();
        const ids = Object.keys(p.agents || {});
        const disabled = !editable();
        const finalSelect = buildAgendaFinalAgentSelectModel(p.agents, p.finalAgentId);
        return [
            h('section', { class: 'ol-setup-section' }, sectionTitle(i18n('Agents')),
                formRow(i18n('Final agent'), selectInput(finalSelect.options, finalSelect.value, v => commit(PROFILE, 'finalAgentId', JSON.stringify(v)), { disabled })),
                ids.map(id => agentDetails(id, () => structure(q => removeAgendaAgent(q, id)), t, () => jsonOf(PROFILE, 'defaultTools'))),
                button(i18n('Add agent'), () => askId(id => structure(q => addAgendaAgent(q, id))), { iconName: 'plus', className: 'ol-btn-sm', disabled }),
                h('details', { class: 'ol-setup-node', dataset: { detailKey: 'agent:agenda_planner' } }, h('summary', null, h('span', { class: 'ol-setup-name', text: i18n('Planner') })), agentExtras('agenda_planner', t, { tools: false }))),
            copyButton(t, i18n('Copy agents from spec')),
        ];
    }

    function directorSection(t) {
        const p = profile();
        const disabled = !editable();
        const inherit = () => jsonOf(PROFILE, 'tools');
        return h('section', { class: 'ol-setup-section' }, sectionTitle(i18n('Agents')),
            h('details', { class: 'ol-setup-node', dataset: { detailKey: 'agent:main' } }, h('summary', null, h('span', { class: 'ol-setup-name', text: i18n('Main agent') }), h('span', { class: 'ol-spacer' }),
                button(i18n('Reset to default'), async (event) => {
                    event.preventDefault();
                    if (await confirmDanger(i18n('Reset to default'), i18n('Reset main-agent system prompt to default? This overwrites the current text.'), i18n('Reset'))) {
                        app.drafts.set('main', 'system', app.source.edit.defaultMainPrompt(profile().subAgents || []));
                    }
                }, { className: 'ol-btn-sm ol-btn-ghost', disabled })),
            agentExtras('main', t, { inherit })),
            (p.subAgents || []).map(sub => agentDetails(sub.id, () => structure(q => removeSubAgent(q, sub.id)), t, inherit,
                formRow(i18n('Maximum tool-calling rounds'), textInput(app.drafts.get(sub.id, 'maxRounds'), v => commit(sub.id, 'maxRounds', v.trim() ? String(Math.max(1, Math.floor(Number(v)) || 1)) : ''), { type: 'number', disabled })))),
            button(i18n('Add sub-agent'), () => askId(id => structure(q => addSubAgent(q, id))), { iconName: 'plus', className: 'ol-btn-sm', disabled }));
    }

    function agentDetails(id, onRemove, t, inherit, extra = null) {
        return h('details', { class: 'ol-setup-node', dataset: { detailKey: `agent:${id}` } },
            h('summary', null, h('span', { class: 'ol-setup-name', text: id }), h('span', { class: 'ol-spacer' }),
                iconButton('trash', i18n('Delete'), onRemove, { className: 'ol-iconbtn-sm', disabled: !editable() })),
            extra, agentExtras(id, t, { inherit }));
    }

    function loopSection(t) {
        const tools = jsonOf('loop_agent', 'tools') || {};
        return h('section', { class: 'ol-setup-section' }, sectionTitle(i18n('Agent tools')),
            toolGrid(tools, (id, on) => commit('loop_agent', 'tools', JSON.stringify(withToolFlag(jsonOf('loop_agent', 'tools') || {}, id, on))), 'loop'));
    }

    function copyButton(t, label) {
        return h('section', { class: 'ol-setup-section' }, button(label, () => {
            try {
                const next = app.source.edit.convertFrom(t, profile());
                if (next) app.drafts.setProfile(next);
            } catch (err) { fail(err); }
        }, { className: 'ol-btn-sm', disabled: !editable() }));
    }

    function lorebookSection(t) {
        const slot = t.mode === 'spec' ? 'spec/lorebookFilter' : 'lorebookFilter';
        const value = jsonOf(PROFILE, slot) || {};
        const set = (key, text) => {
            commit(PROFILE, slot, JSON.stringify({ ...(jsonOf(PROFILE, slot) || {}), [key]: text }));
            lorebookSummary.update();
        };
        const disabled = !editable();
        const bookRow = formRow(i18n('Book name pattern'), textInput(value.bookPattern, v => set('bookPattern', v), { disabled, onInput: v => set('bookPattern', v) }));
        bookRow.dataset.fieldKey = 'bookPattern';
        const entryRow = formRow(i18n('Entry name pattern'), textInput(value.entryPattern, v => set('entryPattern', v), { disabled, onInput: v => set('entryPattern', v) }));
        entryRow.dataset.fieldKey = 'entryPattern';
        return h('section', { class: 'ol-setup-section' }, sectionTitle(i18n('Lorebook filter')), lorebookSummary.el, h('div', { class: 'ol-form' },
            bookRow,
            entryRow));
    }

    // ----- Custom tools -----------------------------------------------------
    function customTools() {
        const base = app.drafts.base();
        const list = mode() === 'spec' ? base?.spec?.customTools : base?.customTools;
        return Array.isArray(list) ? list : [];
    }

    function customToolsSection(t) {
        if (t.scope === 'chat') return null;
        const editor = app.source.customToolEditor;
        const save = (tools) => action(() => app.source.presets.saveCustomTools(t, tools));
        const tools = customTools();
        const open = async (initial, index) => {
            const entry = await editor.open({ initial, nameInUse: name => tools.some((tool, i) => i !== index && tool.name === name) });
            if (!entry) return;
            const next = [...tools];
            if (index >= 0) next[index] = entry; else next.push(entry);
            await save(next);
        };
        const importDefaults = async () => {
            const names = new Set(tools.map(tool => String(tool?.name || '')));
            const collide = editor.defaults().map(tool => String(tool.name)).filter(name => names.has(name));
            const overwrite = collide.length > 0 && await confirmDanger(i18n('Import default custom tools'), i18nFormat('These default tools have the same name as tools already on this profile: ${0}. Overwrite them with the shipped defaults? Choose No to skip just those (your other defaults still import).', collide.join(', ')), i18n('Overwrite'));
            const draft = { customTools: tools.map(tool => ({ ...tool })) };
            editor.importDefaults(draft, { overwrite });
            await save(draft.customTools);
        };
        return h('section', { class: 'ol-setup-section' },
            sectionTitle(i18n('Custom tools'), h('span', { class: 'ol-insp-actions' },
                button(i18n('Add'), () => open(null, -1), { iconName: 'plus', className: 'ol-btn-sm ol-btn-ghost' }),
                button(i18n('Import default custom tools'), importDefaults, { className: 'ol-btn-sm ol-btn-ghost' }),
                button(i18n('SillyTavern tools'), async () => { await editor.bridge(); render(true); }, { className: 'ol-btn-sm ol-btn-ghost' }))),
            tools.map((tool, index) => h('div', { class: 'ol-setup-row' },
                h('span', { class: 'ol-setup-name', text: tool.name }), h('span', { class: 'ol-spacer' }),
                iconButton('pen', i18n('Edit'), () => open(tool, index), { className: 'ol-iconbtn-sm' }),
                iconButton('copy', i18n('Duplicate'), () => {
                    let name = `${tool.name}_copy`;
                    for (let n = 2; tools.some(item => item.name === name); n += 1) name = `${tool.name}_copy${n}`;
                    save([...tools, { ...tool, name }]);
                }, { className: 'ol-iconbtn-sm' }),
                iconButton('trash', i18n('Delete'), async () => {
                    if (await confirmDanger(i18n('Delete'), i18n('Remove this custom tool?'), i18n('Delete'))) save(tools.filter((_, i) => i !== index));
                }, { className: 'ol-iconbtn-sm' }))));
    }

    function detailKeyOf(node) {
        return node.dataset?.detailKey || node.querySelector('summary')?.textContent || '';
    }

    // ----- 场景快速选择卡（主推 Loop / Director，高级模式收纳到底部列表） -----
    function scenarioSection(t) {
        if (typeof app.source.setMode !== 'function') return null;
        const switchToMode = async (nextMode, opts = {}) => {
            if (!cleanDrafts()) return;
            if (t.mode === nextMode) return;
            await action(async () => {
                await app.source.setMode(nextMode, opts);
            }, i18nFormat('${0}: ${1}', i18n('Execution mode'), modeInfo(nextMode).label));
        };
        const scenarioCards = [
            {
                id: 'loop',
                title: i18n('Lightweight plot guidance (Loop)'),
                tag: i18n('Recommended · Low latency'),
                desc: i18n('Checks chat and lorebook before replying to produce concise writing guidance. Does not take over prose.'),
                opts: {},
            },
            {
                id: 'director',
                title: i18n('Full-auto director (Director)'),
                tag: i18n('Multi-agent collaboration'),
                desc: i18n('Lead writer coordinates scout and reviewer sub-agents to draft and polish prose. Matches Full or Minimal preset based on Memory Graph.'),
                opts: { smartDirectorPreset: true },
            },
        ];
        const advancedModes = ['agenda', 'spec', 'single'];
        return h('section', { class: 'ol-setup-section ol-scenario-sec' },
            sectionTitle(i18n('Quick start scenarios')),
            h('div', { class: 'ol-scenario-grid' },
                scenarioCards.map(card => h('button', {
                    type: 'button',
                    class: `ol-scenario-card${t.mode === card.id ? ' is-active' : ''}`,
                    'aria-pressed': String(t.mode === card.id),
                    onClick: () => void switchToMode(card.id, card.opts),
                },
                h('div', { class: 'ol-scenario-head' },
                    h('span', { class: 'ol-scenario-title', text: card.title }),
                    h('span', { class: 'ol-scenario-tag', text: t.mode === card.id ? i18n('Active') : card.tag })),
                h('p', { class: 'ol-scenario-desc', text: card.desc })))),
            h('div', { class: 'ol-scenario-adv' },
                h('span', { class: 'ol-scenario-adv-label', text: i18n('Advanced modes') }),
                h('div', { class: 'ol-scenario-adv-btns' },
                    advancedModes.map(id => button(modeInfo(id).label, () => void switchToMode(id), {
                        className: `ol-btn-sm${t.mode === id ? ' ol-btn-primary' : ' ol-btn-ghost'}`,
                    })))));
    }

    function render(force = false) {
        if (!force && isEditing(el)) return;
        const open = new Set([...el.querySelectorAll('details[open]')].map(detailKeyOf));
        destroyLukerSelectsIn(el);
        clear(el);
        const t = target();
        if (!t) {
            toolsSummary.bindScope(null);
            lorebookSummary.bindScope(null);
            put(el, emptyState('flow', i18n('Reading orchestration settings…')));
            return;
        }
        const conflictCard = renderMemoryConflictCard({
            ctx: globalThis.Luker?.getContext?.(),
            mode: t.mode,
            profile: profile(),
            onResolved: () => render(true),
            notify: app.notify,
        });
        put(el, scenarioSection(t), conflictCard, presetBar(t), t.mode === 'single' ? null : pinRow(t));
        if (t.mode === 'spec') put(el, specSection(t), copyButton(t, i18n('Copy agents from agenda')));
        if (t.mode === 'agenda') put(el, agendaSection(t));
        if (t.mode === 'director') put(el, directorSection(t));
        if (t.mode === 'loop') put(el, loopSection(t));
        let defaultToolsSec = null;
        let lorebookSec = null;
        if (t.mode !== 'single') {
            defaultToolsSec = defaultToolsSection(t);
            lorebookSec = lorebookSection(t);
            put(el, defaultToolsSec, customToolsSection(t), lorebookSec,
                h('section', { class: 'ol-setup-section' }, sectionTitle(i18n('Skills')), skillChips(PROFILE, modeSkillSlot(t.mode), t)));
        }
        toolsSummary.bindScope(defaultToolsSec);
        if (defaultToolsSec) toolsSummary.update();
        lorebookSummary.bindScope(lorebookSec);
        if (lorebookSec) lorebookSummary.update();
        el.querySelectorAll('details').forEach((node) => { if (open.has(detailKeyOf(node))) node.open = true; });
    }

    return {
        el,
        render: () => render(),
        invalidate: invalidateInventory,
        onDraftChange() {
            if (!quiet) render(true);
        },
        destroy() {
            destroyLukerSelectsIn(el);
            toolsSummary.destroy();
            lorebookSummary.destroy();
        },
    };
}
