/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { createApiSettingsPage } from '../../public/scripts/extensions/workbench/pages/api-settings.js';
import { mountWorkbench } from '../../public/scripts/extensions/workbench/app.js';
import {
    deleteApiProfile,
    readApiState,
    getQuickProviderCatalog,
    selectMainApiProfile,
    setAuxiliaryApiConfig,
    createQuickApiProfile,
    updateQuickApiProfile,
    openPlugDrawer,
    listModelsForDraft,
    listOpenAIPresetNames,
    saveOpenAIPreset,
    subscribeWorkbenchBindingLifecycle,
} from '../../public/scripts/extensions/workbench/source-luker.js';
import { createConnectionManagerWorkbenchApi } from '../../public/scripts/extensions/connection-manager/workbench-api.js';
import { BUILTIN_PRESET_REFS } from '../../public/scripts/lib/builtin-presets.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function makeCatalog() {
    return {
        chat: [
            { id: 'openai', label: 'OpenAI', secretKey: 'api_key_openai', supportsUrlOverride: true, requiresUrl: false, defaultUrl: 'https://api.openai.com/v1', requiresKey: true, supportsModelList: true, defaultModel: '', needsModel: true },
            { id: 'custom', label: 'Custom (OpenAI-compatible)', secretKey: 'api_key_custom', supportsUrlOverride: true, requiresUrl: true, defaultUrl: '', requiresKey: false, supportsModelList: true, defaultModel: '', needsModel: true },
            { id: 'perplexity', label: 'Perplexity', secretKey: 'api_key_perplexity', supportsUrlOverride: false, requiresUrl: false, defaultUrl: 'https://api.perplexity.ai', requiresKey: true, supportsModelList: false, defaultModel: '', needsModel: true },
        ],
        embed: [
            { id: 'openai', label: 'OpenAI', secretKey: 'api_key_openai', supportsUrlOverride: true, requiresUrl: false, defaultUrl: 'https://api.openai.com/v1', requiresKey: true, supportsModelList: true, defaultModel: 'text-embedding-3-small', needsModel: true },
            { id: 'ollama', label: 'Ollama', secretKey: null, supportsUrlOverride: true, requiresUrl: true, defaultUrl: '', requiresKey: false, supportsModelList: true, defaultModel: 'mxbai-embed-large', needsModel: true },
            { id: 'transformers', label: 'Local (Transformers.js)', secretKey: null, supportsUrlOverride: false, requiresUrl: false, defaultUrl: '', requiresKey: false, supportsModelList: false, defaultModel: '', needsModel: false },
        ],
        rerank: [
            { id: 'cohere', label: 'Cohere', secretKey: 'api_key_cohere', supportsUrlOverride: true, requiresUrl: false, defaultUrl: 'https://api.cohere.com/v1', requiresKey: true, supportsModelList: true, defaultModel: 'rerank-v3.5', needsModel: true },
            { id: 'custom', label: 'Custom (OpenAI-compatible)', secretKey: null, supportsUrlOverride: true, requiresUrl: true, defaultUrl: '', requiresKey: false, supportsModelList: true, defaultModel: '', needsModel: true },
        ],
    };
}

