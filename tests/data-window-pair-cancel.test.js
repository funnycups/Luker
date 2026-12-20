/**
 * @jest-environment jsdom
 */
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

jest.unstable_mockModule('../public/script.js', () => ({
    characters: [],
    confirmChatSwitchGuard: jest.fn(async () => true),
    getCharacters: jest.fn(async () => {}),
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    openCharacterChat: jest.fn(async () => {}),
    selectCharacterById: jest.fn(async () => {}),
}));

jest.unstable_mockModule('../public/scripts/group-chats.js', () => ({
    getGroups: jest.fn(async () => {}),
    groups: [],
    openGroupById: jest.fn(async () => {}),
    openGroupChat: jest.fn(async () => {}),
    selected_group: null,
}));

let DataPages;
let createSyncSource;
let buildPairLink;

beforeAll(async () => {
    ({ DataPages } = await import('../public/scripts/data-window.js'));
    ({ createSyncSource } = await import('../public/scripts/data-window-sync.js'));
    ({ buildPairLink } = await import('../public/scripts/lan-sync.js'));
});

function createProviderWithSyncSource(stateOverrides = {}) {
    const state = {
        handle: 'alice',
        isAdmin: true,
        available: true,
        unavailableReason: '',
        statusError: false,
        listError: false,
        device: { label: 'Phone', placeholder: 'Phone' },
        schedule: { idle: 60, poll: 300 },
        syncCategories: [
            ['Characters & chats', [['worlds', 'Worlds', false, 'World books', []]]],
        ],
        backupCategories: [],
        backends: [],
        conflicts: [],
        notices: [],
        lanListener: null,
        ...stateOverrides,
    };
    const subs = new Set();
    const emit = () => {
        for (const fn of subs) fn();
    };
    const syncSource = createSyncSource(state, emit);
    return {
        snapshot: () => state,
        subscribe: (fn) => {
            subs.add(fn);
            return () => subs.delete(fn);
        },
        currentHandle: () => 'alice',
        acceptPair: (args) => syncSource.acceptPair(args),
        parsePairLink: (link) => syncSource.parsePairLink(link),
        refreshBackends: () => syncSource.refreshBackends(),
        isBusy: () => false,
    };
}

function createHangingAcceptFetch() {
    const calls = [];
    const fetchMock = jest.fn((url, init = {}) => {
        const route = String(url);
        if (route === '/api/users/me') {
            return Promise.resolve({
                ok: true,
                status: 200,
                json: async () => ({ handle: 'alice' }),
            });
        }
        if (route === '/api/sync/v1/pair/accept') {
            calls.push({ url: route, init });
            return new Promise((_resolve, reject) => {
                const onAbort = () => {
                    const err = new Error('The operation was aborted.');
                    err.name = 'AbortError';
                    reject(err);
                };
                if (init.signal?.aborted) {
                    onAbort();
                    return;
                }
                init.signal?.addEventListener('abort', onAbort, { once: true });
            });
        }
        return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({}),
        });
    });
    return { fetchMock, calls };
}

describe('DataPages in-flight pairing cancellation', () => {
    const originalFetch = globalThis.fetch;
    let openWindows = [];

    beforeEach(() => {
        document.body.innerHTML = '';
        openWindows = [];
    });

    afterEach(() => {
        while (openWindows.length) {
            openWindows.pop().destroy();
        }
        globalThis.fetch = originalFetch;
    });

    function mountPairExistWindow(link) {
        const root = document.createElement('div');
        document.body.appendChild(root);
        const provider = createProviderWithSyncSource();
        const win = new DataPages(root, provider, { tab: 'sync', handle: 'alice' });
        openWindows.push(win);
        win.render();
        win.push('pairExist');
        const linkInput = root.querySelector('[data-model="top.form.link"]');
        linkInput.value = link;
        linkInput.dispatchEvent(new Event('input', { bubbles: true }));
        return { root, win };
    }

    test('clicking Cancel aborts POST /api/sync/v1/pair/accept, exits busy mode without error, and preserves the pairing link', async () => {
        const { fetchMock, calls } = createHangingAcceptFetch();
        globalThis.fetch = fetchMock;

        const link = buildPairLink({
            peerId: 'alice@01020304',
            peerBaseUrl: 'http://192.168.1.50:8000',
            label: 'Desktop',
            categories: ['worlds'],
            pairCode: 'a'.repeat(64),
        });
        const { root } = mountPairExistWindow(link);

        expect(root.querySelector('[data-act="pair-cancel"]')).toBeNull();
        root.querySelector('[data-act="pair-accept"]').click();

        await new Promise(resolve => setTimeout(resolve, 0));
        expect(calls).toHaveLength(1);
        expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
        expect(calls[0].init.signal.aborted).toBe(false);

        const cancelBtn = root.querySelector('[data-act="pair-cancel"]');
        expect(cancelBtn).not.toBeNull();
        expect(root.querySelector('[data-act="pair-accept"]').classList.contains('busy')).toBe(true);

        cancelBtn.click();
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(calls[0].init.signal.aborted).toBe(true);
        expect(root.querySelector('[data-act="pair-cancel"]')).toBeNull();
        expect(root.querySelector('[data-act="pair-accept"]').classList.contains('busy')).toBe(false);
        expect(root.querySelector('.dw-err')).toBeNull();
        expect(root.querySelector('[data-model="top.form.link"]').value).toBe(link);
    });

    test('navigating back or destroying the window while pairing is in flight aborts the pending request', async () => {
        const { fetchMock, calls } = createHangingAcceptFetch();
        globalThis.fetch = fetchMock;

        const link = buildPairLink({
            peerId: 'alice@01020304',
            peerBaseUrl: 'http://192.168.1.50:8000',
            label: 'Desktop',
            categories: ['worlds'],
            pairCode: 'b'.repeat(64),
        });
        const { root, win } = mountPairExistWindow(link);

        root.querySelector('[data-act="pair-accept"]').click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(calls).toHaveLength(1);
        expect(calls[0].init.signal?.aborted).toBe(false);

        root.querySelector('[data-act="back"]').click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(calls[0].init.signal?.aborted).toBe(true);

        // Re-enter pairExist and test destroy()
        win.push('pairExist');
        const linkInput = root.querySelector('[data-model="top.form.link"]');
        linkInput.value = link;
        linkInput.dispatchEvent(new Event('input', { bubbles: true }));
        root.querySelector('[data-act="pair-accept"]').click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(calls).toHaveLength(2);
        expect(calls[1].init.signal?.aborted).toBe(false);

        win.destroy();
        expect(calls[1].init.signal?.aborted).toBe(true);
    });
});
