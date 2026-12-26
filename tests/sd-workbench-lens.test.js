/**
 * @jest-environment jsdom
 */
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { attachWorkbench } from './_wb-ctx.js';
import { createWorkbenchRegistry } from '../public/scripts/extensions/workbench/registry.js';
import { createRunStore } from '../public/scripts/run-panel/store.js';
import { createRecorder, createMemoryStorage } from '../public/scripts/run-panel/recorder.js';
import { DEFAULT_EXPLORATION_PROMPT } from '../public/scripts/extensions/stable-diffusion/exploration/prompts.js';
import { initSdLens } from '../public/scripts/extensions/stable-diffusion/lens/index.js';
import { createStudioSessionStore, normalizeStudioSession } from '../public/scripts/extensions/stable-diffusion/lens/studio-store.js';
import {
    applyQuickTier,
    detectQuickTier,
    describeQuickTiers,
    listQuickTierChoices,
    validateSettingsDef,
} from '../public/scripts/lens-shared/settings-schema/core.js';
import { validateWorkbenchHooks } from '../public/scripts/extensions/workbench/model/settings-registry.js';
import {
    captureModules,
    diffCaptures,
    moduleAlerts,
    moduleNeedsFunctionCalling,
    revertChanges,
} from '../public/scripts/extensions/workbench/model/modules.js';
import {
    createIllustrationQuickTiers,
    wasSdConfiguredAtStartup,
} from '../public/scripts/extensions/stable-diffusion/illustration/quick-tiers.js';

jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    Popup: class {},
    callGenericPopup: async () => null,
    POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, CUSTOM1: 1001, CUSTOM2: 1002 },
    POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 },
}));

const { initSettingsUi } = await import('../public/scripts/extensions/stable-diffusion/illustration/settings-ui.js');

beforeAll(() => {
    globalThis.structuredClone ??= value => JSON.parse(JSON.stringify(value));
    if (!globalThis.CSS) globalThis.CSS = {};
    if (typeof globalThis.CSS.escape !== 'function') {
        globalThis.CSS.escape = s => String(s).replace(/[^a-zA-Z0-9_\u00a0-\uffff-]/g, c => `\\${c}`);
    }
    if (!globalThis.matchMedia) {
        globalThis.matchMedia = () => ({
            matches: false,
            addEventListener: () => {},
            removeEventListener: () => {},
        });
    }
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = cb => setTimeout(cb, 0);
    }
    if (!globalThis.cancelAnimationFrame) {
        globalThis.cancelAnimationFrame = id => clearTimeout(id);
    }
});

beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
});

function createHarnessContext({ recorder = null, workbenchRegistry = null } = {}) {
    const namespaces = new Map();
    const reg = workbenchRegistry || createWorkbenchRegistry();
    const rec = recorder || createRecorder({ storage: createMemoryStorage() });
    const openedCalls = [];
    reg.setOpenHandler(async opts => {
        openedCalls.push(opts);
        return opts;
    });

    const sdSettings = {
        source: 'google',
        model: 'gemini-2.5-flash-image',
        illustration: {
            enabled: true,
            autoGenerate: false,
            initialized: true,
            currentPresetId: 'preset_1',
            presets: [{
                id: 'preset_1',
                name: 'Tag style',
                promptDefaultsInitialized: true,
                illustrationPrompt: 'Prompt instructions',
                studioPrompt: 'Studio instructions',
                explorationPrompt: DEFAULT_EXPLORATION_PROMPT,
                llm: { apiPresetName: '', llmPresetName: '' },
                explorationLlm: { apiPresetName: '', llmPresetName: '' },
                visualInspection: false,
            }],
        },
    };

    const ctx = {
        chatId: 'chat_lens_1',
        characterId: 0,
        name1: 'Traveler',
        name2: 'Lyra',
        characters: [
            {
                name: 'Lyra',
                avatar: 'lyra.png',
                description: 'Navigator with a silver braid.',
                data: { extensions: { world: 'HorizonLore' } },
            },
            {
                name: 'Kaelen',
                avatar: 'kaelen.png',
                description: 'Vanguard captain.',
                data: { extensions: {} },
            },
        ],
        extensionSettings: { sd: sdSettings },
        addLocaleData: () => {},
        translate: text => String(text ?? ''),
        getCurrentLocale: () => 'en',
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        workbench: reg,
        runPanel: {
            getRunRecorder: () => rec,
            attachDock: (store, opts) => rec.attach(store, opts?.source || 'sd'),
        },
        async getGlobalState(ns) {
            return {
                ok: true,
                state: namespaces.has(ns) ? JSON.parse(JSON.stringify(namespaces.get(ns))) : {},
            };
        },
        async updateGlobalState(ns, updater) {
            const prev = namespaces.has(ns) ? JSON.parse(JSON.stringify(namespaces.get(ns))) : {};
            const next = await updater(prev);
            if (next !== null && next !== undefined) {
                namespaces.set(ns, JSON.parse(JSON.stringify(next)));
            }
            return { ok: true, state: namespaces.get(ns) || {} };
        },
        async generateTask() {
            return {
                toolCalls: [],
                assistantText: 'Exploration complete.',
            };
        },
    };

    attachWorkbench(ctx);
    return { ctx, reg, rec, namespaces, openedCalls, sdSettings };
}

