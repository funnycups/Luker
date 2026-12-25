/** @jest-environment jsdom */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { TextDecoder as NodeTextDecoder, TextEncoder as NodeTextEncoder } from 'node:util';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { Request as NodeFetchRequest, Response as NodeFetchResponse } from 'node-fetch';

import {
    buildObjectPatchOperationsWithWorker,
    cleanupObjectPatchWorker,
} from '../../public/scripts/lib/object-patch-worker.js';
import { deletePresetsBatch } from '../../public/scripts/presets/batch-delete-client.js';
import {
    SETTINGS_GET_ENDPOINT,
    TEMPLATE_API_IDS,
    createSettingsBootstrapController,
    isSettingsGetRequest,
    normalizeSettingsSaveOptions,
} from '../../public/scripts/settings/bootstrap-hydration.js';
import {
    appRuntimeState,
    resetAllRuntimeStores,
    setMainApi,
    setMaxContext,
    setSelectedButton,
} from '../../public/scripts/state/index.js';

if (typeof globalThis.TextEncoder === 'undefined') {
    globalThis.TextEncoder = NodeTextEncoder;
}
if (typeof globalThis.TextDecoder === 'undefined') {
    globalThis.TextDecoder = NodeTextDecoder;
}
if (typeof globalThis.Request === 'undefined') {
    globalThis.Request = NodeFetchRequest;
}
if (typeof globalThis.Response === 'undefined') {
    globalThis.Response = NodeFetchResponse;
}

