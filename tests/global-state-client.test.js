/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { createRequire } from 'node:module';
import { TextDecoder, TextEncoder } from 'node:util';
import { SCRIPT_EXPORT_NAMES } from './bookmarks/_mocks/script-exports.js';
import {
    buildObjectPatchOperations as realBuildObjectPatchOperations,
    buildObjectPatchOperationsAsync as realBuildObjectPatchOperationsAsync,
} from '../public/scripts/lib/object-patch-worker.js';
import { cloneAsJsonWire } from '../public/scripts/util/json-clone.js';
import { STATE_ERROR_REASONS } from '../public/scripts/lib/state-errors.js';
import { resetResourceReads } from '../public/scripts/resource-read.js';

Object.assign(globalThis, { TextEncoder, TextDecoder });
globalThis.CSS ??= { supports: () => false, escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
const require = createRequire(import.meta.url);
jest.unstable_mockModule('fflate', () => require('fflate'));

const EXTRA_SCRIPT_EXPORTS = [
    'completeOnboardingPrompt',
    'getPerformanceWatchdog',
    'handleBeforeUnload',
    'isChatTransitionInProgress',
    'isRunningInLukerAndroidApp',
    'isRunningInLukerHarmonyApp',
    'listPresetDocuments',
    'maybeApplyCharacterBoundPreset',
    'readPresetDocument',
    'registerStartupOnboardingPrompt',
    'shouldWarnBeforeUnload',
    'syncAfterBatchLorebooksMutated',
    'wasFirstRunAtBoot',
    'whenFirstRunOnboardingDone',
];

function installDomReadyJQuery() {
    function jQuery(target) {
        if (typeof target === 'function') {
            return undefined;
        }
        const wrapper = {
            length: 0,
            on() { return wrapper; },
            off() { return wrapper; },
            prop() { return wrapper; },
            toggle() { return wrapper; },
            toggleClass() { return wrapper; },
            children() { return { filter: () => ({ length: 0 }) }; },
        };
        return wrapper;
    }
    jQuery.escapeSelector = (value) => String(value ?? '');
    globalThis.$ = jQuery;
    globalThis.jQuery = jQuery;
}

installDomReadyJQuery();

const buildObjectPatchOperationsSpy = jest.fn(realBuildObjectPatchOperations);
const buildObjectPatchOperationsAsyncSpy = jest.fn(realBuildObjectPatchOperationsAsync);

const character = { avatar: 'Alice.png', data: { extensions: {} } };
const charactersArray = [character];

jest.unstable_mockModule('../public/script.js', () => ({
    ...Object.fromEntries([...SCRIPT_EXPORT_NAMES, ...EXTRA_SCRIPT_EXPORTS].map((name) => [name, () => {}])),
    characters: charactersArray,
    this_chid: 0,
    animation_duration: 0,
    EXTENSIONS_CLIENT_VERSION: 'SillyTavern:1.12.0',
    ensureFullSettingsLoaded: async () => {},
    cloneAsJsonWire,
    buildObjectPatchOperations: buildObjectPatchOperationsSpy,
    buildObjectPatchOperationsAsync: buildObjectPatchOperationsAsyncSpy,
    chat: [],
    chat_metadata: {},
    CONNECT_API_MAP: {},
    create_save: {},
    event_types: {},
    eventSource: {
        on: () => {},
        off: () => {},
        emit: async () => {},
        once: () => {},
        makeFirst: () => {},
        emitAndWait: () => Promise.resolve(),
    },
    extension_prompts: {},
    extension_prompt_types: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    getCurrentChatId: () => null,
    getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'ctx-csrf-token' }),
    flushPendingSettingsSave: async () => {},
    reconcileServerSettingsDelta: () => {},
    main_api: 'openai',
    max_context: 4096,
    menu_type: '',
    messageFormatting: (s) => String(s ?? ''),
    name1: 'You',
    name2: 'Char',
    online_status: 'no_connection',
    substituteParams: (s) => String(s ?? ''),
    substituteParamsExtended: (s) => String(s ?? ''),
    resolveChatStateTarget: () => ({ is_group: false, avatar_url: 'a.png', file_name: 'chat' }),
    converter: { makeHtml: (s) => String(s ?? '') },
    settingsReady: false,
    wasFirstRunAtBoot: () => false,
    registerStartupOnboardingPrompt: () => () => {},
    completeOnboardingPrompt: () => Promise.resolve({ ok: true, persisted: true }),
}));