describe('workbench sd studio legacy migration', () => {
    test('preservesLegacyStudioContent', async () => {
        const { ctx } = createHarnessContext();
        const legacySession = {
            id: 'sess_legacy_oc',
            title: 'Legacy OC Sheet',
            presetId: 'preset_1',
            mode: 'character_design',
            targetProfileId: 'char_99',
            sourceKind: 'card',
            sourceCardAvatar: 'lyra.png',
            stagedProfileDraft: { name: 'Aurelia', outfits: [] },
            visualReview: true,
            attachedReferences: [{ imagePath: '/user/images/_studio/base.png', role: 'source' }],
            messages: [
                { id: 'm_u1', role: 'user', content: 'Draw a golden observatory portrait.', at: 100, tool_calls: [], tool_results: [] },
                {
                    id: 'm_a1',
                    role: 'assistant',
                    content: 'Generated the observatory portrait.',
                    at: 200,
                    tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'generate_image', arguments: '{"prompt":"observatory"}' } }],
                    tool_results: [{ tool_call_id: 'tc_1', content: '{"status":"ready","image_id":"img_1"}' }],
                },
            ],
            images: [{
                id: 'img_1',
                messageId: 'm_a1',
                prompt: '1girl, observatory, lantern',
                negativePrompt: 'blurry',
                aspectRatio: '2:3',
                imageUrl: '/user/images/_studio/obs_1.png',
                sourceImageId: '',
                characterImageIds: [],
                loras: [{ name: 'detail.safetensors', weight: 0.7 }],
                status: 'ready',
                error: '',
                createdAt: 200,
            }],
            createdAt: 100,
            updatedAt: 200,
        };

        const normalized = normalizeStudioSession(legacySession);
        expect(normalized.messages).toEqual(legacySession.messages);
        expect(normalized.images).toEqual(legacySession.images);
        expect(normalized.attachedReferences).toEqual(legacySession.attachedReferences);
        expect(normalized.visualReview).toBe(true);
        for (const retiredKey of ['mode', 'targetProfileId', 'sourceKind', 'sourceCardAvatar', 'stagedProfileDraft']) {
            expect(Object.hasOwn(normalized, retiredKey)).toBe(false);
        }

        await ctx.updateGlobalState('sd_studio_sessions', () => ({
            version: 1,
            sessions: { [legacySession.id]: legacySession },
        }));
        const store = createStudioSessionStore(ctx);
        const loaded = await store.getSession(legacySession.id);
        expect(loaded.messages).toEqual(legacySession.messages);
        expect(loaded.images).toEqual(legacySession.images);
        expect(loaded.attachedReferences).toEqual(legacySession.attachedReferences);
        for (const retiredKey of ['mode', 'targetProfileId', 'sourceKind', 'sourceCardAvatar', 'stagedProfileDraft']) {
            expect(Object.hasOwn(loaded, retiredKey)).toBe(false);
        }
    });
});