describe('deletePresetsBatch', () => {
    test('flushes pending settings strictly before issuing POST /api/presets/delete-batch with idempotency header', async () => {
        const callOrder = [];
        const flushPendingSettingsSave = jest.fn(async () => {
            callOrder.push('flush');
        });
        const reconcileServerSettingsDelta = jest.fn(() => {
            callOrder.push('reconcile');
        });
        const invalidatePresetResourceReads = jest.fn(() => {
            callOrder.push('invalidateReads');
        });
        const invalidatePresetListResourceReads = jest.fn(() => {
            callOrder.push('invalidateList');
        });
        const invalidatePresetStateCache = jest.fn(async () => {
            callOrder.push('invalidateState');
        });
        const serverPayload = {
            ok: true,
            apiId: 'openai',
            undoToken: 'trash-1',
            expiresAt: 1700000000000,
            deleted: ['Alpha'],
            failed: [],
            settingsDelta: {
                operations: [
                    { op: 'replace', path: '/oai_settings/preset_settings_openai', value: 'Beta' },
                ],
            },
        };
        const fetchImpl = jest.fn(async () => {
            callOrder.push('fetch');
            return {
                ok: true,
                status: 200,
                json: async () => serverPayload,
            };
        });

        const outcome = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            undoable: true,
            getHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok' }),
            flushPendingSettingsSave,
            reconcileServerSettingsDelta,
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
            fetchImpl,
            idempotencyKey: 'batch-del-key-1',
        });

        expect(callOrder).toEqual(['flush', 'fetch', 'reconcile', 'invalidateReads', 'invalidateList', 'invalidateState']);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const [url, init] = fetchImpl.mock.calls[0];
        expect(url).toBe('/api/presets/delete-batch');
        expect(init.method).toBe('POST');
        expect(init.headers).toEqual({
            'Content-Type': 'application/json',
            'X-CSRF-Token': 'tok',
            'X-Idempotency-Key': 'batch-del-key-1',
        });
        expect(JSON.parse(init.body)).toEqual({
            apiId: 'openai',
            names: ['Alpha'],
            undoable: true,
        });
        expect(reconcileServerSettingsDelta).toHaveBeenCalledWith(serverPayload.settingsDelta.operations);
        expect(invalidatePresetResourceReads).toHaveBeenCalledWith('openai', ['Alpha']);
        expect(invalidatePresetListResourceReads).toHaveBeenCalledWith('openai');
        expect(invalidatePresetStateCache).toHaveBeenCalledWith({ target: { apiId: 'openai', name: 'Alpha' } });
        expect(outcome).toEqual({
            ok: true,
            status: 200,
            isReadOnly: false,
            deleted: ['Alpha'],
            failed: [],
            undoToken: 'trash-1',
            expiresAt: 1700000000000,
            result: serverPayload,
        });
    });

    test('defaults undoable to true and generates X-Idempotency-Key when idempotencyKey is omitted', async () => {
        const reconcileServerSettingsDelta = jest.fn();
        const invalidatePresetResourceReads = jest.fn();
        const invalidatePresetListResourceReads = jest.fn();
        const invalidatePresetStateCache = jest.fn();
        const fetchImpl = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                ok: true,
                apiId: 'openai',
            }),
        }));

        const outcome = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Beta'],
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
            fetchImpl,
        });

        const [, init] = fetchImpl.mock.calls[0];
        expect(typeof init.headers['X-Idempotency-Key']).toBe('string');
        expect(init.headers['X-Idempotency-Key'].length).toBeGreaterThan(0);
        expect(JSON.parse(init.body)).toEqual({
            apiId: 'openai',
            names: ['Beta'],
            undoable: true,
        });
        expect(reconcileServerSettingsDelta).toHaveBeenCalledWith([]);
        expect(invalidatePresetResourceReads).toHaveBeenCalledWith('openai', ['Beta']);
        expect(invalidatePresetListResourceReads).toHaveBeenCalledWith('openai');
        expect(invalidatePresetStateCache).not.toHaveBeenCalled();
        expect(outcome).toEqual({
            ok: true,
            status: 200,
            isReadOnly: false,
            deleted: [],
            failed: [],
            undoToken: null,
            expiresAt: null,
            result: { ok: true, apiId: 'openai' },
        });
    });

    test('marks 503 and storage_read_only responses as isReadOnly without reconciling or invalidating', async () => {
        const reconcileServerSettingsDelta = jest.fn();
        const invalidatePresetResourceReads = jest.fn();
        const invalidatePresetListResourceReads = jest.fn();
        const invalidatePresetStateCache = jest.fn();

        const readOnlyPayload503 = { error: 'storage_read_only', message: 'read only' };
        const res503 = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            undoable: false,
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
            fetchImpl: async () => ({
                ok: false,
                status: 503,
                json: async () => readOnlyPayload503,
            }),
        });

        expect(res503).toEqual({
            ok: false,
            status: 503,
            isReadOnly: true,
            deleted: [],
            failed: [],
            undoToken: null,
            expiresAt: null,
            result: readOnlyPayload503,
        });

        const readOnlyPayloadBody = { error: 'storage_read_only' };
        const resBodyFlag = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            undoable: true,
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
            fetchImpl: async () => ({
                ok: false,
                status: 500,
                json: async () => readOnlyPayloadBody,
            }),
        });

        expect(resBodyFlag).toEqual({
            ok: false,
            status: 500,
            isReadOnly: true,
            deleted: [],
            failed: [],
            undoToken: null,
            expiresAt: null,
            result: readOnlyPayloadBody,
        });

        expect(reconcileServerSettingsDelta).not.toHaveBeenCalled();
        expect(invalidatePresetResourceReads).not.toHaveBeenCalled();
        expect(invalidatePresetListResourceReads).not.toHaveBeenCalled();
        expect(invalidatePresetStateCache).not.toHaveBeenCalled();
    });

    test('handles non-JSON 500 error responses without throwing SyntaxError', async () => {
        const reconcileServerSettingsDelta = jest.fn();
        const invalidatePresetResourceReads = jest.fn();
        const invalidatePresetListResourceReads = jest.fn();
        const invalidatePresetStateCache = jest.fn();

        const outcome = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            undoable: true,
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
            fetchImpl: async () => ({
                ok: false,
                status: 500,
                json: async () => {
                    throw new SyntaxError('Unexpected token < in JSON');
                },
            }),
        });

        expect(outcome).toEqual({
            ok: false,
            status: 500,
            isReadOnly: false,
            deleted: [],
            failed: [],
            undoToken: null,
            expiresAt: null,
            result: null,
        });
        expect(reconcileServerSettingsDelta).not.toHaveBeenCalled();
        expect(invalidatePresetResourceReads).not.toHaveBeenCalled();
        expect(invalidatePresetListResourceReads).not.toHaveBeenCalled();
        expect(invalidatePresetStateCache).not.toHaveBeenCalled();
    });

    test('treats malformed or ok:false 2xx responses as failures without reconciling or invalidating', async () => {
        const reconcileServerSettingsDelta = jest.fn();
        const invalidatePresetResourceReads = jest.fn();
        const invalidatePresetListResourceReads = jest.fn();
        const invalidatePresetStateCache = jest.fn();

        const nonJson200 = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => {
                    throw new SyntaxError('Unexpected end of JSON input');
                },
            }),
        });
        expect(nonJson200).toEqual({
            ok: false,
            status: 200,
            isReadOnly: false,
            deleted: [],
            failed: [],
            undoToken: null,
            expiresAt: null,
            result: null,
        });

        const array200 = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ['Alpha'],
            }),
        });
        expect(array200.ok).toBe(false);
        expect(array200.status).toBe(200);
        expect(array200.isReadOnly).toBe(false);

        const explicitFail200 = await deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({ ok: false, error: 'storage_read_only' }),
            }),
        });
        expect(explicitFail200).toEqual({
            ok: false,
            status: 200,
            isReadOnly: true,
            deleted: [],
            failed: [],
            undoToken: null,
            expiresAt: null,
            result: { ok: false, error: 'storage_read_only' },
        });

        expect(reconcileServerSettingsDelta).not.toHaveBeenCalled();
        expect(invalidatePresetResourceReads).not.toHaveBeenCalled();
        expect(invalidatePresetListResourceReads).not.toHaveBeenCalled();
        expect(invalidatePresetStateCache).not.toHaveBeenCalled();
    });

    test('propagates flushPendingSettingsSave errors without issuing fetch', async () => {
        const fetchImpl = jest.fn();

        await expect(deletePresetsBatch({
            apiId: 'openai',
            names: ['Alpha'],
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {
                throw new Error('flush failed');
            },
            reconcileServerSettingsDelta: jest.fn(),
            invalidatePresetResourceReads: jest.fn(),
            invalidatePresetListResourceReads: jest.fn(),
            invalidatePresetStateCache: jest.fn(),
            fetchImpl,
        })).rejects.toThrow('flush failed');

        expect(fetchImpl).not.toHaveBeenCalled();
    });

    test('prompts and retries invalid_resource failed items with undoable: false when confirmed, and preserves failed when declined', async () => {
        const reconcileServerSettingsDelta = jest.fn();
        const invalidatePresetResourceReads = jest.fn();
        const invalidatePresetListResourceReads = jest.fn();
        const invalidatePresetStateCache = jest.fn();
        const requests = [];
        const fetchImpl = jest.fn(async (_url, init) => {
            const body = JSON.parse(init.body);
            requests.push({ body, idempotencyKey: init.headers['X-Idempotency-Key'] });
            if (body.undoable === true) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        apiId: 'openai',
                        undoToken: 'trash-preset-1',
                        expiresAt: 1700000000000,
                        deleted: ['GoodPreset'],
                        failed: [{ name: 'BrokenPreset', code: 'invalid_resource', error: 'Invalid JSON' }],
                        settingsDelta: { operations: [{ op: 'replace', path: '/a', value: 1 }] },
                    }),
                };
            }
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    ok: true,
                    apiId: 'openai',
                    undoToken: null,
                    expiresAt: null,
                    deleted: ['BrokenPreset'],
                    failed: [],
                    settingsDelta: { operations: [{ op: 'replace', path: '/b', value: 2 }] },
                }),
            };
        });

        const confirmYes = jest.fn(async () => true);
        const confirmedOutcome = await deletePresetsBatch({
            apiId: 'openai',
            names: ['GoodPreset', 'BrokenPreset'],
            undoable: true,
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
            fetchImpl,
            confirmPermanentDelete: confirmYes,
        });

        expect(confirmYes).toHaveBeenCalledWith(['BrokenPreset']);
        expect(requests).toHaveLength(2);
        expect(requests[0].body).toEqual({ apiId: 'openai', names: ['GoodPreset', 'BrokenPreset'], undoable: true });
        expect(requests[1].body).toEqual({ apiId: 'openai', names: ['BrokenPreset'], undoable: false });
        expect(requests[1].idempotencyKey).not.toBe(requests[0].idempotencyKey);
        expect(confirmedOutcome.ok).toBe(true);
        expect(confirmedOutcome.deleted).toEqual(['GoodPreset', 'BrokenPreset']);
        expect(confirmedOutcome.failed).toEqual([]);
        expect(confirmedOutcome.undoToken).toBe('trash-preset-1');
        expect(reconcileServerSettingsDelta).toHaveBeenCalledTimes(2);
        expect(invalidatePresetResourceReads).toHaveBeenNthCalledWith(1, 'openai', ['GoodPreset']);
        expect(invalidatePresetResourceReads).toHaveBeenNthCalledWith(2, 'openai', ['BrokenPreset']);
        expect(invalidatePresetListResourceReads).toHaveBeenCalledTimes(2);
        expect(invalidatePresetStateCache).toHaveBeenNthCalledWith(1, { target: { apiId: 'openai', name: 'GoodPreset' } });
        expect(invalidatePresetStateCache).toHaveBeenNthCalledWith(2, { target: { apiId: 'openai', name: 'BrokenPreset' } });

        const confirmNo = jest.fn(async () => false);
        requests.length = 0;
        invalidatePresetStateCache.mockClear();
        const declinedOutcome = await deletePresetsBatch({
            apiId: 'openai',
            names: ['GoodPreset', 'BrokenPreset'],
            undoable: true,
            getHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: async () => {},
            reconcileServerSettingsDelta,
            invalidatePresetResourceReads,
            invalidatePresetListResourceReads,
            invalidatePresetStateCache,
            fetchImpl,
            confirmPermanentDelete: confirmNo,
        });
        expect(confirmNo).toHaveBeenCalledWith(['BrokenPreset']);
        expect(requests).toHaveLength(1);
        expect(declinedOutcome.deleted).toEqual(['GoodPreset']);
        expect(declinedOutcome.failed).toEqual([{ name: 'BrokenPreset', code: 'invalid_resource', error: 'Invalid JSON' }]);
        expect(invalidatePresetStateCache).toHaveBeenCalledTimes(1);
        expect(invalidatePresetStateCache).toHaveBeenCalledWith({ target: { apiId: 'openai', name: 'GoodPreset' } });
    });
});