function makeHarness({
    selectedProfileId = 'chat-1',
    auxiliaryProfile = 'Fast Aux',
    auxiliaryPreset = '',
    profiles = [
        { id: 'chat-1', name: 'Main Claude', mode: 'cc', api: 'claude', source: 'claude', apiUrl: '', model: 'claude-sonnet-4', hasSecret: true, isMain: true, isAuxiliary: false },
        { id: 'chat-2', name: 'Fast Aux', mode: 'cc', api: 'openai', source: 'openai', apiUrl: 'https://relay.example.com/v1', model: 'gpt-4o-mini', hasSecret: true, isMain: false, isAuxiliary: true },
    ],
    embedProfiles = [
        { id: 'emb-1', name: 'Local Ollama Embed', mode: 'embed', api: 'ollama', source: 'ollama', apiUrl: 'http://127.0.0.1:11434', model: 'mxbai-embed-large', hasSecret: false, isMain: false, isAuxiliary: false },
    ],
    rerankProfiles = [
        { id: 'rr-1', name: 'Cohere Rerank', mode: 'rerank', api: 'cohere', source: 'cohere', apiUrl: '', model: 'rerank-v3.5', hasSecret: true, isMain: false, isAuxiliary: false },
    ],
    presets = ['CleanHelper'],
    aiSlots = [
        {
            id: 'memoryExtract',
            moduleId: 'memory',
            moduleTitle: 'Memory Graph',
            label: 'Memory Graph · Auto organize (extract)',
            note: 'Extracts memories',
            presetDefault: 'plugin-only',
            tone: 'memory',
            connection: { kind: 'chat', value: 'Fast Aux' },
            preset: { value: '' },
        },
        {
            id: 'memoryEmbedding',
            moduleId: 'memory',
            moduleTitle: 'Memory Graph',
            label: 'Memory Graph · Vector Embedding',
            note: 'Embeds memories',
            presetDefault: 'plugin-only',
            tone: 'memory',
            connection: { kind: 'embedding', value: 'emb-1' },
            preset: null,
        },
        {
            id: 'memoryRerank',
            moduleId: 'memory',
            moduleTitle: 'Memory Graph',
            label: 'Memory Graph · Rerank model',
            note: 'Reranks results',
            presetDefault: 'plugin-only',
            tone: 'memory',
            connection: { kind: 'rerank', value: 'rr-1' },
            preset: null,
        },
    ],
    workbenchAiDefault = { connection: 'Fast Aux', preset: '' },
} = {}) {
    const state = {
        available: true,
        selectedProfileId,
        auxiliaryProfile,
        auxiliaryPreset,
        profiles: profiles.map(p => ({ ...p })),
        embedProfiles: embedProfiles.map(p => ({ ...p })),
        rerankProfiles: rerankProfiles.map(p => ({ ...p })),
    };
    const slots = aiSlots.map(s => ({
        ...s,
        connection: s.connection ? { ...s.connection } : null,
        preset: s.preset ? { ...s.preset } : null,
    }));
    const catalog = makeCatalog();
    let settings = {
        ai: {
            default: { ...workbenchAiDefault },
            ask: { connection: 'ask-only', preset: '' },
        },
        ask: { sources: {} },
        rules: {},
        dismissed: {},
    };

    const toasts = [];
    const app = {
        toast: jest.fn((text, opts = {}) => toasts.push({ text, ...opts })),
        settings: () => settings,
        saveSettings: jest.fn((next) => { settings = next; return true; }),
        openPlugDrawer: jest.fn(() => true),
        readApiState: jest.fn(() => ({
            ...state,
            profiles: state.profiles.map(p => ({ ...p })),
            embedProfiles: state.embedProfiles.map(p => ({ ...p })),
            rerankProfiles: state.rerankProfiles.map(p => ({ ...p })),
        })),
        getQuickProviderCatalog: jest.fn((mode) => catalog[mode] || []),
        listOpenAIPresetNames: jest.fn(() => [...presets]),
        saveOpenAIPreset: jest.fn(async (name) => {
            if (!presets.includes(name)) presets.push(name);
            return { saved: true, name };
        }),
        selectMainApiProfile: jest.fn(async (id) => {
            state.selectedProfileId = id;
            for (const p of state.profiles) p.isMain = p.id === id;
            return { ok: true };
        }),
        setAuxiliaryApiConfig: jest.fn(async (cfg) => {
            if (Object.hasOwn(cfg, 'profileName')) {
                state.auxiliaryProfile = cfg.profileName;
                for (const p of state.profiles) p.isAuxiliary = Boolean(cfg.profileName) && p.name === cfg.profileName;
            }
            if (Object.hasOwn(cfg, 'presetName')) {
                state.auxiliaryPreset = cfg.presetName;
            }
            return { ok: true };
        }),
        createQuickApiProfile: jest.fn(async (spec) => {
            const created = {
                id: `${spec.mode}-${Date.now()}`,
                name: spec.name,
                mode: spec.mode === 'chat' ? 'cc' : spec.mode,
                api: spec.source,
                source: spec.source,
                responsesAuth: spec.responsesAuth,
                apiUrl: spec.apiUrl || '',
                model: spec.model || '',
                hasSecret: Boolean(spec.apiKey),
                isMain: spec.assignAs === 'main',
                isAuxiliary: spec.assignAs === 'auxiliary',
                plainTextFunctionCalling: Boolean(spec.advanced?.plainTextFunctionCalling),
                plainTextErrorRetry: Boolean(spec.advanced?.plainTextErrorRetry),
                plainTextRetryMaxAttempts: Number(spec.advanced?.plainTextRetryMaxAttempts || 3),
                rpmLimit: Number(spec.advanced?.rpmLimit || 0),
                maxRequestRetries: Number(spec.advanced?.maxRequestRetries || 0),
                requestTimeout: Number(spec.advanced?.requestTimeout || 0),
                networkProxy: String(spec.advanced?.networkProxy || ''),
            };
            if (spec.mode === 'chat') state.profiles.push(created);
            else if (spec.mode === 'embed') state.embedProfiles.push(created);
            else state.rerankProfiles.push(created);
            return { ok: true, profile: created };
        }),
        updateQuickApiProfile: jest.fn(async (spec) => {
            const listKey = spec.mode === 'embed' ? 'embedProfiles' : (spec.mode === 'rerank' ? 'rerankProfiles' : 'profiles');
            const target = state[listKey].find(p => p.id === spec.id);
            if (!target) return { ok: false, error: 'Profile not found' };
            const previousName = target.name;
            const renamed = previousName !== spec.name;
            target.name = spec.name;
            if (spec.source) {
                target.api = spec.source;
                target.source = spec.source;
            }
            if (Object.hasOwn(spec, 'apiUrl')) target.apiUrl = spec.apiUrl || '';
            if (Object.hasOwn(spec, 'model')) target.model = spec.model || '';
            if (spec.apiKey) target.hasSecret = true;
            if (spec.advanced && spec.mode === 'chat') {
                if (Object.hasOwn(spec.advanced, 'plainTextFunctionCalling')) target.plainTextFunctionCalling = Boolean(spec.advanced.plainTextFunctionCalling);
                if (Object.hasOwn(spec.advanced, 'plainTextErrorRetry')) target.plainTextErrorRetry = Boolean(spec.advanced.plainTextErrorRetry);
                if (Object.hasOwn(spec.advanced, 'plainTextRetryMaxAttempts')) target.plainTextRetryMaxAttempts = Number(spec.advanced.plainTextRetryMaxAttempts || 3);
                if (Object.hasOwn(spec.advanced, 'rpmLimit')) target.rpmLimit = Number(spec.advanced.rpmLimit || 0);
                if (Object.hasOwn(spec.advanced, 'maxRequestRetries')) target.maxRequestRetries = Number(spec.advanced.maxRequestRetries || 0);
                if (Object.hasOwn(spec.advanced, 'requestTimeout')) target.requestTimeout = Number(spec.advanced.requestTimeout || 0);
                if (Object.hasOwn(spec.advanced, 'networkProxy')) target.networkProxy = String(spec.advanced.networkProxy || '');
            }
            if (renamed && state.auxiliaryProfile === previousName) {
                state.auxiliaryProfile = target.name;
            }
            return { ok: true, profile: { ...target }, previousName, renamed };
        }),
        deleteApiProfile: jest.fn(async ({ mode, id }) => {
            const listKey = mode === 'embed' ? 'embedProfiles' : (mode === 'rerank' ? 'rerankProfiles' : 'profiles');
            const target = state[listKey].find(p => p.id === id);
            state[listKey] = state[listKey].filter(p => p.id !== id);
            for (const slot of slots) {
                if (slot.connection && (slot.connection.value === id || slot.connection.value === target?.name)) {
                    slot.connection.value = '';
                }
            }
            if (settings.ai.default.connection === id || settings.ai.default.connection === target?.name) {
                settings.ai.default.connection = '';
            }
            return { ok: true, deletedId: id, deletedName: target?.name || '' };
        }),
        listModelsForDraft: jest.fn(async () => ({ ok: true, models: [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }] })),
        listAiSlots: jest.fn(() => slots.map(s => ({
            ...s,
            connection: s.connection ? { ...s.connection } : null,
            preset: s.preset ? { ...s.preset } : null,
        }))),
        writeAiSlot: jest.fn(async (slotId, part, val) => {
            const slot = slots.find(s => s.id === slotId);
            if (!slot?.[part]) return false;
            slot[part].value = val;
            return true;
        }),
    };

    return { app, state, slots, toasts, getSettings: () => settings };
}

