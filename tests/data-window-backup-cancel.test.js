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

jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null },
    POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 },
    Popup: class {},
    callGenericPopup: jest.fn(async () => 1),
}));

jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    debounce: (fn) => fn,
}));

jest.unstable_mockModule('../public/scripts/sync-status.js', () => ({
    resetLiveReconcileSeqTracking: jest.fn(),
}));

let DataPages;
let createBackupSource;

beforeAll(async () => {
    globalThis.jQuery = () => {};
    ({ DataPages } = await import('../public/scripts/data-window.js'));
    ({ createBackupSource } = await import('../public/scripts/data-window-backup.js'));
});

function createProviderWithBackupSource() {
    const state = {
        handle: 'alice',
        isAdmin: false,
        available: true,
        unavailableReason: '',
        statusError: false,
        listError: false,
        device: { label: 'Laptop', placeholder: 'Laptop' },
        schedule: { idle: 60, poll: 300 },
        syncCategories: [],
        backupCategories: [],
        backends: [],
        conflicts: [],
        notices: [],
        lanListener: null,
    };
    const subs = new Set();
    const emit = () => {
        for (const fn of subs) fn();
    };
    const backupSource = createBackupSource(state, emit, { handle: 'alice' });
    return {
        ...backupSource,
        snapshot: () => state,
        subscribe: (fn) => {
            subs.add(fn);
            return () => subs.delete(fn);
        },
        isBusy: () => false,
    };
}

describe('DataPages backup download cancellation', () => {
    const originalFetch = globalThis.fetch;
    let origAnchorClick;
    let openWindows = [];

    beforeEach(() => {
        document.body.innerHTML = '';
        openWindows = [];
        origAnchorClick = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {};
    });

    afterEach(() => {
        while (openWindows.length) {
            openWindows.pop().destroy();
        }
        globalThis.fetch = originalFetch;
        HTMLAnchorElement.prototype.click = origAnchorClick;
    });

    test('renders a Cancel button while backup is running, aborts status polling, and notifies the server cancel endpoint', async () => {
        const statusCalls = [];
        const cancelCalls = [];
        const ticket = 'f'.repeat(64);
        globalThis.fetch = jest.fn((url, init = {}) => {
            if (url === '/api/users/backup/ticket') {
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ticket,
                        downloadUrl: `/api/users/backup/download/${ticket}`,
                        statusUrl: `/api/users/backup/ticket/${ticket}`,
                        cancelUrl: `/api/users/backup/ticket/${ticket}/cancel`,
                        fileName: 'alice-2026.zip',
                    }),
                    clone() {
                        return this;
                    },
                });
            }
            if (url === `/api/users/backup/ticket/${ticket}/cancel`) {
                cancelCalls.push({ url, init });
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    json: async () => ({ status: 'aborted', bytesWritten: 0, fileName: 'alice-2026.zip', error: null }),
                    clone() {
                        return this;
                    },
                });
            }
            if (url === `/api/users/backup/ticket/${ticket}`) {
                statusCalls.push({ url, init });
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
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const root = document.createElement('div');
        document.body.appendChild(root);
        const provider = createProviderWithBackupSource();
        const win = new DataPages(root, provider, { tab: 'backup', handle: 'alice' });
        openWindows.push(win);
        win.render();

        expect(root.querySelector('[data-act="backup-cancel"]')).toBeNull();
        root.querySelector('[data-act="backup-go"]').click();

        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(statusCalls).toHaveLength(1);
        expect(statusCalls[0].init.signal).toBeInstanceOf(AbortSignal);
        expect(statusCalls[0].init.signal.aborted).toBe(false);

        const cancelBtn = root.querySelector('[data-act="backup-cancel"]');
        expect(cancelBtn).not.toBeNull();
        expect(root.querySelector('[data-act="backup-go"]').classList.contains('busy')).toBe(true);

        cancelBtn.click();
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(statusCalls[0].init.signal.aborted).toBe(true);
        expect(cancelCalls).toHaveLength(1);
        expect(cancelCalls[0].init.method).toBe('POST');
        expect(root.querySelector('[data-act="backup-cancel"]')).toBeNull();
        expect(root.querySelector('[data-act="backup-go"]').classList.contains('busy')).toBe(false);
        expect(root.querySelector('.dw-banner.error')).toBeNull();
    });
});