function createMinimalJQueryStub() {
    const chain = {
        text: () => chain,
        prop: () => chain,
        val: () => chain,
        attr: () => chain,
        addClass: () => chain,
    };
    return () => chain;
}

function createControllerHarness(overrides = {}) {
    resetAllRuntimeStores();
    setMainApi('openai');
    setSelectedButton(null);
    const events = [];
    const loadedCalls = [];
    const mirrors = {
        tag_map: {},
        tags: [],
        world_info: { globalSelect: [] },
        extension_settings: {},
        power_user: {},
        oai_settings: { preset_settings_openai: 'Default' },
        nai_settings: { preset_settings_novel: 'Default' },
        kai_settings: { preset_settings: 'gui' },
        textgenerationwebui_settings: { preset: 'Default' },
        horde_settings: {},
        background: {},
        proxies: [],
        selected_proxy: '',
    };
    const debounced = Object.assign(jest.fn(), {
        pending: jest.fn(() => false),
        cancel: jest.fn(),
        flush: jest.fn(),
    });
    const host = {
        loadSettingsEnvelope: jest.fn(async (args) => {
            loadedCalls.push(args);
            return {
                enable_accounts: false,
                enable_extensions: false,
                request_compression: {},
                settings: JSON.stringify({
                    username: 'Alice',
                    amount_gen: 120,
                    max_context: 4096,
                    main_api: 'openai',
                    firstRun: false,
                }),
            };
        }),
        loadPresetResources: jest.fn(async ({ apiIds }) => {
            const payload = {};
            if (apiIds.includes('kobold')) payload.koboldai_settings = [];
            if (apiIds.includes('novel')) payload.novelai_settings = [];
            if (apiIds.includes('textgenerationwebui')) payload.textgenerationwebui_presets = [];
            if (apiIds.includes('openai')) payload.openai_settings = [];
            return payload;
        }),
        presetApiIds: Object.freeze(['novel', 'openai', 'textgenerationwebui', 'kobold']),
        hydrateKoboldPresetData: jest.fn(),
        hydrateNovelPresetData: jest.fn(),
        hydrateTextGenPresetData: jest.fn(),
        hydrateOpenAIPresetData: jest.fn(),
        getPresetCollections: () => ({
            novelai_setting_names: {},
            novelai_settings: [],
            openai_setting_names: {},
            openai_settings: [],
            textgenerationwebui_preset_names: [],
            textgenerationwebui_presets: [],
            koboldai_setting_names: {},
            koboldai_settings: [],
        }),
        ensureAllContextPresetsHydrated: jest.fn(async () => {}),
        ensureAllInstructPresetsHydrated: jest.fn(async () => {}),
        ensureAllSystemPromptsHydrated: jest.fn(async () => {}),
        ensureAllReasoningTemplatesHydrated: jest.fn(async () => {}),
        ensureOpenAIPresetHydrated: jest.fn(async () => {}),
        ensureKoboldPresetHydrated: jest.fn(async () => {}),
        ensureNovelPresetHydrated: jest.fn(async () => {}),
        ensureTextGenPresetHydrated: jest.fn(async () => {}),
        getMirrors: () => mirrors,
        getPrefixMirrors: () => [['/world_info_settings/world_info', mirrors.world_info]],
        getExtraRawSettingsFields: () => ({
            accountStorage: {},
            currentVersion: '1.0.0',
            user_avatar: 'user.png',
            world_info_settings: { world_info: mirrors.world_info },
        }),
        getSelectedWorldInfo: () => mirrors.world_info.globalSelect,
        getWorldInfo: () => mirrors.world_info,
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        saveSettingsDebounced: debounced,
        isTempResponseLengthCustomized: () => false,
        restoreTempResponseLength: jest.fn(),
        captureCharacterBoundSettingsSave: () => null,
        shouldUseSettingsPatch: () => true,
        compressRequest: (req) => req,
        eventSource: {
            emit: jest.fn(async (eventName, payload) => {
                events.push({ eventName, payload });
            }),
        },
        event_types: {
            SETTINGS_LOADED_BEFORE: 'SETTINGS_LOADED_BEFORE',
            SETTINGS_LOADED_AFTER: 'SETTINGS_LOADED_AFTER',
            SETTINGS_LOADED: 'SETTINGS_LOADED',
            SETTINGS_UPDATED: 'SETTINGS_UPDATED',
            EXTENSION_SETTINGS_LOADED: 'EXTENSION_SETTINGS_LOADED',
        },
        toastr: { error: jest.fn(), success: jest.fn(), warning: jest.fn() },
        t: (strings, ...values) => strings.reduce((acc, s, i) => acc + s + (values[i] ?? ''), ''),
        setFrontendConsoleDebugLoggingEnabled: jest.fn(),
        accountStorage: { init: jest.fn(), getState: () => ({}) },
        setUserControls: jest.fn(async () => {}),
        syncUpdateCenterControls: jest.fn(),
        setRequestCompressionConfig: jest.fn(),
        refreshSwipeButtons: jest.fn(),
        loadKoboldSettings: jest.fn(),
        loadNovelSettings: jest.fn(),
        loadTextGenSettings: jest.fn(async () => {}),
        loadOpenAISettings: jest.fn(),
        loadHordeSettings: jest.fn(),
        loadPowerUserSettings: jest.fn(async () => {
            setMaxContext(8192);
        }),
        applyPowerUserSettings: jest.fn(),
        loadTagsSettings: jest.fn(),
        loadBackgroundSettings: jest.fn(),
        loadProxyPresets: jest.fn(),
        changeMainAPI: jest.fn(),
        initUserAvatar: jest.fn(),
        setPersonaDescription: jest.fn(),
        setWorldInfoSettings: jest.fn(),
        initMacros: jest.fn(),
        initVariableOpLog: jest.fn(),
        initVarOpsPanelHandler: jest.fn(),
        primeExtensionSettings: jest.fn(),
        isLoaderVisible: () => false,
        hideLoader: jest.fn(async () => {}),
        doOnboarding: jest.fn(async () => true),
        validateDisabledSamplers: jest.fn(async () => {}),
        ...overrides,
    };
    const controller = createSettingsBootstrapController(host);
    return {
        controller,
        host,
        events,
        loadedCalls,
        mirrors,
        debounced,
        state: () => ({
            active_character: appRuntimeState.chatSession.active_character,
            active_group: appRuntimeState.chatSession.active_group,
            username: appRuntimeState.chatSession.name1,
            main_api: appRuntimeState.generationRuntime.main_api,
            amount_gen: appRuntimeState.generationRuntime.amount_gen,
            max_context: appRuntimeState.generationRuntime.max_context,
            swipes: appRuntimeState.chatSession.swipes,
            firstRun: appRuntimeState.uiShell.firstRun,
            firstRunAtBoot: appRuntimeState.uiShell.firstRunAtBoot,
            firstRunAtBootCaptured: appRuntimeState.uiShell.firstRunAtBootCaptured,
            firstRunOnboardingPromise: appRuntimeState.uiShell.firstRunOnboardingPromise,
            settings: appRuntimeState.uiShell.settings,
            settingsReady: appRuntimeState.uiShell.settingsReady,
            selectedButton: appRuntimeState.uiShell.selected_button,
            userControlsReady: appRuntimeState.uiShell.userControlsReady,
        }),
    };
}

