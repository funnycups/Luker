/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
    BUILTIN_PRESET_REFS,
    CURRENT_PRESET_SENTINEL,
} from '../public/scripts/lib/builtin-presets.js';
import { attachWorkbench } from './_wb-ctx.js';

// The illustration settings are rendered from a schema declaration (no HTML template any more).
const templateHtml = '';

const mockPresetNames = ['CustomPreset', 'OtherPreset'];
const savePresetSpy = jest.fn(async () => {});
const workbenchOpenSpy = jest.fn(async () => ({ opened: true }));
const openBuiltinPresetViewerSpy = jest.fn(async (_ref, opts) => {
    opts?.onCopied?.('CopiedPluginOnly');
});
const openPresetDerivationSpy = jest.fn(async () => ({ opened: true }));

const hostExtensionSettings = { sd: {}, connectionManager: { selectedProfile: '' } };
let currentHostContext = null;

jest.unstable_mockModule('../public/script.js', () => ({
    ensureSwipes: jest.fn(),
    eventSource: { on: jest.fn(), emit: jest.fn() },
    event_types: {
        MESSAGE_RECEIVED: 'MESSAGE_RECEIVED',
        MESSAGE_SWIPED: 'MESSAGE_SWIPED',
        MESSAGE_DELETED: 'MESSAGE_DELETED',
        CHAT_CHANGED: 'CHAT_CHANGED',
        PRESET_CHANGED: 'PRESET_CHANGED',
        PRESET_RENAMED: 'PRESET_RENAMED',
        PRESET_DELETED: 'PRESET_DELETED',
        PRESET_GROUPS_CHANGED: 'PRESET_GROUPS_CHANGED',
        OAI_PRESET_CHANGED_AFTER: 'OAI_PRESET_CHANGED_AFTER',
        CONNECTION_PROFILE_CREATED: 'CONNECTION_PROFILE_CREATED',
        CONNECTION_PROFILE_UPDATED: 'CONNECTION_PROFILE_UPDATED',
        CONNECTION_PROFILE_DELETED: 'CONNECTION_PROFILE_DELETED',
    },
    saveSettingsDebounced: jest.fn(),
}));

jest.unstable_mockModule('../public/scripts/chats.js', () => ({
    deleteMediaFromServer: jest.fn(async () => {}),
}));

jest.unstable_mockModule('../public/scripts/extensions.js', () => ({
    extension_settings: hostExtensionSettings,
    getContext: () => currentHostContext,
    renderExtensionTemplateAsync: async (_ext, templateName) => (
        templateName === 'illustration-menu' ? '' : templateHtml
    ),
}));

jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => strings.reduce((acc, s, i) => acc + s + (values[i] !== undefined ? values[i] : ''), ''),
    translate: (key) => String(key ?? ''),
}));

jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    Popup: class {},
    callGenericPopup: jest.fn(async () => null),
    POPUP_RESULT: { AFFIRMATIVE: 1, CUSTOM1: 100, CUSTOM2: 101 },
    POPUP_TYPE: { TEXT: 1, INPUT: 2, CONFIRM: 3 },
}));

jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    clamp: (v, min, max) => Math.max(min, Math.min(max, v)),
}));

jest.unstable_mockModule('../public/scripts/lens-shared/preset-examples.js', () => ({
    openBuiltinPresetViewer: openBuiltinPresetViewerSpy,
    openPresetDerivation: openPresetDerivationSpy,
}));

const {
    buildIllustrationMainSummary,
    buildIllustrationProfileAgentSummary,
} = await import('../public/scripts/extensions/stable-diffusion/behavior-summary-models.js');
const { requestIllustrationPrompts } = await import('../public/scripts/extensions/stable-diffusion/illustration/task.js');
const { captureIllustrationInput } = await import('../public/scripts/extensions/stable-diffusion/illustration/execution-context.js');
const { runExplorationAgent } = await import('../public/scripts/extensions/stable-diffusion/exploration/agent.js');
const { runCharacterBuilderTurn } = await import('../public/scripts/extensions/stable-diffusion/exploration/dialog-agent.js');
const { createCharacterDraft } = await import('../public/scripts/extensions/stable-diffusion/exploration/dialog-draft.js');
const { createSandboxProfileStore } = await import('../public/scripts/extensions/stable-diffusion/lens/simulation-sandbox.js');
const { simulateSdExploration } = await import('../public/scripts/extensions/stable-diffusion/lens/simulate.js');
const { initSettingsUi } = await import('../public/scripts/extensions/stable-diffusion/illustration/settings-ui.js');
const { initIllustration } = await import('../public/scripts/extensions/stable-diffusion/illustration/index.js');
const { resolveIllustrationLlmPreset } = await import('../public/scripts/extensions/stable-diffusion/preset-ref.js');
const { resolveExplorationLlm } = await import('../public/scripts/extensions/stable-diffusion/exploration/agent.js');