describe('workbench sd AskProvider and SuggestRuleProvider', () => {
    test('AskProvider snapshot and SuggestRuleProvider detect broken profile, failed run, and reference conflicts', async () => {
        const { ctx, reg, rec, sdSettings } = createHarnessContext();
        Object.assign(sdSettings, {
            connection_profile: '',
            generationPresets: {
                currentId: 'gp_active',
                presets: [{
                    id: 'gp_active',
                    name: 'Preset One',
                    config: { connection_profile: 'Deleted Preset Profile' },
                }],
            },
            auto_url: 'http://192.168.1.55:7860',
            auto_auth: 'admin:supersecretpassword',
            vlad_auth: 'vlad:topsecret',
            comfy_url: 'http://10.0.0.9:8188',
            novel_url: 'https://private-nai-proxy.internal.local',
            chat_image_url: 'https://relay.private.example/v1',
            api_key: 'sk-live-secret-999999',
        });
        ctx.connectionProfiles = {
            list: () => [{ id: 'prof_uuid_99', name: 'Valid Profile' }],
        };

        const runStore = createRunStore();
        rec.attach(runStore, 'sd');
        const badRunId = runStore.startRun({ mode: 'image', chatKey: 'chat_lens_1' });
        runStore.appendRound({ runId: badRunId, round: { id: 'r_err', label: 'Message #5' } });
        runStore.finishRun({ runId: badRunId, status: 'error', error: 'Upstream 500' });

        const originalFetch = globalThis.fetch;
        globalThis.fetch = async (url) => {
            if (url === '/api/sd/comfy/workflows') {
                return { ok: true, status: 200, json: async () => [] };
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        };
        globalThis.Luker = { getContext: () => ctx };
        const cleanup = initSdLens({ getContext: () => ctx });

        try {
            const askProvider = reg.getAskProviders().find(p => p.id === 'sd');
            expect(askProvider).toBeDefined();

            const snap = await askProvider.getSnapshot(ctx);
            const suggestProvider = reg.getSuggestRuleProviders().find(p => p.id === 'sd');
            expect(suggestProvider).toBeDefined();

            const missingConnRule = suggestProvider.rules.find(r => r.id === 'sd.missing-connection-profile');
            const failedRunRule = suggestProvider.rules.find(r => r.id === 'sd.last-run-failed');
            expect(missingConnRule).toBeDefined();
            expect(failedRunRule).toBeDefined();

            const wbSnap = { providers: { sd: snap } };
            const connHit = missingConnRule.check(wbSnap);
            expect(connHit).not.toBeNull();
            expect(connHit.text).toContain('Deleted Preset Profile');

            const runHit = failedRunRule.check(wbSnap);
            expect(runHit).not.toBeNull();

            // Rebind active generation preset to valid profile NAME (where id !== name) -> missing-connection-profile clears
            sdSettings.generationPresets.presets[0].config.connection_profile = 'Valid Profile';
            const cleanSnap = await askProvider.getSnapshot(ctx);
            expect(missingConnRule.check({ providers: { sd: cleanSnap } })).toBeNull();

            // sd.reference-config-conflict SuggestRule fires when switches conflict with backend protocol
            const conflictRule = suggestProvider.rules.find(r => r.id === 'sd.reference-config-conflict');
            expect(conflictRule).toBeDefined();
            expect(conflictRule.check({ providers: { sd: cleanSnap } })).toBeNull();

            sdSettings.source = 'google';
            sdSettings.model = 'imagen-3.0-generate-002';
            sdSettings.img2img_enabled = true;
            const conflictSnap = await askProvider.getSnapshot(ctx);
            expect(conflictSnap.img2imgEnabled).toBe(true);
            expect(conflictSnap.referenceWarnings.map(w => w.code)).toContain('google_model_no_image_input');
            const conflictHit = conflictRule.check({ providers: { sd: conflictSnap } });
            expect(conflictHit).not.toBeNull();
            expect(conflictHit.sig).toContain('google_model_no_image_input');
        } finally {
            globalThis.fetch = originalFetch;
            cleanup();
        }
    });
});

describe('sd quickTiers adapter and hooks.wasConfiguredAtStartup', () => {
    function makeSdHarness({
        enabled = false,
        autoGenerate = false,
        interactive_mode = false,
        function_tool = false,
        wand_visible = false,
        command_visible = false,
        saveSettings = jest.fn(async () => ({ ok: true, status: 'saved' })),
        onEnabledChange = jest.fn(),
        onFunctionToolChanged = jest.fn(),
    } = {}) {
        const { ctx, reg, sdSettings } = createHarnessContext();
        Object.assign(sdSettings, {
            interactive_mode,
            function_tool,
            wand_visible,
            command_visible,
        });
        sdSettings.illustration.enabled = enabled;
        sdSettings.illustration.autoGenerate = autoGenerate;

        let activeSave = saveSettings;
        ctx.saveSettings = (...args) => activeSave(...args);
        ctx.saveSettingsDebounced = jest.fn();
        ctx.eventTypes = {};
        ctx.eventSource = { on() {}, removeListener() {}, emit() {} };

        const sdContainer = document.createElement('div');
        sdContainer.id = 'sd_container';
        document.body.appendChild(sdContainer);

        const prevLuker = globalThis.Luker;
        globalThis.Luker = { getContext: () => ctx };

        let uiHandle = null;
        return {
            ctx,
            reg,
            sdSettings,
            onEnabledChange,
            onFunctionToolChanged,
            setSaveSettings(fn) { activeSave = fn; },
            async mount() {
                uiHandle = await initSettingsUi({
                    settings: sdSettings.illustration,
                    saveSettings: ctx.saveSettingsDebounced,
                    context: ctx,
                    onEnabledChange,
                    onFunctionToolChanged,
                });
                return reg.getSettingsDef('stable-diffusion');
            },
            cleanup() {
                uiHandle?.destroy?.();
                globalThis.Luker = prevLuker;
            },
        };
    }

    test('passes validateSettingsDef & validateWorkbenchHooks with 3 tiers and zero DOM manipulation', async () => {
        expect(typeof createIllustrationQuickTiers).toBe('function');
        expect(typeof wasSdConfiguredAtStartup).toBe('function');

        const harness = makeSdHarness();
        try {
            const def = await harness.mount();
            expect(def).toBeTruthy();
            expect(validateSettingsDef(def)).toEqual({ ok: true, errors: [] });
            expect(validateWorkbenchHooks(def.hooks)).toEqual([]);
            expect(listQuickTierChoices(def).map(c => c.value)).toEqual([
                'off',
                'manual-studio',
                'auto-illustrate',
            ]);
        } finally {
            harness.cleanup();
        }
    });

    test('all 3 tiers drive modern sd.illustration fields, round-trip via detect(), clear legacy triggers cleanly, and never touch wand_visible or command_visible', async () => {
        const harness = makeSdHarness({
            enabled: false,
            autoGenerate: false,
            interactive_mode: true,
            function_tool: true,
            wand_visible: true,
            command_visible: true,
        });
        try {
            const def = await harness.mount();
            const { sdSettings, onFunctionToolChanged, reg } = harness;

            expect(detectQuickTier(def)).toBe('');
            expect(moduleNeedsFunctionCalling(def)).toBe(true);
            expect(def.hooks.wasConfiguredAtStartup()).toBe(true);

            // auto-illustrate enables modern auto-generation and clears legacy triggers + invokes onFunctionToolChanged
            await applyQuickTier(def, 'auto-illustrate');
            expect(sdSettings.illustration.enabled).toBe(true);
            expect(sdSettings.illustration.autoGenerate).toBe(true);
            expect(sdSettings.interactive_mode).toBe(false);
            expect(sdSettings.function_tool).toBe(false);
            expect(sdSettings.wand_visible).toBe(true);
            expect(sdSettings.command_visible).toBe(true);
            expect(onFunctionToolChanged).toHaveBeenCalledTimes(1);
            expect(detectQuickTier(def)).toBe('auto-illustrate');
            expect(moduleNeedsFunctionCalling(def)).toBe(false);

            // manual-studio enables Studio / per-message draw with autoGenerate: false
            await applyQuickTier(def, 'manual-studio');
            expect(sdSettings.illustration.enabled).toBe(true);
            expect(sdSettings.illustration.autoGenerate).toBe(false);
            expect(sdSettings.wand_visible).toBe(true);
            expect(sdSettings.command_visible).toBe(true);
            expect(detectQuickTier(def)).toBe('manual-studio');
            expect(moduleNeedsFunctionCalling(def)).toBe(false);

            // Re-enable legacy triggers, then verify off clears both and calls onFunctionToolChanged
            await def.store.set('sd.interactive_mode', true);
            await def.store.set('sd.function_tool', true);
            expect(onFunctionToolChanged).toHaveBeenCalledTimes(2);
            // Writing same value again does NOT re-invoke onFunctionToolChanged
            await def.store.set('sd.function_tool', true);
            expect(onFunctionToolChanged).toHaveBeenCalledTimes(2);
            expect(moduleNeedsFunctionCalling(def)).toBe(true);

            // Legacy-only alert surfaces when illustration is off and legacy trigger is active
            sdSettings.illustration.enabled = false;
            sdSettings.illustration.autoGenerate = false;
            expect(detectQuickTier(def)).toBe('');
            expect(describeQuickTiers(def)).toMatchObject({ tierId: '', enabled: true });
            const legacyAlerts = moduleAlerts('stable-diffusion', reg);
            expect(legacyAlerts.map(a => a.id)).toContain('legacy-image-mode');

            await applyQuickTier(def, 'off');
            expect(sdSettings.illustration.enabled).toBe(false);
            expect(sdSettings.illustration.autoGenerate).toBe(false);
            expect(sdSettings.interactive_mode).toBe(false);
            expect(sdSettings.function_tool).toBe(false);
            expect(sdSettings.wand_visible).toBe(true);
            expect(sdSettings.command_visible).toBe(true);
            expect(onFunctionToolChanged).toHaveBeenCalledTimes(3);
            expect(detectQuickTier(def)).toBe('off');
            expect(describeQuickTiers(def)).toMatchObject({ tierId: 'off', enabled: false });
            expect(moduleNeedsFunctionCalling(def)).toBe(false);
            expect(def.hooks.wasConfiguredAtStartup()).toBe(false);

            // Legacy-only alert action switches cleanly to auto-illustrate and clears legacy flags
            sdSettings.interactive_mode = true;
            await moduleAlerts('stable-diffusion', reg).find(a => a.id === 'legacy-image-mode').action.run();
            expect(sdSettings.illustration.enabled).toBe(true);
            expect(sdSettings.illustration.autoGenerate).toBe(true);
            expect(sdSettings.interactive_mode).toBe(false);
            expect(detectQuickTier(def)).toBe('auto-illustrate');
            await applyQuickTier(def, 'off');

            // Round-trip all transition pairs
            const ids = def.quickTiers.tiers.map(t => t.id);
            for (const from of ids) {
                for (const to of ids) {
                    await applyQuickTier(def, from);
                    expect(detectQuickTier(def)).toBe(from);
                    await applyQuickTier(def, to);
                    expect(detectQuickTier(def)).toBe(to);
                    expect(sdSettings.wand_visible).toBe(true);
                    expect(sdSettings.command_visible).toBe(true);
                }
            }

            // Duplicate legacy triggers alert when auto-illustrate + interactive_mode are both on
            sdSettings.illustration.enabled = true;
            sdSettings.illustration.autoGenerate = true;
            sdSettings.interactive_mode = true;
            expect(detectQuickTier(def)).toBe('');
            const alerts = moduleAlerts('stable-diffusion', reg);
            expect(alerts.map(a => a.id)).toContain('duplicate-legacy-triggers');
            await alerts.find(a => a.id === 'duplicate-legacy-triggers').action.run();
            expect(sdSettings.interactive_mode).toBe(false);
            expect(detectQuickTier(def)).toBe('auto-illustrate');
        } finally {
            harness.cleanup();
        }
    });

    test('hooks.wasConfiguredAtStartup checks illustration.enabled || sd.interactive_mode || sd.function_tool', async () => {
        const harness = makeSdHarness({
            enabled: false,
            autoGenerate: false,
            interactive_mode: false,
            function_tool: false,
            wand_visible: true,
            command_visible: true,
        });
        try {
            const def = await harness.mount();
            const { sdSettings } = harness;
            const { wasConfiguredAtStartup } = def.hooks;

            expect(wasConfiguredAtStartup()).toBe(false);

            sdSettings.illustration.enabled = true;
            expect(wasConfiguredAtStartup()).toBe(true);
            sdSettings.illustration.enabled = false;

            sdSettings.interactive_mode = true;
            expect(wasConfiguredAtStartup()).toBe(true);
            sdSettings.interactive_mode = false;

            sdSettings.function_tool = true;
            expect(wasConfiguredAtStartup()).toBe(true);
            sdSettings.function_tool = false;

            expect(wasConfiguredAtStartup()).toBe(false);
        } finally {
            harness.cleanup();
        }
    });

    test('capture() / restore() round-trips { enabled, autoGenerate, interactive_mode, function_tool }, rolls back on save failure, and verifies sd_quick_* locale coverage', async () => {
        const harness = makeSdHarness({
            enabled: false,
            autoGenerate: false,
            interactive_mode: true,
            function_tool: true,
            wand_visible: true,
            command_visible: false,
        });
        try {
            const def = await harness.mount();
            const { ctx, reg, sdSettings, onFunctionToolChanged, setSaveSettings } = harness;

            expect(def.quickTiers.check(def.store)).toEqual({ ok: true, missing: [] });

            const directSnap = def.quickTiers.capture(def.store, { owner: 'global' });
            expect(directSnap).toEqual({
                enabled: false,
                autoGenerate: false,
                interactive_mode: true,
                function_tool: true,
            });

            await applyQuickTier(def, 'off');
            expect(sdSettings.interactive_mode).toBe(false);
            expect(sdSettings.function_tool).toBe(false);
            expect(onFunctionToolChanged).toHaveBeenCalledTimes(1);

            await def.quickTiers.restore(def.store, directSnap);
            expect(sdSettings.illustration.enabled).toBe(false);
            expect(sdSettings.illustration.autoGenerate).toBe(false);
            expect(sdSettings.interactive_mode).toBe(true);
            expect(sdSettings.function_tool).toBe(true);
            expect(sdSettings.wand_visible).toBe(true);
            expect(sdSettings.command_visible).toBe(false);
            expect(onFunctionToolChanged).toHaveBeenCalledTimes(2);

            // Workbench captureModules / diffCaptures / revertChanges
            const wbBefore = captureModules(ctx, { modules: ['stable-diffusion'], owner: 'global', registry: reg, core: false });
            await applyQuickTier(def, 'auto-illustrate');
            const wbAfter = captureModules(ctx, { modules: ['stable-diffusion'], owner: 'global', registry: reg, core: false });
            const changes = diffCaptures(wbBefore, wbAfter);
            expect(changes.length).toBeGreaterThan(0);

            await revertChanges(ctx, changes, { registry: reg });
            expect(sdSettings.illustration.enabled).toBe(false);
            expect(sdSettings.illustration.autoGenerate).toBe(false);
            expect(sdSettings.interactive_mode).toBe(true);
            expect(sdSettings.function_tool).toBe(true);

            // Rollback on saveSettings failure during apply and restore
            setSaveSettings(jest.fn(async () => { throw new Error('disk full'); }));
            const callsBeforeFail = onFunctionToolChanged.mock.calls.length;
            await expect(applyQuickTier(def, 'auto-illustrate')).rejects.toThrow('disk full');
            expect(sdSettings.illustration.enabled).toBe(false);
            expect(sdSettings.illustration.autoGenerate).toBe(false);
            expect(sdSettings.interactive_mode).toBe(true);
            expect(sdSettings.function_tool).toBe(true);
            expect(harness.onEnabledChange).toHaveBeenLastCalledWith(false);
            expect(onFunctionToolChanged.mock.calls.length).toBe(callsBeforeFail + 2);
            expect(onFunctionToolChanged).toHaveBeenLastCalledWith(true);

            setSaveSettings(jest.fn(async () => ({ ok: false, status: 'error', error: 'save rejected' })));
            await expect(def.quickTiers.restore(def.store, {
                enabled: true,
                autoGenerate: true,
                interactive_mode: false,
                function_tool: false,
            })).rejects.toThrow('save rejected');
            expect(sdSettings.illustration.enabled).toBe(false);
            expect(sdSettings.interactive_mode).toBe(true);
            expect(sdSettings.function_tool).toBe(true);

            // check() reports missing when extensionSettings.sd is absent
            delete ctx.extensionSettings.sd;
            expect(def.quickTiers.check(def.store)).toEqual({ ok: false, missing: ['sd'] });
            expect(describeQuickTiers(def).enabled).toBe(false);
        } finally {
            harness.cleanup();
        }
    });

    test('hooks.backup and hooks.presetPack cover modern sd.illustration presets, strip backend URLs/auth, sync onFunctionToolChanged, and expose Preset pack link', async () => {
        const onFunctionToolChanged = jest.fn();
        const openPresetPackModal = jest.fn();
        const harness = makeSdHarness({
            enabled: true,
            autoGenerate: true,
            interactive_mode: false,
            function_tool: false,
            wand_visible: true,
            command_visible: true,
            onFunctionToolChanged,
        });
        try {
            const { ctx, sdSettings } = harness;
            Object.assign(sdSettings, {
                auto_url: 'http://127.0.0.1:7860',
                auto_auth: 'secret:pass',
                comfy_url: 'http://127.0.0.1:8188',
                prompt_prefix: 'masterpiece',
                negative_prompt: 'blurry',
                style: 'anime',
            });
            Object.assign(sdSettings.illustration, {
                initialized: true,
                currentPresetId: 'p-local',
                presets: [{
                    id: 'p-local',
                    name: 'Local Watercolor',
                    illustrationPrompt: 'Draw watercolor scenes.',
                    studioPrompt: 'Studio prompt',
                    explorationPrompt: 'Explore prompt',
                    llm: { apiPresetName: 'Local Vision API', llmPresetName: 'Illustration Style Prompt' },
                    explorationLlm: { apiPresetName: 'Local Explore API', llmPresetName: 'Explore Style Prompt' },
                    visualInspection: true,
                }],
                contextMessageCount: 12,
                maxConcurrentGenerations: 2,
                minGenerationInterval: 500,
                imageDisplayWidth: 85,
            });
            const def = await harness.mount();
            const origGetApi = ctx.getExtensionApi;
            ctx.getExtensionApi = (name) => (name === 'workbench' ? { apiVersion: 1, openPresetPackModal } : origGetApi?.(name));

            expect(validateSettingsDef(def).errors).toEqual([]);
            expect(validateWorkbenchHooks(def.hooks)).toEqual([]);
            expect(def.hooks.backup.sections).toEqual(['sd_illustration', 'sd']);
            expect(def.hooks.presetPack.kind).toBe('image');

            const packLink = def.links.find(l => l.id === 'sd-preset-pack');
            expect(packLink).toBeDefined();
            packLink.run({ renderer: 'workbench' });
            expect(openPresetPackModal).toHaveBeenCalledWith({ kind: 'image' });

            const packHook = def.hooks.presetPack;
            const extracted = packHook.extract(def.store, { stripped: [] });
            expect(extracted.enabled).toBe(true);
            expect(extracted.autoGenerate).toBe(true);
            expect(extracted.promptPrefix).toBe('masterpiece');
            expect(extracted.presets).toHaveLength(1);
            expect(extracted.presets[0].llm.llmPresetName).toBe('Illustration Style Prompt');
            expect(extracted.presets[0].llm.apiPresetName).toBeUndefined();
            expect(JSON.stringify(extracted)).not.toContain('http://127.0.0.1:7860');
            expect(JSON.stringify(extracted)).not.toContain('secret:pass');
            expect(JSON.stringify(extracted)).not.toContain('Local Vision API');

            expect(packHook.presetRefs(extracted)).toEqual(['Illustration Style Prompt', 'Explore Style Prompt']);
            const remapped = packHook.remapPresetRefs(extracted, {
                'Illustration Style Prompt': 'Illustration Style Prompt (imported)',
            });
            expect(remapped.presets[0].llm.llmPresetName).toBe('Illustration Style Prompt (imported)');

            // Importing a preset with a colliding ID but different content must allocate a safe ID and preserve existing user presets
            const importedPayload = packHook.validate({
                enabled: true,
                autoGenerate: false,
                functionTool: true,
                currentPresetId: 'p-local',
                presets: [{
                    id: 'p-local',
                    name: 'Community Oil Painting',
                    illustrationPrompt: 'Oil painting style.',
                    studioPrompt: 'Oil studio.',
                    explorationPrompt: 'Oil explore.',
                    llm: { llmPresetName: 'Oil Prompt' },
                    explorationLlm: { llmPresetName: '' },
                    visualInspection: false,
                }],
            }, { path: 'payload', errors: [], warnings: [], stripped: [] });

            onFunctionToolChanged.mockClear();
            await packHook.apply(def.store, importedPayload, { ctx });
            expect(sdSettings.illustration.presets).toHaveLength(2);
            expect(sdSettings.illustration.presets.some(p => p.name === 'Local Watercolor')).toBe(true);
            expect(sdSettings.illustration.presets.some(p => p.name === 'Community Oil Painting')).toBe(true);
            expect(sdSettings.illustration.currentPresetId).not.toBe('p-local');
            expect(sdSettings.function_tool).toBe(true);
            expect(onFunctionToolChanged).toHaveBeenCalledTimes(1);
            // Local backend URLs & auth preserved
            expect(sdSettings.auto_url).toBe('http://127.0.0.1:7860');
            expect(sdSettings.auto_auth).toBe('secret:pass');

            // Backup export -> mutate -> import preserves local URLs/auth & apiPresetName
            const backupHook = def.hooks.backup;
            const exported = backupHook.export(def.store, { stripped: [] });
            expect(JSON.stringify(exported)).not.toContain('http://127.0.0.1:7860');
            expect(JSON.stringify(exported)).not.toContain('secret:pass');

            sdSettings.illustration.enabled = false;
            sdSettings.prompt_prefix = 'changed';
            const normErrors = [];
            const normalized = backupHook.normalize(exported, { errors: normErrors, warnings: [], stripped: [] });
            expect(normErrors).toEqual([]);
            await backupHook.import(def.store, normalized, { ctx });
            expect(sdSettings.illustration.enabled).toBe(true);
            expect(sdSettings.prompt_prefix).toBe('masterpiece');
            expect(sdSettings.auto_url).toBe('http://127.0.0.1:7860');
            expect(sdSettings.auto_auth).toBe('secret:pass');
            expect(sdSettings.illustration.presets.find(p => p.id === 'p-local').llm.apiPresetName).toBe('Local Vision API');
        } finally {
            harness.cleanup();
        }
    });
});
