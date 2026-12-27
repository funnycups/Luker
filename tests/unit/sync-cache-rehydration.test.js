/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const scriptMocks = {
    characters: [],
    this_chid: '0',
    confirmChatSwitchGuard: jest.fn(async () => true),
    getCharacters: jest.fn(async () => {}),
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    getSettings: jest.fn(async () => {}),
    invalidateChatStateCache: jest.fn(async () => {}),
    invalidatePresetStateCache: jest.fn(async () => {}),
    openCharacterChat: jest.fn(async () => {}),
    reloadCurrentChat: jest.fn(async () => {}),
    selectCharacterById: jest.fn(async () => {}),
    syncAfterBatchLorebooksMutated: jest.fn(async () => {}),
};

const groupMocks = {
    getGroups: jest.fn(async () => {}),
    groups: [],
    openGroupById: jest.fn(async () => {}),
    openGroupChat: jest.fn(async () => {}),
    selected_group: null,
};

jest.unstable_mockModule('../../public/script.js', () => scriptMocks);
jest.unstable_mockModule('../../public/scripts/group-chats.js', () => groupMocks);

let createSyncSource;
let checkSyncStatusNow;
let createPreviewCache;
let invalidateAndRehydrateAfterSyncWrite;
let readStatus;
let resetLiveReconcileSeqTracking;
let submitConflictChoices;
let readResourceText;
let resetResourceReads;
let loadCharacterResource;
let resetAllRuntimeStores;
let setIsSendPress;
let setStreamingProcessor;

beforeAll(async () => {
    ({ createSyncSource } = await import('../../public/scripts/data-window-sync.js'));
    ({
        checkSyncStatusNow,
        createPreviewCache,
        invalidateAndRehydrateAfterSyncWrite,
        readStatus,
        resetLiveReconcileSeqTracking,
        submitConflictChoices,
    } = await import('../../public/scripts/sync-status.js'));
    ({ readResourceText, resetResourceReads } = await import('../../public/scripts/resource-read.js'));
    ({ loadCharacterResource } = await import('../../public/scripts/character/resource-read.js'));
    ({ resetAllRuntimeStores, setIsSendPress, setStreamingProcessor } = await import('../../public/scripts/state/index.js'));
});

function jsonResponse(body, { status = 200 } = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 200 ? 'OK' : 'Error',
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => body,
        text: async () => JSON.stringify(body),
    };
}