describe('settings bootstrap-hydration helpers', () => {
    test('isSettingsGetRequest matches only same-origin POST /api/settings/get', () => {
        expect(SETTINGS_GET_ENDPOINT).toBe('/api/settings/get');
        expect(TEMPLATE_API_IDS).toEqual(['context', 'instruct', 'sysprompt', 'reasoning']);

        const origin = 'http://localhost:8000';
        expect(isSettingsGetRequest('/api/settings/get', { method: 'POST' }, origin)).toBe(true);
        expect(isSettingsGetRequest('http://localhost:8000/api/settings/get?x=1', { method: 'post' }, origin)).toBe(true);
        expect(isSettingsGetRequest(new Request('http://localhost:8000/api/settings/get', { method: 'POST' }), undefined, origin)).toBe(true);

        expect(isSettingsGetRequest('/api/settings/get', { method: 'GET' }, origin)).toBe(false);
        expect(isSettingsGetRequest('/api/settings/get', undefined, origin)).toBe(false);
        expect(isSettingsGetRequest('/api/settings/save', { method: 'POST' }, origin)).toBe(false);
        expect(isSettingsGetRequest('https://other.example/api/settings/get', { method: 'POST' }, origin)).toBe(false);
        expect(isSettingsGetRequest('http://[::1', { method: 'POST' }, origin)).toBe(false);
        expect(isSettingsGetRequest('/api/settings/get', { method: 'POST' }, '')).toBe(false);
    });

    test('normalizeSettingsSaveOptions handles defaults, sync opt-out, and forced async diff', () => {
        const onSaved = () => {};
        expect(normalizeSettingsSaveOptions(null)).toEqual({
            onSaved: undefined,
            asyncDiff: true,
            directSave: false,
        });
        expect(normalizeSettingsSaveOptions({ onSaved, diffMode: 'sync', directSave: true })).toEqual({
            onSaved,
            asyncDiff: false,
            directSave: true,
        });
        expect(normalizeSettingsSaveOptions({ asyncDiff: false })).toEqual({
            onSaved: undefined,
            asyncDiff: false,
            directSave: false,
        });
        expect(normalizeSettingsSaveOptions({ diffMode: 'sync', asyncDiff: false }, { forceAsyncDiff: true })).toEqual({
            onSaved: undefined,
            asyncDiff: true,
            directSave: false,
        });
    });
});

