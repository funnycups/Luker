// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { CC_PROFILE_DEFAULTS } from '../../public/scripts/extensions/connection-manager/profile-normalization.js';
import { validateCustomSnapshot } from '../../public/scripts/custom-connection.js';
import { getProfileCustomConnection } from '../../public/scripts/custom-providers.js';
import { loadResourceBootstrap, resetResourceReads } from '../../public/scripts/resource-read.js';

const mockExtensionSettings = { connectionManager: { profiles: [] } };
jest.unstable_mockModule('../../public/script.js', () => ({
    CONNECT_API_MAP: {
        openai: { selected: 'openai', type: 'openai' },
        custom: { selected: 'openai', type: 'custom' },
        deepseek: { selected: 'openai', type: 'deepseek' },
    },
}));
jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: mockExtensionSettings,
}));
jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    chat_completion_sources: {
        CUSTOM: 'custom',
        DEEPSEEK: 'deepseek',
        OPENAI: 'openai',
    },
    proxies: [],
}));

const { createConnectionManagerWorkbenchApi, serializePublicProfile } = await import(
    '../../public/scripts/extensions/connection-manager/workbench-api.js'
);
const { resolveChatCompletionRequestProfile } = await import(
    '../../public/scripts/extensions/connection-manager/profile-resolver.js'
);

function createHarness(overrides = {}) {
    const state = {
        profiles: overrides.profiles ? structuredClone(overrides.profiles) : [],
        selectedProfile: overrides.selectedProfile ?? null,
        auxiliaryProfile: overrides.auxiliaryProfile ?? '',
        auxiliaryPreset: overrides.auxiliaryPreset ?? '',
    };
    mockExtensionSettings.connectionManager = state;

    let saveSettingsResult = { ok: true };
    let saveSettingsError = null;
    const saveSettings = jest.fn(async () => {
        if (saveSettingsError) {
            throw saveSettingsError;
        }
        return saveSettingsResult;
    });

    let nextSecretIdx = 0;
    const writeSecret = jest.fn(async (key, _value, _label, _opts) => {
        nextSecretIdx += 1;
        return `sec-${key}-${nextSecretIdx}`;
    });

    let nextUuidIdx = 0;
    const uuidv4 = jest.fn(() => {
        nextUuidIdx += 1;
        return `uuid-${nextUuidIdx}`;
    });

    const emittedEvents = [];
    const eventSource = {
        emit: jest.fn(async (evt, ...args) => {
            emittedEvents.push([evt, ...args]);
        }),
    };

    const event_types = {
        SETTINGS_UPDATED: 'settings_updated',
        CONNECTION_PROFILE_CREATED: 'connection_profile_created',
        CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
        CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
        CONNECTION_PROFILE_LOADED: 'connection_profile_loaded',
    };

    const SECRET_KEYS = {
        OPENAI: 'api_key_openai',
        OPENAI_RESPONSES: 'api_key_openai_responses',
        CLAUDE: 'api_key_claude',
        OPENROUTER: 'api_key_openrouter',
        AI21: 'api_key_ai21',
        MAKERSUITE: 'api_key_makersuite',
        MISTRALAI: 'api_key_mistralai',
        CUSTOM: 'api_key_custom',
        COHERE: 'api_key_cohere',
        PERPLEXITY: 'api_key_perplexity',
        GROQ: 'api_key_groq',
        CHUTES: 'api_key_chutes',
        ELECTRONHUB: 'api_key_electronhub',
        NANOGPT: 'api_key_nanogpt',
        DEEPSEEK: 'api_key_deepseek',
        AIMLAPI: 'api_key_aimlapi',
        XAI: 'api_key_xai',
        POLLINATIONS: 'api_key_pollinations',
        MOONSHOT: 'api_key_moonshot',
        FIREWORKS: 'api_key_fireworks',
        ZAI: 'api_key_zai',
        SILICONFLOW: 'api_key_siliconflow',
        MINIMAX: 'api_key_minimax',
        TOGETHERAI: 'api_key_togetherai',
        JINA: 'api_key_jina',
        NOMICAI: 'api_key_nomicai',
    };

    const applySelectedMainProfile = jest.fn(async (profileId, { throwOnError = false } = {}) => {
        const nextId = String(profileId || '').trim();
        if (!nextId) {
            state.selectedProfile = null;
            return null;
        }
        const profile = state.profiles.find((p) => p && p.id === nextId);
        if (!profile) {
            if (throwOnError) {
                throw new Error(`Profile not found: ${nextId}`);
            }
            return null;
        }
        state.selectedProfile = nextId;
        return profile;
    });

    const deleteConnectionProfile = jest.fn(async (profileId, { skipConfirm = false } = {}) => {
        if (!skipConfirm) {
            throw new Error('Expected skipConfirm: true');
        }
        const idx = state.profiles.findIndex((p) => p && p.id === profileId);
        if (idx === -1) return false;
        const [removed] = state.profiles.splice(idx, 1);
        const prevSelected = state.selectedProfile;
        const prevAux = state.auxiliaryProfile;
        if (state.selectedProfile === profileId) {
            state.selectedProfile = null;
        }
        if (removed.name && state.auxiliaryProfile === removed.name) {
            state.auxiliaryProfile = '';
        }
        let saved;
        try {
            saved = await saveSettings();
        } catch {
            saved = { ok: false };
        }
        if (!saved?.ok) {
            state.profiles.splice(idx, 0, removed);
            state.selectedProfile = prevSelected;
            state.auxiliaryProfile = prevAux;
            return false;
        }
        await eventSource.emit(event_types.CONNECTION_PROFILE_DELETED, removed);
        return true;
    });

    const deleteEmbedOrRerank = (expectedMode) => jest.fn(async (profileId, { skipConfirm = false } = {}) => {
        if (!skipConfirm) {
            throw new Error('Expected skipConfirm: true');
        }
        const idx = state.profiles.findIndex((p) => p && p.id === profileId && p.mode === expectedMode);
        if (idx === -1) return false;
        const [removed] = state.profiles.splice(idx, 1);
        let saved;
        try {
            saved = await saveSettings();
        } catch {
            saved = { ok: false };
        }
        if (!saved?.ok) {
            state.profiles.splice(idx, 0, removed);
            return false;
        }
        await eventSource.emit(event_types.CONNECTION_PROFILE_DELETED, removed);
        return true;
    });

    const deleteEmbeddingProfile = deleteEmbedOrRerank('embed');
    const deleteRerankProfile = deleteEmbedOrRerank('rerank');

    const listEmbeddingModels = jest.fn(async () => []);
    const fetchMock = jest.fn();
    const getRequestHeaders = jest.fn(() => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'csrf-test' }));
    const refreshProfiles = jest.fn();
    const refreshEmbedSelect = jest.fn();
    const refreshRerankSelect = jest.fn();
    const notifyWorkbench = jest.fn();
    const getWebLlmModels = jest.fn(() => [{ id: 'Snowflake-Arctic-Embed', name: 'Snowflake Arctic Embed' }]);

    const api = createConnectionManagerWorkbenchApi({
        getSettings: () => state,
        saveSettings,
        writeSecret,
        SECRET_KEYS,
        applySelectedMainProfile,
        deleteConnectionProfile,
        deleteEmbeddingProfile,
        deleteRerankProfile,
        listEmbeddingModels,
        getWebLlmModels,
        eventSource,
        event_types,
        uuidv4,
        fetch: fetchMock,
        getRequestHeaders,
        refreshProfiles,
        refreshEmbedSelect,
        refreshRerankSelect,
        notifyWorkbench,
        ...overrides.deps,
    });

    return {
        api,
        state,
        emittedEvents,
        mocks: {
            saveSettings,
            writeSecret,
            applySelectedMainProfile,
            deleteConnectionProfile,
            deleteEmbeddingProfile,
            deleteRerankProfile,
            listEmbeddingModels,
            getWebLlmModels,
            fetchMock,
            getRequestHeaders,
            refreshProfiles,
            refreshEmbedSelect,
            refreshRerankSelect,
            notifyWorkbench,
        },
        setSaveResult(result) {
            saveSettingsError = null;
            saveSettingsResult = result;
        },
        setSaveError(error) {
            saveSettingsError = error;
        },
    };
}