function installMinimalJQuery() {
    function wrap(elements) {
        const list = Array.from(elements || []).filter(Boolean);
        const api = Object.assign(list, {
            find(selector) {
                const found = [];
                for (const el of list) {
                    if (el.querySelectorAll) {
                        for (const match of el.querySelectorAll(selector)) {
                            if (!found.includes(match)) found.push(match);
                        }
                    }
                }
                return wrap(found);
            },
            html(value) {
                if (value === undefined) return list[0]?.innerHTML ?? '';
                for (const el of list) el.innerHTML = String(value);
                return api;
            },
            append(value) {
                for (const el of list) {
                    if (typeof value === 'string') el.insertAdjacentHTML('beforeend', value);
                    else if (value) el.appendChild(value);
                }
                return api;
            },
            text(value) {
                if (value === undefined) return list[0]?.textContent ?? '';
                for (const el of list) el.textContent = String(value);
                return api;
            },
            val(value) {
                if (value === undefined) return list[0]?.value ?? '';
                for (const el of list) el.value = String(value ?? '');
                return api;
            },
            prop(name, value) {
                if (value === undefined) return list[0]?.[name];
                for (const el of list) el[name] = value;
                return api;
            },
            attr(name, value) {
                if (value === undefined) return list[0]?.getAttribute(name);
                for (const el of list) el.setAttribute(name, String(value));
                return api;
            },
            toggle(show) {
                for (const el of list) el.style.display = show ? '' : 'none';
                return api;
            },
            toggleClass(name, force) {
                for (const el of list) el.classList?.toggle?.(name, force);
                return api;
            },
            closest(selector) {
                return wrap(list.map(el => el.closest?.(selector)).filter(Boolean));
            },
            off() {
                return api;
            },
            on(events, handler) {
                const eventNames = String(events).split(/\s+/).filter(Boolean);
                for (const el of list) {
                    for (const type of eventNames) {
                        el.addEventListener(type, (event) => handler.call(el, event));
                    }
                }
                return api;
            },
        });
        return api;
    }

    const jq = (input) => {
        if (!input) return wrap([]);
        if (typeof input === 'string') {
            return wrap(document.querySelectorAll(input));
        }
        if (input instanceof Element || input === document || input === window) {
            return wrap([input]);
        }
        return wrap([]);
    };
    globalThis.jQuery = jq;
    globalThis.$ = jq;
    return jq;
}

function makeUiContext(overrides = {}) {
    return attachWorkbench({
        translate: (s) => String(s ?? ''),
        connectionProfiles: { list: () => [] },
        getPresetManager: (kind) => (kind === 'openai'
            ? {
                getAllPresets: () => [...mockPresetNames],
                findPreset: (name) => mockPresetNames.includes(name),
                savePreset: savePresetSpy,
            }
            : null),
        workbench: {
            open: workbenchOpenSpy,
        },
        saveSettings: jest.fn(async (_delay, opts) => { opts?.onSaved?.(); }),
        extensionSettings: { sd: {} },
        presets: {
            builtins: {
                resolvePluginPreset: (rawValue) => {
                    const trimmed = String(rawValue ?? '').trim();
                    if (!trimmed) return BUILTIN_PRESET_REFS.pluginOnly;
                    if (trimmed === CURRENT_PRESET_SENTINEL) return '';
                    return trimmed;
                },
            },
        },
        ...overrides,
    });
}