describe('createSettingsBootstrapController', () => {
    const originalDollar = globalThis.$;

    beforeEach(() => {
        resetAllRuntimeStores();
        sessionStorage.clear();
        document.body.innerHTML = '<select id="main_api"><option value="openai">OpenAI</option></select>';
        globalThis.$ = createMinimalJQueryStub();
    });

    afterEach(() => {
        resetAllRuntimeStores();
        sessionStorage.clear();
        document.body.innerHTML = '';
        if (originalDollar === undefined) delete globalThis.$;
        else globalThis.$ = originalDollar;
    });

    test('loads bootstrap envelope, captures baseline snapshot, sets settingsReady, and coalesces ensureFullSettingsLoaded', async () => {
        let resolveBatch;
        const loadPresetResources = jest.fn(() => new Promise((resolve) => {
            resolveBatch = resolve;
        }));
        const harness = createControllerHarness({ loadPresetResources });

        await harness.controller.getSettings({ bootstrap: true });

        expect(harness.loadedCalls).toEqual([{ bootstrap: true, signal: undefined }]);
        expect(harness.state().settingsReady).toBe(true);
        expect(harness.state().username).toBe('Alice');
        expect(harness.state().max_context).toBe(8192);
        expect(harness.controller.getSettingsSnapshot()).toMatchObject({
            username: 'Alice',
            max_context: 4096,
        });
        expect(harness.events.map((e) => e.eventName)).toEqual([
            'SETTINGS_LOADED_BEFORE',
            'SETTINGS_LOADED_AFTER',
            'SETTINGS_LOADED',
        ]);

        const firstLoad = harness.controller.ensureFullSettingsLoaded();
        const secondLoad = harness.controller.ensureFullSettingsLoaded();
        expect(loadPresetResources).toHaveBeenCalledTimes(1);

        resolveBatch({
            koboldai_settings: [],
            novelai_settings: [],
            textgenerationwebui_presets: [],
            openai_settings: [],
        });

        await expect(Promise.all([firstLoad, secondLoad])).resolves.toEqual([true, true]);
        expect(harness.host.ensureAllContextPresetsHydrated).toHaveBeenCalledWith({ concurrency: 64 });
        expect(harness.host.ensureAllInstructPresetsHydrated).toHaveBeenCalledWith({ concurrency: 64 });
        expect(harness.host.ensureAllSystemPromptsHydrated).toHaveBeenCalledWith({ concurrency: 64 });
        expect(harness.host.ensureAllReasoningTemplatesHydrated).toHaveBeenCalledWith({ concurrency: 64 });

        await expect(harness.controller.ensureFullSettingsLoaded()).resolves.toBe(true);
        expect(loadPresetResources).toHaveBeenCalledTimes(1);
    });

    test('retries read_conflict once, intercepts same-origin POST /api/settings/get, and resolves globalThis.fetch dynamically', async () => {
        const originalWindowFetch = window.fetch;
        const originalGlobalFetch = globalThis.fetch;
        try {
            let calls = 0;
            const loadSettingsEnvelope = jest.fn(async () => {
                calls += 1;
                if (calls === 1) {
                    throw Object.assign(new Error('conflict'), { code: 'read_conflict', status: 409 });
                }
                return { ok: true, settings: '{}' };
            });
            const baseFetch = jest.fn(async () => new Response('passthrough', { status: 200 }));
            window.fetch = baseFetch;
            const harness = createControllerHarness({ loadSettingsEnvelope });

            harness.controller.installSettingsGetRequestInterceptor();
            const patchedFetch = window.fetch;
            harness.controller.installSettingsGetRequestInterceptor();
            expect(window.fetch).toBe(patchedFetch);

            const intercepted = await window.fetch('/api/settings/get', { method: 'POST' });
            expect(intercepted.status).toBe(200);
            expect(await intercepted.json()).toEqual({ ok: true, settings: '{}' });
            expect(loadSettingsEnvelope).toHaveBeenCalledTimes(2);
            expect(baseFetch).not.toHaveBeenCalled();

            const passthrough = await window.fetch('/api/other', { method: 'POST' });
            expect(await passthrough.text()).toBe('passthrough');
            expect(baseFetch).toHaveBeenCalledTimes(1);

            const firstBootstrapFetch = jest.fn(async () => new Response(JSON.stringify({ step: 1 }), { status: 200 }));
            globalThis.fetch = firstBootstrapFetch;
            await expect(harness.controller.fetchBootstrapSnapshot()).resolves.toEqual({ step: 1 });

            const secondBootstrapFetch = jest.fn(async () => new Response(JSON.stringify({ step: 2 }), { status: 200 }));
            globalThis.fetch = secondBootstrapFetch;
            await expect(harness.controller.fetchBootstrapSnapshot()).resolves.toEqual({ step: 2 });
            expect(firstBootstrapFetch).toHaveBeenCalledTimes(1);
            expect(secondBootstrapFetch).toHaveBeenCalledTimes(1);
        } finally {
            window.fetch = originalWindowFetch;
            globalThis.fetch = originalGlobalFetch;
        }
    });

    test('primes and consumes character snapshots by cloning array payloads', () => {
        const harness = createControllerHarness();
        const source = [{ name: 'Iris', avatar: 'iris.png' }];
        harness.controller.primeCharactersSnapshot(source);
        source[0].name = 'Mutated';

        expect(harness.controller.consumePrimedCharactersSnapshot()).toEqual([
            { name: 'Iris', avatar: 'iris.png' },
        ]);
        expect(harness.controller.consumePrimedCharactersSnapshot()).toBeNull();
    });

    test('registers worker reset listener so cleanupObjectPatchWorker marks settingsSnapshotStore reset', async () => {
        const originalWorker = globalThis.Worker;
        class FakeWorker {
            constructor() {
                this.listeners = new Map();
            }
            addEventListener(type, fn) {
                if (!this.listeners.has(type)) this.listeners.set(type, []);
                this.listeners.get(type).push(fn);
            }
            postMessage(msg) {
                if (msg && typeof msg.id === 'number') {
                    queueMicrotask(() => {
                        for (const fn of this.listeners.get('message') || []) {
                            fn({ data: { id: msg.id, ok: true, operations: [] } });
                        }
                    });
                }
            }
            terminate() {}
        }

        try {
            globalThis.Worker = FakeWorker;
            const harness = createControllerHarness();
            const ops = await buildObjectPatchOperationsWithWorker({ a: 1 }, { a: 1 });
            expect(ops).toEqual([]);

            harness.controller.rememberSettingsSnapshot({ theme: 'light' }, { serialized: '{"theme":"light"}' });
            expect(harness.controller.settingsSnapshotStore.getWorkerSeedPayload({ theme: 'light' })).toEqual({});

            cleanupObjectPatchWorker();
            expect(harness.controller.settingsSnapshotStore.getWorkerSeedPayload({ theme: 'light' })).toEqual({
                previousSerialized: '{"theme":"light"}',
            });
        } finally {
            cleanupObjectPatchWorker();
            globalThis.Worker = originalWorker;
        }
    });

    test('saves settings, flushes pending saves, honors import block, and reconciles server deltas', async () => {
        const originalFetch = globalThis.fetch;
        try {
            const fetchSpy = jest.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
            globalThis.fetch = fetchSpy;
            const harness = createControllerHarness();

            await harness.controller.getSettings({ bootstrap: true });
            harness.controller.setSettingsSaveBlockedForImport(true);
            await expect(harness.controller.saveSettings()).resolves.toEqual({
                ok: false,
                status: 'deferred',
                reason: 'data_import',
            });
            harness.controller.setSettingsSaveBlockedForImport(false);

            const before = harness.controller.settingsSnapshotStore.get();
            expect(before.username).toBe('Alice');

            const patchOutcome = await harness.controller.saveSettings();
            expect(patchOutcome.ok).toBe(true);
            expect(fetchSpy).toHaveBeenCalledTimes(1);
            expect(fetchSpy.mock.calls[0][0]).toBe('/api/settings/patch');

            await harness.controller.flushPendingSettingsSave();

            const delta = [{ op: 'replace', path: '/username', value: 'Bob' }];
            expect(harness.controller.applyServerSettingsDeltaToMemory(delta)).toBe(true);
            expect(harness.state().username).toBe('Bob');

            harness.controller.reconcileServerSettingsDelta([
                { op: 'replace', path: '/username', value: 'Carol' },
                { op: 'replace', path: '/oai_settings/preset_settings_openai', value: 'Custom' },
            ]);
            expect(harness.state().username).toBe('Carol');
            expect(harness.mirrors.oai_settings.preset_settings_openai).toBe('Custom');
            expect(harness.controller.getSettingsSnapshot().username).toBe('Carol');
            expect(harness.debounced).not.toHaveBeenCalled();
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    test('captures firstRunAtBoot once and persists onboarding completion after settings become ready', async () => {
        const originalFetch = globalThis.fetch;
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const fetchSpy = jest.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
            globalThis.fetch = fetchSpy;

            let resolveOnboarding;
            const doOnboarding = jest.fn(() => new Promise((resolve) => {
                resolveOnboarding = resolve;
            }));
            const loadSettingsEnvelope = jest.fn()
                .mockResolvedValueOnce({
                    enable_accounts: false,
                    enable_extensions: false,
                    request_compression: {},
                    settings: JSON.stringify({ firstRun: true, username: 'Newcomer' }),
                })
                .mockResolvedValueOnce({
                    enable_accounts: false,
                    enable_extensions: false,
                    request_compression: {},
                    settings: JSON.stringify({ firstRun: false, username: 'Newcomer' }),
                });

            const harness = createControllerHarness({ loadSettingsEnvelope, doOnboarding });

            await harness.controller.getSettings({ bootstrap: true });
            expect(harness.state().settingsReady).toBe(true);
            expect(harness.state().firstRunAtBoot).toBe(true);
            expect(harness.state().firstRunAtBootCaptured).toBe(true);
            expect(harness.state().firstRun).toBe(true);
            expect(doOnboarding).toHaveBeenCalledTimes(1);
            expect(doOnboarding).toHaveBeenCalledWith('user.png');

            resolveOnboarding(true);
            await harness.state().firstRunOnboardingPromise;

            expect(harness.state().firstRun).toBe(false);
            expect(fetchSpy).toHaveBeenCalledTimes(1);
            expect(fetchSpy.mock.calls[0][0]).toBe('/api/settings/save');
            expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toMatchObject({
                firstRun: false,
                username: 'Newcomer',
            });

            await harness.controller.getSettings({ bootstrap: true });
            expect(harness.state().firstRun).toBe(false);
            expect(harness.state().firstRunAtBoot).toBe(true);
            expect(harness.state().firstRunAtBootCaptured).toBe(true);
            expect(doOnboarding).toHaveBeenCalledTimes(1);
            expect(warnSpy).not.toHaveBeenCalled();
        } finally {
            warnSpy.mockRestore();
            globalThis.fetch = originalFetch;
        }
    });

    test('increments sessionStorage reloads up to MAX_RELOADS and surfaces console.error + toastr.error when reload ceiling is exhausted', async () => {
        const bootError = new Error('HTTP 502 Bad Gateway');
        const loadSettingsEnvelope = jest.fn(async () => {
            throw bootError;
        });
        const harness = createControllerHarness({ loadSettingsEnvelope });
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        try {
            // Attempts 1..5 increment sessionStorage('reloads') up to 5 without terminal failure toast
            for (let attempt = 1; attempt <= 5; attempt++) {
                await expect(harness.controller.getSettings({ bootstrap: true })).rejects.toThrow('HTTP 502 Bad Gateway');
                expect(sessionStorage.getItem('reloads')).toBe(String(attempt));
                expect(harness.host.toastr.error).not.toHaveBeenCalled();
            }

            // Once reloads === 5 (MAX_RELOADS reached), reloadLoop logs console.error and surfaces toastr.error
            errSpy.mockClear();
            await expect(harness.controller.getSettings({ bootstrap: true })).rejects.toThrow('HTTP 502 Bad Gateway');
            expect(sessionStorage.getItem('reloads')).toBe('5');
            expect(errSpy).toHaveBeenCalledWith(
                expect.stringContaining('Settings bootstrap failed after 5 reload attempts'),
                bootError,
            );
            expect(harness.host.toastr.error).toHaveBeenCalledTimes(1);
            expect(harness.host.toastr.error).toHaveBeenCalledWith(
                'Settings could not be loaded after multiple attempts. Please try again later.',
            );
        } finally {
            errSpy.mockRestore();
        }
    });
});