describe('workbench API settings page & quick-add', () => {
    beforeEach(() => {
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        if (!globalThis.requestAnimationFrame) {
            globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
        }
        if (!globalThis.cancelAnimationFrame) {
            globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
        }
        if (!globalThis.matchMedia) {
            globalThis.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
        }
    });

    afterEach(() => {
        delete globalThis.Luker;
        delete globalThis.fetch;
        jest.restoreAllMocks();
    });

    test('Review Focus #4: failed writes never emit a success toast and restore dropdowns to live state', async () => {
        const { app, toasts } = makeHarness();
        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();

        // 1. selectMainApiProfile returns { ok: false, error: 'Save failed' }
        app.selectMainApiProfile.mockResolvedValueOnce({ ok: false, error: 'Save failed' });
        const mainSelect = () => page.el.querySelector('[data-assign-field="main"] select');
        mainSelect().value = 'chat-2';
        mainSelect().dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        expect(toasts).toHaveLength(1);
        expect(toasts[0]).toEqual(expect.objectContaining({ error: true, text: 'Save failed' }));
        expect(mainSelect().value).toBe('chat-1');

        // 2. selectMainApiProfile returns false
        toasts.length = 0;
        app.selectMainApiProfile.mockResolvedValueOnce(false);
        mainSelect().value = 'chat-2';
        mainSelect().dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        expect(toasts).toHaveLength(1);
        expect(toasts[0].error).toBe(true);
        expect(mainSelect().value).toBe('chat-1');

        // 3. setAuxiliaryApiConfig (profileName & presetName) fail -> error toast + revert
        toasts.length = 0;
        app.setAuxiliaryApiConfig.mockResolvedValueOnce({ ok: false, error: 'Save failed' });
        const auxSelect = () => page.el.querySelector('[data-assign-field="auxiliary"] select');
        auxSelect().value = 'Main Claude';
        auxSelect().dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        expect(toasts).toHaveLength(1);
        expect(toasts[0]).toEqual(expect.objectContaining({ error: true, text: 'Save failed' }));
        expect(auxSelect().value).toBe('Fast Aux');

        toasts.length = 0;
        app.setAuxiliaryApiConfig.mockResolvedValueOnce(false);
        const presetSelect = () => page.el.querySelector('[data-assign-field="aux-preset"] select');
        presetSelect().value = 'CleanHelper';
        presetSelect().dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        expect(toasts).toHaveLength(1);
        expect(toasts[0].error).toBe(true);
        expect(presetSelect().value).toBe('');

        // 4. writeAiSlot fails (false / { ok: false }) -> error toast + revert
        toasts.length = 0;
        app.writeAiSlot.mockResolvedValueOnce({ ok: false, error: 'Save failed' });
        const memConnSelect = () => page.el.querySelector('[data-override-slot="memoryExtract"] select[data-slot-part="connection"]');
        memConnSelect().value = 'Main Claude';
        memConnSelect().dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        expect(toasts).toHaveLength(1);
        expect(toasts[0]).toEqual(expect.objectContaining({ error: true, text: 'Save failed' }));
        expect(memConnSelect().value).toBe('Fast Aux');

        toasts.length = 0;
        app.writeAiSlot.mockResolvedValueOnce(false);
        const memPresetSelect = () => page.el.querySelector('[data-override-slot="memoryExtract"] select[data-slot-part="preset"]');
        memPresetSelect().value = BUILTIN_PRESET_REFS.agentDirector;
        memPresetSelect().dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        expect(toasts).toHaveLength(1);
        expect(toasts[0].error).toBe(true);
        expect(memPresetSelect().value).toBe('');

        // 5. workbench.ai.default update fails -> error toast + revert
        toasts.length = 0;
        app.saveSettings.mockReturnValueOnce(false);
        const wbConnSelect = () => page.el.querySelector('[data-override-slot="workbench.ai.default"] select[data-slot-part="connection"]');
        wbConnSelect().value = 'Main Claude';
        wbConnSelect().dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        expect(toasts).toHaveLength(1);
        expect(toasts[0].error).toBe(true);
        expect(wbConnSelect().value).toBe('Fast Aux');

        page.destroy();
    });

    test('Review Focus #5: Quick-Add model probe passes AbortSignal, cancels immediately on Cancel/close, and hides fetch when supportsModelList is false', async () => {
        const { app, toasts } = makeHarness();
        let capturedSignal = null;
        app.listModelsForDraft.mockImplementation((_spec, opts) => new Promise((resolve) => {
            capturedSignal = opts?.signal;
            opts?.signal?.addEventListener('abort', () => {
                resolve({ ok: false, code: 'aborted', message: 'Aborted' });
            }, { once: true });
        }));

        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();

        // Open Quick-Add
        page.el.querySelector('[data-api-add-toggle="true"]').click();
        expect(page.el.querySelector('.wb-apiform')).not.toBeNull();

        // Click Fetch models on OpenAI (supportsModelList: true, official default URL -> blank key allowed)
        const fetchBtn = page.el.querySelector('[data-api-fetch-models="true"]');
        expect(fetchBtn).not.toBeNull();
        fetchBtn.click();
        await flush();

        expect(capturedSignal).toBeInstanceOf(AbortSignal);
        expect(capturedSignal.aborted).toBe(false);

        const cancelFetchBtn = page.el.querySelector('[data-api-cancel-fetch="true"]');
        expect(cancelFetchBtn).not.toBeNull();
        cancelFetchBtn.click();
        await flush();

        expect(capturedSignal.aborted).toBe(true);
        expect(page.el.querySelector('[data-api-cancel-fetch="true"]')).toBeNull();
        expect(toasts.filter(t => t.error)).toHaveLength(0);

        // Start a second probe and close the Quick-Add form -> aborts immediately
        let secondSignal = null;
        app.listModelsForDraft.mockImplementationOnce((_spec, opts) => {
            secondSignal = opts?.signal;
            return new Promise(() => {});
        });
        page.el.querySelector('[data-api-fetch-models="true"]').click();
        await flush();
        expect(secondSignal.aborted).toBe(false);

        page.el.querySelector('[data-api-form-cancel="true"]').click();
        expect(secondSignal.aborted).toBe(true);
        expect(page.el.querySelector('.wb-apiform')).toBeNull();

        // Re-open and switch to Perplexity (supportsModelList: false) -> fetch button is hidden
        page.el.querySelector('[data-api-add-toggle="true"]').click();
        const providerSelect = page.el.querySelector('[data-api-field="provider"]');
        providerSelect.value = 'perplexity';
        providerSelect.dispatchEvent(new Event('change', { bubbles: true }));
        expect(page.el.querySelector('[data-api-fetch-models="true"]')).toBeNull();

        page.destroy();
    });

    test('ChatGPT plan probes and saves only the chosen model and auth method, then restores both in the editor', async () => {
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => ({ connected: true, sharing: true, pending: false, maskedEmail: 'u***@example.invalid', accounts: [{ id: 'a1', label: 'u***@example.invalid' }], selected: 'a1' }),
        }));
        const { app, state } = makeHarness();
        const provider = {
            id: 'openai_responses',
            label: 'OpenAI Responses',
            supportsChatGPTPlan: true,
            supportsUrlOverride: true,
            supportsModelList: true,
        };
        app.getQuickProviderCatalog('chat').push(provider);
        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();
        const field = name => page.el.querySelector(`[data-api-field="${name}"]`);
        const set = (name, value) => {
            const el = field(name);
            el.value = value;
            el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
        };
        const pickAuth = mode => page.el.querySelector(`[data-api-field="responsesAuth"] [data-responses-auth="${mode}"]`).click();
        const click = selector => page.el.querySelector(selector).click();

        click('[data-api-add-toggle="true"]');
        expect(field('responsesAuth')).toBeNull();
        set('provider', provider.id);
        expect(field('responsesAuth').dataset.value).toBe('api_key');
        set('name', 'Local plan');
        set('apiUrl', 'https://relay.invalid/v1');
        set('apiKey', 'manual-key');
        set('networkProxy', 'http://localhost:1080');
        set('model', 'manual');
        pickAuth('chatgpt');
        await flush();
        expect(field('responsesAuth').dataset.value).toBe('chatgpt');
        expect(page.el.querySelector('[data-api-chatgpt-panel="true"]')).not.toBeNull();
        for (const key of ['apiUrl', 'apiKey', 'networkProxy']) {
            expect(field(key)).toBeNull();
        }
        expect(field('model').value).toBe('');

        click('[data-api-fetch-models="true"]');
        await flush();
        expect(app.listModelsForDraft.mock.calls[0][0]).toEqual({
            mode: 'chat',
            source: provider.id,
            responsesAuth: 'chatgpt',
        });
        click('[data-model-option="gpt-4o-mini"]');
        pickAuth('api_key');
        expect(field('model').value).toBe('manual');
        expect(page.el.querySelector('[data-model-picker]')).toBeNull();
        pickAuth('chatgpt');
        await flush();
        expect(field('model').value).toBe('gpt-4o-mini');

        click('[data-api-form-submit="true"]');
        await flush();
        const spec = app.createQuickApiProfile.mock.calls[0][0];
        expect(spec).toMatchObject({
            name: 'Local plan',
            source: provider.id,
            responsesAuth: 'chatgpt',
            model: 'gpt-4o-mini',
        });
        expect(spec).not.toHaveProperty('apiKey');
        expect(spec).not.toHaveProperty('apiUrl');
        expect(spec.advanced).not.toHaveProperty('networkProxy');

        const profile = state.profiles.at(-1);
        expect(profile.responsesAuth).toBe('chatgpt');
        click(`[data-api-edit="${profile.id}"]`);
        await flush();
        expect(field('responsesAuth').dataset.value).toBe('chatgpt');
        expect(field('model').value).toBe('gpt-4o-mini');
        expect(field('apiKey')).toBeNull();
        set('name', 'Saved plan');
        click('[data-api-form-submit="true"]');
        await flush();
        expect(app.updateQuickApiProfile.mock.calls[0][0]).toMatchObject({
            id: profile.id,
            responsesAuth: 'chatgpt',
            model: profile.model,
        });

        click(`[data-api-edit="${profile.id}"]`);
        await flush();
        pickAuth('api_key');
        set('model', 'manual');
        click('[data-api-form-submit="true"]');
        await flush();
        expect(app.updateQuickApiProfile.mock.calls[1][0]).toMatchObject({
            id: profile.id,
            responsesAuth: 'api_key',
            model: 'manual',
        });
        page.destroy();
    });

    test('Workbench inline ChatGPT panel supports direct sign-in, pasted redirect URL completion, account switching, and auto model fetch', async () => {
        const authUrl = 'https://auth.openai.com/api/accounts/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A45678%2Fauth%2Fcallback&state=st1';
        const popup = { opener: 'self', location: { replace: jest.fn() }, close: jest.fn() };
        jest.spyOn(window, 'open').mockReturnValue(popup);

        const queue = [
            { connected: false, sharing: false, pending: false, accounts: [], selected: '' },
            { url: authUrl },
            {
                connected: true,
                sharing: true,
                pending: false,
                maskedEmail: 'a***@example.invalid',
                selected: 'acct-1',
                accounts: [
                    { id: 'acct-1', label: 'a***@example.invalid' },
                    { id: 'acct-2', label: 'b***@example.invalid' },
                ],
            },
            {
                connected: true,
                sharing: true,
                pending: false,
                maskedEmail: 'b***@example.invalid',
                selected: 'acct-2',
                accounts: [
                    { id: 'acct-1', label: 'a***@example.invalid' },
                    { id: 'acct-2', label: 'b***@example.invalid' },
                ],
            },
            { connected: false, sharing: false, pending: false, accounts: [], selected: '' },
        ];
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => queue.shift(),
        }));

        const { app } = makeHarness({
            profiles: [{
                id: 'plan',
                name: 'Self-hosted plan',
                mode: 'cc',
                api: 'openai_responses',
                responsesAuth: 'chatgpt',
                model: 'plan-model',
            }],
        });
        app.getQuickProviderCatalog('chat').push({
            id: 'openai_responses',
            label: 'OpenAI Responses',
            supportsChatGPTPlan: true,
            supportsUrlOverride: true,
            supportsModelList: true,
        });
        const page = createApiSettingsPage(app);
        document.body.appendChild(page.el);
        page.show();

        page.el.querySelector('[data-api-edit="plan"]').click();
        await flush();
        expect(page.el.querySelector('[data-api-field="apiKey"]')).toBeNull();
        expect(page.el.querySelector('[data-api-chatgpt-login="true"]').hidden).toBe(false);
        expect(page.el.querySelector('[data-api-chatgpt-manual="true"]').hidden).toBe(true);

        // Start inline sign-in -> opens browser and reveals redirect-URL paste bar.
        page.el.querySelector('[data-api-chatgpt-login="true"]').click();
        await flush();
        expect(popup.location.replace).toHaveBeenCalledWith(authUrl);
        expect(page.el.querySelector('[data-api-chatgpt-manual="true"]').hidden).toBe(false);

        // Complete sign-in via pasted callback URL -> auto-fetches models and shows account selector.
        const callbackInput = page.el.querySelector('[data-api-chatgpt-callback="true"]');
        callbackInput.value = 'http://127.0.0.1:45678/auth/callback?code=c1&state=st1';
        page.el.querySelector('[data-api-chatgpt-complete="true"]').click();
        await flush();
        await flush();
        expect(page.el.querySelector('[data-api-chatgpt-manual="true"]').hidden).toBe(true);
        expect(page.el.querySelector('[data-api-chatgpt-login="true"]').hidden).toBe(true);
        const accountSelect = page.el.querySelector('[data-api-chatgpt-account="true"]');
        expect(accountSelect.hidden).toBe(false);
        expect(accountSelect.value).toBe('acct-1');
        expect(app.listModelsForDraft).toHaveBeenCalledTimes(1);
        expect(page.el.querySelector('[data-model-option="gpt-4o-mini"]')).not.toBeNull();

        // Switch account -> auto-refreshes models.
        accountSelect.value = 'acct-2';
        accountSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        await flush();
        expect(app.listModelsForDraft).toHaveBeenCalledTimes(2);

        // Sign out -> clears fetched model picker and restores login button.
        page.el.querySelector('[data-api-chatgpt-logout="true"]').click();
        await flush();
        expect(page.el.querySelector('[data-api-chatgpt-login="true"]').hidden).toBe(false);
        expect(page.el.querySelector('[data-model-picker]')).toBeNull();

        page.destroy();
    });

    test('source-luker helpers normalize CM API calls and delegate profile delete/rename sync to lifecycle events', async () => {
        const reg = createWorkbenchRegistry();
        const memoryStore = { extractApiPresetName: 'Fast Aux', embeddingProfileId: 'emb-1' };
        reg.registerSettings({
            apiVersion: 1,
            id: 'memory',
            title: 'Memory Graph',
            store: {
                get: (k) => memoryStore[k],
                set: async (k, v) => { memoryStore[k] = v; },
            },
            groups: [{ id: 'g', title: 'G', fields: [] }],
            hooks: {
                aiSlots: [
                    { id: 'memoryExtract', label: 'Extract', connection: { key: 'extractApiPresetName', kind: 'chat' } },
                    { id: 'memoryEmbedding', label: 'Embed', connection: { key: 'embeddingProfileId', kind: 'embedding' } },
                ],
            },
        });

        const listeners = new Map();
        const emit = (evt, ...args) => {
            for (const fn of [...(listeners.get(evt) || [])]) fn(...args);
        };
        const savedPresets = ['Existing'];
        const cmApi = {
            getState: () => ({
                selectedProfileId: 'chat-1',
                auxiliaryProfile: 'Fast Aux',
                auxiliaryPreset: '',
                profiles: [{ id: 'chat-2', name: 'Fast Aux', mode: 'cc' }],
                embedProfiles: [{ id: 'emb-1', name: 'Embed One', mode: 'embed' }],
                rerankProfiles: [],
            }),
            getQuickProviderCatalog: (m) => makeCatalog()[m] || [],
            selectMainProfile: jest.fn(async () => ({ ok: true })),
            setAuxiliaryConfig: jest.fn(async () => ({ ok: true })),
            createQuickProfile: jest.fn(async (spec) => ({ ok: true, profile: { id: 'new-1', ...spec } })),
            deleteProfile: jest.fn(async ({ mode, id }) => {
                const deletedName = id === 'chat-2' ? 'Fast Aux' : 'Embed One';
                emit('connection_profile_deleted', { id, name: deletedName, mode: mode === 'chat' ? 'cc' : mode });
                return { ok: true, deletedId: id, deletedName };
            }),
            listModelsForDraft: jest.fn(async () => ({ ok: true, models: [{ id: 'm1' }] })),
        };
        const savePresetMock = jest.fn(async (name) => { savedPresets.push(name); });
        const ctx = {
            eventSource: {
                on: (evt, fn) => {
                    if (!listeners.has(evt)) listeners.set(evt, new Set());
                    listeners.get(evt).add(fn);
                },
                off: (evt, fn) => listeners.get(evt)?.delete(fn),
            },
            eventTypes: {
                CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
                CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
                PRESET_RENAMED: 'preset_renamed',
                PRESET_DELETED: 'preset_deleted',
            },
            extensionSettings: {
                workbench: {
                    ai: {
                        default: { connection: 'Fast Aux', preset: '' },
                        ask: { connection: 'chat-2', preset: '' },
                    },
                },
            },
            saveSettingsDebounced: jest.fn(),
            getExtensionApi: (name) => (name === 'connection-manager' ? cmApi : null),
            presets: { list: () => savedPresets.map(name => ({ name })) },
            getPresetManager: () => ({ getAllPresets: () => [...savedPresets], savePreset: savePresetMock }),
        };
        globalThis.Luker = { getContext: () => ctx };
        const unsubBindings = subscribeWorkbenchBindingLifecycle(ctx, reg);

        expect(readApiState(ctx).available).toBe(true);
        expect(getQuickProviderCatalog('chat', ctx)).toHaveLength(3);
        expect(await selectMainApiProfile('chat-1', ctx, reg)).toEqual({ ok: true });
        expect(await setAuxiliaryApiConfig({ profileName: 'Fast Aux' }, ctx, reg)).toEqual({ ok: true });
        expect(await createQuickApiProfile({ mode: 'chat', name: 'Q', source: 'openai' }, ctx, reg)).toEqual(
            expect.objectContaining({ ok: true }),
        );
        expect(await listModelsForDraft({ mode: 'chat', source: 'openai' }, {}, ctx)).toEqual({
            ok: true,
            models: [{ id: 'm1' }],
        });
        expect(listOpenAIPresetNames(ctx)).toEqual(['Existing']);
        await saveOpenAIPreset('NewClean', { temperature: 0.7 }, { select: true }, ctx);
        expect(savePresetMock).toHaveBeenCalledWith('NewClean', { temperature: 0.7 }, { select: false });

        // Deleted profile names are preserved in workbench.ai so UI displays "(missing)" and calls fail fast.
        const delChat = await deleteApiProfile({ mode: 'chat', id: 'chat-2' }, ctx, reg);
        expect(delChat).toEqual({ ok: true, deletedId: 'chat-2', deletedName: 'Fast Aux' });
        expect(memoryStore.extractApiPresetName).toBe('Fast Aux');
        expect(ctx.extensionSettings.workbench.ai.default.connection).toBe('Fast Aux');
        expect(ctx.extensionSettings.workbench.ai.ask.connection).toBe('chat-2');

        const delEmb = await deleteApiProfile({ mode: 'embed', id: 'emb-1' }, ctx, reg);
        expect(delEmb).toEqual({ ok: true, deletedId: 'emb-1', deletedName: 'Embed One' });
        expect(memoryStore.embeddingProfileId).toBe('emb-1');
        unsubBindings();
    });

    test('mountWorkbench exposes the api page and enforces runExclusiveWrite busy guard', async () => {
        const { app } = makeHarness();
        let releaseFirstWrite;
        const slowSelect = jest.fn(() => new Promise((resolve) => {
            releaseFirstWrite = resolve;
        }));
        const wb = mountWorkbench({
            registry: createWorkbenchRegistry(),
            source: {
                readSettings: () => app.settings(),
                writeSettings: (next) => app.saveSettings(next),
                loadSnapshot: async () => null,
                subscribe: () => () => {},
                runRules: () => [],
                createSessions: () => null,
                readApiState: app.readApiState,
                getQuickProviderCatalog: app.getQuickProviderCatalog,
                selectMainApiProfile: slowSelect,
                setAuxiliaryApiConfig: app.setAuxiliaryApiConfig,
                listOpenAIPresetNames: app.listOpenAIPresetNames,
                listAiSlots: app.listAiSlots,
                writeAiSlot: app.writeAiSlot,
            },
            startCollapsed: false,
        });

        await wb.open({ page: 'api' });
        const apiPage = document.querySelector('.wb-api-page');
        expect(apiPage).not.toBeNull();

        const mainSelect = apiPage.querySelector('[data-assign-field="main"] select');
        mainSelect.value = 'chat-2';
        mainSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flush();

        // Second concurrent write while first is in-flight hits busy lock -> error toast, no false success
        const auxSelect = apiPage.querySelector('[data-assign-field="auxiliary"] select');
        auxSelect.value = 'Main Claude';
        auxSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flush();

        const toastEl = document.querySelector('.wbench .wb-toast');
        expect(toastEl.classList.contains('is-error')).toBe(true);
        expect(auxSelect.value).toBe('Fast Aux');

        releaseFirstWrite({ ok: true });
        await flush();
        wb.close();
    });

    test('source-luker updateQuickApiProfile notifies registry, delegates rename sync to lifecycle events, and passes profileId to openPlugDrawer', async () => {
        const reg = createWorkbenchRegistry();
        const memoryStore = { extractApiPresetName: 'Fast Aux', embeddingProfileId: 'emb-1' };
        reg.registerSettings({
            apiVersion: 1,
            id: 'memory',
            title: 'Memory Graph',
            store: {
                get: (k) => memoryStore[k],
                set: async (k, v) => { memoryStore[k] = v; },
            },
            groups: [{ id: 'g', title: 'G', fields: [] }],
            hooks: {
                aiSlots: [
                    { id: 'memoryExtract', label: 'Extract', connection: { key: 'extractApiPresetName', kind: 'chat' } },
                    { id: 'memoryEmbedding', label: 'Embed', connection: { key: 'embeddingProfileId', kind: 'embedding' } },
                ],
            },
        });

        const listeners = new Map();
        const emit = (evt, ...args) => {
            for (const fn of [...(listeners.get(evt) || [])]) fn(...args);
        };
        const cmApi = {
            updateQuickProfile: jest.fn(async () => {
                const oldProfile = { id: 'chat-2', name: 'Fast Aux', mode: 'cc' };
                const newProfile = { id: 'chat-2', name: 'Renamed Aux', mode: 'cc' };
                emit('connection_profile_updated', oldProfile, newProfile);
                return {
                    ok: true,
                    profile: newProfile,
                    previousName: 'Fast Aux',
                    renamed: true,
                };
            }),
            openPlugDrawer: jest.fn(() => true),
        };
        const ctx = {
            eventSource: {
                on: (evt, fn) => {
                    if (!listeners.has(evt)) listeners.set(evt, new Set());
                    listeners.get(evt).add(fn);
                },
                off: (evt, fn) => listeners.get(evt)?.delete(fn),
            },
            eventTypes: {
                CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
                CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
                PRESET_RENAMED: 'preset_renamed',
                PRESET_DELETED: 'preset_deleted',
            },
            extensionSettings: {
                workbench: {
                    ai: {
                        default: { connection: 'Fast Aux', preset: '' },
                        targets: { ask: { connection: 'Fast Aux', preset: '' } },
                    },
                },
            },
            saveSettingsDebounced: jest.fn(),
            getExtensionApi: (name) => (name === 'connection-manager' ? cmApi : null),
        };
        globalThis.Luker = { getContext: () => ctx };
        const unsubBindings = subscribeWorkbenchBindingLifecycle(ctx, reg);

        const res = await updateQuickApiProfile({ id: 'chat-2', mode: 'chat', name: 'Renamed Aux' }, ctx, reg);
        expect(res.ok).toBe(true);
        // Extension settings are not mutated by Workbench; Workbench updates its own workbench.ai via events
        expect(memoryStore.extractApiPresetName).toBe('Fast Aux');
        expect(memoryStore.embeddingProfileId).toBe('emb-1');
        expect(ctx.extensionSettings.workbench.ai.default.connection).toBe('Renamed Aux');
        expect(ctx.extensionSettings.workbench.ai.targets.ask.connection).toBe('Renamed Aux');

        expect(openPlugDrawer('embed', 'emb-1', ctx)).toBe(true);
        expect(cmApi.openPlugDrawer).toHaveBeenCalledWith('embed', 'emb-1');
        unsubBindings();
    });

    test('Regression #5: serializePublicProfile hides non-HTTP api-url tokens and updateQuickProfile preserves endpoint tokens while migrating/clearing legacy proxy fields', async () => {
        const cmWbMod = await import('../../public/scripts/extensions/connection-manager/workbench-api.js');
        expect(typeof cmWbMod.serializePublicProfile).toBe('function');

        const { serializePublicProfile } = cmWbMod;
        expect(serializePublicProfile({ id: 'z1', name: 'ZAI', mode: 'cc', api: 'zai', 'api-url': 'coding', 'base-url': '' }).apiUrl).toBe('');
        expect(serializePublicProfile({ id: 'z2', name: 'ZAI Proxy', mode: 'cc', api: 'zai', 'api-url': 'coding', 'base-url': 'https://zai.proxy/v4' }).apiUrl).toBe('https://zai.proxy/v4');
        expect(serializePublicProfile({ id: 'sf', name: 'SF', mode: 'cc', api: 'siliconflow', 'api-url': 'cn' }).apiUrl).toBe('');
        expect(serializePublicProfile({ id: 'mm', name: 'MM', mode: 'cc', api: 'minimax', 'api-url': 'global' }).apiUrl).toBe('');
        expect(serializePublicProfile({ id: 'po', name: 'Poll', mode: 'cc', api: 'pollinations', 'api-url': 'anonymous' }).apiUrl).toBe('');
        expect(serializePublicProfile({
            id: 'leg',
            name: 'Legacy Proxy',
            mode: 'cc',
            api: 'openai',
            proxy: 'MyLegacy',
            'proxy-url': 'https://legacy-proxy.example/v1',
            'proxy-password': 'sk-legacy-proxy',
        })).toMatchObject({
            apiUrl: 'https://legacy-proxy.example/v1',
            hasSecret: true,
        });

        const settings = {
            selectedProfile: null,
            auxiliaryProfile: '',
            auxiliaryPreset: '',
            profiles: [
                { id: 'sf-1', name: 'SF CN', mode: 'cc', api: 'siliconflow', 'api-url': 'cn', 'secret-id': 'sec-sf' },
                { id: 'zai-1', name: 'ZAI Coding', mode: 'cc', api: 'zai', 'api-url': 'coding', 'secret-id': 'sec-zai' },
                {
                    id: 'leg-unchanged',
                    name: 'Legacy Unchanged',
                    mode: 'cc',
                    api: 'openai',
                    proxy: 'OldPreset',
                    'proxy-url': 'https://old-proxy.example/v1',
                    'proxy-password': 'sk-old-proxy-secret',
                },
                {
                    id: 'leg-override',
                    name: 'Legacy Override',
                    mode: 'cc',
                    api: 'openai',
                    proxy: 'OldPreset',
                    'proxy-url': 'https://old-proxy.example/v1',
                    'proxy-password': 'sk-old-proxy-secret',
                    'secret-id': 'sec-existing',
                },
                {
                    id: 'leg-new-key',
                    name: 'Legacy New Key',
                    mode: 'cc',
                    api: 'openai',
                    proxy: 'OldPreset',
                    'proxy-url': 'https://old-proxy.example/v1',
                    'proxy-password': 'sk-old-proxy-secret',
                },
                {
                    id: 'cc-proxy-none',
                    name: 'OpenAI None Sentinel',
                    mode: 'cc',
                    api: 'openai',
                    proxy: 'None',
                    'secret-id': 'sec-none-sentinel',
                },
            ],
        };
        let secretCounter = 0;
        const writeSecret = jest.fn(async (key, val) => `${key}-${++secretCounter}:${val.length}`);
        const api = createConnectionManagerWorkbenchApi({
            getSettings: () => settings,
            saveSettings: jest.fn(async () => ({ ok: true })),
            writeSecret,
            eventSource: { emit: jest.fn(async () => {}) },
            event_types: { CONNECTION_PROFILE_UPDATED: 'connection_profile_updated', SETTINGS_UPDATED: 'settings_updated' },
            uuidv4: () => 'new-uuid',
            refreshProfiles: jest.fn(async () => {}),
            notifyWorkbench: jest.fn(),
        });

        // 1. SiliconFlow retains 'cn' token when edited without changing provider
        const sfRes = await api.updateQuickProfile({ id: 'sf-1', mode: 'chat', name: 'SF CN Renamed', source: 'siliconflow', apiUrl: '' });
        expect(sfRes.ok).toBe(true);
        expect(sfRes.profile['api-url']).toBe('cn');

        // 2. ZAI retains 'coding' endpoint token while setting/clearing custom base-url
        const zaiRes = await api.updateQuickProfile({ id: 'zai-1', mode: 'chat', name: 'ZAI Coding', source: 'zai', apiUrl: 'https://zai.custom/v4' });
        expect(zaiRes.ok).toBe(true);
        expect(zaiRes.profile['api-url']).toBe('coding');
        expect(zaiRes.profile['base-url']).toBe('https://zai.custom/v4');

        // Switching ZAI to OpenAI clears the ZAI enum token
        const switchedRes = await api.updateQuickProfile({ id: 'zai-1', mode: 'chat', name: 'Now OpenAI', source: 'openai', apiUrl: '' });
        expect(switchedRes.ok).toBe(true);
        expect(switchedRes.profile['api-url']).toBeUndefined();

        // 3. Renaming or changing model on an unmigrated legacy proxy profile preserves proxy fields without calling writeSecret or setting base-url
        const legKeepRes = await api.updateQuickProfile({
            id: 'leg-unchanged',
            mode: 'chat',
            name: 'Legacy Renamed',
            model: 'gpt-4.1-mini',
        });
        expect(legKeepRes.ok).toBe(true);
        expect(writeSecret).not.toHaveBeenCalled();
        expect(legKeepRes.profile.proxy).toBe('OldPreset');
        expect(legKeepRes.profile['proxy-url']).toBe('https://old-proxy.example/v1');
        expect(legKeepRes.profile['proxy-password']).toBe('sk-old-proxy-secret');
        expect(legKeepRes.profile.model).toBe('gpt-4.1-mini');
        expect(legKeepRes.profile).not.toHaveProperty('base-url');
        expect(legKeepRes.profile).not.toHaveProperty('secret-id');

        // 4. Changing apiUrl on profile with stale proxy/proxy-url converts to base-url and clears conflicting proxy fields
        const legOverrideRes = await api.updateQuickProfile({
            id: 'leg-override',
            mode: 'chat',
            name: 'Legacy Override',
            source: 'openai',
            apiUrl: 'https://new-base.example/v1',
        });
        expect(legOverrideRes.ok).toBe(true);
        expect(legOverrideRes.profile['base-url']).toBe('https://new-base.example/v1');
        expect(legOverrideRes.profile['secret-id']).toBe('sec-existing');
        expect(legOverrideRes.profile).not.toHaveProperty('proxy');
        expect(legOverrideRes.profile).not.toHaveProperty('proxy-url');
        expect(legOverrideRes.profile).not.toHaveProperty('proxy-password');

        // 5. Supplying a new apiKey on a legacy proxy profile converts to base-url + secret-id and drops legacy proxy fields
        const legNewKeyRes = await api.updateQuickProfile({
            id: 'leg-new-key',
            mode: 'chat',
            name: 'Legacy New Key',
            source: 'openai',
            apiKey: 'sk-brand-new-key',
        });
        expect(legNewKeyRes.ok).toBe(true);
        expect(writeSecret).toHaveBeenCalledWith('api_key_openai', 'sk-brand-new-key', 'Legacy New Key', { activate: false, allowEmpty: false });
        expect(legNewKeyRes.profile['base-url']).toBe('https://old-proxy.example/v1');
        expect(legNewKeyRes.profile['secret-id']).toMatch(/^api_key_openai-/);
        expect(legNewKeyRes.profile).not.toHaveProperty('proxy');
        expect(legNewKeyRes.profile).not.toHaveProperty('proxy-url');
        expect(legNewKeyRes.profile).not.toHaveProperty('proxy-password');

        // 6. Sentinel proxy: 'None' without proxy-url/proxy-password/base-url is not an unmigrated legacy proxy
        const noneSentinelRes = await api.updateQuickProfile({
            id: 'cc-proxy-none',
            mode: 'chat',
            name: 'OpenAI None Renamed',
            model: 'gpt-4.1',
        });
        expect(noneSentinelRes.ok).toBe(true);
        expect(noneSentinelRes.profile['secret-id']).toBe('sec-none-sentinel');
        expect(noneSentinelRes.profile).not.toHaveProperty('proxy');
        expect(noneSentinelRes.profile).not.toHaveProperty('proxy-url');
        expect(noneSentinelRes.profile).not.toHaveProperty('proxy-password');
        expect(noneSentinelRes.profile).not.toHaveProperty('base-url');

        // 7. Switching source on an unmigrated legacy proxy profile without a new apiKey does not copy the old proxy-password into the new provider's secret slot
        writeSecret.mockClear();
        const crossSourceRes = await api.updateQuickProfile({
            id: 'leg-unchanged',
            mode: 'chat',
            name: 'Switched To Claude',
            source: 'claude',
            apiUrl: 'https://old-proxy.example/v1',
            apiKey: '',
        });
        expect(crossSourceRes.ok).toBe(true);
        expect(writeSecret).not.toHaveBeenCalled();
        expect(crossSourceRes.profile.api).toBe('claude');
        expect(crossSourceRes.profile['base-url']).toBe('https://old-proxy.example/v1');
        expect(crossSourceRes.profile).not.toHaveProperty('secret-id');
        expect(crossSourceRes.profile).not.toHaveProperty('proxy');
        expect(crossSourceRes.profile).not.toHaveProperty('proxy-url');
        expect(crossSourceRes.profile).not.toHaveProperty('proxy-password');
    });

    test('subscribeWorkbenchBindingLifecycle syncs workbench.ai (default, ask, targets) on connection and preset rename while preserving deleted names', async () => {
        const reg = createWorkbenchRegistry();
        const memoryStore = { extractApiPresetName: 'Legacy Chat', embeddingProfileId: 'emb-legacy' };
        reg.registerSettings({
            apiVersion: 1,
            id: 'memory',
            title: 'Memory Graph',
            store: {
                get: (k) => memoryStore[k],
                set: async (k, v) => { memoryStore[k] = v; },
            },
            groups: [{ id: 'g', title: 'G', fields: [] }],
            hooks: {
                aiSlots: [
                    { id: 'memoryExtract', label: 'Extract', connection: { key: 'extractApiPresetName', kind: 'chat' } },
                    { id: 'memoryEmbedding', label: 'Embed', connection: { key: 'embeddingProfileId', kind: 'embedding' } },
                ],
            },
        });

        const listeners = new Map();
        const ctx = {
            eventSource: {
                on: (evt, fn) => {
                    if (!listeners.has(evt)) listeners.set(evt, new Set());
                    listeners.get(evt).add(fn);
                },
                off: (evt, fn) => listeners.get(evt)?.delete(fn),
                emit: async (evt, ...args) => {
                    for (const fn of [...(listeners.get(evt) || [])]) {
                        await fn(...args);
                    }
                },
            },
            eventTypes: {
                CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
                CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
                PRESET_RENAMED: 'preset_renamed',
                PRESET_DELETED: 'preset_deleted',
            },
            extensionSettings: {
                workbench: {
                    ai: {
                        default: { connection: 'Legacy Chat', preset: 'CustomPreset' },
                        ask: { connection: 'Legacy Chat', preset: 'CustomPreset' },
                        memory: { connection: 'Legacy Chat', preset: 'CustomPreset' },
                        targets: { orch: { connection: 'Legacy Chat', preset: 'CustomPreset' } },
                    },
                },
            },
            saveSettingsDebounced: jest.fn(),
        };
        globalThis.Luker = { getContext: () => ctx };

        const regNotifySpy = jest.fn();
        const unsubReg = reg.subscribe(regNotifySpy);
        const unsubBindings = subscribeWorkbenchBindingLifecycle(ctx, reg);

        // Renaming embed profile with identical old name must not alter workbench.ai chat slots
        await ctx.eventSource.emit(
            ctx.eventTypes.CONNECTION_PROFILE_UPDATED,
            { id: 'emb-legacy', mode: 'embed', name: 'Legacy Chat' },
            { id: 'emb-legacy', mode: 'embed', name: 'Embed Renamed' },
        );
        expect(ctx.extensionSettings.workbench.ai.default.connection).toBe('Legacy Chat');
        expect(memoryStore.embeddingProfileId).toBe('emb-legacy');

        // Renaming chat profile updates workbench.ai only (not extension stores)
        await ctx.eventSource.emit(
            ctx.eventTypes.CONNECTION_PROFILE_UPDATED,
            { id: 'chat-leg', mode: 'cc', name: 'Legacy Chat' },
            { id: 'chat-leg', mode: 'cc', name: 'Legacy Chat v2' },
        );
        expect(memoryStore.extractApiPresetName).toBe('Legacy Chat');
        expect(ctx.extensionSettings.workbench.ai.default.connection).toBe('Legacy Chat v2');
        expect(ctx.extensionSettings.workbench.ai.ask.connection).toBe('Legacy Chat v2');
        expect(ctx.extensionSettings.workbench.ai.memory.connection).toBe('Legacy Chat v2');
        expect(ctx.extensionSettings.workbench.ai.targets.orch.connection).toBe('Legacy Chat v2');
        expect(ctx.saveSettingsDebounced).toHaveBeenCalled();
        expect(regNotifySpy).toHaveBeenCalled();

        // Renaming OpenAI preset updates workbench.ai presets
        await ctx.eventSource.emit(
            ctx.eventTypes.PRESET_RENAMED,
            { apiId: 'openai', oldName: 'CustomPreset', newName: 'CustomPreset v2' },
        );
        expect(ctx.extensionSettings.workbench.ai.default.preset).toBe('CustomPreset v2');
        expect(ctx.extensionSettings.workbench.ai.ask.preset).toBe('CustomPreset v2');
        expect(ctx.extensionSettings.workbench.ai.memory.preset).toBe('CustomPreset v2');
        expect(ctx.extensionSettings.workbench.ai.targets.orch.preset).toBe('CustomPreset v2');

        // Deleting embed profile does not touch workbench.ai chat slots or extension stores
        await ctx.eventSource.emit(
            ctx.eventTypes.CONNECTION_PROFILE_DELETED,
            { id: 'emb-legacy', mode: 'embed', name: 'Legacy Chat v2' },
        );
        expect(ctx.extensionSettings.workbench.ai.default.connection).toBe('Legacy Chat v2');
        expect(memoryStore.embeddingProfileId).toBe('emb-legacy');

        // Deleting chat profile preserves workbench.ai connection names so UI shows "(missing)" and calls fail fast.
        await ctx.eventSource.emit(
            ctx.eventTypes.CONNECTION_PROFILE_DELETED,
            { id: 'chat-leg', mode: 'cc', name: 'Legacy Chat v2' },
        );
        expect(memoryStore.extractApiPresetName).toBe('Legacy Chat');
        expect(ctx.extensionSettings.workbench.ai.default.connection).toBe('Legacy Chat v2');
        expect(ctx.extensionSettings.workbench.ai.ask.connection).toBe('Legacy Chat v2');
        expect(ctx.extensionSettings.workbench.ai.memory.connection).toBe('Legacy Chat v2');
        expect(ctx.extensionSettings.workbench.ai.targets.orch.connection).toBe('Legacy Chat v2');

        // Deleting OpenAI preset preserves workbench.ai preset names as well.
        await ctx.eventSource.emit(
            ctx.eventTypes.PRESET_DELETED,
            { apiId: 'openai', name: 'CustomPreset v2' },
        );
        expect(ctx.extensionSettings.workbench.ai.default.preset).toBe('CustomPreset v2');
        expect(ctx.extensionSettings.workbench.ai.ask.preset).toBe('CustomPreset v2');
        expect(ctx.extensionSettings.workbench.ai.memory.preset).toBe('CustomPreset v2');
        expect(ctx.extensionSettings.workbench.ai.targets.orch.preset).toBe('CustomPreset v2');

        unsubBindings();
        unsubReg();
    });

});
