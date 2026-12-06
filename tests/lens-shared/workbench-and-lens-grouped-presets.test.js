/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
    destroyGroupedPresetSelect,
    isGroupedPresetSelectActive,
} from '../../public/scripts/lens-shared/grouped-preset-select.js';

globalThis.structuredClone ??= (v) => JSON.parse(JSON.stringify(v));

const sampleGroups = [
    { id: 'g-top', name: 'RP', parentId: null, presets: [] },
    { id: 'g-sub', name: 'Fantasy', parentId: 'g-top', presets: ['GroupedPreset'] },
];

function installMockLukerContext() {
    globalThis.Luker = {
        getContext: () => ({
            constants: {
                promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
                promptTypes: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
                wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
            },
            translate: (s) => String(s ?? ''),
            createScopedI18n: () => ({
                t: (strings, ...vals) => strings.reduce((a, s, i) => a + s + (vals[i] ?? ''), ''),
                translate: (s) => String(s ?? ''),
                format: (tpl, ...vals) => String(tpl ?? '').replace(/\$\{(\d+)\}/g, (_, i) => String(vals[Number(i)] ?? '')),
                has: () => false,
            }),
            presets: {
                getGroups: (api = 'openai') => (api === 'openai' ? structuredClone(sampleGroups) : []),
                getSelected: () => ({ collection: 'openai', name: 'ActiveMain' }),
                list: () => [
                    { collection: 'openai', name: 'ActiveMain' },
                    { collection: 'openai', name: 'LoosePreset' },
                    { collection: 'openai', name: 'GroupedPreset' },
                ],
            },
            getPresetManager: (api = 'openai') => (api === 'openai'
                ? { getAllPresets: () => ['ActiveMain', 'LoosePreset', 'GroupedPreset'] }
                : null),
        }),
    };
}

installMockLukerContext();

const { createSettingsPage } = await import('../../public/scripts/extensions/workbench/pages/settings.js');
const { createPresetTarget } = await import('../../public/scripts/extensions/workbench/targets/preset.js');
const { createSettingsView: createOrchSettingsView } = await import('../../public/scripts/extensions/orchestrator/lens/views/settings-view.js');
const { isEditing: isOrchEditing } = await import('../../public/scripts/extensions/orchestrator/lens/views/setup-view.js');
const { createInspector: createOrchInspector } = await import('../../public/scripts/extensions/orchestrator/lens/panels/inspector.js');
const { createSettingsView: createMgSettingsView } = await import('../../public/scripts/extensions/memory-graph/lens/settings/settings-view.js');

