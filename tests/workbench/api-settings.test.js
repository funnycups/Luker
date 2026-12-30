// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, afterEach, jest } from '@jest/globals';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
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

describe('workbench API settings helpers & profile lifecycle', () => {
    afterEach(() => {
        delete globalThis.Luker;
        delete globalThis.fetch;
        jest.restoreAllMocks();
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