describe('SD built-in plugin-only preset defaults', () => {
    let settingsUiHandle = null;

    beforeEach(() => {
        document.body.innerHTML = '';
        jest.clearAllMocks();
        globalThis.toastr = {
            info: () => {},
            success: () => {},
            warning: () => {},
            error: () => {},
        };
    });

    afterEach(() => {
        settingsUiHandle?.destroy?.();
        settingsUiHandle = null;
        delete globalThis.jQuery;
        delete globalThis.$;
        delete globalThis.Luker;
    });

    test('behavior-summary-models: illustration main summary renders Default (Built-in plugin-only) for empty, Follow active main preset for sentinel, and warn for missing user preset', () => {
        const emptyModel = buildIllustrationMainSummary({
            enabled: true,
            autoGenerate: true,
            hasPreset: true,
            presetName: 'Default Tag',
            apiPresetName: '',
            llmPresetName: '',
            presets: ['ExistingPreset'],
        });
        expect(emptyModel.rows[0].tokens.apiPresetName.text).toBe('Follow Background Helper API');
        expect(emptyModel.rows[0].tokens.llmPresetName.text).toBe('Default (Built-in plugin-only)');
        expect(emptyModel.rows[0].tokens.llmPresetName.text).not.toContain('(Current preset)');
        expect(emptyModel.rows[0].tokens.llmPresetName.tone).toBe('active');

        const currentModel = buildIllustrationMainSummary({
            enabled: true,
            autoGenerate: true,
            hasPreset: true,
            presetName: 'Default Tag',
            apiPresetName: '',
            llmPresetName: CURRENT_PRESET_SENTINEL,
            presets: ['ExistingPreset'],
        });
        expect(currentModel.rows[0].tokens.llmPresetName.text).toBe('Follow active main preset');
        expect(currentModel.rows[0].tokens.llmPresetName.tone).toBe('active');

        const builtinModel = buildIllustrationMainSummary({
            enabled: true,
            autoGenerate: true,
            hasPreset: true,
            presetName: 'Default Tag',
            apiPresetName: '',
            llmPresetName: BUILTIN_PRESET_REFS.pluginOnly,
            presets: ['ExistingPreset'],
        });
        expect(builtinModel.rows[0].tokens.llmPresetName.text).toBe('Built-in · plugin-only');
        expect(builtinModel.rows[0].tokens.llmPresetName.tone).toBe('active');

        const missingModel = buildIllustrationMainSummary({
            enabled: true,
            autoGenerate: true,
            hasPreset: true,
            presetName: 'Default Tag',
            apiPresetName: '',
            llmPresetName: 'DeletedPreset',
            presets: ['ExistingPreset'],
        });
        expect(missingModel.rows[0].tokens.llmPresetName.text).toBe('DeletedPreset (missing)');
        expect(missingModel.rows[0].tokens.llmPresetName.tone).toBe('warn');
    });

    test('behavior-summary-models: profile agent summary handles built-in default, sentinel, inherited pair, api-only override, and missing preset', () => {
        const inheritedEmpty = buildIllustrationProfileAgentSummary({
            characterReferenceEnabled: true,
            explorationApiPreset: '',
            explorationLlmPreset: '',
            illustrationApiPreset: '',
            illustrationLlmPreset: '',
            presets: ['ExistingPreset'],
        });
        expect(inheritedEmpty.rows[1].tokens.explorationApiPreset.text).toBe('Follow Background Helper API');
        expect(inheritedEmpty.rows[1].tokens.explorationLlmPreset.text).toBe('Default (Built-in plugin-only)');
        expect(inheritedEmpty.rows[1].tokens.explorationLlmPreset.text).not.toContain('(Current preset)');
        expect(inheritedEmpty.rows[1].tokens.explorationLlmPreset.tone).toBe('active');

        const apiOnly = buildIllustrationProfileAgentSummary({
            characterReferenceEnabled: true,
            explorationApiPreset: 'ExpConn',
            explorationLlmPreset: '',
            illustrationApiPreset: 'IllConn',
            illustrationLlmPreset: 'IllPreset',
            presets: ['ExistingPreset', 'IllPreset'],
        });
        expect(apiOnly.tone).toBe('warn');
        expect(apiOnly.rows[1].tokens.explorationLlmPreset.text).toBe('Built-in · plugin-only');
        expect(apiOnly.rows[1].tokens.explorationLlmPreset.text).not.toContain('(Current preset)');
        expect(apiOnly.warnings).toHaveLength(1);
        expect(apiOnly.warnings[0].template).toContain('built-in plugin-only');

        const llmOnlyCurrent = buildIllustrationProfileAgentSummary({
            characterReferenceEnabled: true,
            explorationApiPreset: '',
            explorationLlmPreset: CURRENT_PRESET_SENTINEL,
            illustrationApiPreset: 'IllConn',
            illustrationLlmPreset: 'IllPreset',
            presets: ['ExistingPreset'],
        });
        expect(llmOnlyCurrent.rows[1].tokens.explorationApiPreset.text).toBe('Follow Background Helper API');
        expect(llmOnlyCurrent.rows[1].tokens.explorationLlmPreset.text).toBe('Follow active main preset');
        expect(llmOnlyCurrent.rows[1].tokens.explorationLlmPreset.tone).toBe('active');
        expect(llmOnlyCurrent.warnings[0].template).toContain('Background Helper API');

        const missingExp = buildIllustrationProfileAgentSummary({
            characterReferenceEnabled: true,
            explorationApiPreset: 'ExpConn',
            explorationLlmPreset: 'DeletedExpPreset',
            presets: ['ExistingPreset'],
        });
        expect(missingExp.rows[1].tokens.explorationLlmPreset.text).toBe('DeletedExpPreset (missing)');
        expect(missingExp.rows[1].tokens.explorationLlmPreset.tone).toBe('warn');
    });

    test('requestIllustrationPrompts resolves empty llmPresetName to luker:builtin:plugin-only and sentinel to empty string', async () => {
        const seen = [];
        const context = makeUiContext({
            async generateTask(opts) {
                seen.push(opts.llmPresetName);
                return { toolCalls: [], assistantText: '' };
            },
        });

        await requestIllustrationPrompts({
            context,
            preset: { llm: { apiPresetName: '', llmPresetName: '' } },
            taskMessages: [{ role: 'system', content: 'Illustrate' }],
        });
        await requestIllustrationPrompts({
            context,
            preset: { llm: { apiPresetName: '', llmPresetName: CURRENT_PRESET_SENTINEL } },
            taskMessages: [{ role: 'system', content: 'Illustrate' }],
        });

        expect(seen).toEqual([BUILTIN_PRESET_REFS.pluginOnly, '']);
    });

    test('captureIllustrationInput resolves illustration and exploration presets through built-in resolver', async () => {
        const captured = [];
        const context = makeUiContext({
            imageGeneration: {
                async getAvailableLoras() { return { names: [], includeWeight: false }; },
                async getCapabilities() { return { source: 'comfy', supportsCharacterReference: false }; },
            },
            async captureTaskPromptContext(opts) {
                captured.push({ scope: opts.scope, apiPresetName: opts.apiPresetName, llmPresetName: opts.llmPresetName });
                return { scope: opts.scope };
            },
        });

        await captureIllustrationInput({
            context,
            preset: {
                id: 'p1',
                illustrationPrompt: 'Illustrate.',
                llm: { apiPresetName: 'MainApi', llmPresetName: '' },
                explorationLlm: { apiPresetName: '', llmPresetName: '' },
            },
            sampleMessage: 'A lantern glows.',
        });

        await captureIllustrationInput({
            context,
            preset: {
                id: 'p2',
                illustrationPrompt: 'Illustrate.',
                llm: { apiPresetName: 'MainApi', llmPresetName: CURRENT_PRESET_SENTINEL },
                explorationLlm: { apiPresetName: 'ExpApi', llmPresetName: '' },
            },
            sampleMessage: 'A lantern glows.',
        });

        expect(captured).toEqual([
            { scope: 'preset', apiPresetName: 'MainApi', llmPresetName: BUILTIN_PRESET_REFS.pluginOnly },
            { scope: 'preset', apiPresetName: 'MainApi', llmPresetName: BUILTIN_PRESET_REFS.pluginOnly },
            { scope: 'preset', apiPresetName: 'MainApi', llmPresetName: '' },
            { scope: 'preset', apiPresetName: 'ExpApi', llmPresetName: BUILTIN_PRESET_REFS.pluginOnly },
        ]);
    });

    test('exploration agent, dialog agent, and simulateSdExploration resolve empty preset to luker:builtin:plugin-only and sentinel to empty string', async () => {
        const agentSeen = [];
        const dialogSeen = [];
        const simCaptured = [];

        const context = makeUiContext({
            async generateTask(opts) {
                if (opts.taskMessages?.[0]?.content?.includes('Inspect')) {
                    agentSeen.push(opts.llmPresetName);
                } else {
                    dialogSeen.push(opts.llmPresetName);
                }
                return { toolCalls: [], assistantText: 'Done.' };
            },
            async captureTaskPromptContext(opts) {
                simCaptured.push(opts.llmPresetName);
                return { scope: opts.scope, envelope: { version: 1 }, runtimeWorldInfo: {}, macroEnv: { names: { user: '', char: '' } } };
            },
        });

        await runExplorationAgent({
            context,
            profileStore: createSandboxProfileStore(),
            targets: [{ name: 'Iris' }],
            sourcePolicy: { kind: 'none' },
            preset: {
                explorationPrompt: 'Inspect profiles.',
                llm: { apiPresetName: '', llmPresetName: '' },
                explorationLlm: { apiPresetName: '', llmPresetName: '' },
            },
        });

        await runCharacterBuilderTurn({
            context,
            preset: {
                explorationPrompt: 'Build character.',
                llm: { apiPresetName: '', llmPresetName: '' },
                explorationLlm: { apiPresetName: '', llmPresetName: CURRENT_PRESET_SENTINEL },
            },
            messages: [{ role: 'user', content: 'Hello' }],
            draft: createCharacterDraft(),
            sourcePolicy: { kind: 'none' },
            profileStore: createSandboxProfileStore(),
            media: {
                sessionId: 'sess_1',
                getCapabilities: async () => ({ availableLoras: { names: [], includeWeight: false } }),
            },
        });

        await simulateSdExploration({
            context,
            live: {
                presets: [{
                    id: 'p1',
                    name: 'Default',
                    explorationPrompt: 'Inspect profiles.',
                    llm: { apiPresetName: 'ConnA', llmPresetName: 'MainPreset' },
                    explorationLlm: { apiPresetName: 'ConnB', llmPresetName: '' },
                }],
                currentPresetId: 'p1',
                characters: [],
            },
            args: {
                mode: 'background',
                targets: ['Iris'],
                source: { kind: 'none' },
            },
            openReview: async () => ({ toolResultText: 'ok' }),
            createTracker: () => ({
                sessionId: 'sess_sim',
                ready: async () => {},
                waitForIdle: async () => {},
                cleanup: async () => {},
            }),
        });

        expect(agentSeen).toEqual([BUILTIN_PRESET_REFS.pluginOnly, BUILTIN_PRESET_REFS.pluginOnly]);
        expect(dialogSeen).toEqual(['']);
        expect(simCaptured).toEqual([BUILTIN_PRESET_REFS.pluginOnly]);
    });

    test('settings UI renders root and inherit selectors, view/derive buttons, and propagates live missing warnings', async () => {
        installMinimalJQuery();
        const sdContainer = document.createElement('div');
        sdContainer.id = 'sd_container';
        document.body.appendChild(sdContainer);

        const settings = {
            enabled: true,
            autoGenerate: false,
            currentPresetId: 'p1',
            presets: [{
                id: 'p1',
                name: 'Tag style',
                illustrationPrompt: 'Illustrate.',
                studioPrompt: 'Studio.',
                explorationPrompt: 'Explore.',
                llm: { apiPresetName: '', llmPresetName: 'DeletedPreset' },
                explorationLlm: { apiPresetName: '', llmPresetName: '' },
                visualInspection: false,
            }],
            contextMessageCount: 10,
            maxConcurrentGenerations: 1,
            minGenerationInterval: 0,
            imageDisplayWidth: 100,
        };
        const context = makeUiContext();
        globalThis.Luker = { getContext: () => context };

        settingsUiHandle = await initSettingsUi({
            settings,
            saveSettings: jest.fn(),
            context,
            onEnabledChange: jest.fn(),
        });

        const block = document.querySelector('#sd_container [data-settings-id]');
        expect(block).toBeTruthy();
        const llmSelect = block.querySelector('[data-field-key="preset.llm.llmPresetName"] select');
        const apiSelect = block.querySelector('[data-field-key="preset.llm.apiPresetName"] select');
        const expLlmSelect = block.querySelector('[data-field-key="preset.explorationLlm.llmPresetName"] select');
        const button = (text) => [...block.querySelectorAll('.lns-button')].find(b => b.textContent.includes(text)) || null;
        const viewBtn = button('View built-in plugin-only');
        const deriveBtn = button('Derive from an existing preset');
        expect(llmSelect).toBeTruthy();
        expect(apiSelect).toBeTruthy();
        expect(apiSelect.options[0].textContent).toBe('Follow Background Helper API');
        expect(expLlmSelect).toBeTruthy();
        expect(viewBtn).toBeTruthy();
        expect(deriveBtn).toBeTruthy();

        const llmOptions = [...llmSelect.options].map(o => ({ value: o.value, label: o.textContent }));
        expect(llmOptions[0]).toEqual({ value: '', label: 'Default (Built-in plugin-only)' });
        expect(llmOptions.some(o => o.value === CURRENT_PRESET_SENTINEL && o.label === 'Follow active main preset')).toBe(true);
        expect(llmOptions.some(o => o.label.includes('(Current preset)'))).toBe(false);

        const expOptions = [...expLlmSelect.options].map(o => ({ value: o.value, label: o.textContent }));
        expect(expOptions[0]).toEqual({ value: '', label: '(Inherit illustration preset)' });
        expect(expOptions[1]).toEqual({ value: BUILTIN_PRESET_REFS.pluginOnly, label: 'Built-in · plugin-only' });
        expect(expOptions.some(o => o.value === CURRENT_PRESET_SENTINEL && o.label === 'Follow active main preset')).toBe(true);

        const selectedLabel = () => llmSelect.options[llmSelect.selectedIndex]?.textContent;
        const savedValue = () => settings.presets[0].llm.llmPresetName;
        expect(selectedLabel()).toBe('DeletedPreset (missing)');

        llmSelect.value = '';
        llmSelect.dispatchEvent(new Event('change', { bubbles: true }));
        expect(savedValue()).toBe('');
        expect(selectedLabel()).toBe('Default (Built-in plugin-only)');

        llmSelect.value = CURRENT_PRESET_SENTINEL;
        llmSelect.dispatchEvent(new Event('change', { bubbles: true }));
        expect(savedValue()).toBe(CURRENT_PRESET_SENTINEL);
        expect(selectedLabel()).toBe('Follow active main preset');

        llmSelect.value = 'CustomPreset';
        llmSelect.dispatchEvent(new Event('change', { bubbles: true }));
        expect(savedValue()).toBe('CustomPreset');
        expect(selectedLabel()).toBe('CustomPreset');

        viewBtn.click();
        await Promise.resolve();
        expect(openBuiltinPresetViewerSpy).toHaveBeenCalledWith(
            BUILTIN_PRESET_REFS.pluginOnly,
            expect.objectContaining({ deriveMode: 'jailbreak-only', context }),
        );
        expect(settings.presets[0].llm.llmPresetName).toBe('CopiedPluginOnly');

        deriveBtn.click();
        await Promise.resolve();
        expect(openPresetDerivationSpy).toHaveBeenCalledWith('jailbreak-only', {
            referencePreset: BUILTIN_PRESET_REFS.pluginOnly,
            workbench: expect.objectContaining({ open: workbenchOpenSpy }),
        });
    });

    test('initIllustration fresh init preserves active connection profile without seeding active OpenAI RP preset', async () => {
        installMinimalJQuery();
        const sdContainer = document.createElement('div');
        sdContainer.id = 'sd_container';
        document.body.appendChild(sdContainer);

        hostExtensionSettings.sd = {};
        hostExtensionSettings.connectionManager = { selectedProfile: 'prof_1' };

        const context = makeUiContext({
            connectionProfiles: {
                list: () => [{ id: 'prof_1', name: 'ActiveConn' }],
            },
            getPresetManager: (kind) => (kind === 'openai'
                ? {
                    getAllPresets: () => ['ActiveRPPreset', 'CustomPreset'],
                    getSelectedPresetName: () => 'ActiveRPPreset',
                    findPreset: (name) => ['ActiveRPPreset', 'CustomPreset'].includes(name),
                    savePreset: savePresetSpy,
                }
                : null),
            extensionSettings: hostExtensionSettings,
            getExtensionApi: (name) => (name === 'connection-manager' ? { getState: () => ({ selectedProfileId: 'prof_1' }) } : null),
        });
        currentHostContext = context;
        globalThis.Luker = { getContext: () => context };

        await initIllustration({});

        const presets = hostExtensionSettings.sd.illustration?.presets || [];
        expect(presets).toHaveLength(2);
        for (const preset of presets) {
            expect(preset.llm.apiPresetName).toBe('ActiveConn');
            expect(preset.llm.llmPresetName).toBe('');
            expect(preset.explorationLlm).toEqual({ apiPresetName: '', llmPresetName: '' });
            expect(resolveIllustrationLlmPreset(preset, context)).toBe(BUILTIN_PRESET_REFS.pluginOnly);
            expect(resolveExplorationLlm(preset, context)).toEqual({
                apiPresetName: 'ActiveConn',
                llmPresetName: BUILTIN_PRESET_REFS.pluginOnly,
            });
        }
    });

    test('initSettingsUi uses readable English two-arg translate fallbacks, mounts live behavior summary cards with chip jump, and rolls back updatedAt on failed resetPrompt', async () => {
        installMinimalJQuery();
        const sdContainer = document.createElement('div');
        sdContainer.id = 'sd_container';
        const refLabel = document.createElement('label');
        refLabel.className = 'checkbox_label';
        const refInput = document.createElement('input');
        refInput.type = 'checkbox';
        refInput.id = 'sd_character_reference_enabled';
        refLabel.appendChild(refInput);
        sdContainer.appendChild(refLabel);
        document.body.appendChild(sdContainer);

        const hostBlock = document.createElement('div');
        hostBlock.id = 'sd_illustration_container';
        document.body.appendChild(hostBlock);

        hostExtensionSettings.sd = {
            source: 'google',
            character_reference_enabled: false,
            illustration: {
                enabled: true,
                autoGenerate: false,
                initialized: true,
                currentPresetId: 'p1',
                presets: [{
                    id: 'p1',
                    name: 'Tag style',
                    updatedAt: 12345,
                    promptDefaultsInitialized: true,
                    illustrationPrompt: 'Custom prompt',
                    studioPrompt: 'Custom studio',
                    explorationPrompt: 'Custom exploration',
                    llm: { apiPresetName: '', llmPresetName: '' },
                    explorationLlm: { apiPresetName: '', llmPresetName: '' },
                    visualInspection: false,
                }],
            },
        };

        let failSave = false;
        const context = makeUiContext({
            extensionSettings: hostExtensionSettings,
            translate: (fallback, _key) => fallback,
            saveSettings: async () => {
                if (failSave) throw new Error('Disk full');
            },
            workbench: undefined,
        });
        delete context.workbench;
        currentHostContext = context;
        globalThis.Luker = { getContext: () => context };

        const { initSettingsUi } = await import('../public/scripts/extensions/stable-diffusion/illustration/settings-ui.js');
        const handle = await initSettingsUi({
            settings: hostExtensionSettings.sd.illustration,
            saveSettings: () => {},
            context,
            onEnabledChange: () => {},
        });

        const block = document.querySelector('#sd_container [data-settings-id]');
        expect(block).toBeTruthy();
        expect(block.textContent).not.toContain('sd_illustration_');
        expect(block.textContent).toContain('Illustrate assistant messages automatically');
        expect(block.textContent).toContain('Image Studio');

        const mainCard = block.querySelector('.luker-bsum[data-bsum-id="sd-illustration-main"]');
        const profileCard = block.querySelector('.luker-bsum[data-bsum-id="sd-illustration-profile-agent"]');
        expect(mainCard).not.toBeNull();
        expect(profileCard).not.toBeNull();

        const refChip = profileCard.querySelector('button.luker-bsum-tok[data-bsum-fields="characterReferenceEnabled"]');
        expect(refChip).not.toBeNull();
        refChip.click();
        expect(document.activeElement).toBe(refInput);

        failSave = true;
        const resetBtns = [...block.querySelectorAll('button, [role="button"]')].filter(
            el => el.textContent.trim() === 'Reset to default',
        );
        expect(resetBtns).toHaveLength(3);
        resetBtns[2].click();
        await new Promise(r => setTimeout(r, 20));
        expect(hostExtensionSettings.sd.illustration.presets[0].explorationPrompt).toBe('Custom exploration');
        expect(hostExtensionSettings.sd.illustration.presets[0].updatedAt).toBe(12345);

        handle?.destroy?.();
    });
});