function flushMicrotasks() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Workbench and Lens grouped preset selectors', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        window.matchMedia = jest.fn(() => ({ matches: false }));
        installMockLukerContext();
    });

    afterEach(() => {
        for (const sel of document.querySelectorAll('select.luker-gpselect-native')) {
            destroyGroupedPresetSelect(sel);
        }
        document.body.innerHTML = '';
        delete globalThis.Luker;
    });

    test('Workbench Settings renders grouped preset pickers for shared and per-target rows', async () => {
        const saved = [];
        const settingsState = { ai: { default: { connection: '', preset: '' } }, ask: { sources: {} }, rules: {}, dismissed: {} };
        const app = {
            settings: () => settingsState,
            saveSettings: (next) => { Object.assign(settingsState, next); saved.push(next); },
            toast: jest.fn(),
            iterateTargets: () => [{ id: 'preset', label: 'Preset', tone: 'preset' }],
            suggestRuleProviders: () => [],
            source: {
                listAiChoices: jest.fn(async () => ({
                    connections: ['Conn1'],
                    presets: ['LoosePreset', 'GroupedPreset'],
                    native: {},
                    errors: {},
                })),
                promptInfo: jest.fn(async () => ({ from: 'Built-in', custom: false, text: '' })),
            },
        };

        const surface = document.createElement('div');
        surface.className = 'wbench';
        const page = createSettingsPage(app);
        surface.appendChild(page.el);
        document.body.appendChild(surface);
        page.show();
        await flushMicrotasks();

        const sharedSelect = page.el.querySelector('[data-field-key="sharedPreset"] select');
        expect(sharedSelect.classList.contains('luker-gpselect-native')).toBe(true);

        const sharedTrigger = page.el.querySelector('[data-field-key="sharedPreset"] .luker-gpselect-trigger');
        sharedTrigger.click();
        surface.querySelector('.luker-gpselect-group[data-group-id="g-top"]').click();
        surface.querySelector('.luker-gpselect-group[data-group-id="g-sub"]').click();
        surface.querySelector('.luker-gpselect-option[data-value="GroupedPreset"]').click();

        expect(settingsState.ai.default.preset).toBe('GroupedPreset');
        page.destroy();
    });

    test('Workbench Settings invalidates cached preset choices when onSnapshot fires while hidden', async () => {
        const presetList = ['LoosePreset', 'GroupedPreset'];
        const settingsState = { ai: { default: { connection: '', preset: '' } }, ask: { sources: {} }, rules: {}, dismissed: {} };
        const app = {
            settings: () => settingsState,
            saveSettings: (next) => { Object.assign(settingsState, next); },
            toast: jest.fn(),
            iterateTargets: () => [{ id: 'preset', label: 'Preset', tone: 'preset' }],
            suggestRuleProviders: () => [],
            source: {
                listAiChoices: jest.fn(async () => ({
                    connections: ['Conn1'],
                    presets: [...presetList],
                    native: {},
                    errors: {},
                })),
                promptInfo: jest.fn(async () => ({ from: 'Built-in', custom: false, text: '' })),
            },
        };

        const surface = document.createElement('div');
        surface.className = 'wbench';
        const page = createSettingsPage(app);
        surface.appendChild(page.el);
        document.body.appendChild(surface);
        page.show();
        await flushMicrotasks();
        expect(app.source.listAiChoices).toHaveBeenCalledTimes(1);

        // Detach Settings tab (user switched to another Workbench tab), then add a preset and fire onSnapshot.
        page.el.remove();
        presetList.push('BrandNewPreset');
        page.onSnapshot();
        await flushMicrotasks();
        // Should not fetch while disconnected, but cache must be cleared for next show().
        expect(app.source.listAiChoices).toHaveBeenCalledTimes(1);

        surface.appendChild(page.el);
        page.show();
        await flushMicrotasks();
        expect(app.source.listAiChoices).toHaveBeenCalledTimes(2);
        const optValues = Array.from(page.el.querySelectorAll('[data-field-key="sharedPreset"] select option')).map(o => o.value);
        expect(optValues).toContain('BrandNewPreset');
        page.destroy();
    });

    test('Workbench Preset Target renders grouped reference selector preserving [data-wb-preset-control="reference"]', () => {
        const onReload = jest.fn();
        const target = createPresetTarget();
        const surface = document.createElement('div');
        surface.className = 'wbench';
        const controls = target.renderControls({ onReload });
        surface.appendChild(controls);
        document.body.appendChild(surface);

        const refSelect = controls.querySelector('[data-wb-preset-control="reference"]');
        expect(refSelect.tagName).toBe('SELECT');
        expect(refSelect.classList.contains('luker-gpselect-native')).toBe(true);

        const trigger = refSelect.closest('.luker-gpselect').querySelector('.luker-gpselect-trigger');
        trigger.click();
        surface.querySelector('.luker-gpselect-group[data-group-id="g-top"]').click();
        surface.querySelector('.luker-gpselect-group[data-group-id="g-sub"]').click();
        surface.querySelector('.luker-gpselect-option[data-value="GroupedPreset"]').click();

        expect(refSelect.value).toBe('GroupedPreset');
        expect(onReload).toHaveBeenCalledTimes(1);
    });

    test('Orchestrator Lens Settings and Inspector render grouped preset pickers and guard isEditing', () => {
        const setSpy = jest.fn();
        const draftSetSpy = jest.fn();
        const app = {
            snapshot: () => ({
                mode: 'spec',
                target: { mode: 'spec', id: 'p1' },
                profile: { stages: [], agents: {} },
                settings: {},
            }),
            state: () => ({ selectedAgent: 'writer', selectedSegment: '' }),
            flow: () => ({
                agents: {
                    writer: { id: 'writer', name: 'Writer', role: 'writer', apiPreset: '', promptPreset: '' },
                },
            }),
            run: () => null,
            canEdit: () => true,
            draftsActive: () => true,
            fieldsOf: () => ['api', 'preset'],
            drafts: {
                get: (_id, key) => (key === 'preset' ? '' : ''),
                changeFor: () => null,
                set: draftSetSpy,
            },
            modelOptions: () => ({ connections: ['Conn1'], presets: ['LoosePreset', 'GroupedPreset'] }),
            hasModelOptions: () => true,
            reloadModelOptions: jest.fn(async () => ({ connections: ['Conn1'], presets: ['LoosePreset', 'GroupedPreset'] })),
            notify: jest.fn(),
            source: {
                settings: {
                    values: () => ({
                        llmNodeApiPresetName: '',
                        llmNodePresetName: '',
                        includeWorldInfoWithPreset: false,
                        nodeIterationMaxRounds: 10,
                        reviewRerunMaxRounds: 0,
                        maxRecentMessages: 10,
                        toolCallRetryMax: 2,
                        rpmLimit: 0,
                        capsuleInjectPosition: '0',
                        capsuleInjectDepth: 4,
                        capsuleInjectRole: '0',
                        capsuleCustomInstruction: '',
                        requestApiPresetName: '',
                        requestLlmPresetName: '',
                        requestSystemPrompt: '',
                    }),
                    promptDefaults: () => ({ capsuleCustomInstruction: '', request: '', spec: '', loop: '', director: '', agenda: '' }),
                    set: setSpy,
                },
            },
        };

        const surface = document.createElement('div');
        surface.className = 'olens';
        const settingsView = createOrchSettingsView(app);
        const inspector = createOrchInspector(app);
        surface.append(settingsView.el, inspector.el);
        document.body.appendChild(surface);
        settingsView.render();
        inspector.render();

        const defaultPresetSelect = settingsView.el.querySelector('[data-field-key="llmNodePresetName"] select');
        expect(defaultPresetSelect.classList.contains('luker-gpselect-native')).toBe(true);

        const trigger = settingsView.el.querySelector('[data-field-key="llmNodePresetName"] .luker-gpselect-trigger');
        trigger.click();
        expect(isOrchEditing(settingsView.el)).toBe(true);
        surface.querySelector('.luker-gpselect-group[data-group-id="g-top"]').click();
        surface.querySelector('.luker-gpselect-group[data-group-id="g-sub"]').click();
        surface.querySelector('.luker-gpselect-option[data-value="GroupedPreset"]').click();
        expect(setSpy).toHaveBeenCalledWith('llmNodePresetName', 'GroupedPreset');

        // Inspector agent preset picker
        const inspSelect = inspector.el.querySelector('.ol-routing select.luker-gpselect-native');
        expect(inspSelect).not.toBeNull();
        inspSelect.closest('.luker-gpselect').querySelector('.luker-gpselect-trigger').click();
        surface.querySelector('.luker-gpselect-group[data-group-id="g-top"]').click();
        surface.querySelector('.luker-gpselect-group[data-group-id="g-sub"]').click();
        surface.querySelector('.luker-gpselect-option[data-value="GroupedPreset"]').click();
        expect(draftSetSpy).toHaveBeenCalledWith('writer', 'preset', 'GroupedPreset');

        settingsView.destroy();
    });

    test('Memory Graph Lens Settings renders all 4 preset fields with grouped preset pickers', () => {
        const setSpy = jest.fn((_k, v) => v);
        const viewData = {
            values: {
                enabled: true,
                autoExtractionEnabled: true,
                autoCompressionEnabled: false,
                extractApiPresetName: '',
                extractPresetName: '',
                ragRewriteLlmPresetName: '',
                recallPresetName: '',
                requestLlmPresetName: '',
                recallEnabled: true,
                recallMethod: 'llm',
                ragUseQueryRewrite: true,
                recallInjectPosition: 0,
                recallInjectDepth: 4,
                recallInjectRole: 0,
                embeddingProfileId: '',
                rerankProfileId: '',
            },
            options: {
                connections: [],
                presets: ['LoosePreset', 'GroupedPreset'],
                embeddingProfiles: [],
                rerankProfiles: [],
                positions: { before: 0, atDepth: 6 },
                roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            },
            advanced: { scope: 'global', avatar: '', hasCharacterOverride: false, values: {} },
        };

        const surface = document.createElement('div');
        surface.className = 'mlens';
        const view = createMgSettingsView({}, {
            settings: {
                read: () => structuredClone(viewData),
                set: (k, v) => {
                    viewData.values[k] = v;
                    return setSpy(k, v);
                },
                subscribe: () => () => {},
            },
            ops: { status: () => '', onStatus: () => () => {} },
        });
        surface.appendChild(view.el);
        document.body.appendChild(surface);
        view.render();

        for (const key of ['extractPresetName', 'recallPresetName', 'requestLlmPresetName']) {
            const sel = view.el.querySelector(`[data-field-key="${key}"] select`);
            expect(sel).not.toBeNull();
            expect(sel.classList.contains('luker-gpselect-native')).toBe(true);
        }

        // Switch to RAG mode with query rewrite enabled to verify ragRewriteLlmPresetName
        const recallMethodSelect = view.el.querySelector('[data-field-key="recallMethod"] select');
        recallMethodSelect.value = 'rag';
        recallMethodSelect.dispatchEvent(new Event('change', { bubbles: true }));
        const ragRewriteSel = view.el.querySelector('[data-field-key="ragRewriteLlmPresetName"] select');
        expect(ragRewriteSel).not.toBeNull();
        expect(ragRewriteSel.classList.contains('luker-gpselect-native')).toBe(true);

        const extractTrigger = view.el.querySelector('[data-field-key="extractPresetName"] .luker-gpselect-trigger');
        extractTrigger.click();
        expect(isGroupedPresetSelectActive(view.el)).toBe(true);
        surface.querySelector('.luker-gpselect-group[data-group-id="g-top"]').click();
        surface.querySelector('.luker-gpselect-group[data-group-id="g-sub"]').click();
        surface.querySelector('.luker-gpselect-option[data-value="GroupedPreset"]').click();
        expect(setSpy).toHaveBeenCalledWith('extractPresetName', 'GroupedPreset');

        view.destroy();
    });
});