describe('sync workspace write cache invalidation and rehydration', () => {
    const origFetch = globalThis.fetch;

    beforeEach(() => {
        resetAllRuntimeStores();
        resetResourceReads();
        resetLiveReconcileSeqTracking();
        scriptMocks.this_chid = '0';
        scriptMocks.getSettings.mockClear();
        scriptMocks.getCharacters.mockClear();
        scriptMocks.invalidateChatStateCache.mockClear();
        scriptMocks.invalidatePresetStateCache.mockClear();
        scriptMocks.reloadCurrentChat.mockClear();
        scriptMocks.syncAfterBatchLorebooksMutated.mockClear();
        groupMocks.getGroups.mockClear();
        groupMocks.selected_group = null;
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        resetAllRuntimeStores();
        resetResourceReads();
    });

    function makeSource(categories = ['settings', 'characters', 'chats']) {
        const state = {
            backends: [{ id: 'peer-1', kind: 'lan', label: 'Peer 1', categories }],
        };
        return createSyncSource(state, () => {});
    }

    function createPendingReadFetch(extraHandler) {
        let markApiReadStarted;
        const apiReadStarted = new Promise((resolve) => { markApiReadStarted = resolve; });
        let markCharReadStarted;
        const charReadStarted = new Promise((resolve) => { markCharReadStarted = resolve; });
        const settingsSignals = [];

        const fetchImpl = jest.fn(async (url, init = {}) => {
            const route = String(url);
            if (route === '/api/bootstrap/metadata') {
                return jsonResponse({ account: 'default-user' });
            }
            if (route === '/api/settings/document') {
                settingsSignals.push(init.signal);
                if (settingsSignals.length === 1) {
                    markApiReadStarted();
                    return new Promise((_resolve, reject) => {
                        init.signal?.addEventListener('abort', () => {
                            reject(new DOMException('Aborted', 'AbortError'));
                        }, { once: true });
                    });
                }
                return jsonResponse({ fresh: true });
            }
            if (route.startsWith('/api/characters/fields') || route.startsWith('/api/characters/meta')) {
                markCharReadStarted();
                return new Promise((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () => {
                        reject(new DOMException('Aborted', 'AbortError'));
                    }, { once: true });
                });
            }
            if (route === '/api/sync/v1/backends') {
                return jsonResponse({
                    backends: { 'peer-1': { kind: 'lan', label: 'Peer 1', categories: ['settings', 'characters', 'chats'] } },
                    running: {},
                    device: { label: 'Local' },
                    schedule: { idleSeconds: 60, pollSeconds: 300 },
                });
            }
            if (route === '/api/sync/v1/status') {
                return jsonResponse({ conflicts: [], notices: [], backends: {}, errors: {}, ok: true });
            }
            return extraHandler(route, init);
        });
        return { fetchImpl, apiReadStarted, charReadStarted, settingsSignals };
    }

    test('syncNow invalidates ETag reads and rehydrates settings, characters, and active chat on fast-forward merge', async () => {
        const { fetchImpl, apiReadStarted, charReadStarted, settingsSignals } = createPendingReadFetch((route) => {
            if (route === '/api/sync/v1/backends/peer-1/sync') {
                return jsonResponse({
                    ok: true,
                    lastSync: { at: Date.now(), head: 'a'.repeat(40), mergeCase: 'fast-forward', stalled: null, error: null },
                    conflicts: 0,
                    pendingConflicts: 0,
                    stalled: null,
                });
            }
            throw new Error(`Unexpected fetch: ${route}`);
        });
        globalThis.fetch = fetchImpl;

        const source = makeSource(['settings', 'characters', 'chats']);
        const pendingSettingsRead = readResourceText('/api/settings/document');
        const pendingCharRead = loadCharacterResource('alice.png');
        await Promise.all([apiReadStarted, charReadStarted]);

        await source.syncNow('peer-1');

        expect(settingsSignals[0]?.aborted).toBe(true);
        await expect(pendingSettingsRead).resolves.toMatchObject({ text: JSON.stringify({ fresh: true }) });
        expect(settingsSignals).toHaveLength(2);
        await expect(pendingCharRead).rejects.toMatchObject({ name: 'AbortError' });
        expect(scriptMocks.getSettings).toHaveBeenCalledTimes(1);
        expect(scriptMocks.getCharacters).toHaveBeenCalledTimes(1);
        expect(groupMocks.getGroups).toHaveBeenCalledTimes(1);
        expect(scriptMocks.reloadCurrentChat).toHaveBeenCalledTimes(1);
    });

    test('syncNow skips invalidation and rehydration when mergeCase is equal with zero conflicts', async () => {
        globalThis.fetch = jest.fn(async (url) => {
            const route = String(url);
            if (route === '/api/sync/v1/backends/peer-1/sync') {
                return jsonResponse({
                    ok: true,
                    lastSync: { at: Date.now(), head: 'a'.repeat(40), mergeCase: 'equal', stalled: null, error: null },
                    conflicts: 0,
                    pendingConflicts: 0,
                    stalled: null,
                });
            }
            if (route === '/api/sync/v1/backends') {
                return jsonResponse({ backends: {}, running: {}, device: {}, schedule: {} });
            }
            if (route === '/api/sync/v1/status') {
                return jsonResponse({ conflicts: [], notices: [], backends: {}, errors: {}, ok: true });
            }
            throw new Error(`Unexpected fetch: ${route}`);
        });

        const source = makeSource(['settings', 'characters', 'chats']);
        await source.syncNow('peer-1');

        expect(scriptMocks.getSettings).not.toHaveBeenCalled();
        expect(scriptMocks.getCharacters).not.toHaveBeenCalled();
        expect(scriptMocks.reloadCurrentChat).not.toHaveBeenCalled();
    });

    test('syncNow still invalidates ETag reads but skips rehydration while generation is in flight', async () => {
        setIsSendPress(true);
        const { fetchImpl, apiReadStarted, charReadStarted, settingsSignals } = createPendingReadFetch((route) => {
            if (route === '/api/sync/v1/backends/peer-1/sync') {
                return jsonResponse({
                    ok: true,
                    lastSync: { at: Date.now(), head: 'b'.repeat(40), mergeCase: 'merged', stalled: null, error: null },
                    conflicts: 0,
                    pendingConflicts: 0,
                    stalled: null,
                });
            }
            throw new Error(`Unexpected fetch: ${route}`);
        });
        globalThis.fetch = fetchImpl;

        const source = makeSource(['settings', 'characters', 'chats']);
        const pendingSettingsRead = readResourceText('/api/settings/document');
        const pendingCharRead = loadCharacterResource('alice.png');
        await Promise.all([apiReadStarted, charReadStarted]);

        await source.syncNow('peer-1');

        expect(settingsSignals[0]?.aborted).toBe(true);
        await expect(pendingSettingsRead).resolves.toMatchObject({ text: JSON.stringify({ fresh: true }) });
        expect(settingsSignals).toHaveLength(2);
        await expect(pendingCharRead).rejects.toMatchObject({ name: 'AbortError' });
        expect(scriptMocks.getSettings).not.toHaveBeenCalled();
        expect(scriptMocks.getCharacters).not.toHaveBeenCalled();
        expect(scriptMocks.reloadCurrentChat).not.toHaveBeenCalled();
    });

    test('undo invalidates and rehydrates on committed revert and skips on nothingToUndo', async () => {
        let undoStatus = 200;
        const { fetchImpl, apiReadStarted, settingsSignals } = createPendingReadFetch((route) => {
            if (route === '/api/sync/v1/backends/peer-1/undo') {
                if (undoStatus === 404) {
                    return jsonResponse({ ok: false, code: 'NO_BACKUP_TAG' }, { status: 404 });
                }
                return jsonResponse({ ok: true, committed: true, keptEdited: [], propagation: { ok: true } });
            }
            throw new Error(`Unexpected fetch: ${route}`);
        });
        globalThis.fetch = fetchImpl;

        const source = makeSource(['settings']);
        const pendingSettingsRead = readResourceText('/api/settings/document');
        await apiReadStarted;

        await source.undo('peer-1');
        expect(settingsSignals[0]?.aborted).toBe(true);
        await expect(pendingSettingsRead).resolves.toMatchObject({ text: JSON.stringify({ fresh: true }) });
        expect(settingsSignals).toHaveLength(2);
        expect(scriptMocks.getSettings).toHaveBeenCalledTimes(1);
        expect(scriptMocks.getCharacters).not.toHaveBeenCalled();

        scriptMocks.getSettings.mockClear();
        undoStatus = 404;
        await expect(source.undo('peer-1')).rejects.toMatchObject({ code: 'NOTHING_TO_UNDO' });
        expect(scriptMocks.getSettings).not.toHaveBeenCalled();
    });

    test('acceptPair invalidates and rehydrates when initial sync pulls remote workspace changes', async () => {
        const { fetchImpl, apiReadStarted, settingsSignals } = createPendingReadFetch((route) => {
            if (route === '/api/sync/v1/pair/accept') {
                return jsonResponse({
                    ok: true,
                    backendId: 'peer-1',
                    label: 'Peer 1',
                    lastSync: { at: Date.now(), head: 'c'.repeat(40), mergeCase: 'pairing-pull', stalled: null, error: null },
                    conflicts: 0,
                    pendingConflicts: 0,
                    stalled: null,
                });
            }
            throw new Error(`Unexpected fetch: ${route}`);
        });
        globalThis.fetch = fetchImpl;

        const source = makeSource();
        const pendingSettingsRead = readResourceText('/api/settings/document');
        await apiReadStarted;

        await source.acceptPair({
            url: 'http://192.168.1.50:8000',
            categories: ['settings', 'characters'],
        });

        expect(settingsSignals[0]?.aborted).toBe(true);
        await expect(pendingSettingsRead).resolves.toMatchObject({ text: JSON.stringify({ fresh: true }) });
        expect(settingsSignals).toHaveLength(2);
        expect(scriptMocks.getSettings).toHaveBeenCalledTimes(1);
        expect(scriptMocks.getCharacters).toHaveBeenCalledTimes(1);
        expect(scriptMocks.reloadCurrentChat).not.toHaveBeenCalled();
    });

    test('submitConflictChoices invalidates and rehydrates only affected domains when choices are applied', async () => {
        const { fetchImpl, apiReadStarted, settingsSignals } = createPendingReadFetch((route) => {
            if (route === '/api/sync/v1/conflicts/resolve') {
                return jsonResponse({
                    ok: true,
                    results: [
                        { path: 'settings.json', backends: ['peer-1'], committedBackends: ['peer-1'], applied: true },
                    ],
                });
            }
            throw new Error(`Unexpected fetch: ${route}`);
        });
        globalThis.fetch = fetchImpl;

        const pendingSettingsRead = readResourceText('/api/settings/document');
        await apiReadStarted;

        const result = await submitConflictChoices([{ path: 'settings.json', choice: 'theirs', review: {} }]);
        expect(result.unapplied).toEqual([]);
        expect(settingsSignals[0]?.aborted).toBe(true);
        await expect(pendingSettingsRead).resolves.toMatchObject({ text: JSON.stringify({ fresh: true }) });
        expect(settingsSignals).toHaveLength(2);
        expect(scriptMocks.getSettings).toHaveBeenCalledTimes(1);
        expect(scriptMocks.getCharacters).not.toHaveBeenCalled();
        expect(scriptMocks.reloadCurrentChat).not.toHaveBeenCalled();
    });

    test('first readStatus establishes liveReconcileSeq baseline without rehydrating, then background increments rehydrate affected domains', async () => {
        let currentStatus = {
            conflicts: [],
            notices: [],
            backends: {},
            errors: {},
            liveReconcileSeq: 5,
            lastReconcileCategories: ['settings', 'characters', 'chats'],
            ok: true,
        };
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url) === '/api/sync/v1/status') {
                return jsonResponse(currentStatus);
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        // Initial baseline at seq=5 must NOT trigger startup rehydration.
        await readStatus();
        expect(scriptMocks.getSettings).not.toHaveBeenCalled();
        expect(scriptMocks.getCharacters).not.toHaveBeenCalled();
        expect(groupMocks.getGroups).not.toHaveBeenCalled();
        expect(scriptMocks.reloadCurrentChat).not.toHaveBeenCalled();

        // Single increment (+1) for settings only rehydrates settings.
        currentStatus = {
            ...currentStatus,
            liveReconcileSeq: 6,
            lastReconcileCategories: ['settings'],
        };
        await checkSyncStatusNow();
        expect(scriptMocks.getSettings).toHaveBeenCalledTimes(1);
        expect(scriptMocks.getCharacters).not.toHaveBeenCalled();
        expect(groupMocks.getGroups).not.toHaveBeenCalled();
        expect(scriptMocks.reloadCurrentChat).not.toHaveBeenCalled();

        // Multi-step jump (+2) conservatively rehydrates all domains.
        scriptMocks.getSettings.mockClear();
        currentStatus = {
            ...currentStatus,
            liveReconcileSeq: 8,
            lastReconcileCategories: ['settings'],
        };
        await checkSyncStatusNow();
        expect(scriptMocks.getSettings).toHaveBeenCalledTimes(1);
        expect(scriptMocks.getCharacters).toHaveBeenCalledTimes(1);
        expect(groupMocks.getGroups).toHaveBeenCalledTimes(1);
        expect(scriptMocks.reloadCurrentChat).toHaveBeenCalledTimes(1);

        // Server restart lowering seq below baseline re-baselines without rehydrating.
        scriptMocks.getSettings.mockClear();
        scriptMocks.getCharacters.mockClear();
        groupMocks.getGroups.mockClear();
        scriptMocks.reloadCurrentChat.mockClear();
        currentStatus = {
            ...currentStatus,
            liveReconcileSeq: 1,
            lastReconcileCategories: ['characters'],
        };
        await checkSyncStatusNow();
        expect(scriptMocks.getSettings).not.toHaveBeenCalled();
        expect(scriptMocks.getCharacters).not.toHaveBeenCalled();
        expect(groupMocks.getGroups).not.toHaveBeenCalled();
        expect(scriptMocks.reloadCurrentChat).not.toHaveBeenCalled();
    });

    test('manual syncNow advances liveReconcileSeq watermark so the trailing status refresh does not rehydrate twice', async () => {
        let serverSeq = 2;
        globalThis.fetch = jest.fn(async (url) => {
            const route = String(url);
            if (route === '/api/sync/v1/status') {
                return jsonResponse({
                    conflicts: [],
                    notices: [],
                    backends: {},
                    errors: {},
                    liveReconcileSeq: serverSeq,
                    lastReconcileCategories: ['settings', 'characters', 'chats'],
                    ok: true,
                });
            }
            if (route === '/api/sync/v1/backends') {
                return jsonResponse({
                    backends: { 'peer-1': { kind: 'lan', label: 'Peer 1', categories: ['settings', 'characters', 'chats'] } },
                    running: {},
                    device: { label: 'Local' },
                    schedule: { idleSeconds: 60, pollSeconds: 300 },
                });
            }
            if (route === '/api/sync/v1/backends/peer-1/sync') {
                serverSeq = 3;
                return jsonResponse({
                    ok: true,
                    lastSync: { at: Date.now(), head: 'd'.repeat(40), mergeCase: 'fast-forward', stalled: null, error: null },
                    conflicts: 0,
                    pendingConflicts: 0,
                    stalled: null,
                    liveReconcileSeq: serverSeq,
                    lastReconcileCategories: ['settings', 'characters', 'chats'],
                });
            }
            throw new Error(`Unexpected fetch: ${route}`);
        });

        // Establish initial baseline at seq=2.
        await readStatus();
        expect(scriptMocks.getSettings).not.toHaveBeenCalled();

        // Manual syncNow moves serverSeq to 3 and runs trailing checkSyncStatusNow().
        const source = makeSource(['settings', 'characters', 'chats']);
        await source.syncNow('peer-1');

        expect(scriptMocks.getSettings).toHaveBeenCalledTimes(1);
        expect(scriptMocks.getCharacters).toHaveBeenCalledTimes(1);
        expect(groupMocks.getGroups).toHaveBeenCalledTimes(1);
        expect(scriptMocks.reloadCurrentChat).toHaveBeenCalledTimes(1);
    });

    test('defers sync rehydration while generation or streaming is active and replays accumulated categories once settled', async () => {
        let currentStatus = {
            conflicts: [],
            notices: [],
            backends: {},
            errors: {},
            liveReconcileSeq: 10,
            lastReconcileCategories: ['settings'],
            ok: true,
        };
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url) === '/api/sync/v1/status') {
                return jsonResponse(currentStatus);
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        await readStatus();

        setIsSendPress(true);
        setStreamingProcessor({ active: true });

        currentStatus = {
            ...currentStatus,
            liveReconcileSeq: 11,
            lastReconcileCategories: ['settings', 'worlds', 'chats'],
        };
        await checkSyncStatusNow();

        // Immediate chat-state and preset-state cache invalidation runs, while full rehydration waits for generation to settle.
        expect(scriptMocks.invalidateChatStateCache).toHaveBeenCalledTimes(1);
        expect(scriptMocks.invalidatePresetStateCache).toHaveBeenCalledTimes(1);
        expect(scriptMocks.getSettings).not.toHaveBeenCalled();
        expect(scriptMocks.syncAfterBatchLorebooksMutated).not.toHaveBeenCalled();
        expect(scriptMocks.reloadCurrentChat).not.toHaveBeenCalled();

        // Clearing is_send_press alone while streamingProcessor is still active keeps rehydration deferred.
        setIsSendPress(false);
        await Promise.resolve();
        expect(scriptMocks.getSettings).not.toHaveBeenCalled();

        // Once streamingProcessor settles too, accumulated domains rehydrate automatically.
        setStreamingProcessor(null);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(scriptMocks.getSettings).toHaveBeenCalledTimes(1);
        expect(scriptMocks.syncAfterBatchLorebooksMutated).toHaveBeenCalledTimes(1);
        expect(scriptMocks.getCharacters).toHaveBeenCalledTimes(1);
        expect(groupMocks.getGroups).toHaveBeenCalledTimes(1);
        expect(scriptMocks.reloadCurrentChat).toHaveBeenCalledTimes(1);

        // Subsequent poll at the same seq does not rehydrate a second time.
        scriptMocks.getSettings.mockClear();
        scriptMocks.syncAfterBatchLorebooksMutated.mockClear();
        scriptMocks.getCharacters.mockClear();
        groupMocks.getGroups.mockClear();
        scriptMocks.reloadCurrentChat.mockClear();
        await checkSyncStatusNow();
        expect(scriptMocks.getSettings).not.toHaveBeenCalled();
        expect(scriptMocks.syncAfterBatchLorebooksMutated).not.toHaveBeenCalled();
        expect(scriptMocks.reloadCurrentChat).not.toHaveBeenCalled();
    });

    test('submitConflictChoices on worldbook paths refreshes worldbook list and evicts cached lorebooks', async () => {
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url) === '/api/sync/v1/conflicts/resolve') {
                return jsonResponse({
                    ok: true,
                    liveReconcileSeq: 4,
                    results: [
                        { path: 'worlds/FantasyLore.json', backends: ['peer-1'], committedBackends: ['peer-1'], applied: true },
                    ],
                });
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const result = await submitConflictChoices([{ path: 'worlds/FantasyLore.json', choice: 'theirs', review: {} }]);
        expect(result.unapplied).toEqual([]);
        expect(scriptMocks.syncAfterBatchLorebooksMutated).toHaveBeenCalledTimes(1);
        expect(scriptMocks.getCharacters).toHaveBeenCalledTimes(1);
        expect(scriptMocks.getSettings).not.toHaveBeenCalled();
    });

    test('createPreviewCache evicts failed blob fetches so retries succeed', async () => {
        let attempts = 0;
        globalThis.fetch = jest.fn(async () => {
            attempts += 1;
            if (attempts === 1) {
                return { ok: false, status: 502 };
            }
            const recoveredBlob = { size: 9, label: 'recovered' };
            return {
                ok: true,
                status: 200,
                blob: async () => recoveredBlob,
            };
        });

        const cache = createPreviewCache();
        await expect(cache.blob('peer-1', 'oid-1')).rejects.toThrow('HTTP 502');
        const recovered = await cache.blob('peer-1', 'oid-1');
        expect(recovered).toEqual({ size: 9, label: 'recovered' });
        expect(attempts).toBe(2);
    });

    function createDomainScopedPendingFetch() {
        const attemptsByRoute = new Map();
        const waitersByRoute = new Map();

        const notifyWaiters = (route, count) => {
            const waiters = waitersByRoute.get(route);
            if (!waiters) return;
            const remaining = [];
            for (const waiter of waiters) {
                if (count >= waiter.count) waiter.resolve();
                else remaining.push(waiter);
            }
            if (remaining.length) waitersByRoute.set(route, remaining);
            else waitersByRoute.delete(route);
        };

        const attempts = (route) => attemptsByRoute.get(route) || [];
        const waitForAttempt = (route, count = 1) => {
            if (attempts(route).length >= count) {
                return Promise.resolve();
            }
            return new Promise((resolve) => {
                const list = waitersByRoute.get(route) || [];
                list.push({ count, resolve });
                waitersByRoute.set(route, list);
            });
        };

        const fetchImpl = jest.fn(async (url, init = {}) => {
            const route = String(url);
            if (route === '/api/bootstrap/metadata') {
                return jsonResponse({ account: 'default-user' });
            }
            return new Promise((resolve, reject) => {
                const list = attemptsByRoute.get(route) || [];
                const record = {
                    resolve: (body) => resolve(jsonResponse(body)),
                    aborted: false,
                    signal: init.signal,
                };
                list.push(record);
                attemptsByRoute.set(route, list);
                notifyWaiters(route, list.length);
                init.signal?.addEventListener('abort', () => {
                    record.aborted = true;
                    reject(new DOMException('Aborted', 'AbortError'));
                }, { once: true });
            });
        });

        const resolveRoute = (route, body = { ok: true }) => {
            const list = attempts(route);
            list[list.length - 1]?.resolve(body);
        };

        return { fetchImpl, attempts, waitForStarted: (route) => waitForAttempt(route, 1), waitForAttempt, resolveRoute };
    }

    test('domain-scoped sync for worlds only invalidates worldinfo reads and leaves presets, characters, chats, and settings in flight', async () => {
        const { fetchImpl, attempts, waitForStarted, waitForAttempt, resolveRoute } = createDomainScopedPendingFetch();
        globalThis.fetch = fetchImpl;

        const wiGetUrl = '/api/worldinfo/get?account=default-user&name=FantasyLore';
        const wiListUrl = '/api/worldinfo/list?account=default-user';
        const openaiPresetUrl = '/api/presets/envelope?account=default-user&apiId=openai&name=Default';
        const chatStateUrl = '/api/chats/state/get?account=default-user&namespace=rpg';
        const settingsUrl = '/api/settings/document';
        const charFieldsUrl = '/api/characters/fields?account=default-user&avatar=alice.png&mode=grouped';

        const pendingWiGet = readResourceText(wiGetUrl);
        const pendingWiList = readResourceText(wiListUrl);
        const pendingOpenAiPreset = readResourceText(openaiPresetUrl);
        const pendingChatState = readResourceText(chatStateUrl);
        const pendingSettings = readResourceText(settingsUrl);
        const pendingChar = loadCharacterResource('alice.png');

        await Promise.all([
            waitForStarted(wiGetUrl),
            waitForStarted(wiListUrl),
            waitForStarted(openaiPresetUrl),
            waitForStarted(chatStateUrl),
            waitForStarted(settingsUrl),
            waitForStarted(charFieldsUrl),
        ]);

        await invalidateAndRehydrateAfterSyncWrite({ categories: ['worlds'] });

        await Promise.all([
            waitForAttempt(wiGetUrl, 2),
            waitForAttempt(wiListUrl, 2),
        ]);
        expect(attempts(wiGetUrl)[0].aborted).toBe(true);
        expect(attempts(wiListUrl)[0].aborted).toBe(true);
        resolveRoute(wiGetUrl, { entries: { fresh: true } });
        resolveRoute(wiListUrl, { names: ['FantasyLore'] });
        await expect(pendingWiGet).resolves.toMatchObject({ text: JSON.stringify({ entries: { fresh: true } }) });
        await expect(pendingWiList).resolves.toMatchObject({ text: JSON.stringify({ names: ['FantasyLore'] }) });

        // Unrelated domains stay alive on their original attempt and resolve cleanly.
        expect(attempts(openaiPresetUrl)).toHaveLength(1);
        expect(attempts(chatStateUrl)).toHaveLength(1);
        expect(attempts(settingsUrl)).toHaveLength(1);
        resolveRoute(openaiPresetUrl, { core: {} });
        resolveRoute(chatStateUrl, { value: {} });
        resolveRoute(settingsUrl, { settings: {} });
        await expect(pendingOpenAiPreset).resolves.toMatchObject({ text: JSON.stringify({ core: {} }) });
        await expect(pendingChatState).resolves.toMatchObject({ text: JSON.stringify({ value: {} }) });
        await expect(pendingSettings).resolves.toMatchObject({ text: JSON.stringify({ settings: {} }) });

        // Character resource read was not aborted by worlds-only sync.
        expect(attempts(charFieldsUrl)[0]?.aborted).toBe(false);
        resetResourceReads();
        await expect(pendingChar).rejects.toMatchObject({ name: 'AbortError' });
    });

    test('domain-scoped sync for openai-presets only invalidates openai preset reads and preset state cache without aborting other preset APIs or unrelated domains', async () => {
        const { fetchImpl, attempts, waitForStarted, waitForAttempt, resolveRoute } = createDomainScopedPendingFetch();
        globalThis.fetch = fetchImpl;

        const openaiEnvUrl = '/api/presets/envelope?account=default-user&apiId=openai&name=Default';
        const openaiListUrl = '/api/presets/list?account=default-user&apiId=openai';
        const novelEnvUrl = '/api/presets/envelope?account=default-user&apiId=novel&name=Story';
        const instructEnvUrl = '/api/presets/envelope?account=default-user&apiId=instruct&name=ChatML';
        const wiGetUrl = '/api/worldinfo/get?account=default-user&name=FantasyLore';
        const chatStateUrl = '/api/chats/state/get?account=default-user&namespace=rpg';
        const charFieldsUrl = '/api/characters/fields?account=default-user&avatar=alice.png&mode=grouped';

        const pendingOpenAiEnv = readResourceText(openaiEnvUrl);
        const pendingOpenAiList = readResourceText(openaiListUrl);
        const pendingNovelEnv = readResourceText(novelEnvUrl);
        const pendingInstructEnv = readResourceText(instructEnvUrl);
        const pendingWiGet = readResourceText(wiGetUrl);
        const pendingChatState = readResourceText(chatStateUrl);
        const pendingChar = loadCharacterResource('alice.png');

        await Promise.all([
            waitForStarted(openaiEnvUrl),
            waitForStarted(openaiListUrl),
            waitForStarted(novelEnvUrl),
            waitForStarted(instructEnvUrl),
            waitForStarted(wiGetUrl),
            waitForStarted(chatStateUrl),
            waitForStarted(charFieldsUrl),
        ]);

        await invalidateAndRehydrateAfterSyncWrite({ categories: ['openai-presets'] });

        await Promise.all([
            waitForAttempt(openaiEnvUrl, 2),
            waitForAttempt(openaiListUrl, 2),
        ]);
        expect(attempts(openaiEnvUrl)[0].aborted).toBe(true);
        expect(attempts(openaiListUrl)[0].aborted).toBe(true);
        expect(scriptMocks.invalidatePresetStateCache).toHaveBeenCalledTimes(1);
        resolveRoute(openaiEnvUrl, { core: { api: 'openai-fresh' } });
        resolveRoute(openaiListUrl, { names: ['Default'] });
        await expect(pendingOpenAiEnv).resolves.toMatchObject({ text: JSON.stringify({ core: { api: 'openai-fresh' } }) });
        await expect(pendingOpenAiList).resolves.toMatchObject({ text: JSON.stringify({ names: ['Default'] }) });

        // Non-openai presets and unrelated domains remain intact on their original attempt.
        expect(attempts(novelEnvUrl)).toHaveLength(1);
        expect(attempts(instructEnvUrl)).toHaveLength(1);
        expect(attempts(wiGetUrl)).toHaveLength(1);
        expect(attempts(chatStateUrl)).toHaveLength(1);
        resolveRoute(novelEnvUrl, { core: { api: 'novel' } });
        resolveRoute(instructEnvUrl, { core: { api: 'instruct' } });
        resolveRoute(wiGetUrl, { entries: {} });
        resolveRoute(chatStateUrl, { value: {} });
        await expect(pendingNovelEnv).resolves.toMatchObject({ text: JSON.stringify({ core: { api: 'novel' } }) });
        await expect(pendingInstructEnv).resolves.toMatchObject({ text: JSON.stringify({ core: { api: 'instruct' } }) });
        await expect(pendingWiGet).resolves.toMatchObject({ text: JSON.stringify({ entries: {} }) });
        await expect(pendingChatState).resolves.toMatchObject({ text: JSON.stringify({ value: {} }) });
        expect(attempts(charFieldsUrl)[0]?.aborted).toBe(false);

        resetResourceReads();
        await expect(pendingChar).rejects.toMatchObject({ name: 'AbortError' });
    });

    test('full sync with categories: null and paths: null invalidates all domains and character resources', async () => {
        const { fetchImpl, attempts, waitForStarted, waitForAttempt, resolveRoute } = createDomainScopedPendingFetch();
        globalThis.fetch = fetchImpl;

        const wiGetUrl = '/api/worldinfo/get?account=default-user&name=FantasyLore';
        const openaiEnvUrl = '/api/presets/envelope?account=default-user&apiId=openai&name=Default';
        const novelEnvUrl = '/api/presets/envelope?account=default-user&apiId=novel&name=Story';
        const chatStateUrl = '/api/chats/state/get?account=default-user&namespace=rpg';
        const settingsUrl = '/api/settings/document';
        const charFieldsUrl = '/api/characters/fields?account=default-user&avatar=alice.png&mode=grouped';

        const pendingWiGet = readResourceText(wiGetUrl);
        const pendingOpenAiEnv = readResourceText(openaiEnvUrl);
        const pendingNovelEnv = readResourceText(novelEnvUrl);
        const pendingChatState = readResourceText(chatStateUrl);
        const pendingSettings = readResourceText(settingsUrl);
        const pendingChar = loadCharacterResource('alice.png');

        await Promise.all([
            waitForStarted(wiGetUrl),
            waitForStarted(openaiEnvUrl),
            waitForStarted(novelEnvUrl),
            waitForStarted(chatStateUrl),
            waitForStarted(settingsUrl),
            waitForStarted(charFieldsUrl),
        ]);

        await invalidateAndRehydrateAfterSyncWrite({ categories: null, paths: null });

        await expect(pendingChar).rejects.toMatchObject({ name: 'AbortError' });
        expect(attempts(charFieldsUrl)).toHaveLength(1);
        expect(attempts(charFieldsUrl)[0].aborted).toBe(true);

        const singleUrlReads = [
            [wiGetUrl, pendingWiGet, { entries: { v: 2 } }],
            [openaiEnvUrl, pendingOpenAiEnv, { core: { v: 2 } }],
            [novelEnvUrl, pendingNovelEnv, { core: { v: 2 } }],
            [chatStateUrl, pendingChatState, { value: { v: 2 } }],
            [settingsUrl, pendingSettings, { settings: { v: 2 } }],
        ];
        await Promise.all(singleUrlReads.map(([url]) => waitForAttempt(url, 2)));
        for (const [url, promise, body] of singleUrlReads) {
            expect(attempts(url)[0].aborted).toBe(true);
            resolveRoute(url, body);
            await expect(promise).resolves.toMatchObject({ text: JSON.stringify(body) });
        }
    });
});