describe('connection-manager workbench API facade', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('getQuickProviderCatalog', () => {
        test('chat catalog excludes multi-field/disabled providers and marks supportsModelList accurately', () => {
            const { api } = createHarness();
            const catalog = api.getQuickProviderCatalog('chat');
            const byId = Object.fromEntries(catalog.map((p) => [p.id, p]));

            for (const excluded of ['azure_openai', 'vertexai', 'workers_ai']) {
                expect(byId[excluded]).toBeUndefined();
            }

            const expectedSupported = [
                'openai',
                'openai_responses',
                'claude',
                'makersuite',
                'deepseek',
                'openrouter',
                'xai',
                'mistralai',
                'groq',
                'moonshot',
                'cohere',
                'siliconflow',
                'chutes',
                'electronhub',
                'nanogpt',
                'fireworks',
                'aimlapi',
                'pollinations',
                'zai',
                'custom',
            ];
            for (const id of expectedSupported) {
                expect(byId[id]).toBeDefined();
                expect(byId[id].supportsModelList).toBe(true);
                expect(typeof byId[id].label).toBe('string');
                expect(byId[id].label.length).toBeGreaterThan(0);
            }

            for (const noModelListId of ['perplexity', 'ai21', 'minimax']) {
                expect(byId[noModelListId]).toBeDefined();
                expect(byId[noModelListId].supportsModelList).toBe(false);
            }

            expect(byId.custom.requiresUrl).toBe(true);
            expect(byId.custom.supportsUrlOverride).toBe(true);
            expect(byId.custom.requiresKey).toBe(false);
            expect(byId.openai.supportsUrlOverride).toBe(true);
            expect(byId.openai.requiresUrl).toBe(false);
            expect(byId.openai.secretKey).toBe('api_key_openai');
            expect(byId.openai_responses.supportsUrlOverride).toBe(true);
            expect(byId.openrouter.supportsUrlOverride).toBe(true);
            expect(byId.groq.supportsUrlOverride).toBe(true);
            expect(byId.minimax.supportsUrlOverride).toBe(true);
            expect(byId.perplexity.supportsUrlOverride).toBe(true);
            expect(byId.ai21.supportsUrlOverride).toBe(true);
        });

        test('embed catalog excludes workers_ai and vertexai and marks non-listing sources false', () => {
            const { api } = createHarness();
            const catalog = api.getQuickProviderCatalog('embed');
            const byId = Object.fromEntries(catalog.map((p) => [p.id, p]));

            expect(byId.workers_ai).toBeUndefined();
            expect(byId.vertexai).toBeUndefined();

            for (const noList of ['transformers', 'nomicai', 'koboldcpp']) {
                expect(byId[noList]).toBeDefined();
                expect(byId[noList].supportsModelList).toBe(false);
            }
            for (const withList of ['webllm', 'openai', 'cohere', 'jina', 'mistral', 'togetherai', 'openrouter', 'electronhub', 'chutes', 'nanogpt', 'siliconflow', 'palm', 'ollama', 'llamacpp', 'vllm']) {
                expect(byId[withList]).toBeDefined();
                expect(byId[withList].supportsModelList).toBe(true);
            }
            expect(byId.ollama.requiresUrl).toBe(true);
            expect(byId.ollama.secretKey).toBeNull();
            expect(byId.openai.supportsUrlOverride).toBe(true);
            expect(byId.openai.requiresUrl).toBe(false);
        });

        test('rerank catalog covers cohere, jina, and custom with accurate capabilities', () => {
            const { api } = createHarness();
            const catalog = api.getQuickProviderCatalog('rerank');
            const byId = Object.fromEntries(catalog.map((p) => [p.id, p]));

            expect(catalog.map((p) => p.id)).toEqual(['cohere', 'jina', 'custom']);
            expect(byId.cohere.supportsModelList).toBe(true);
            expect(byId.cohere.secretKey).toBe('api_key_cohere');
            expect(byId.jina.supportsModelList).toBe(true);
            expect(byId.custom.requiresUrl).toBe(true);
            expect(byId.custom.secretKey).toBeNull();
            expect(byId.custom.supportsModelList).toBe(true);
        });

        test('unknown mode returns empty array', () => {
            const { api } = createHarness();
            expect(api.getQuickProviderCatalog('unknown')).toEqual([]);
        });

        test('derives NanoGPT defaultUrl dynamically from server bootstrap metadata (useDirectApi false vs true)', async () => {
            const origFetch = globalThis.fetch;
            try {
                resetResourceReads();
                globalThis.fetch = jest.fn(async () => ({
                    ok: true,
                    status: 200,
                    headers: new Headers({ 'content-type': 'application/json' }),
                    json: async () => ({
                        account: 'default-user',
                        nanogpt_host: 'https://api.nano-gpt.com',
                    }),
                }));
                await loadResourceBootstrap();

                const { api } = createHarness();
                const chatNano = api.getQuickProviderCatalog('chat').find((p) => p.id === 'nanogpt');
                const embedNano = api.getQuickProviderCatalog('embed').find((p) => p.id === 'nanogpt');
                expect(chatNano?.defaultUrl).toBe('https://api.nano-gpt.com/api/v1');
                expect(embedNano?.defaultUrl).toBe('https://api.nano-gpt.com/api/v1');

                resetResourceReads();
                globalThis.fetch = jest.fn(async () => ({
                    ok: true,
                    status: 200,
                    headers: new Headers({ 'content-type': 'application/json' }),
                    json: async () => ({
                        account: 'default-user',
                        nanogpt_host: 'https://nano-gpt.com',
                    }),
                }));
                await loadResourceBootstrap();

                const chatWebsite = api.getQuickProviderCatalog('chat').find((p) => p.id === 'nanogpt');
                const embedWebsite = api.getQuickProviderCatalog('embed').find((p) => p.id === 'nanogpt');
                expect(chatWebsite?.defaultUrl).toBe('https://nano-gpt.com/api/v1');
                expect(embedWebsite?.defaultUrl).toBe('https://nano-gpt.com/api/v1');
            } finally {
                resetResourceReads();
                globalThis.fetch = origFetch;
            }
        });
    });

    describe('selectMainProfile', () => {
        test('delegates to applySelectedMainProfile and persists via await saveSettings', async () => {
            const h = createHarness({
                profiles: [
                    { id: 'p1', name: 'One', mode: 'cc', api: 'openai', model: 'gpt-5' },
                    { id: 'p2', name: 'Two', mode: 'cc', api: 'claude', model: 'claude-sonnet-4-6' },
                ],
                selectedProfile: 'p1',
            });

            const res = await h.api.selectMainProfile('p2');
            expect(res).toEqual({ ok: true });
            expect(h.mocks.applySelectedMainProfile).toHaveBeenCalledWith('p2', { syncSelect: true, throwOnError: true });
            expect(h.mocks.saveSettings).toHaveBeenCalledTimes(1);
            expect(h.state.selectedProfile).toBe('p2');
        });

        test('rolls back selectedProfile when saveSettings returns { ok: false }', async () => {
            const h = createHarness({
                profiles: [
                    { id: 'p1', name: 'One', mode: 'cc', api: 'openai', model: 'gpt-5' },
                    { id: 'p2', name: 'Two', mode: 'cc', api: 'claude', model: 'claude-sonnet-4-6' },
                ],
                selectedProfile: 'p1',
            });
            h.setSaveResult({ ok: false });

            const res = await h.api.selectMainProfile('p2');
            expect(res.ok).toBe(false);
            expect(h.state.selectedProfile).toBe('p1');
        });

        test('Final Fix #5: passes throwOnError: true on rollback applySelectedMainProfile and restores selectedProfile + refreshes on throw', async () => {
            const h = createHarness({
                profiles: [
                    { id: 'p1', name: 'One', mode: 'cc', api: 'openai', model: 'gpt-5' },
                    { id: 'p2', name: 'Two', mode: 'cc', api: 'claude', model: 'claude-sonnet-4-6' },
                ],
                selectedProfile: 'p1',
            });
            h.setSaveResult({ ok: false });
            h.mocks.applySelectedMainProfile.mockImplementationOnce(async (profileId) => {
                h.state.selectedProfile = profileId;
                return h.state.profiles.find((p) => p.id === profileId);
            });
            h.mocks.applySelectedMainProfile.mockImplementationOnce(async (_profileId, opts = {}) => {
                if (opts.throwOnError) {
                    throw new Error('rollback apply failed');
                }
                return null;
            });

            const res = await h.api.selectMainProfile('p2');
            expect(res.ok).toBe(false);
            expect(h.mocks.applySelectedMainProfile).toHaveBeenNthCalledWith(2, 'p1', {
                syncSelect: true,
                throwOnError: true,
            });
            expect(h.state.selectedProfile).toBe('p1');
            expect(h.mocks.refreshProfiles).toHaveBeenCalledTimes(1);
        });

        test('does not clobber a concurrently activated third profile when saveSettings fails', async () => {
            const h = createHarness({
                profiles: [
                    { id: 'p1', name: 'One', mode: 'cc', api: 'openai', model: 'gpt-5' },
                    { id: 'p2', name: 'Two', mode: 'cc', api: 'claude', model: 'claude-sonnet-4-6' },
                    { id: 'p3', name: 'Three', mode: 'cc', api: 'deepseek', model: 'deepseek-chat' },
                ],
                selectedProfile: 'p1',
            });
            h.mocks.saveSettings.mockImplementationOnce(async () => {
                // Concurrent switch to p3 completes while p2's saveSettings is in flight
                h.state.selectedProfile = 'p3';
                return { ok: false };
            });

            const res = await h.api.selectMainProfile('p2');
            expect(res.ok).toBe(false);
            expect(h.state.selectedProfile).toBe('p3');
            expect(h.mocks.applySelectedMainProfile).toHaveBeenCalledTimes(1);
        });

        test('rejects selecting embed or rerank profile as main chat connection', async () => {
            const h = createHarness({
                profiles: [
                    { id: 'e1', name: 'Embed One', mode: 'embed', source: 'openai', model: 'text-embedding-3-small' },
                ],
                selectedProfile: null,
            });

            const res = await h.api.selectMainProfile('e1');
            expect(res.ok).toBe(false);
            expect(h.mocks.applySelectedMainProfile).not.toHaveBeenCalled();
            expect(h.mocks.saveSettings).not.toHaveBeenCalled();
        });
    });

    describe('setAuxiliaryConfig', () => {
        test('saves via await saveSettings and emits SETTINGS_UPDATED on { ok: true }', async () => {
            const h = createHarness({
                auxiliaryProfile: 'Old Aux',
                auxiliaryPreset: 'Old Preset',
            });

            const res = await h.api.setAuxiliaryConfig({
                profileName: '  New Aux  ',
                presetName: '  Clean Preset ',
            });

            expect(res).toEqual({ ok: true });
            expect(h.state.auxiliaryProfile).toBe('New Aux');
            expect(h.state.auxiliaryPreset).toBe('Clean Preset');
            expect(h.mocks.saveSettings).toHaveBeenCalledTimes(1);
            expect(h.emittedEvents).toEqual([['settings_updated']]);
            expect(h.mocks.notifyWorkbench).toHaveBeenCalled();
        });

        test('rolls back both auxiliaryProfile and auxiliaryPreset when saveSettings returns { ok: false }', async () => {
            const h = createHarness({
                auxiliaryProfile: 'Original Aux',
                auxiliaryPreset: 'Original Preset',
            });
            h.setSaveResult({ ok: false });

            const res = await h.api.setAuxiliaryConfig({
                profileName: 'Failed Aux',
                presetName: 'Failed Preset',
            });

            expect(res.ok).toBe(false);
            expect(h.state.auxiliaryProfile).toBe('Original Aux');
            expect(h.state.auxiliaryPreset).toBe('Original Preset');
            expect(h.emittedEvents).toEqual([]);
        });

        test('rolls back both auxiliaryProfile and auxiliaryPreset when saveSettings throws', async () => {
            const h = createHarness({
                auxiliaryProfile: 'Original Aux',
                auxiliaryPreset: 'Original Preset',
            });
            h.setSaveError(new Error('disk full'));

            const res = await h.api.setAuxiliaryConfig({
                profileName: 'Broken Aux',
                presetName: 'Broken Preset',
            });

            expect(res.ok).toBe(false);
            expect(res.error).toContain('disk full');
            expect(h.state.auxiliaryProfile).toBe('Original Aux');
            expect(h.state.auxiliaryPreset).toBe('Original Preset');
            expect(h.emittedEvents).toEqual([]);
        });
    });

    describe('createQuickProfile — chat', () => {
        test('creating chat profile with assignAs: auxiliary calls writeSecret with activate: false and sets auxiliaryProfile', async () => {
            const h = createHarness({
                profiles: [{ id: 'p-main', name: 'Main Chat', mode: 'cc', api: 'openai', model: 'gpt-5' }],
                selectedProfile: 'p-main',
                auxiliaryProfile: '',
            });

            const res = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'Aux DeepSeek',
                source: 'deepseek',
                apiUrl: 'https://proxy.example/deepseek',
                apiKey: 'sk-aux-ds',
                model: 'deepseek-chat',
                assignAs: 'auxiliary',
            });

            expect(res.ok).toBe(true);
            expect(h.mocks.writeSecret).toHaveBeenCalledWith(
                'api_key_deepseek',
                'sk-aux-ds',
                'Aux DeepSeek',
                { activate: false, allowEmpty: false },
            );
            expect(h.mocks.saveSettings).toHaveBeenCalledTimes(1);
            expect(h.state.auxiliaryProfile).toBe('Aux DeepSeek');
            expect(h.state.selectedProfile).toBe('p-main');

            expect(res.profile).toEqual({
                ...CC_PROFILE_DEFAULTS,
                id: 'uuid-1',
                mode: 'cc',
                name: 'Aux DeepSeek',
                api: 'deepseek',
                model: 'deepseek-chat',
                'base-url': 'https://proxy.example/deepseek',
                'secret-id': 'sec-api_key_deepseek-1',
            });
            expect(Object.hasOwn(res.profile, 'exclude')).toBe(false);
            expect(res.profile).not.toHaveProperty('proxy-password');
            expect(h.state.profiles).toHaveLength(2);
            expect(h.mocks.refreshProfiles).toHaveBeenCalled();
            expect(h.emittedEvents.map(([e]) => e)).toEqual(['connection_profile_created', 'settings_updated']);
        });

        test('applies validated chat advanced options on creation and rejects invalid networkProxy without mutating state', async () => {
            const h = createHarness();

            const invalid = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'Bad Proxy',
                source: 'openai',
                apiKey: 'sk-never-written',
                model: 'gpt-5',
                advanced: {
                    networkProxy: 'ftp://127.0.0.1:7890',
                },
            });
            expect(invalid.ok).toBe(false);
            expect(h.mocks.writeSecret).not.toHaveBeenCalled();
            expect(h.state.profiles).toHaveLength(0);

            const created = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'Relay PlainText',
                source: 'custom',
                apiUrl: 'https://relay.example/v1',
                apiKey: 'sk-pt',
                model: 'deepseek-r1',
                advanced: {
                    plainTextFunctionCalling: true,
                    plainTextErrorRetry: true,
                    plainTextRetryMaxAttempts: 5,
                    rpmLimit: 30,
                    maxRequestRetries: 2,
                    requestTimeout: 90,
                    networkProxy: 'http://127.0.0.1:7890',
                },
            });
            expect(created.ok).toBe(true);
            expect(created.profile).toMatchObject({
                ...CC_PROFILE_DEFAULTS,
                id: 'uuid-1',
                mode: 'cc',
                name: 'Relay PlainText',
                api: 'custom',
                'api-url': 'https://relay.example/v1',
                model: 'deepseek-r1',
                'function-calling-plain-text': 'true',
                'function-calling-plain-text-error-retry': 'true',
                'function-calling-plain-text-error-retry-max-attempts': '5',
                'rpm-limit': 30,
                'max-request-retries': 2,
                'request-timeout': 90,
                'network-proxy': 'http://127.0.0.1:7890',
            });
        });

        test('custom chat profile uses api-url and SECRET_KEYS.CUSTOM with activate: true when assignAs: main', async () => {
            const h = createHarness();

            const res = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'Local Proxy',
                source: 'custom',
                apiUrl: 'http://127.0.0.1:4000/v1',
                apiKey: 'sk-local',
                model: 'qwen-local',
                assignAs: 'main',
            });

            expect(res.ok).toBe(true);
            expect(h.mocks.writeSecret).toHaveBeenCalledWith(
                'api_key_custom',
                'sk-local',
                'Local Proxy',
                { activate: true, allowEmpty: false },
            );
            expect(res.profile['api-url']).toBe('http://127.0.0.1:4000/v1');
            expect(res.profile['base-url']).toBeUndefined();
            expect(res.profile['secret-id']).toBe('sec-api_key_custom-1');
            expect(res.profile['custom-connection']).toEqual({
                version: 1,
                settings: {
                    custom_url: 'http://127.0.0.1:4000/v1',
                    custom_model: 'qwen-local',
                    custom_include_headers: '',
                    custom_include_body: '',
                    custom_exclude_body: '',
                    custom_prompt_post_processing: '',
                },
                provider: null,
                models: { mode: 'discover', suggestions: [] },
                auth: { mode: 'bearer', required: false },
                credential: {
                    mode: 'reference',
                    key: 'api_key_custom',
                    id: 'sec-api_key_custom-1',
                    endpoint: 'http://127.0.0.1:4000/v1',
                },
            });
            expect(() => validateCustomSnapshot(res.profile['custom-connection'])).not.toThrow();
            expect(h.mocks.applySelectedMainProfile).toHaveBeenCalledWith('uuid-1', { syncSelect: true, throwOnError: true });
            expect(h.state.selectedProfile).toBe('uuid-1');

            const keylessRes = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'Keyless Local Proxy',
                source: 'custom',
                apiUrl: 'HTTP://127.0.0.1:11434/v1/',
                model: 'llama3',
            });
            expect(keylessRes.ok).toBe(true);
            expect(keylessRes.profile['custom-connection']).toEqual({
                version: 1,
                settings: {
                    custom_url: 'http://127.0.0.1:11434/v1',
                    custom_model: 'llama3',
                    custom_include_headers: '',
                    custom_include_body: '',
                    custom_exclude_body: '',
                    custom_prompt_post_processing: '',
                },
                provider: null,
                models: { mode: 'discover', suggestions: [] },
                auth: { mode: 'bearer', required: false },
                credential: { mode: 'none' },
            });
            expect(() => validateCustomSnapshot(keylessRes.profile['custom-connection'])).not.toThrow();
        });

        test('openai_responses profile with apiUrl stores api-url rather than base-url', async () => {
            const h = createHarness();

            const res = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'Responses Mirror',
                source: 'openai_responses',
                apiUrl: 'https://resp.example/v1',
                apiKey: 'sk-resp',
                model: 'gpt-5',
            });

            expect(res.ok).toBe(true);
            expect(res.profile['api-url']).toBe('https://resp.example/v1');
            expect(res.profile['base-url']).toBeUndefined();
            expect(res.profile['secret-id']).toBe('sec-api_key_openai_responses-1');
        });

        test('rolls back appended profile and auxiliaryProfile when saveSettings returns { ok: false }', async () => {
            const h = createHarness({
                profiles: [{ id: 'p1', name: 'Existing', mode: 'cc', api: 'openai' }],
                auxiliaryProfile: 'Existing',
            });
            h.setSaveResult({ ok: false });

            const res = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'Failing Aux',
                source: 'openai',
                apiKey: 'sk-fail',
                model: 'gpt-5-mini',
                assignAs: 'auxiliary',
            });

            expect(res.ok).toBe(false);
            expect(h.state.profiles).toHaveLength(1);
            expect(h.state.profiles[0].id).toBe('p1');
            expect(h.state.auxiliaryProfile).toBe('Existing');
            expect(h.emittedEvents).toEqual([]);
        });

        test('rejects duplicate names and missing required fields without mutating state', async () => {
            const h = createHarness({
                profiles: [{ id: 'p1', name: 'Taken Name', mode: 'cc', api: 'openai' }],
            });

            const dup = await h.api.createQuickProfile({ mode: 'chat', name: 'Taken Name', source: 'openai' });
            expect(dup.ok).toBe(false);

            const missingName = await h.api.createQuickProfile({ mode: 'chat', name: '  ', source: 'openai' });
            expect(missingName.ok).toBe(false);

            const missingCustomUrl = await h.api.createQuickProfile({ mode: 'chat', name: 'Custom', source: 'custom' });
            expect(missingCustomUrl.ok).toBe(false);

            const excludedSource = await h.api.createQuickProfile({ mode: 'chat', name: 'Vertex', source: 'vertexai' });
            expect(excludedSource.ok).toBe(false);

            const embeddedCreds = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'Bad URL',
                source: 'custom',
                apiUrl: 'https://user:pass@example.com/v1',
            });
            expect(embeddedCreds.ok).toBe(false);

            expect(h.state.profiles).toHaveLength(1);
            expect(h.mocks.writeSecret).not.toHaveBeenCalled();
            expect(h.mocks.saveSettings).not.toHaveBeenCalled();
        });
    });

    describe('createQuickProfile — embed/rerank custom URL contract', () => {
        test('with custom apiUrl + apiKey, stores key in proxy-password and does not call writeSecret or set secret-id', async () => {
            const h = createHarness();

            const embedRes = await h.api.createQuickProfile({
                mode: 'embed',
                name: 'Proxy Embed',
                source: 'openai',
                apiUrl: 'https://embed-proxy.example/v1',
                apiKey: 'sk-embed-proxy',
                model: 'text-embedding-3-small',
            });

            expect(embedRes.ok).toBe(true);
            expect(h.mocks.writeSecret).not.toHaveBeenCalled();
            expect(embedRes.profile).toEqual({
                id: 'uuid-1',
                mode: 'embed',
                name: 'Proxy Embed',
                source: 'openai',
                model: 'text-embedding-3-small',
                'api-url': 'https://embed-proxy.example/v1',
                'proxy-password': 'sk-embed-proxy',
            });
            expect(embedRes.profile['secret-id']).toBeUndefined();

            const rerankRes = await h.api.createQuickProfile({
                mode: 'rerank',
                name: 'Custom Rerank',
                source: 'custom',
                apiUrl: 'http://127.0.0.1:8080/rerank',
                apiKey: 'rerank-secret',
                model: 'bge-reranker-v2-m3',
            });

            expect(rerankRes.ok).toBe(true);
            expect(h.mocks.writeSecret).not.toHaveBeenCalled();
            expect(rerankRes.profile['api-url']).toBe('http://127.0.0.1:8080/rerank');
            expect(rerankRes.profile['proxy-password']).toBe('rerank-secret');
            expect(rerankRes.profile['secret-id']).toBeUndefined();
            expect(h.mocks.refreshEmbedSelect).toHaveBeenCalledTimes(1);
            expect(h.mocks.refreshRerankSelect).toHaveBeenCalledTimes(1);
        });

        test('on official cloud endpoint (no apiUrl) + apiKey, calls writeSecret with activate: false and sets secret-id', async () => {
            const h = createHarness();

            const res = await h.api.createQuickProfile({
                mode: 'embed',
                name: 'Official Cohere Embed',
                source: 'cohere',
                apiKey: 'cohere-key-123',
                model: 'embed-multilingual-v3.0',
            });

            expect(res.ok).toBe(true);
            expect(h.mocks.writeSecret).toHaveBeenCalledWith(
                'api_key_cohere',
                'cohere-key-123',
                'Official Cohere Embed',
                { activate: false, allowEmpty: false },
            );
            expect(res.profile).toEqual({
                id: 'uuid-1',
                mode: 'embed',
                name: 'Official Cohere Embed',
                source: 'cohere',
                model: 'embed-multilingual-v3.0',
                'secret-id': 'sec-api_key_cohere-1',
            });
            expect(res.profile['proxy-password']).toBeUndefined();
        });

        test('rolls back embed/rerank profile on !saved?.ok', async () => {
            const h = createHarness();
            h.setSaveResult({ ok: false });

            const res = await h.api.createQuickProfile({
                mode: 'rerank',
                name: 'Cohere Rerank',
                source: 'cohere',
                apiKey: 'co-fail',
                model: 'rerank-v3.5',
            });

            expect(res.ok).toBe(false);
            expect(h.state.profiles).toEqual([]);
            expect(h.mocks.refreshRerankSelect).not.toHaveBeenCalled();
            expect(h.emittedEvents).toEqual([]);
        });

        test('rejects assignAs main/auxiliary on embed and rerank profiles', async () => {
            const h = createHarness();

            const res = await h.api.createQuickProfile({
                mode: 'embed',
                name: 'Bad Assign',
                source: 'openai',
                assignAs: 'auxiliary',
            });

            expect(res.ok).toBe(false);
            expect(h.state.profiles).toEqual([]);
            expect(h.mocks.saveSettings).not.toHaveBeenCalled();
        });
    });

    describe('updateQuickProfile', () => {
        test('updates chat profile fields, preserves existing secret when apiKey is blank, propagates rename to auxiliaryProfile, and re-applies main profile when active', async () => {
            const h = createHarness({
                profiles: [
                    {
                        ...CC_PROFILE_DEFAULTS,
                        id: 'p-1',
                        mode: 'cc',
                        name: 'Old Name',
                        api: 'openai',
                        model: 'gpt-4o-mini',
                        'base-url': 'https://old.example/v1',
                        'secret-id': 'sec-existing',
                    },
                ],
                selectedProfile: 'p-1',
                auxiliaryProfile: 'Old Name',
            });

            const res = await h.api.updateQuickProfile({
                id: 'p-1',
                mode: 'chat',
                name: 'New Name',
                source: 'openai',
                apiUrl: 'https://new.example/v1',
                apiKey: '',
                model: 'gpt-5-mini',
                advanced: {
                    plainTextFunctionCalling: true,
                    plainTextErrorRetry: true,
                    plainTextRetryMaxAttempts: 4,
                    rpmLimit: 20,
                    maxRequestRetries: 3,
                    requestTimeout: 60,
                    networkProxy: 'http://127.0.0.1:7890',
                },
            });

            expect(res.ok).toBe(true);
            expect(res.renamed).toBe(true);
            expect(res.previousName).toBe('Old Name');
            expect(h.mocks.writeSecret).not.toHaveBeenCalled();
            expect(h.state.auxiliaryProfile).toBe('New Name');
            expect(h.state.profiles[0]).toMatchObject({
                id: 'p-1',
                name: 'New Name',
                api: 'openai',
                'base-url': 'https://new.example/v1',
                'secret-id': 'sec-existing',
                model: 'gpt-5-mini',
                'function-calling-plain-text': 'true',
                'function-calling-plain-text-error-retry': 'true',
                'function-calling-plain-text-error-retry-max-attempts': '4',
                'rpm-limit': 20,
                'max-request-retries': 3,
                'request-timeout': 60,
                'network-proxy': 'http://127.0.0.1:7890',
            });
            expect(h.mocks.applySelectedMainProfile).toHaveBeenCalledWith('p-1', { syncSelect: true, throwOnError: false });
            expect(h.emittedEvents.map(([e]) => e)).toContain('connection_profile_updated');
            expect(h.emittedEvents.map(([e]) => e)).toContain('settings_updated');
        });

        test('switches chat provider URL field cleanly, writes new secret when apiKey is supplied, and clears disabled reliability knobs', async () => {
            const h = createHarness({
                profiles: [
                    {
                        ...CC_PROFILE_DEFAULTS,
                        id: 'p-switch',
                        mode: 'cc',
                        name: 'Relay',
                        api: 'custom',
                        'api-url': 'https://old-custom.example/v1',
                        'secret-id': 'sec-old-custom',
                        'rpm-limit': 15,
                        'network-proxy': 'http://127.0.0.1:7890',
                    },
                ],
            });

            const res = await h.api.updateQuickProfile({
                id: 'p-switch',
                mode: 'chat',
                name: 'Relay',
                source: 'deepseek',
                apiUrl: 'https://proxy.example/deepseek',
                apiKey: 'sk-new-ds',
                model: 'deepseek-chat',
                advanced: {
                    plainTextFunctionCalling: false,
                    rpmLimit: 0,
                    maxRequestRetries: 0,
                    requestTimeout: 0,
                    networkProxy: '',
                },
            });

            expect(res.ok).toBe(true);
            expect(h.mocks.writeSecret).toHaveBeenCalledWith(
                'api_key_deepseek',
                'sk-new-ds',
                'Relay',
                { activate: false, allowEmpty: false },
            );
            expect(res.profile['api-url']).toBeUndefined();
            expect(res.profile['base-url']).toBe('https://proxy.example/deepseek');
            expect(res.profile['secret-id']).toBe('sec-api_key_deepseek-1');
            expect(res.profile['rpm-limit']).toBeUndefined();
            expect(res.profile['network-proxy']).toBeUndefined();
            expect(Object.hasOwn(res.profile, 'custom-connection')).toBe(false);
            expect(getProfileCustomConnection(res.profile)).toBeUndefined();
        });

        test('synchronizes custom-connection snapshot when editing Custom profile URL, model, and key, and takes effect in resolveChatCompletionRequestProfile', async () => {
            const h = createHarness();
            const created = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'Custom Relay',
                source: 'custom',
                apiUrl: 'https://relay-one.example/v1',
                apiKey: 'sk-initial',
                model: 'model-v1',
            });
            expect(created.ok).toBe(true);

            // Seed custom provider metadata and extra settings on the v1 snapshot to verify preservation across quick edits.
            created.profile['custom-connection'].settings.custom_include_headers = 'X-Trace: 1';
            created.profile['custom-connection'].settings.custom_include_body = 'top_k: 40';
            created.profile['custom-connection'].settings.custom_exclude_body = '- frequency_penalty';
            created.profile['custom-connection'].settings.custom_prompt_post_processing = 'merge';
            created.profile['custom-connection'].provider = { id: 'ext:relay', label: 'Relay Provider' };
            created.profile['custom-connection'].models = {
                mode: 'manual',
                suggestions: [{ id: 'model-v1', label: 'Model V1' }],
            };
            created.profile['custom-connection'].auth = { mode: 'header', name: 'x-api-key', required: true };

            // Reject invalid Custom root (e.g. /chat/completions suffix) BEFORE writing an orphan secret.
            const invalidUrlUpdate = await h.api.updateQuickProfile({
                id: created.profile.id,
                mode: 'chat',
                name: 'Custom Relay',
                source: 'custom',
                apiUrl: 'https://relay-two.example/v1/chat/completions',
                apiKey: 'sk-must-not-write',
                model: 'model-bad',
            });
            expect(invalidUrlUpdate.ok).toBe(false);
            expect(h.mocks.writeSecret).toHaveBeenCalledTimes(1);

            // 1a. Same URL (with trailing slash) + model edit without new apiKey preserves existing reference credential & metadata.
            const sameRootRes = await h.api.updateQuickProfile({
                id: created.profile.id,
                mode: 'chat',
                name: 'Custom Relay',
                source: 'custom',
                apiUrl: 'https://relay-one.example/v1/',
                apiKey: '',
                model: 'model-v1-tuned',
            });
            expect(sameRootRes.ok).toBe(true);
            expect(sameRootRes.profile['secret-id']).toBe('sec-api_key_custom-1');
            expect(getProfileCustomConnection(sameRootRes.profile)).toEqual({
                version: 1,
                settings: {
                    custom_url: 'https://relay-one.example/v1',
                    custom_model: 'model-v1-tuned',
                    custom_include_headers: 'X-Trace: 1',
                    custom_include_body: 'top_k: 40',
                    custom_exclude_body: '- frequency_penalty',
                    custom_prompt_post_processing: 'merge',
                },
                provider: { id: 'ext:relay', label: 'Relay Provider' },
                models: {
                    mode: 'manual',
                    suggestions: [{ id: 'model-v1', label: 'Model V1' }],
                },
                auth: { mode: 'header', name: 'x-api-key', required: true },
                credential: {
                    mode: 'reference',
                    key: 'api_key_custom',
                    id: 'sec-api_key_custom-1',
                    endpoint: 'https://relay-one.example/v1',
                },
            });

            // 1b. Changing URL while leaving apiKey blank preserves existing secret-id and reference credential with synced endpoint.
            const changedUrlRes = await h.api.updateQuickProfile({
                id: created.profile.id,
                mode: 'chat',
                name: 'Custom Relay',
                source: 'custom',
                apiUrl: 'https://relay-migrated.example/v1/',
                apiKey: '',
                model: 'model-v2',
            });
            expect(changedUrlRes.ok).toBe(true);
            expect(changedUrlRes.profile['secret-id']).toBe('sec-api_key_custom-1');
            expect(getProfileCustomConnection(changedUrlRes.profile).credential).toEqual({
                mode: 'reference',
                key: 'api_key_custom',
                id: 'sec-api_key_custom-1',
                endpoint: 'https://relay-migrated.example/v1',
            });

            // 1c. Updating URL, model, and supplying a new apiKey binds the new secret reference and resolves via resolveChatCompletionRequestProfile.
            const updatedRes = await h.api.updateQuickProfile({
                id: created.profile.id,
                mode: 'chat',
                name: 'Custom Relay',
                source: 'custom',
                apiUrl: 'https://relay-two.example/v1/',
                apiKey: 'sk-rotated',
                model: 'model-v3',
            });
            expect(updatedRes.ok).toBe(true);
            expect(updatedRes.profile['secret-id']).toBe('sec-api_key_custom-2');
            const snap = getProfileCustomConnection(updatedRes.profile);
            expect(snap).toMatchObject({
                version: 1,
                settings: {
                    custom_url: 'https://relay-two.example/v1',
                    custom_model: 'model-v3',
                    custom_include_headers: 'X-Trace: 1',
                    custom_include_body: 'top_k: 40',
                    custom_exclude_body: '- frequency_penalty',
                    custom_prompt_post_processing: 'merge',
                },
                credential: {
                    mode: 'reference',
                    key: 'api_key_custom',
                    id: 'sec-api_key_custom-2',
                    endpoint: 'https://relay-two.example/v1',
                },
            });

            const resolved = resolveChatCompletionRequestProfile({ profileName: 'Custom Relay' });
            expect(resolved.requestApi).toBe('openai');
            expect(resolved.apiSettingsOverride).toMatchObject({
                chat_completion_source: 'custom',
                custom_url: 'https://relay-two.example/v1',
                custom_model: 'model-v3',
                custom_include_headers: 'X-Trace: 1',
                custom_include_body: 'top_k: 40',
                custom_exclude_body: '- frequency_penalty',
                custom_prompt_post_processing: 'merge',
                secret_id: 'sec-api_key_custom-2',
                custom_connection: snap,
            });
        });

        test('deletes custom-connection snapshot when switching a Custom profile to openai so getProfileCustomConnection does not throw', async () => {
            const h = createHarness();
            const created = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'Switchable Profile',
                source: 'custom',
                apiUrl: 'https://custom-origin.example/v1',
                apiKey: 'sk-custom-orig',
                model: 'custom-m1',
            });
            expect(created.ok).toBe(true);
            expect(getProfileCustomConnection(created.profile)).toBeDefined();

            const switched = await h.api.updateQuickProfile({
                id: created.profile.id,
                mode: 'chat',
                name: 'Switchable Profile',
                source: 'openai',
                apiUrl: '',
                apiKey: 'sk-openai-next',
                model: 'gpt-5-mini',
            });
            expect(switched.ok).toBe(true);
            expect(switched.profile.api).toBe('openai');
            expect(Object.hasOwn(switched.profile, 'custom-connection')).toBe(false);
            expect(() => getProfileCustomConnection(switched.profile)).not.toThrow();
            expect(getProfileCustomConnection(switched.profile)).toBeUndefined();

            const resolved = resolveChatCompletionRequestProfile({ profileName: 'Switchable Profile' });
            expect(resolved.apiSettingsOverride).toMatchObject({
                chat_completion_source: 'openai',
                openai_model: 'gpt-5-mini',
                base_url: '',
                secret_id: 'sec-api_key_openai-2',
                custom_provider_state: null,
            });
        });

        test('creates a valid v1 custom-connection snapshot when switching an openai profile to custom', async () => {
            const h = createHarness();
            const oai = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'From OpenAI',
                source: 'openai',
                apiKey: 'sk-oai-1',
                model: 'gpt-4o',
            });
            expect(oai.ok).toBe(true);
            expect(Object.hasOwn(oai.profile, 'custom-connection')).toBe(false);

            // Switching to custom without supplying a key clears the incompatible openai secret-id and builds a keyless v1 snapshot.
            const keylessCustom = await h.api.updateQuickProfile({
                id: oai.profile.id,
                mode: 'chat',
                name: 'From OpenAI',
                source: 'custom',
                apiUrl: 'http://127.0.0.1:11434/v1/',
                apiKey: '',
                model: 'qwen3-local',
            });
            expect(keylessCustom.ok).toBe(true);
            expect(keylessCustom.profile.api).toBe('custom');
            expect(keylessCustom.profile['secret-id']).toBeUndefined();
            expect(() => validateCustomSnapshot(keylessCustom.profile['custom-connection'])).not.toThrow();
            expect(getProfileCustomConnection(keylessCustom.profile)).toEqual({
                version: 1,
                settings: {
                    custom_url: 'http://127.0.0.1:11434/v1',
                    custom_model: 'qwen3-local',
                    custom_include_headers: '',
                    custom_include_body: '',
                    custom_exclude_body: '',
                    custom_prompt_post_processing: '',
                },
                provider: null,
                models: { mode: 'discover', suggestions: [] },
                auth: { mode: 'bearer', required: false },
                credential: { mode: 'none' },
            });

            // Switching another openai profile to custom WITH a new apiKey binds a valid reference credential.
            const oai2 = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'From OpenAI Keyed',
                source: 'openai',
                apiKey: 'sk-oai-2',
                model: 'gpt-4o',
            });
            const keyedCustom = await h.api.updateQuickProfile({
                id: oai2.profile.id,
                mode: 'chat',
                name: 'From OpenAI Keyed',
                source: 'custom',
                apiUrl: 'https://gateway.example/v1/',
                apiKey: 'sk-custom-new',
                model: 'deepseek-r1',
            });
            expect(keyedCustom.ok).toBe(true);
            expect(keyedCustom.profile['secret-id']).toBe('sec-api_key_custom-3');
            const keyedSnap = getProfileCustomConnection(keyedCustom.profile);
            expect(keyedSnap).toEqual({
                version: 1,
                settings: {
                    custom_url: 'https://gateway.example/v1',
                    custom_model: 'deepseek-r1',
                    custom_include_headers: '',
                    custom_include_body: '',
                    custom_exclude_body: '',
                    custom_prompt_post_processing: '',
                },
                provider: null,
                models: { mode: 'discover', suggestions: [] },
                auth: { mode: 'bearer', required: false },
                credential: {
                    mode: 'reference',
                    key: 'api_key_custom',
                    id: 'sec-api_key_custom-3',
                    endpoint: 'https://gateway.example/v1',
                },
            });

            const resolvedKeyed = resolveChatCompletionRequestProfile({ profileName: 'From OpenAI Keyed' });
            expect(resolvedKeyed.apiSettingsOverride).toMatchObject({
                chat_completion_source: 'custom',
                custom_url: 'https://gateway.example/v1',
                custom_model: 'deepseek-r1',
                secret_id: 'sec-api_key_custom-3',
                custom_connection: keyedSnap,
            });
        });

        test('migrates legacy Custom profile top-level fields without dropping parameters and preserves excluded Custom connection marker', async () => {
            const h = createHarness({
                profiles: [
                    {
                        id: 'p-legacy-custom-keyed',
                        mode: 'cc',
                        name: 'Legacy Custom Keyed',
                        api: 'custom',
                        'api-url': 'https://legacy-relay.example/v1',
                        model: 'legacy-m1',
                        'secret-id': 'sec-legacy-1',
                        'custom-include-headers': 'X-Custom-Trace: legacy-header',
                        'custom-include-body': 'top_k: 42',
                        'custom-exclude-body': '- frequency_penalty',
                        'prompt-post-processing': 'strict',
                    },
                    {
                        id: 'p-legacy-custom-keyless',
                        mode: 'cc',
                        name: 'Legacy Custom Keyless',
                        api: 'custom',
                        custom_url: 'http://127.0.0.1:8080/v1',
                        custom_model: 'local-v1',
                        'custom-include-headers': 'Authorization: Bearer sk-self-header',
                        'custom-include-body': 'seed: 7',
                        'custom-exclude-body': '- presence_penalty',
                        'prompt-post-processing': 'none',
                    },
                    {
                        id: 'p-excluded-custom',
                        mode: 'cc',
                        name: 'Excluded Custom',
                        api: 'custom',
                        'custom-connection': { version: 1, excluded: true },
                    },
                ],
                auxiliaryProfile: 'Excluded Custom',
            });

            // 1. Keyed legacy Custom profile: editing name & model preserves custom_include_*, prompt-post-processing, and legacy-custom credential
            const migratedKeyed = await h.api.updateQuickProfile({
                id: 'p-legacy-custom-keyed',
                mode: 'chat',
                name: 'Legacy Custom Renamed',
                source: 'custom',
                apiUrl: 'https://legacy-relay.example/v1/',
                apiKey: '',
                model: 'legacy-m2',
            });
            expect(migratedKeyed.ok).toBe(true);
            expect(migratedKeyed.profile['secret-id']).toBe('sec-legacy-1');
            expect(getProfileCustomConnection(migratedKeyed.profile)).toEqual({
                version: 1,
                settings: {
                    custom_url: 'https://legacy-relay.example/v1',
                    custom_model: 'legacy-m2',
                    custom_include_headers: 'X-Custom-Trace: legacy-header',
                    custom_include_body: 'top_k: 42',
                    custom_exclude_body: '- frequency_penalty',
                    custom_prompt_post_processing: 'strict',
                },
                provider: null,
                models: { mode: 'discover', suggestions: [] },
                auth: { mode: 'bearer', required: false },
                credential: { mode: 'legacy-custom', id: 'sec-legacy-1' },
            });

            // 1b. Changing URL on that migrated legacy-custom profile while leaving apiKey blank preserves secret-id and legacy-custom credential.
            const changedUrlNoKey = await h.api.updateQuickProfile({
                id: 'p-legacy-custom-keyed',
                mode: 'chat',
                name: 'Legacy Custom Renamed',
                source: 'custom',
                apiUrl: 'https://other-relay.example/v1',
                apiKey: '',
                model: 'legacy-m2',
            });
            expect(changedUrlNoKey.ok).toBe(true);
            expect(changedUrlNoKey.profile['secret-id']).toBe('sec-legacy-1');
            expect(getProfileCustomConnection(changedUrlNoKey.profile)).toMatchObject({
                settings: {
                    custom_url: 'https://other-relay.example/v1',
                    custom_include_headers: 'X-Custom-Trace: legacy-header',
                    custom_include_body: 'top_k: 42',
                    custom_exclude_body: '- frequency_penalty',
                    custom_prompt_post_processing: 'strict',
                },
                credential: { mode: 'legacy-custom', id: 'sec-legacy-1' },
            });

            // 2. Keyless legacy Custom profile (with custom_url/custom_model & prompt-post-processing: "none"):
            //    preserves parameters, normalizes "none" -> "", and retains keyless legacy-custom binding across URL edits
            const migratedKeyless = await h.api.updateQuickProfile({
                id: 'p-legacy-custom-keyless',
                mode: 'chat',
                name: 'Legacy Custom Keyless',
                source: 'custom',
                apiUrl: 'http://127.0.0.1:9090/v1/',
                apiKey: '',
            });
            expect(migratedKeyless.ok).toBe(true);
            expect(migratedKeyless.profile['secret-id']).toBeUndefined();
            expect(migratedKeyless.profile['strict-secret-id']).toBe(true);
            expect(getProfileCustomConnection(migratedKeyless.profile)).toEqual({
                version: 1,
                settings: {
                    custom_url: 'http://127.0.0.1:9090/v1',
                    custom_model: 'local-v1',
                    custom_include_headers: 'Authorization: Bearer sk-self-header',
                    custom_include_body: 'seed: 7',
                    custom_exclude_body: '- presence_penalty',
                    custom_prompt_post_processing: '',
                },
                provider: null,
                models: { mode: 'discover', suggestions: [] },
                auth: { mode: 'bearer', required: false },
                credential: { mode: 'legacy-custom', id: null },
            });

            // 3. Excluded Custom profile ({ version: 1, excluded: true }):
            //    editing name and advanced options preserves { version: 1, excluded: true } verbatim without creating a normal snapshot or attaching credentials
            const editedExcluded = await h.api.updateQuickProfile({
                id: 'p-excluded-custom',
                mode: 'chat',
                name: 'Excluded Custom Updated',
                source: 'custom',
                apiUrl: '',
                apiKey: 'sk-must-not-attach',
                model: '',
                advanced: {
                    rpmLimit: 30,
                    networkProxy: 'http://127.0.0.1:7890',
                },
            });
            expect(editedExcluded.ok).toBe(true);
            expect(h.mocks.writeSecret).not.toHaveBeenCalled();
            expect(editedExcluded.profile['custom-connection']).toEqual({ version: 1, excluded: true });
            expect(getProfileCustomConnection(editedExcluded.profile)).toBeNull();
            expect(editedExcluded.profile['secret-id']).toBeUndefined();
            expect(editedExcluded.profile['strict-secret-id']).toBeUndefined();
            expect(editedExcluded.profile['api-url']).toBeUndefined();
            expect(editedExcluded.profile.name).toBe('Excluded Custom Updated');
            expect(editedExcluded.profile['rpm-limit']).toBe(30);
            expect(editedExcluded.profile['network-proxy']).toBe('http://127.0.0.1:7890');
            expect(h.state.auxiliaryProfile).toBe('Excluded Custom Updated');
        });

        test('allows editing non-catalog chat profile name and advanced options without corrupting its provider fields', async () => {
            const h = createHarness({
                profiles: [
                    {
                        ...CC_PROFILE_DEFAULTS,
                        id: 'p-vertex',
                        mode: 'cc',
                        name: 'Vertex Prod',
                        api: 'vertexai',
                        'api-url': 'us-central1',
                        model: 'gemini-2.5-pro',
                    },
                ],
            });

            const res = await h.api.updateQuickProfile({
                id: 'p-vertex',
                mode: 'chat',
                name: 'Vertex Primary',
                model: 'gemini-2.5-flash',
                advanced: {
                    plainTextFunctionCalling: true,
                    requestTimeout: 120,
                },
            });

            expect(res.ok).toBe(true);
            expect(res.profile).toMatchObject({
                id: 'p-vertex',
                mode: 'cc',
                name: 'Vertex Primary',
                api: 'vertexai',
                'api-url': 'us-central1',
                model: 'gemini-2.5-flash',
                'function-calling-plain-text': 'true',
                'request-timeout': 120,
            });
        });

        test('rolls back profile and auxiliaryProfile completely when saveSettings fails on updateQuickProfile', async () => {
            const h = createHarness({
                profiles: [
                    {
                        ...CC_PROFILE_DEFAULTS,
                        id: 'p-rb',
                        mode: 'cc',
                        name: 'Stable Name',
                        api: 'openai',
                        model: 'gpt-4o',
                    },
                ],
                auxiliaryProfile: 'Stable Name',
            });
            h.setSaveResult({ ok: false });

            const res = await h.api.updateQuickProfile({
                id: 'p-rb',
                mode: 'chat',
                name: 'Changed Name',
                source: 'openai',
                model: 'gpt-5',
            });

            expect(res.ok).toBe(false);
            expect(h.state.profiles[0].name).toBe('Stable Name');
            expect(h.state.profiles[0].model).toBe('gpt-4o');
            expect(h.state.auxiliaryProfile).toBe('Stable Name');
            expect(h.emittedEvents).toEqual([]);
        });

        test('updates embed and rerank profiles while preserving blank-key credentials and respecting custom-URL proxy-password contract', async () => {
            const h = createHarness({
                profiles: [
                    {
                        id: 'e-1',
                        mode: 'embed',
                        name: 'Proxy Embed',
                        source: 'openai',
                        'api-url': 'https://embed.example/v1',
                        'proxy-password': 'sk-keep-me',
                        model: 'text-embedding-3-small',
                    },
                    {
                        id: 'r-1',
                        mode: 'rerank',
                        name: 'Cloud Rerank',
                        source: 'cohere',
                        'secret-id': 'sec-cohere-old',
                        model: 'rerank-v3.5',
                    },
                ],
            });

            const embedRes = await h.api.updateQuickProfile({
                id: 'e-1',
                mode: 'embed',
                name: 'Proxy Embed v2',
                source: 'openai',
                apiUrl: 'https://embed2.example/v1',
                apiKey: '',
                model: 'text-embedding-3-large',
            });
            expect(embedRes.ok).toBe(true);
            expect(embedRes.profile['proxy-password']).toBe('sk-keep-me');
            expect(embedRes.profile['secret-id']).toBeUndefined();
            expect(h.mocks.writeSecret).not.toHaveBeenCalled();

            const rerankRes = await h.api.updateQuickProfile({
                id: 'r-1',
                mode: 'rerank',
                name: 'Cloud Rerank',
                source: 'cohere',
                apiUrl: '',
                apiKey: 'sk-cohere-new',
                model: 'rerank-v3.5',
            });
            expect(rerankRes.ok).toBe(true);
            expect(rerankRes.profile['secret-id']).toBe('sec-api_key_cohere-1');
            expect(rerankRes.profile['proxy-password']).toBeUndefined();

            // Updating model on an embed/rerank profile that combines api-url + secret-id (without proxy-password) must preserve secret-id
            const hGateway = createHarness({
                profiles: [
                    {
                        id: 'e-gw',
                        mode: 'embed',
                        name: 'Gateway Embed',
                        source: 'openai',
                        'api-url': 'https://gw.example/v1',
                        'secret-id': 'sec-oai-bound',
                        model: 'text-embedding-3-small',
                    },
                ],
            });
            const gwRes = await hGateway.api.updateQuickProfile({
                id: 'e-gw',
                mode: 'embed',
                name: 'Gateway Embed',
                source: 'openai',
                apiUrl: 'https://gw.example/v1',
                apiKey: '',
                model: 'text-embedding-3-large',
            });
            expect(gwRes.ok).toBe(true);
            expect(gwRes.profile.model).toBe('text-embedding-3-large');
            expect(gwRes.profile['api-url']).toBe('https://gw.example/v1');
            expect(gwRes.profile['secret-id']).toBe('sec-oai-bound');
            expect(gwRes.profile['proxy-password']).toBeUndefined();
        });

        test('preserves concurrent model mutations occurring while writeSecret is awaiting (both on success and saveSettings rollback)', async () => {
            const h = createHarness({
                profiles: [
                    {
                        ...CC_PROFILE_DEFAULTS,
                        id: 'p-race',
                        mode: 'cc',
                        name: 'Race Profile',
                        api: 'openai',
                        model: 'gpt-4o-old',
                        'secret-id': 'sec-old',
                    },
                ],
            });
            h.mocks.writeSecret.mockImplementationOnce(async () => {
                // Concurrent model update occurs while writeSecret is in flight
                h.state.profiles[0].model = 'gpt-5-concurrent';
                return 'sec-new-1';
            });

            const okRes = await h.api.updateQuickProfile({
                id: 'p-race',
                mode: 'chat',
                name: 'Race Profile',
                source: 'openai',
                apiKey: 'sk-fresh',
            });
            expect(okRes.ok).toBe(true);
            expect(h.state.profiles[0].model).toBe('gpt-5-concurrent');
            expect(h.state.profiles[0]['secret-id']).toBe('sec-new-1');

            // Even if saveSettings fails after writeSecret resolves, rollback must not revert the concurrent model update
            h.mocks.writeSecret.mockImplementationOnce(async () => {
                h.state.profiles[0].model = 'gpt-5-concurrent-v2';
                return 'sec-new-2';
            });
            h.setSaveResult({ ok: false });

            const failRes = await h.api.updateQuickProfile({
                id: 'p-race',
                mode: 'chat',
                name: 'Renamed Attempt',
                source: 'openai',
                apiKey: 'sk-fresh-2',
            });
            expect(failRes.ok).toBe(false);
            expect(h.state.profiles[0].name).toBe('Race Profile');
            expect(h.state.profiles[0].model).toBe('gpt-5-concurrent-v2');
        });
    });

    describe('deleteProfile', () => {
        test('locates target by id at call time even after array order changes and returns deletedId + deletedName', async () => {
            const h = createHarness({
                profiles: [
                    { id: 'c1', name: 'Chat One', mode: 'cc', api: 'openai' },
                    { id: 'c2', name: 'Chat Two', mode: 'cc', api: 'claude' },
                    { id: 'e1', name: 'Embed One', mode: 'embed', source: 'openai' },
                    { id: 'r1', name: 'Rerank One', mode: 'rerank', source: 'cohere' },
                ],
                selectedProfile: 'c2',
                auxiliaryProfile: 'Chat Two',
            });

            // Reorder profiles before deleting
            h.state.profiles.reverse();

            const chatDel = await h.api.deleteProfile({ mode: 'chat', id: 'c2' });
            expect(chatDel).toEqual({ ok: true, deletedId: 'c2', deletedName: 'Chat Two' });
            expect(h.mocks.deleteConnectionProfile).toHaveBeenCalledWith('c2', { skipConfirm: true });
            expect(h.state.selectedProfile).toBeNull();
            expect(h.state.auxiliaryProfile).toBe('');
            expect(h.mocks.refreshProfiles).toHaveBeenCalled();
            expect(h.emittedEvents).toContainEqual(['connection_profile_loaded', '<None>']);
            expect(h.emittedEvents).toContainEqual(['settings_updated']);

            const embedDel = await h.api.deleteProfile({ mode: 'embed', id: 'e1' });
            expect(embedDel).toEqual({ ok: true, deletedId: 'e1', deletedName: 'Embed One' });
            expect(h.mocks.deleteEmbeddingProfile).toHaveBeenCalledWith('e1', { skipConfirm: true });
            expect(h.mocks.refreshEmbedSelect).toHaveBeenCalled();

            const rerankDel = await h.api.deleteProfile({ mode: 'rerank', id: 'r1' });
            expect(rerankDel).toEqual({ ok: true, deletedId: 'r1', deletedName: 'Rerank One' });
            expect(h.mocks.deleteRerankProfile).toHaveBeenCalledWith('r1', { skipConfirm: true });
            expect(h.mocks.refreshRerankSelect).toHaveBeenCalled();
        });

        test('preserves rollback semantics on save failure across chat/embed/rerank', async () => {
            const h = createHarness({
                profiles: [
                    { id: 'c1', name: 'Chat Main', mode: 'cc', api: 'openai' },
                    { id: 'e1', name: 'Embed One', mode: 'embed', source: 'openai' },
                    { id: 'r1', name: 'Rerank One', mode: 'rerank', source: 'cohere' },
                ],
                selectedProfile: 'c1',
                auxiliaryProfile: 'Chat Main',
            });
            h.setSaveResult({ ok: false });

            const chatRes = await h.api.deleteProfile({ mode: 'chat', id: 'c1' });
            expect(chatRes.ok).toBe(false);
            expect(h.state.selectedProfile).toBe('c1');
            expect(h.state.auxiliaryProfile).toBe('Chat Main');

            const embedRes = await h.api.deleteProfile({ mode: 'embed', id: 'e1' });
            expect(embedRes.ok).toBe(false);

            const rerankRes = await h.api.deleteProfile({ mode: 'rerank', id: 'r1' });
            expect(rerankRes.ok).toBe(false);

            expect(h.state.profiles.map((p) => p.id)).toEqual(['c1', 'e1', 'r1']);
            expect(h.emittedEvents).toEqual([]);
        });

        test('rejects mismatched mode or missing profile without calling deleters', async () => {
            const h = createHarness({
                profiles: [{ id: 'e1', name: 'Embed One', mode: 'embed', source: 'openai' }],
            });

            const wrongMode = await h.api.deleteProfile({ mode: 'chat', id: 'e1' });
            expect(wrongMode.ok).toBe(false);
            const missing = await h.api.deleteProfile({ mode: 'embed', id: 'missing-id' });
            expect(missing.ok).toBe(false);

            expect(h.mocks.deleteConnectionProfile).not.toHaveBeenCalled();
            expect(h.mocks.deleteEmbeddingProfile).not.toHaveBeenCalled();
        });
    });

    describe('listModelsForDraft', () => {
        test('ChatGPT plan drafts, saved profiles, and edits isolate credentials and probe models via responses_auth', async () => {
            const h = createHarness();
            const spec = {
                mode: 'chat',
                source: 'openai_responses',
                name: 'Plan',
                responsesAuth: 'chatgpt',
                model: 'gpt-plan',
                apiKey: 'ignored-draft',
                apiUrl: 'https://ignored.invalid',
                advanced: { networkProxy: 'https://ignored.invalid' },
            };
            const created = await h.api.createQuickProfile(spec);
            expect(created.ok).toBe(true);
            const profile = created.profile;
            expect(serializePublicProfile(profile)).toMatchObject({
                responsesAuth: 'chatgpt',
                model: 'gpt-plan',
                hasSecret: false,
                apiUrl: '',
                networkProxy: '',
            });
            expect(JSON.stringify(profile)).not.toContain('ignored');
            expect(h.mocks.writeSecret).not.toHaveBeenCalled();

            h.mocks.fetchMock.mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => ({ data: [{ id: 'gpt-plan' }] }),
            });
            const draft = { mode: spec.mode, source: spec.source, profileId: profile.id };
            for (const request of [spec, draft]) {
                const catalog = await h.api.listModelsForDraft(request);
                expect(catalog.models).toEqual([{ id: 'gpt-plan' }]);
                expect(JSON.parse(h.mocks.fetchMock.mock.calls.at(-1)[1].body)).toEqual({
                    chat_completion_source: 'openai_responses',
                    responses_auth: 'chatgpt',
                });
            }

            const edit = { mode: spec.mode, id: profile.id, name: 'Edited' };
            expect((await h.api.updateQuickProfile(edit)).ok).toBe(true);
            expect(profile['responses-auth']).toBe('chatgpt');
            await h.api.updateQuickProfile({ ...edit, responsesAuth: 'api_key', apiKey: 'manual' });
            expect(profile['responses-auth']).toBe('api_key');
            expect(profile).toHaveProperty('secret-id');
            expect((await h.api.updateQuickProfile({ ...edit, responsesAuth: 'chatgpt' })).ok).toBe(true);
            expect(profile).not.toHaveProperty('secret-id');
            expect((await h.api.updateQuickProfile({ ...edit, source: 'claude' })).ok).toBe(true);
            expect(profile).not.toHaveProperty('responses-auth');
        });

        test('chat posts to /api/backends/chat-completions/status with draft_probe and draft_api_key and normalizes models', async () => {
            const h = createHarness();
            h.mocks.fetchMock.mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => ({
                    data: [
                        { id: 'gpt-5', name: 'GPT-5' },
                        { id: 'gpt-5-mini' },
                        { id: 'gpt-5', name: 'Duplicate' },
                    ],
                }),
            });

            const controller = new AbortController();
            const res = await h.api.listModelsForDraft({
                mode: 'chat',
                source: 'openai',
                apiUrl: 'https://proxy.example/v1',
                apiKey: 'sk-draft-1',
            }, { signal: controller.signal });

            expect(res).toEqual({
                ok: true,
                models: [
                    { id: 'gpt-5', name: 'GPT-5' },
                    { id: 'gpt-5-mini' },
                ],
            });
            expect(h.mocks.fetchMock).toHaveBeenCalledWith(
                '/api/backends/chat-completions/status',
                expect.objectContaining({
                    method: 'POST',
                    signal: controller.signal,
                    body: JSON.stringify({
                        chat_completion_source: 'openai',
                        draft_probe: true,
                        draft_api_key: 'sk-draft-1',
                        base_url: 'https://proxy.example/v1',
                    }),
                }),
            );
        });

        test('chat sends custom_url for custom and responses_url for openai_responses', async () => {
            const h = createHarness();
            h.mocks.fetchMock.mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => ({ data: [{ id: 'm1' }] }),
            });

            await h.api.listModelsForDraft({
                mode: 'chat',
                source: 'custom',
                apiUrl: 'http://127.0.0.1:4000/v1',
            });
            expect(JSON.parse(h.mocks.fetchMock.mock.calls[0][1].body)).toEqual({
                chat_completion_source: 'custom',
                draft_probe: true,
                draft_no_auth: true,
                custom_url: 'http://127.0.0.1:4000/v1',
            });

            await h.api.listModelsForDraft({
                mode: 'chat',
                source: 'openai_responses',
                apiUrl: 'https://resp.example/v1',
                apiKey: 'sk-r',
            });
            expect(JSON.parse(h.mocks.fetchMock.mock.calls[1][1].body)).toEqual({
                chat_completion_source: 'openai_responses',
                draft_probe: true,
                draft_api_key: 'sk-r',
                responses_url: 'https://resp.example/v1',
            });
        });

        test('chat maps structured { error: true, code, status, message } without substring heuristics', async () => {
            const h = createHarness();
            h.mocks.fetchMock.mockResolvedValue({
                ok: false,
                status: 502,
                statusText: 'Bad Gateway',
                json: async () => ({
                    error: true,
                    code: 'auth_failed',
                    status: 401,
                    message: 'Totally opaque provider text without normal keywords.',
                }),
            });

            const res = await h.api.listModelsForDraft({
                mode: 'chat',
                source: 'claude',
                apiKey: 'sk-bad',
            });

            expect(res).toEqual({
                ok: false,
                code: 'auth_failed',
                status: 401,
                message: 'Totally opaque provider text without normal keywords.',
            });
        });

        test('embed and rerank delegate to listEmbeddingModels with transient draft_probe and draft_api_key snapshot', async () => {
            const h = createHarness();
            h.mocks.listEmbeddingModels.mockResolvedValue([{ id: 'text-embedding-3-large' }]);

            const controller = new AbortController();
            const res = await h.api.listModelsForDraft({
                mode: 'embed',
                source: 'openai',
                apiUrl: 'https://embed.example/v1',
                apiKey: 'sk-embed-draft',
            }, { signal: controller.signal });

            expect(res).toEqual({
                ok: true,
                models: [{ id: 'text-embedding-3-large' }],
            });
            expect(h.mocks.listEmbeddingModels).toHaveBeenCalledWith({
                profile: {
                    mode: 'embed',
                    source: 'openai',
                    'api-url': 'https://embed.example/v1',
                    draft_probe: true,
                    draft_api_key: 'sk-embed-draft',
                },
                mode: 'embed',
                signal: controller.signal,
            });
            expect(h.state.profiles).toEqual([]);

            const err = Object.assign(new Error('Vector API 502: auth failed'), {
                status: 502,
                upstreamStatus: 401,
                code: 'auth_failed',
                detail: 'Authentication failed at upstream model endpoint.',
            });
            h.mocks.listEmbeddingModels.mockRejectedValueOnce(err);

            const errRes = await h.api.listModelsForDraft({
                mode: 'rerank',
                source: 'cohere',
                apiUrl: 'https://unsaved.example/v1',
            });
            expect(errRes).toEqual({
                ok: false,
                code: 'auth_failed',
                status: 401,
                message: 'Authentication failed at upstream model endpoint.',
            });
        });

        test('embed webllm uses local catalog and reports webllm_unavailable when missing', async () => {
            const h = createHarness();
            const okRes = await h.api.listModelsForDraft({ mode: 'embed', source: 'webllm' });
            expect(okRes).toEqual({
                ok: true,
                models: [{ id: 'Snowflake-Arctic-Embed', name: 'Snowflake Arctic Embed' }],
            });

            h.mocks.getWebLlmModels.mockImplementationOnce(() => {
                throw new Error('WebLLM is not available.');
            });
            const errRes = await h.api.listModelsForDraft({ mode: 'embed', source: 'webllm' });
            expect(errRes).toEqual({
                ok: false,
                code: 'webllm_unavailable',
                message: 'WebLLM is not available.',
            });
        });

        test('returns unsupported_source for providers without model listing and aborted on AbortSignal abort', async () => {
            const h = createHarness();
            const noList = await h.api.listModelsForDraft({ mode: 'chat', source: 'perplexity' });
            expect(noList.ok).toBe(false);
            expect(noList.code).toBe('unsupported_source');
            expect(h.mocks.fetchMock).not.toHaveBeenCalled();

            const controller = new AbortController();
            h.mocks.fetchMock.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
                init.signal.addEventListener('abort', () => {
                    reject(new DOMException('Aborted', 'AbortError'));
                }, { once: true });
            }));

            const pending = h.api.listModelsForDraft({ mode: 'chat', source: 'openai', apiKey: 'sk-1' }, { signal: controller.signal });
            controller.abort();
            const aborted = await pending;
            expect(aborted.ok).toBe(false);
            expect(aborted.code).toBe('aborted');
        });

        test('legacy HTTP 200 { error: true } payload does not attach status 200', async () => {
            const h = createHarness();
            h.mocks.fetchMock.mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => ({ error: true, data: { data: [] } }),
            });

            const res = await h.api.listModelsForDraft({ mode: 'chat', source: 'openai', apiKey: 'sk-1' });
            expect(res.ok).toBe(false);
            expect(res.code).toBe('probe_failed');
            expect(res.status).toBeUndefined();
        });

        test('distinguishes invalid_url from url_credentials_forbidden in listModelsForDraft', async () => {
            const h = createHarness();

            const missingScheme = await h.api.listModelsForDraft({
                mode: 'chat',
                source: 'custom',
                apiUrl: '127.0.0.1:4000/v1',
            });
            expect(missingScheme.ok).toBe(false);
            expect(missingScheme.code).toBe('invalid_url');

            const wrongProtocol = await h.api.listModelsForDraft({
                mode: 'chat',
                source: 'custom',
                apiUrl: 'ftp://example.com',
            });
            expect(wrongProtocol.ok).toBe(false);
            expect(wrongProtocol.code).toBe('invalid_url');

            const embeddedCreds = await h.api.listModelsForDraft({
                mode: 'chat',
                source: 'custom',
                apiUrl: 'https://user:pass@example.com/v1',
            });
            expect(embeddedCreds.ok).toBe(false);
            expect(embeddedCreds.code).toBe('url_credentials_forbidden');
            expect(embeddedCreds.message).not.toBe(missingScheme.message);

            const usernameOnly = await h.api.listModelsForDraft({
                mode: 'embed',
                source: 'ollama',
                apiUrl: 'http://token@127.0.0.1:11434',
            });
            expect(usernameOnly.ok).toBe(false);
            expect(usernameOnly.code).toBe('url_credentials_forbidden');

            const quickBadUrl = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'Missing Scheme',
                source: 'custom',
                apiUrl: '127.0.0.1:4000/v1',
            });
            const quickCredUrl = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'With Creds',
                source: 'custom',
                apiUrl: 'https://user:pass@example.com/v1',
            });
            expect(quickBadUrl.ok).toBe(false);
            expect(quickCredUrl.ok).toBe(false);
            expect(quickBadUrl.error).not.toBe(quickCredUrl.error);

            expect(h.mocks.fetchMock).not.toHaveBeenCalled();
            expect(h.mocks.listEmbeddingModels).not.toHaveBeenCalled();
        });

        test('Final Fix #1: sends draft_no_auth: true for blank-key local/no-secret probes while preserving active-key reuse on official cloud endpoints', async () => {
            const h = createHarness();
            h.mocks.fetchMock.mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => ({ data: [{ id: 'm1' }] }),
            });
            h.mocks.listEmbeddingModels.mockResolvedValue([{ id: 'e1' }]);

            for (const url of ['http://127.0.0.1:4000/v1', 'http://localhost:8080/v1', 'http://[::1]:8080/v1']) {
                await h.api.listModelsForDraft({ mode: 'chat', source: 'openai', apiUrl: url });
                const sent = JSON.parse(h.mocks.fetchMock.mock.calls.at(-1)[1].body);
                expect(sent).toEqual({
                    chat_completion_source: 'openai',
                    draft_probe: true,
                    draft_no_auth: true,
                    base_url: url,
                });
                expect(sent.draft_api_key).toBeUndefined();
                expect(sent.secret_id).toBeUndefined();
            }

            // Cloud official endpoints with no apiUrl and no apiKey MUST omit draft_no_auth to reuse active saved key
            for (const src of ['openai', 'claude', 'openai_responses']) {
                await h.api.listModelsForDraft({ mode: 'chat', source: src });
                const sent = JSON.parse(h.mocks.fetchMock.mock.calls.at(-1)[1].body);
                expect(sent).toEqual({
                    chat_completion_source: src,
                    draft_probe: true,
                });
                expect(sent.draft_no_auth).toBeUndefined();
            }

            // Non-loopback custom URL on cloud provider with blank key on a new draft MUST also send draft_no_auth: true
            await h.api.listModelsForDraft({ mode: 'chat', source: 'openai', apiUrl: 'https://unsaved.example/v1' });
            expect(JSON.parse(h.mocks.fetchMock.mock.calls.at(-1)[1].body)).toEqual({
                chat_completion_source: 'openai',
                draft_probe: true,
                draft_no_auth: true,
                base_url: 'https://unsaved.example/v1',
            });

            await h.api.listModelsForDraft({ mode: 'embed', source: 'openai', apiUrl: 'https://unsaved-embed.example/v1' });
            expect(h.mocks.listEmbeddingModels.mock.calls.at(-1)[0].profile).toEqual({
                mode: 'embed',
                source: 'openai',
                'api-url': 'https://unsaved-embed.example/v1',
                draft_probe: true,
                draft_no_auth: true,
            });

            // Embed/rerank local or no-secret providers send draft_no_auth: true
            await h.api.listModelsForDraft({ mode: 'embed', source: 'ollama', apiUrl: 'http://192.168.1.20:11434' });
            expect(h.mocks.listEmbeddingModels.mock.calls.at(-1)[0].profile).toEqual({
                mode: 'embed',
                source: 'ollama',
                'api-url': 'http://192.168.1.20:11434',
                draft_probe: true,
                draft_no_auth: true,
            });

            await h.api.listModelsForDraft({ mode: 'embed', source: 'vllm', apiUrl: 'http://localhost:8000' });
            expect(h.mocks.listEmbeddingModels.mock.calls.at(-1)[0].profile).toEqual({
                mode: 'embed',
                source: 'vllm',
                'api-url': 'http://localhost:8000',
                draft_probe: true,
                draft_no_auth: true,
            });

            await h.api.listModelsForDraft({ mode: 'rerank', source: 'custom', apiUrl: 'http://127.0.0.1:8080/rerank' });
            expect(h.mocks.listEmbeddingModels.mock.calls.at(-1)[0].profile).toEqual({
                mode: 'rerank',
                source: 'custom',
                'api-url': 'http://127.0.0.1:8080/rerank',
                draft_probe: true,
                draft_no_auth: true,
            });

            // Embed official endpoint omits draft_no_auth
            await h.api.listModelsForDraft({ mode: 'embed', source: 'openai' });
            expect(h.mocks.listEmbeddingModels.mock.calls.at(-1)[0].profile).toEqual({
                mode: 'embed',
                source: 'openai',
                draft_probe: true,
            });
        });

        test('Final Fix #4: maps HTTP 499 and post-header response.json() abort to aborted', async () => {
            const h = createHarness();
            h.mocks.fetchMock.mockResolvedValueOnce({
                ok: false,
                status: 499,
                statusText: 'Client Closed Request',
                json: async () => {
                    throw new SyntaxError('Unexpected end of JSON input');
                },
            });

            const res499 = await h.api.listModelsForDraft({ mode: 'chat', source: 'openai', apiKey: 'sk-1' });
            expect(res499).toEqual({
                ok: false,
                code: 'aborted',
                message: 'The operation was aborted.',
            });

            const controller = new AbortController();
            h.mocks.fetchMock.mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => {
                    controller.abort();
                    throw new DOMException('Aborted reading body', 'AbortError');
                },
            });
            const postHeaderAbort = await h.api.listModelsForDraft(
                { mode: 'chat', source: 'openai', apiKey: 'sk-1' },
                { signal: controller.signal },
            );
            expect(postHeaderAbort).toEqual({
                ok: false,
                code: 'aborted',
                message: 'The operation was aborted.',
            });

            const controller2 = new AbortController();
            h.mocks.fetchMock.mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => {
                    controller2.abort();
                    throw new SyntaxError('Unexpected end of JSON input');
                },
            });
            const streamAbortedNonAbortErr = await h.api.listModelsForDraft(
                { mode: 'chat', source: 'openai', apiKey: 'sk-1' },
                { signal: controller2.signal },
            );
            expect(streamAbortedNonAbortErr).toEqual({
                ok: false,
                code: 'aborted',
                message: 'The operation was aborted.',
            });
        });

        test('preserves saved secret-id for cloud embed and rerank profiles with custom api-url without sending draft_no_auth', async () => {
            const h = createHarness({
                profiles: [
                    {
                        id: 'emb-cloud-custom',
                        name: 'Cloud Custom Embed',
                        mode: 'embed',
                        source: 'openai',
                        'api-url': 'https://gateway.example/v1',
                        'secret-id': 'sec-emb-1',
                    },
                    {
                        id: 'emb-loopback-secret',
                        name: 'Loopback Gateway Embed',
                        mode: 'embed',
                        source: 'openai',
                        'api-url': 'http://127.0.0.1:4000/v1',
                        'secret-id': 'sec-emb-loop',
                    },
                    {
                        id: 'emb-proxy-pw',
                        name: 'Proxy PW Embed',
                        mode: 'embed',
                        source: 'openai',
                        'api-url': 'https://proxy.example/v1',
                        'proxy-password': 'pw-saved',
                        'secret-id': 'sec-ignored',
                    },
                    {
                        id: 'rr-cohere-custom',
                        name: 'Cohere Custom Rerank',
                        mode: 'rerank',
                        source: 'cohere',
                        'api-url': 'https://cohere-gw.example/v1',
                        'secret-id': 'sec-rr-1',
                    },
                ],
            });
            h.mocks.listEmbeddingModels.mockResolvedValue([{ id: 'text-embedding-3-small' }]);

            await h.api.listModelsForDraft({
                profileId: 'emb-cloud-custom',
                mode: 'embed',
                source: 'openai',
                apiUrl: 'https://gateway.example/v1',
            });
            expect(h.mocks.listEmbeddingModels.mock.calls.at(-1)[0].profile).toEqual({
                mode: 'embed',
                source: 'openai',
                'api-url': 'https://gateway.example/v1',
                draft_probe: true,
                'secret-id': 'sec-emb-1',
            });

            await h.api.listModelsForDraft({
                profileId: 'emb-loopback-secret',
                mode: 'embed',
                source: 'openai',
                apiUrl: 'http://127.0.0.1:4000/v1',
            });
            expect(h.mocks.listEmbeddingModels.mock.calls.at(-1)[0].profile).toEqual({
                mode: 'embed',
                source: 'openai',
                'api-url': 'http://127.0.0.1:4000/v1',
                draft_probe: true,
                'secret-id': 'sec-emb-loop',
            });

            await h.api.listModelsForDraft({
                profileId: 'emb-proxy-pw',
                mode: 'embed',
                source: 'openai',
                apiUrl: 'https://proxy.example/v1',
            });
            expect(h.mocks.listEmbeddingModels.mock.calls.at(-1)[0].profile).toEqual({
                mode: 'embed',
                source: 'openai',
                'api-url': 'https://proxy.example/v1',
                draft_probe: true,
                'proxy-password': 'pw-saved',
            });

            await h.api.listModelsForDraft({
                profileId: 'rr-cohere-custom',
                mode: 'rerank',
                source: 'cohere',
                apiUrl: 'https://cohere-gw.example/v1',
            });
            expect(h.mocks.listEmbeddingModels.mock.calls.at(-1)[0].profile).toEqual({
                mode: 'rerank',
                source: 'cohere',
                'api-url': 'https://cohere-gw.example/v1',
                draft_probe: true,
                'secret-id': 'sec-rr-1',
            });

            // Editing an existing profile with a changed URL and blank key reuses that profile's bound secret-id / proxy-password
            await h.api.listModelsForDraft({
                profileId: 'emb-cloud-custom',
                mode: 'embed',
                source: 'openai',
                apiUrl: 'https://migrated-gateway.example/v1',
            });
            expect(h.mocks.listEmbeddingModels.mock.calls.at(-1)[0].profile).toEqual({
                mode: 'embed',
                source: 'openai',
                'api-url': 'https://migrated-gateway.example/v1',
                draft_probe: true,
                'secret-id': 'sec-emb-1',
            });

            await h.api.listModelsForDraft({
                profileId: 'emb-proxy-pw',
                mode: 'embed',
                source: 'openai',
                apiUrl: 'https://migrated-proxy.example/v1',
            });
            expect(h.mocks.listEmbeddingModels.mock.calls.at(-1)[0].profile).toEqual({
                mode: 'embed',
                source: 'openai',
                'api-url': 'https://migrated-proxy.example/v1',
                draft_probe: true,
                'proxy-password': 'pw-saved',
            });
        });

        test('forwards draft networkProxy or saved profile network-proxy as network_proxy on chat probes and validates proxy URL', async () => {
            const h = createHarness({
                profiles: [
                    {
                        id: 'chat-proxied',
                        name: 'Proxied Chat',
                        mode: 'cc',
                        api: 'openai',
                        'secret-id': 'sec-oai-1',
                        'network-proxy': 'http://127.0.0.1:7890',
                    },
                ],
            });
            h.mocks.fetchMock.mockResolvedValue({
                ok: true,
                status: 200,
                json: async () => ({ data: [{ id: 'gpt-5' }] }),
            });

            // 1. New draft with explicit networkProxy
            await h.api.listModelsForDraft({
                mode: 'chat',
                source: 'openai',
                apiKey: 'sk-draft',
                networkProxy: 'socks5://127.0.0.1:1080',
            });
            expect(JSON.parse(h.mocks.fetchMock.mock.calls.at(-1)[1].body)).toMatchObject({
                chat_completion_source: 'openai',
                draft_probe: true,
                draft_api_key: 'sk-draft',
                network_proxy: 'socks5://127.0.0.1:1080',
            });

            // 2. Existing profile without explicit networkProxy inherits profile['network-proxy']
            await h.api.listModelsForDraft({
                mode: 'chat',
                source: 'openai',
                profileId: 'chat-proxied',
            });
            expect(JSON.parse(h.mocks.fetchMock.mock.calls.at(-1)[1].body)).toMatchObject({
                chat_completion_source: 'openai',
                draft_probe: true,
                secret_id: 'sec-oai-1',
                network_proxy: 'http://127.0.0.1:7890',
            });

            // 3. Explicit empty networkProxy overrides saved profile proxy
            await h.api.listModelsForDraft({
                mode: 'chat',
                source: 'openai',
                profileId: 'chat-proxied',
                networkProxy: '',
            });
            expect(JSON.parse(h.mocks.fetchMock.mock.calls.at(-1)[1].body).network_proxy).toBeUndefined();

            // 4. Invalid proxy scheme fails locally before fetch
            const prevCount = h.mocks.fetchMock.mock.calls.length;
            const bad = await h.api.listModelsForDraft({
                mode: 'chat',
                source: 'openai',
                apiKey: 'sk-draft',
                networkProxy: 'ftp://127.0.0.1:7890',
            });
            expect(bad.ok).toBe(false);
            expect(bad.code).toBe('invalid_request');
            expect(h.mocks.fetchMock.mock.calls.length).toBe(prevCount);
        });
    });

    describe('selectMainProfile clearing and writeSecret failure guard', () => {
        test('selectMainProfile("") clears selection and rolls back if saveSettings throws', async () => {
            const h = createHarness({
                profiles: [{ id: 'p1', name: 'One', mode: 'cc', api: 'openai' }],
                selectedProfile: 'p1',
            });
            h.setSaveError(new Error('storage offline'));

            const failRes = await h.api.selectMainProfile('');
            expect(failRes.ok).toBe(false);
            expect(h.state.selectedProfile).toBe('p1');

            h.setSaveResult({ ok: true });
            const okRes = await h.api.selectMainProfile('');
            expect(okRes).toEqual({ ok: true });
            expect(h.state.selectedProfile).toBeNull();
        });

        test('createQuickProfile aborts cleanly without mutating profiles when writeSecret returns null', async () => {
            const h = createHarness();
            h.mocks.writeSecret.mockResolvedValueOnce(null);

            const res = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'No Secret',
                source: 'openai',
                apiKey: 'sk-fail',
            });

            expect(res.ok).toBe(false);
            expect(h.state.profiles).toEqual([]);
            expect(h.mocks.saveSettings).not.toHaveBeenCalled();
        });

        test('createQuickProfile and updateQuickProfile stamp strict-secret-id: true on keyless custom-URL embed/rerank profiles and clear it when a key is added', async () => {
            const h = createHarness();
            const created = await h.api.createQuickProfile({
                mode: 'embed',
                name: 'Keyless Local Embed',
                source: 'openai',
                apiUrl: 'http://127.0.0.1:8080/v1',
                apiKey: '',
                model: 'bge-m3',
            });
            expect(created.ok).toBe(true);
            expect(created.profile['strict-secret-id']).toBe(true);
            expect(created.profile['proxy-password']).toBeUndefined();
            expect(created.profile['secret-id']).toBeUndefined();

            const updatedModel = await h.api.updateQuickProfile({
                id: created.profile.id,
                mode: 'embed',
                name: 'Keyless Local Embed',
                source: 'openai',
                apiUrl: 'http://127.0.0.1:8080/v1',
                apiKey: '',
                model: 'bge-large',
            });
            expect(updatedModel.ok).toBe(true);
            expect(updatedModel.profile['strict-secret-id']).toBe(true);

            const updatedWithKey = await h.api.updateQuickProfile({
                id: created.profile.id,
                mode: 'embed',
                name: 'Keyed Local Embed',
                source: 'openai',
                apiUrl: 'http://127.0.0.1:8080/v1',
                apiKey: 'sk-local-added',
                model: 'bge-large',
            });
            expect(updatedWithKey.ok).toBe(true);
            expect(updatedWithKey.profile['proxy-password']).toBe('sk-local-added');
            expect(updatedWithKey.profile['strict-secret-id']).toBeUndefined();

            // Chat mode keyless custom-URL profile also stamps strict-secret-id: true and clears it once a secret is added
            const createdChat = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'Keyless Local Chat',
                source: 'openai',
                apiUrl: 'http://127.0.0.1:8080/v1',
                apiKey: '',
                model: 'local-qwen',
            });
            expect(createdChat.ok).toBe(true);
            expect(createdChat.profile['strict-secret-id']).toBe(true);
            expect(createdChat.profile['secret-id']).toBeUndefined();

            const keyedChat = await h.api.updateQuickProfile({
                id: createdChat.profile.id,
                mode: 'chat',
                name: 'Keyed Local Chat',
                source: 'openai',
                apiUrl: 'http://127.0.0.1:8080/v1',
                apiKey: 'sk-chat-added',
                model: 'local-qwen',
            });
            expect(keyedChat.ok).toBe(true);
            expect(keyedChat.profile['secret-id']).toBe('sec-api_key_openai-1');
            expect(keyedChat.profile['strict-secret-id']).toBeUndefined();
        });

        test('listSavedSecrets returns masked summaries and create/update/probe reuse an explicit saved secretId without duplicating secrets', async () => {
            const secretState = {
                api_key_openai: [
                    { id: 'oai-saved-1', label: 'Team Key', value: 'sk-live-secret-111', active: true },
                    { id: 'oai-saved-2', label: 'Backup Key', value: 'sk-live-secret-222', active: false },
                ],
                api_key_custom: [
                    { id: 'cust-saved-1', label: 'Relay Key', value: 'sk-relay-secret-333', active: true },
                ],
            };
            const h = createHarness({
                deps: {
                    getSecretState: () => secretState,
                },
            });

            // Masked summary list never exposes raw secret values
            const listed = h.api.listSavedSecrets('api_key_openai');
            expect(listed).toEqual([
                { id: 'oai-saved-1', label: 'Team Key (*******111)', active: true },
                { id: 'oai-saved-2', label: 'Backup Key (*******222)', active: false },
            ]);
            expect(JSON.stringify(listed)).not.toContain('sk-live-secret');

            // Rejects foreign or nonexistent secretId
            const badCreate = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'Wrong Bucket',
                source: 'openai',
                secretId: 'cust-saved-1',
                model: 'gpt-5',
            });
            expect(badCreate.ok).toBe(false);
            expect(h.mocks.writeSecret).not.toHaveBeenCalled();

            // Reuses existing saved secret without writing a new duplicate secret
            const createdCustom = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'Reused Relay',
                source: 'custom',
                apiUrl: 'https://relay.example.com/v1',
                secretId: 'cust-saved-1',
                model: 'claude-4',
            });
            expect(createdCustom.ok).toBe(true);
            expect(h.mocks.writeSecret).not.toHaveBeenCalled();
            expect(createdCustom.profile['secret-id']).toBe('cust-saved-1');
            expect(createdCustom.profile['custom-connection'].credential).toEqual({
                mode: 'reference',
                key: 'api_key_custom',
                id: 'cust-saved-1',
                endpoint: 'https://relay.example.com/v1',
            });

            // Draft model probe forwards explicit secretId without draft_no_auth
            h.mocks.fetchMock.mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ data: [{ id: 'gpt-5' }] }),
            });
            const probed = await h.api.listModelsForDraft({
                mode: 'chat',
                source: 'openai',
                secretId: 'oai-saved-2',
            });
            expect(probed.ok).toBe(true);
            expect(JSON.parse(h.mocks.fetchMock.mock.calls.at(-1)[1].body)).toEqual({
                chat_completion_source: 'openai',
                draft_probe: true,
                secret_id: 'oai-saved-2',
            });

            // Updating an existing profile can switch to another saved secretId without calling writeSecret
            const createdOai = await h.api.createQuickProfile({
                mode: 'chat',
                name: 'OpenAI Reusable',
                source: 'openai',
                secretId: 'oai-saved-1',
                model: 'gpt-5',
            });
            expect(createdOai.ok).toBe(true);
            const switched = await h.api.updateQuickProfile({
                id: createdOai.profile.id,
                mode: 'chat',
                name: 'OpenAI Reusable',
                source: 'openai',
                secretId: 'oai-saved-2',
                model: 'gpt-5',
            });
            expect(switched.ok).toBe(true);
            expect(switched.profile['secret-id']).toBe('oai-saved-2');
            expect(h.mocks.writeSecret).not.toHaveBeenCalled();
        });
    });
});