const trackedIntervals = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
    const handle = realSetInterval(...args);
    trackedIntervals.push(handle);
    return handle;
};

await import('../public/scripts/RossAscends-mods.js');
const extensionsMod = await import('../public/scripts/extensions.js');
const { getContext } = await import('../public/scripts/st-context.js');
globalThis.Luker = { getContext };
await import('../public/scripts/lukerContext.js');

globalThis.setInterval = realSetInterval;
for (const handle of trackedIntervals) {
    handle?.unref?.();
    clearInterval(handle);
}

const {
    getGlobalState,
    getGlobalStateBatch,
    setGlobalState,
    patchGlobalState,
    updateGlobalState,
    deleteGlobalState,
} = extensionsMod;

function makeJsonResponse(body, { status = 200, statusText = 'OK', headers = {} } = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText,
        headers: {
            get: (key) => headers[String(key).toLowerCase()] ?? (key.toLowerCase() === 'content-type' ? 'application/json' : null),
        },
        text: async () => text,
        json: async () => JSON.parse(text),
    };
}

describe('global state client helpers', () => {
    let fetchMock;

    beforeEach(() => {
        resetResourceReads();
        buildObjectPatchOperationsSpy.mockClear();
        buildObjectPatchOperationsAsyncSpy.mockClear();
        fetchMock = jest.fn(async (url) => {
            if (url === '/api/bootstrap/metadata') {
                return makeJsonResponse({ account: 'default-user' });
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });
        globalThis.fetch = fetchMock;
    });

    test('all 6 global state helpers are exposed on Layer 1 (extensions.js), Layer 2 (lukerContext), and Layer 3 (Luker.getContext())', () => {
        const ctx = globalThis.Luker.getContext();
        const l2 = globalThis.lukerContext;
        for (const name of [
            'getGlobalState',
            'getGlobalStateBatch',
            'setGlobalState',
            'patchGlobalState',
            'updateGlobalState',
            'deleteGlobalState',
        ]) {
            expect(typeof extensionsMod[name]).toBe('function');
            expect(ctx[name]).toBe(extensionsMod[name]);
            expect(l2[name]).toBe(extensionsMod[name]);
        }
    });

    test('st-context and lukerContext expose Spec 3.5.3 settings, idempotency, and trash helpers with CSRF headers wired', async () => {
        const ctx = globalThis.Luker.getContext();
        const l2 = globalThis.lukerContext;
        for (const key of [
            'flushPendingSettingsSave',
            'reconcileServerSettingsDelta',
            'createIdempotencyHeaders',
            'restoreTrashToken',
            'commitTrashToken',
        ]) {
            expect(typeof ctx[key]).toBe('function');
            expect(typeof l2[key]).toBe('function');
        }

        const hdrs = ctx.createIdempotencyHeaders({ 'X-Custom': '1' });
        expect(hdrs['X-Custom']).toBe('1');
        expect(typeof hdrs['X-Idempotency-Key']).toBe('string');

        fetchMock = jest.fn(async (_url, _init) => makeJsonResponse({ ok: true }));
        globalThis.fetch = fetchMock;

        await ctx.restoreTrashToken('tok-ctx-1');
        expect(fetchMock).toHaveBeenLastCalledWith(
            '/api/trash/restore',
            expect.objectContaining({
                method: 'POST',
                headers: expect.objectContaining({
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': 'ctx-csrf-token',
                    'X-Idempotency-Key': expect.any(String),
                }),
                body: JSON.stringify({ tokenId: 'tok-ctx-1' }),
            }),
        );

        await ctx.commitTrashToken('tok-ctx-1');
        expect(fetchMock).toHaveBeenLastCalledWith(
            '/api/trash/commit',
            expect.objectContaining({
                method: 'POST',
                headers: expect.objectContaining({
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': 'ctx-csrf-token',
                }),
                body: JSON.stringify({ tokenId: 'tok-ctx-1' }),
            }),
        );
    });

    test.each([
        '',
        '   ',
        null,
        undefined,
        123,
        true,
        {},
        [],
        '../x',
        '../secret',
        '.hidden',
        'a/b',
        'a\\b',
        'foo..bar',
        'x\0y',
        'bad\nns',
        'bad\x7fns',
    ])('rejects invalid namespace %p with VALIDATION_ARGS without issuing fetch', async (badNs) => {
        const getRes = await getGlobalState(badNs);
        expect(getRes).toEqual({
            ok: false,
            state: null,
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
            hint: expect.any(String),
        });

        const batchRes = await getGlobalStateBatch(['valid_ns', badNs]);
        expect(batchRes).toEqual({
            ok: false,
            results: new Map(),
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
            hint: expect.any(String),
        });

        const setRes = await setGlobalState(badNs, { a: 1 });
        expect(setRes).toEqual({
            ok: false,
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
            hint: expect.any(String),
        });

        const patchRes = await patchGlobalState(badNs, [{ op: 'add', path: '/a', value: 1 }]);
        expect(patchRes).toEqual({
            ok: false,
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
            hint: expect.any(String),
        });

        const updateRes = await updateGlobalState(badNs, (s) => s);
        expect(updateRes).toEqual({
            ok: false,
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
            hint: expect.any(String),
        });

        const delRes = await deleteGlobalState(badNs);
        expect(delRes).toEqual({
            ok: false,
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
            hint: expect.any(String),
        });

        expect(fetchMock).not.toHaveBeenCalled();
    });

    test('patchGlobalState and updateGlobalState validate operations/updater locally without issuing fetch', async () => {
        expect(await patchGlobalState('ns', [])).toMatchObject({
            ok: false,
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
        });
        expect(await patchGlobalState('ns', 'bad')).toMatchObject({
            ok: false,
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
        });
        expect(await updateGlobalState('ns', 'not-a-fn')).toMatchObject({
            ok: false,
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
        });
        expect(await getGlobalStateBatch([])).toEqual({ ok: true, results: new Map() });
        expect(await getGlobalStateBatch(['', '  ', 123])).toMatchObject({
            ok: false,
            results: new Map(),
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
        });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    test('getGlobalState reads via GET /api/state/get preserving namespace case and handles null/error envelopes', async () => {
        fetchMock.mockImplementation(async (url) => {
            if (url === '/api/bootstrap/metadata') {
                return makeJsonResponse({ account: 'default-user' });
            }
            if (url === '/api/state/get?account=default-user&namespace=MyPlugin') {
                return makeJsonResponse({ ok: true, data: { count: 3 } });
            }
            if (url === '/api/state/get?account=default-user&namespace=AbsentNs') {
                return makeJsonResponse({ ok: true, data: null });
            }
            if (url === '/api/state/get?account=default-user&namespace=BrokenNs') {
                return makeJsonResponse({ error: 'boom' }, { status: 500, statusText: 'Internal Server Error' });
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        expect(await getGlobalState('  MyPlugin  ')).toEqual({
            ok: true,
            state: { count: 3 },
        });
        expect(await getGlobalState('AbsentNs')).toEqual({
            ok: true,
            state: null,
        });
        const httpErr = await getGlobalState('BrokenNs');
        expect(httpErr).toMatchObject({
            ok: false,
            state: null,
            reason: STATE_ERROR_REASONS.HTTP_ERROR,
        });

        fetchMock.mockRejectedValueOnce(new TypeError('network down'));
        const transportErr = await getGlobalState('NetErrNs');
        expect(transportErr).toMatchObject({
            ok: false,
            state: null,
            reason: STATE_ERROR_REASONS.TRANSPORT_ERROR,
        });
    });

    test('getGlobalStateBatch deduplicates namespaces and maps results into a Map', async () => {
        fetchMock.mockImplementation(async (url) => {
            if (url === '/api/bootstrap/metadata') {
                return makeJsonResponse({ account: 'default-user' });
            }
            if (url === '/api/state/get?account=default-user&namespace=Alpha') {
                return makeJsonResponse({ ok: true, data: { a: 1 } });
            }
            if (url === '/api/state/get?account=default-user&namespace=Missing') {
                return makeJsonResponse({ ok: true, data: null });
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        const res = await getGlobalStateBatch(['Alpha', 'Missing', '  Alpha  ']);
        expect(res.ok).toBe(true);
        expect(res.results).toBeInstanceOf(Map);
        expect(Array.from(res.results.entries())).toEqual([
            ['Alpha', { ok: true, state: { a: 1 } }],
            ['Missing', { ok: true, state: null }],
        ]);
        const stateGets = fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/api/state/get'));
        expect(stateGets).toHaveLength(2);
    });

    test('setGlobalState posts to /api/state/set, invalidates GET cache, and maps HTTP/transport errors', async () => {
        const calls = [];
        let staleGetSignal;
        let getAttempts = 0;
        let markStaleGetStarted;
        const staleGetStarted = new Promise((resolve) => { markStaleGetStarted = resolve; });
        fetchMock.mockImplementation(async (url, init) => {
            calls.push({ url, init });
            if (url === '/api/bootstrap/metadata') {
                return makeJsonResponse({ account: 'default-user' });
            }
            if (url === '/api/state/set') {
                return makeJsonResponse({ ok: true });
            }
            if (url === '/api/state/get?account=default-user&namespace=Workbench') {
                getAttempts += 1;
                if (getAttempts === 1) {
                    staleGetSignal = init?.signal;
                    markStaleGetStarted();
                    return new Promise((_resolve, reject) => {
                        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
                    });
                }
                return makeJsonResponse({ ok: true, data: { theme: 'dark' } });
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        const inflightGet = getGlobalState('Workbench');
        await staleGetStarted;

        const res = await setGlobalState('  Workbench  ', { theme: 'dark' });
        expect(res).toEqual({ ok: true, state: { theme: 'dark' } });

        const postCall = calls.find(c => c.url === '/api/state/set');
        expect(postCall.init.method).toBe('POST');
        expect(postCall.init.cache).toBe('no-cache');
        expect(JSON.parse(postCall.init.body)).toEqual({
            namespace: 'Workbench',
            data: { theme: 'dark' },
        });
        expect(staleGetSignal?.aborted).toBe(true);
        await expect(inflightGet).resolves.toEqual({ ok: true, state: { theme: 'dark' } });
        expect(getAttempts).toBe(2);

        fetchMock.mockResolvedValueOnce(makeJsonResponse({ error: 'Expected body.data object.' }, { status: 400, statusText: 'Bad Request' }));
        expect(await setGlobalState('Workbench', [1, 2])).toMatchObject({
            ok: false,
            reason: STATE_ERROR_REASONS.HTTP_ERROR,
        });

        fetchMock.mockRejectedValueOnce(new Error('offline'));
        expect(await setGlobalState('Workbench', { x: 1 })).toMatchObject({
            ok: false,
            reason: STATE_ERROR_REASONS.TRANSPORT_ERROR,
        });
    });

    test('patchGlobalState posts to /api/state/patch, returns applied/created, and maps 409/HTTP/transport errors', async () => {
        const ops = [{ op: 'add', path: '/tab', value: 'studio' }];
        const calls = [];
        fetchMock.mockImplementation(async (url, init) => {
            calls.push({ url, init });
            if (url === '/api/bootstrap/metadata') {
                return makeJsonResponse({ account: 'default-user' });
            }
            if (url === '/api/state/patch') {
                return makeJsonResponse({ ok: true, applied: 1, created: true });
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        expect(await patchGlobalState('Workbench', ops)).toEqual({
            ok: true,
            applied: 1,
            created: true,
        });
        const patchCall = calls.find(c => c.url === '/api/state/patch');
        expect(patchCall.init.method).toBe('POST');
        expect(JSON.parse(patchCall.init.body)).toEqual({ namespace: 'Workbench', operations: ops });

        fetchMock.mockResolvedValueOnce(makeJsonResponse({ error: 'conflict' }, { status: 409, statusText: 'Conflict' }));
        expect(await patchGlobalState('Workbench', ops)).toMatchObject({
            ok: false,
            reason: STATE_ERROR_REASONS.CONFLICT,
        });

        fetchMock.mockResolvedValueOnce(makeJsonResponse({ error: 'bad patch' }, { status: 400, statusText: 'Bad Request' }));
        expect(await patchGlobalState('Workbench', ops)).toMatchObject({
            ok: false,
            reason: STATE_ERROR_REASONS.HTTP_ERROR,
        });

        fetchMock.mockRejectedValueOnce(new Error('reset by peer'));
        expect(await patchGlobalState('Workbench', ops)).toMatchObject({
            ok: false,
            reason: STATE_ERROR_REASONS.TRANSPORT_ERROR,
        });
    });

    test('updateGlobalState handles no-op, reducer errors, sync/async diff options, and 409 retry budget', async () => {
        let serverDoc = { count: 1, untouched: true };
        let injectConflictOnce = true;
        const attempts = [];
        const patchBodies = [];

        fetchMock.mockImplementation(async (url, init) => {
            if (url === '/api/bootstrap/metadata') {
                return makeJsonResponse({ account: 'default-user' });
            }
            if (url === '/api/state/get?account=default-user&namespace=CounterNs') {
                return makeJsonResponse({ ok: true, data: serverDoc });
            }
            if (url === '/api/state/patch') {
                const body = JSON.parse(init.body);
                patchBodies.push(body);
                if (injectConflictOnce) {
                    injectConflictOnce = false;
                    serverDoc = { count: 5, untouched: true };
                    return makeJsonResponse({ error: 'conflict' }, { status: 409, statusText: 'Conflict' });
                }
                serverDoc = { count: 6, untouched: true };
                return makeJsonResponse({ ok: true, applied: body.operations.length, created: false });
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        const retryRes = await updateGlobalState('CounterNs', (current, meta) => {
            attempts.push({ current, meta });
            return { ...current, count: (current.count || 0) + 1 };
        });

        expect(retryRes).toEqual({
            ok: true,
            state: { count: 6, untouched: true },
            updated: true,
            created: false,
        });
        expect(attempts).toEqual([
            { current: { count: 1, untouched: true }, meta: { attempt: 0, namespace: 'CounterNs' } },
            { current: { count: 5, untouched: true }, meta: { attempt: 1, namespace: 'CounterNs' } },
        ]);
        expect(patchBodies).toHaveLength(2);
        expect(patchBodies[0].operations).toEqual([
            { op: 'test', path: '/count', value: 1 },
            { op: 'replace', path: '/count', value: 2 },
        ]);
        expect(patchBodies[1].operations).toEqual([
            { op: 'test', path: '/count', value: 5 },
            { op: 'replace', path: '/count', value: 6 },
        ]);

        // Exhausted retries -> CONFLICT
        fetchMock.mockImplementation(async (url) => {
            if (url === '/api/bootstrap/metadata') return makeJsonResponse({ account: 'default-user' });
            if (url.startsWith('/api/state/get')) return makeJsonResponse({ ok: true, data: { count: 6 } });
            if (url === '/api/state/patch') return makeJsonResponse({ error: 'conflict' }, { status: 409 });
            throw new Error(`Unexpected URL: ${url}`);
        });
        expect(await updateGlobalState('CounterNs', (c) => ({ ...c, count: 7 }), { maxRetries: 1 })).toMatchObject({
            ok: false,
            reason: STATE_ERROR_REASONS.CONFLICT,
        });

        // Null/undefined or identical return -> updated: false without patching
        const patchCountBefore = fetchMock.mock.calls.filter(([u]) => u === '/api/state/patch').length;
        expect(await updateGlobalState('CounterNs', () => null)).toEqual({
            ok: true,
            state: { count: 6 },
            updated: false,
        });
        expect(await updateGlobalState('CounterNs', (c) => ({ ...c }))).toEqual({
            ok: true,
            state: { count: 6 },
            updated: false,
        });
        expect(fetchMock.mock.calls.filter(([u]) => u === '/api/state/patch')).toHaveLength(patchCountBefore);

        // Reducer throwing / returning non-plain object -> VALIDATION_ARGS
        expect(await updateGlobalState('CounterNs', () => { throw new Error('boom'); })).toMatchObject({
            ok: false,
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
            hint: expect.stringContaining('reducer threw: boom'),
        });
        expect(await updateGlobalState('CounterNs', () => ['not', 'object'])).toMatchObject({
            ok: false,
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
        });

        // asyncDiff: false uses sync diff helper
        fetchMock.mockImplementation(async (url) => {
            if (url === '/api/bootstrap/metadata') return makeJsonResponse({ account: 'default-user' });
            if (url.startsWith('/api/state/get')) return makeJsonResponse({ ok: true, data: null });
            if (url === '/api/state/patch') return makeJsonResponse({ ok: true, applied: 1, created: true });
            throw new Error(`Unexpected URL: ${url}`);
        });
        const syncRes = await updateGlobalState('FreshNs', () => ({ hello: 'world' }), { asyncDiff: false });
        expect(syncRes).toEqual({
            ok: true,
            state: { hello: 'world' },
            updated: true,
            created: true,
        });
        expect(buildObjectPatchOperationsSpy).toHaveBeenCalledTimes(1);
    });

    test('deleteGlobalState posts to /api/state/delete, invalidates GET cache, and maps errors', async () => {
        const calls = [];
        let staleGetSignal;
        let getAttempts = 0;
        let markStaleGetStarted;
        const staleGetStarted = new Promise((resolve) => { markStaleGetStarted = resolve; });
        fetchMock.mockImplementation(async (url, init) => {
            calls.push({ url, init });
            if (url === '/api/bootstrap/metadata') {
                return makeJsonResponse({ account: 'default-user' });
            }
            if (url === '/api/state/get?account=default-user&namespace=OldNs') {
                getAttempts += 1;
                if (getAttempts === 1) {
                    staleGetSignal = init?.signal;
                    markStaleGetStarted();
                    return new Promise((_resolve, reject) => {
                        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
                    });
                }
                return makeJsonResponse({ ok: true, data: null });
            }
            if (url === '/api/state/delete') {
                return makeJsonResponse({ ok: true, deleted: true });
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        const inflightGet = getGlobalState('OldNs');
        await staleGetStarted;

        expect(await deleteGlobalState('  OldNs  ')).toEqual({ ok: true });
        const delCall = calls.find(c => c.url === '/api/state/delete');
        expect(delCall.init.method).toBe('POST');
        expect(delCall.init.cache).toBe('no-cache');
        expect(JSON.parse(delCall.init.body)).toEqual({ namespace: 'OldNs' });
        expect(staleGetSignal?.aborted).toBe(true);
        await expect(inflightGet).resolves.toEqual({ ok: true, state: null });
        expect(getAttempts).toBe(2);

        fetchMock.mockResolvedValueOnce(makeJsonResponse({ error: 'forbidden' }, { status: 403, statusText: 'Forbidden' }));
        expect(await deleteGlobalState('OldNs')).toMatchObject({
            ok: false,
            reason: STATE_ERROR_REASONS.HTTP_ERROR,
        });

        fetchMock.mockRejectedValueOnce(new Error('network error'));
        expect(await deleteGlobalState('OldNs')).toMatchObject({
            ok: false,
            reason: STATE_ERROR_REASONS.TRANSPORT_ERROR,
        });
    });

    test('state-resource.js preserves case for /api/state/get, retries stale overlapping reads on mutation, and keeps lowercase for character state', async () => {
        let resolveSlowGet;
        let getAttempts = 0;
        let markSlowGetStarted;
        const slowGetStarted = new Promise((resolve) => { markSlowGetStarted = resolve; });
        fetchMock.mockImplementation(async (url) => {
            if (url === '/api/bootstrap/metadata') {
                return makeJsonResponse({ account: 'default-user' });
            }
            if (url === '/api/state/get?account=default-user&namespace=MixedCaseNs') {
                getAttempts += 1;
                if (getAttempts === 1) {
                    markSlowGetStarted();
                    return new Promise((resolve) => {
                        resolveSlowGet = () => resolve(makeJsonResponse({ ok: true, data: { stale: true } }));
                    });
                }
                return makeJsonResponse({ ok: true, data: { fresh: true } });
            }
            if (url === '/api/state/set') {
                return makeJsonResponse({ ok: true });
            }
            if (url === '/api/characters/state/get?account=default-user&avatar=Alice.png&namespace=mixedcasens') {
                return makeJsonResponse({ ok: true, data: { char: true } });
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        const slowReadPromise = getGlobalState('MixedCaseNs');
        await slowGetStarted;

        const writeRes = await setGlobalState('MixedCaseNs', { fresh: true });
        expect(writeRes).toEqual({ ok: true, state: { fresh: true } });

        resolveSlowGet();
        const slowReadResult = await slowReadPromise;
        expect(slowReadResult).toEqual({ ok: true, state: { fresh: true } });
        expect(getAttempts).toBe(2);

        expect(await extensionsMod.getCharacterState('Alice.png', 'MixedCaseNs')).toEqual({
            ok: true,
            state: { char: true },
        });
    });
});
