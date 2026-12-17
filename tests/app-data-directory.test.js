/**
 * @jest-environment jsdom
 */
import fs from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
    chooseNativeDataDirectory,
    DATA_DIRECTORY_RESULT_EVENT,
    getNativeDataDirectoryBridge,
    normalizeDataDirectoryInfo,
    openNativeDataDirectory,
    readNativeDataDirectory,
} from '../public/scripts/app-data-directory.js';

let mockIsAdmin = true;

jest.unstable_mockModule('fflate', () => ({
    gzipSync: () => new Uint8Array(),
    gzip: () => new Uint8Array(),
    unzlibSync: () => new Uint8Array(),
    strFromU8: () => '',
    strToU8: () => new Uint8Array(),
    default: {},
}));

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
    POPUP_TYPE: { CROP: 0 },
    callGenericPopup: jest.fn(async () => null),
}));

jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    ensureImageFormatSupported: jest.fn(async (file) => file),
    getBase64Async: jest.fn(async () => ''),
    humanFileSize: jest.fn((bytes) => `${bytes} B`),
}));

jest.unstable_mockModule('../public/scripts/storage-inspector.js', () => ({
    mountStorageInspector: jest.fn(async () => {}),
    createStorageInspector: jest.fn(() => ({ init: async () => {} })),
}));

jest.unstable_mockModule('../public/scripts/browser-storage-inspector.js', () => ({
    BrowserProvider: class {},
    BrowserMutator: class {},
}));

jest.unstable_mockModule('../public/scripts/account-admin.js', () => ({
    AdminPages: class {
        owns() { return false; }
        destroy() {}
        afterRender() {}
    },
}));

jest.unstable_mockModule('../public/scripts/data-window-provider.js', () => ({
    createLukerProvider: jest.fn(),
}));

jest.unstable_mockModule('../public/scripts/user.js', () => ({
    accountsEnabled: true,
    currentUser: { handle: 'alice', name: 'Alice', avatar: '', admin: true, created: Date.now(), password: false },
    fetchSnapshotContent: jest.fn(async () => ''),
    fetchSnapshots: jest.fn(async () => []),
    getCurrentUser: jest.fn(async () => ({})),
    isAdmin: () => mockIsAdmin,
    requestChangeAvatar: jest.fn(async () => {}),
    requestChangeName: jest.fn(async () => {}),
    requestChangePassword: jest.fn(async () => {}),
    requestMakeSnapshot: jest.fn(async () => {}),
    requestResetCode: jest.fn(async () => {}),
    requestResetEverything: jest.fn(async () => {}),
    requestResetSettings: jest.fn(async () => {}),
    requestRestoreSnapshot: jest.fn(async () => {}),
}));

let AccountWindow;

beforeAll(async () => {
    ({ AccountWindow } = await import('../public/scripts/account-window.js'));
});

function createTrackedEventTarget() {
    const target = new EventTarget();
    const activeListeners = new Map();
    const origAdd = target.addEventListener.bind(target);
    const origRemove = target.removeEventListener.bind(target);

    target.addEventListener = (type, listener, options) => {
        if (!activeListeners.has(type)) {
            activeListeners.set(type, new Set());
        }
        const wrapped = (event) => {
            if (options && typeof options === 'object' && options.once) {
                activeListeners.get(type)?.delete(listener);
            }
            listener(event);
        };
        listener.__trackedWrapped = wrapped;
        activeListeners.get(type).add(listener);
        return origAdd(type, wrapped, options);
    };

    target.removeEventListener = (type, listener, options) => {
        activeListeners.get(type)?.delete(listener);
        return origRemove(type, listener?.__trackedWrapped || listener, options);
    };

    target.activeListenerCount = (type) => activeListeners.get(type)?.size || 0;
    return target;
}

function createAccountProvider() {
    const state = {
        handle: 'alice',
        isAdmin: true,
        available: true,
        unavailableReason: '',
        statusError: false,
        listError: false,
        device: { label: 'Device', placeholder: 'Device' },
        schedule: { idle: 60, poll: 300 },
        syncCategories: [],
        backupCategories: [],
        backends: [],
        conflicts: [],
        notices: [],
        lanListener: null,
    };
    return {
        snapshot: () => state,
        subscribe: () => () => {},
        currentHandle: () => 'alice',
    };
}

async function flushMicrotasks() {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
}

describe('DATA_DIRECTORY_RESULT_EVENT', () => {
    it('matches the native Android CustomEvent name', () => {
        expect(DATA_DIRECTORY_RESULT_EVENT).toBe('luker:data-directory-result');
    });
});

describe('getNativeDataDirectoryBridge', () => {
    it('returns null in plain browsers or when getDataDirectory is absent', () => {
        expect(getNativeDataDirectoryBridge({})).toBeNull();
        expect(getNativeDataDirectoryBridge({ LukerDesktop: {} })).toBeNull();
        expect(getNativeDataDirectoryBridge({ LukerAndroid: { chooseDataDirectory: jest.fn() } })).toBeNull();
        expect(getNativeDataDirectoryBridge({ LukerIOS: { openDataDirectory: jest.fn() } })).toBeNull();
    });

    it('resolves desktop, android, and ios bridges when getDataDirectory is a function', () => {
        const android = { getDataDirectory: jest.fn() };
        const ios = { getDataDirectory: jest.fn() };
        const desktop = { getDataDirectory: jest.fn() };

        expect(getNativeDataDirectoryBridge({ LukerDesktop: desktop })).toEqual({ kind: 'desktop', bridge: desktop });
        expect(getNativeDataDirectoryBridge({ LukerAndroid: android })).toEqual({ kind: 'android', bridge: android });
        expect(getNativeDataDirectoryBridge({ LukerIOS: ios })).toEqual({ kind: 'ios', bridge: ios });
    });

    it('checks bridges in android, ios, desktop order', () => {
        const android = { getDataDirectory: jest.fn() };
        const ios = { getDataDirectory: jest.fn() };
        const desktop = { getDataDirectory: jest.fn() };

        expect(getNativeDataDirectoryBridge({
            LukerAndroid: android,
            LukerIOS: ios,
            LukerDesktop: desktop,
        })).toEqual({ kind: 'android', bridge: android });

        expect(getNativeDataDirectoryBridge({
            LukerIOS: ios,
            LukerDesktop: desktop,
        })).toEqual({ kind: 'ios', bridge: ios });
    });
});

describe('readNativeDataDirectory', () => {
    it('returns null in a plain browser', async () => {
        await expect(readNativeDataDirectory({})).resolves.toBeNull();
    });

    it('normalizes LukerDesktop Promise payload and respects locked state', async () => {
        const unlockedWin = {
            LukerDesktop: {
                getDataDirectory: async () => ({ path: '/tmp/luker', locked: false }),
                chooseDataDirectory: jest.fn(),
            },
        };
        await expect(readNativeDataDirectory(unlockedWin)).resolves.toEqual({
            path: '/tmp/luker',
            displayPath: '/tmp/luker',
            usesLocalRuntime: true,
            locked: false,
            canChoose: true,
            canOpen: false,
        });

        const lockedWin = {
            LukerDesktop: {
                getDataDirectory: async () => ({ path: '/srv/luker', locked: true }),
                chooseDataDirectory: jest.fn(),
            },
        };
        await expect(readNativeDataDirectory(lockedWin)).resolves.toEqual({
            path: '/srv/luker',
            displayPath: '/srv/luker',
            usesLocalRuntime: true,
            locked: true,
            canChoose: true,
            canOpen: false,
        });
    });

    it('parses LukerAndroid JSON string payload for local and remote/Lite modes', async () => {
        const localWin = {
            LukerAndroid: {
                getDataDirectory: () => JSON.stringify({
                    path: '/storage/emulated/0/Luker',
                    usesLocalRuntime: true,
                    locked: false,
                }),
                chooseDataDirectory: jest.fn(),
            },
        };
        await expect(readNativeDataDirectory(localWin)).resolves.toEqual({
            path: '/storage/emulated/0/Luker',
            displayPath: '/storage/emulated/0/Luker',
            usesLocalRuntime: true,
            locked: false,
            canChoose: true,
            canOpen: false,
        });

        const remoteLiteWin = {
            LukerAndroid: {
                getDataDirectory: () => JSON.stringify({
                    path: '/data/user/0/moe.cups.luker/files/luker',
                    usesLocalRuntime: false,
                    locked: false,
                    canChoose: true,
                    canOpen: true,
                }),
                chooseDataDirectory: jest.fn(),
                openDataDirectory: jest.fn(),
            },
        };
        await expect(readNativeDataDirectory(remoteLiteWin)).resolves.toEqual({
            path: '/data/user/0/moe.cups.luker/files/luker',
            displayPath: '/data/user/0/moe.cups.luker/files/luker',
            usesLocalRuntime: false,
            locked: false,
            canChoose: false,
            canOpen: false,
        });
    });

    it('normalizes LukerIOS Promise payload with displayPath and remote/Lite suppression', async () => {
        const localWin = {
            LukerIOS: {
                getDataDirectory: async () => ({
                    path: '/var/mobile/Containers/Data/Application/123/Documents',
                    displayPath: 'Files → On My iPhone → Luker',
                    usesLocalRuntime: true,
                    locked: false,
                }),
                openDataDirectory: jest.fn(),
            },
        };
        await expect(readNativeDataDirectory(localWin)).resolves.toEqual({
            path: '/var/mobile/Containers/Data/Application/123/Documents',
            displayPath: 'Files → On My iPhone → Luker',
            usesLocalRuntime: true,
            locked: false,
            canChoose: false,
            canOpen: true,
        });

        const remoteLiteWin = {
            LukerIOS: {
                getDataDirectory: async () => ({
                    path: '/var/mobile/Containers/Data/Application/123/Documents',
                    displayPath: 'Files → On My iPhone → Luker',
                    usesLocalRuntime: false,
                    canOpen: true,
                }),
                openDataDirectory: jest.fn(),
            },
        };
        await expect(readNativeDataDirectory(remoteLiteWin)).resolves.toEqual({
            path: '/var/mobile/Containers/Data/Application/123/Documents',
            displayPath: 'Files → On My iPhone → Luker',
            usesLocalRuntime: false,
            locked: false,
            canChoose: false,
            canOpen: false,
        });
    });

    it('preserves string and truthy non-string error fields and omits falsy errors', async () => {
        const androidBridge = {
            getDataDirectory: jest.fn(() => JSON.stringify({
                usesLocalRuntime: true,
                canChoose: true,
                canOpen: false,
                error: 'Corrupt pointer',
            })),
            chooseDataDirectory: jest.fn(),
        };

        await expect(readNativeDataDirectory({ LukerAndroid: androidBridge })).resolves.toEqual({
            path: '',
            displayPath: '',
            usesLocalRuntime: true,
            locked: false,
            canChoose: true,
            canOpen: false,
            error: 'Corrupt pointer',
        });

        expect(normalizeDataDirectoryInfo({
            usesLocalRuntime: true,
            canChoose: true,
            canOpen: false,
            error: { code: 'EIO' },
        }, 'android', androidBridge)).toEqual({
            path: '',
            displayPath: '',
            usesLocalRuntime: true,
            locked: false,
            canChoose: true,
            canOpen: false,
            error: true,
        });

        expect(normalizeDataDirectoryInfo({
            path: '/tmp/luker',
            error: '',
        }, 'desktop', { chooseDataDirectory: jest.fn() })).toEqual({
            path: '/tmp/luker',
            displayPath: '/tmp/luker',
            usesLocalRuntime: true,
            locked: false,
            canChoose: true,
            canOpen: false,
        });
    });

    it('surfaces invalid JSON or rejected promises instead of swallowing errors', async () => {
        const badJsonWin = {
            LukerAndroid: {
                getDataDirectory: () => '{bad json',
            },
        };
        await expect(readNativeDataDirectory(badJsonWin)).rejects.toThrow();

        const rejectedWin = {
            LukerDesktop: {
                getDataDirectory: async () => {
                    throw new Error('IPC failed');
                },
            },
        };
        await expect(readNativeDataDirectory(rejectedWin)).rejects.toThrow('IPC failed');
    });
});

describe('chooseNativeDataDirectory', () => {
    it('returns null when no bridge or chooseDataDirectory is available', async () => {
        await expect(chooseNativeDataDirectory({})).resolves.toBeNull();
        await expect(chooseNativeDataDirectory({ LukerIOS: { getDataDirectory: jest.fn(), openDataDirectory: jest.fn() } })).resolves.toBeNull();
    });

    it('awaits LukerDesktop.chooseDataDirectory() directly and removes any listener', async () => {
        const win = createTrackedEventTarget();
        win.LukerDesktop = {
            getDataDirectory: jest.fn(),
            chooseDataDirectory: jest.fn(async () => ({ restarting: true })),
        };

        await expect(chooseNativeDataDirectory(win)).resolves.toEqual({ restarting: true });
        expect(win.LukerDesktop.chooseDataDirectory).toHaveBeenCalledTimes(1);
        expect(win.activeListenerCount(DATA_DIRECTORY_RESULT_EVENT)).toBe(0);
    });

    it('waits for a one-shot luker:data-directory-result event on LukerAndroid and removes the listener after restarting', async () => {
        const win = createTrackedEventTarget();
        win.LukerAndroid = {
            getDataDirectory: jest.fn(),
            chooseDataDirectory: jest.fn(),
        };

        const promise = chooseNativeDataDirectory(win);
        expect(win.activeListenerCount(DATA_DIRECTORY_RESULT_EVENT)).toBe(1);
        expect(win.LukerAndroid.chooseDataDirectory).toHaveBeenCalledTimes(1);

        win.dispatchEvent(new CustomEvent(DATA_DIRECTORY_RESULT_EVENT, { detail: { restarting: true } }));
        await expect(promise).resolves.toEqual({ restarting: true });
        expect(win.activeListenerCount(DATA_DIRECTORY_RESULT_EVENT)).toBe(0);
    });

    it('resolves { canceled: true } on Android cancel and cleans up the listener', async () => {
        const win = createTrackedEventTarget();
        win.LukerAndroid = {
            getDataDirectory: jest.fn(),
            chooseDataDirectory: jest.fn(),
        };

        const promise = chooseNativeDataDirectory(win);
        expect(win.activeListenerCount(DATA_DIRECTORY_RESULT_EVENT)).toBe(1);

        win.dispatchEvent(new CustomEvent(DATA_DIRECTORY_RESULT_EVENT, { detail: { canceled: true } }));
        await expect(promise).resolves.toEqual({ canceled: true });
        expect(win.activeListenerCount(DATA_DIRECTORY_RESULT_EVENT)).toBe(0);
    });

    it('resolves { error } on Android error event and removes listener if chooseDataDirectory throws synchronously', async () => {
        const win = createTrackedEventTarget();
        win.LukerAndroid = {
            getDataDirectory: jest.fn(),
            chooseDataDirectory: jest.fn(),
        };

        const errorPromise = chooseNativeDataDirectory(win);
        expect(win.activeListenerCount(DATA_DIRECTORY_RESULT_EVENT)).toBe(1);
        win.dispatchEvent(new CustomEvent(DATA_DIRECTORY_RESULT_EVENT, { detail: { error: 'Permission denied' } }));
        await expect(errorPromise).resolves.toEqual({ error: 'Permission denied' });
        expect(win.activeListenerCount(DATA_DIRECTORY_RESULT_EVENT)).toBe(0);

        win.LukerAndroid.chooseDataDirectory = jest.fn(() => {
            throw new Error('Bridge crashed');
        });
        await expect(chooseNativeDataDirectory(win)).rejects.toThrow('Bridge crashed');
        expect(win.activeListenerCount(DATA_DIRECTORY_RESULT_EVENT)).toBe(0);
    });

    it('registers listener before calling chooseDataDirectory so synchronous events are captured', async () => {
        const win = createTrackedEventTarget();
        win.LukerAndroid = {
            getDataDirectory: jest.fn(),
            chooseDataDirectory: jest.fn(() => {
                win.dispatchEvent(new CustomEvent(DATA_DIRECTORY_RESULT_EVENT, { detail: { canceled: true } }));
            }),
        };

        await expect(chooseNativeDataDirectory(win)).resolves.toEqual({ canceled: true });
        expect(win.activeListenerCount(DATA_DIRECTORY_RESULT_EVENT)).toBe(0);
    });

    it('rejects cleanly and cleans up the listener when luker:data-directory-result carries malformed JSON detail', async () => {
        const win = createTrackedEventTarget();
        win.LukerAndroid = {
            getDataDirectory: jest.fn(),
            chooseDataDirectory: jest.fn(),
        };

        const promise = chooseNativeDataDirectory(win);
        expect(win.activeListenerCount(DATA_DIRECTORY_RESULT_EVENT)).toBe(1);

        win.dispatchEvent(new CustomEvent(DATA_DIRECTORY_RESULT_EVENT, { detail: '{bad json' }));
        await expect(promise).rejects.toThrow(SyntaxError);
        expect(win.activeListenerCount(DATA_DIRECTORY_RESULT_EVENT)).toBe(0);
    });
});

describe('openNativeDataDirectory', () => {
    it('returns null when no bridge or openDataDirectory is available', async () => {
        await expect(openNativeDataDirectory({})).resolves.toBeNull();
        await expect(openNativeDataDirectory({ LukerDesktop: { getDataDirectory: jest.fn(), chooseDataDirectory: jest.fn() } })).resolves.toBeNull();
    });

    it('invokes LukerIOS.openDataDirectory() and normalizes ok and error results without swallowing rejections', async () => {
        const okWin = {
            LukerIOS: {
                getDataDirectory: jest.fn(),
                openDataDirectory: jest.fn(async () => ({ ok: true })),
            },
        };
        await expect(openNativeDataDirectory(okWin)).resolves.toEqual({ ok: true });
        expect(okWin.LukerIOS.openDataDirectory).toHaveBeenCalledTimes(1);

        const failWin = {
            LukerIOS: {
                getDataDirectory: jest.fn(),
                openDataDirectory: jest.fn(async () => ({ ok: false, error: 'Unable to open Files' })),
            },
        };
        await expect(openNativeDataDirectory(failWin)).resolves.toEqual({ ok: false, error: 'Unable to open Files' });

        const rejectWin = {
            LukerIOS: {
                getDataDirectory: jest.fn(),
                openDataDirectory: jest.fn(async () => {
                    throw new Error('iOS bridge rejected');
                }),
            },
        };
        await expect(openNativeDataDirectory(rejectWin)).rejects.toThrow('iOS bridge rejected');
    });
});

describe('AccountWindow Storage integration', () => {
    let root;
    let ui;

    beforeEach(() => {
        mockIsAdmin = true;
        delete window.LukerAndroid;
        delete window.LukerIOS;
        delete window.LukerDesktop;
        root = document.createElement('div');
        document.body.appendChild(root);
    });

    afterEach(() => {
        ui?.destroy?.();
        ui = null;
        root?.remove();
        delete window.LukerAndroid;
        delete window.LukerIOS;
        delete window.LukerDesktop;
    });

    function mountStorageWindow() {
        ui = new AccountWindow(root, createAccountProvider(), { tab: 'storage' });
        ui.toast = jest.fn();
        ui.render();
        return ui;
    }

    it('hides .dw-data-dir in plain browsers and for non-admins when multi-user is enabled', async () => {
        mountStorageWindow();
        await flushMicrotasks();
        expect(root.querySelector('.dw-data-dir')).toBeNull();
        ui.destroy();

        mockIsAdmin = false;
        window.LukerDesktop = {
            getDataDirectory: jest.fn(async () => ({ path: '/tmp/luker', locked: false })),
            chooseDataDirectory: jest.fn(),
        };
        mountStorageWindow();
        await flushMicrotasks();
        expect(root.querySelector('.dw-data-dir')).toBeNull();
    });

    it('renders Desktop path, locked state, and Change button', async () => {
        window.LukerDesktop = {
            getDataDirectory: jest.fn(async () => ({ path: '/tmp/luker', locked: true })),
            chooseDataDirectory: jest.fn(),
        };
        mountStorageWindow();
        expect(root.querySelector('[data-act="data-dir-change"]').disabled).toBe(true);

        await flushMicrotasks();
        const pathEl = root.querySelector('.dw-data-dir-path');
        const changeBtn = root.querySelector('[data-act="data-dir-change"]');
        expect(pathEl.textContent).toBe('/tmp/luker');
        expect(pathEl.getAttribute('title')).toBe('/tmp/luker');
        expect(changeBtn.disabled).toBe(true);
        expect(root.querySelector('[data-act="data-dir-open"]')).toBeNull();
    });

    it('renders Android local mode and suppresses remote/Lite mode', async () => {
        window.LukerAndroid = {
            getDataDirectory: jest.fn(() => JSON.stringify({
                path: '/storage/emulated/0/Luker',
                usesLocalRuntime: true,
                locked: false,
            })),
            chooseDataDirectory: jest.fn(() => {
                window.dispatchEvent(new CustomEvent(DATA_DIRECTORY_RESULT_EVENT, { detail: { restarting: true } }));
            }),
        };
        mountStorageWindow();
        await flushMicrotasks();

        expect(root.querySelector('.dw-data-dir-path').textContent).toBe('/storage/emulated/0/Luker');
        const changeBtn = root.querySelector('[data-act="data-dir-change"]');
        expect(changeBtn.disabled).toBe(false);
        expect(root.querySelector('[data-act="data-dir-open"]')).toBeNull();

        await ui.onAction('data-dir-change', changeBtn);
        expect(ui.toast).toHaveBeenCalledWith('Restarting Luker to apply the new data directory…');
        expect(ui.dataDirectoryBusy).toBe(false);

        ui.destroy();
        window.LukerAndroid = {
            getDataDirectory: jest.fn(() => JSON.stringify({
                path: '/data/user/0/moe.cups.luker/files/luker',
                usesLocalRuntime: false,
            })),
            chooseDataDirectory: jest.fn(),
        };
        mountStorageWindow();
        await flushMicrotasks();
        expect(root.querySelector('.dw-data-dir')).toBeNull();
    });

    it('renders Unavailable and disables Change when Android bridge reports a data directory error', async () => {
        window.LukerAndroid = {
            getDataDirectory: jest.fn(() => JSON.stringify({
                usesLocalRuntime: true,
                canChoose: true,
                canOpen: false,
                error: 'Corrupt pointer',
            })),
            chooseDataDirectory: jest.fn(),
        };
        mountStorageWindow();
        await flushMicrotasks();

        const pathEl = root.querySelector('.dw-data-dir-path');
        const changeBtn = root.querySelector('[data-act="data-dir-change"]');
        expect(pathEl).not.toBeNull();
        expect(pathEl.textContent).toBe('Unavailable');
        expect(changeBtn).not.toBeNull();
        expect(changeBtn.disabled).toBe(true);
        expect(root.querySelector('[data-act="data-dir-open"]')).toBeNull();
    });

    it('resets AccountWindow busy spinner on Android cancel and malformed JSON result event', async () => {
        let mode = 'cancel';
        window.LukerAndroid = {
            getDataDirectory: jest.fn(() => JSON.stringify({
                path: '/storage/emulated/0/Luker',
                usesLocalRuntime: true,
                locked: false,
            })),
            chooseDataDirectory: jest.fn(() => {
                queueMicrotask(() => {
                    const detail = mode === 'cancel' ? { canceled: true } : '{bad json';
                    window.dispatchEvent(new CustomEvent(DATA_DIRECTORY_RESULT_EVENT, { detail }));
                });
            }),
        };
        mountStorageWindow();
        await flushMicrotasks();

        const changeBtn = root.querySelector('[data-act="data-dir-change"]');
        const cancelAction = ui.onAction('data-dir-change', changeBtn);
        expect(ui.dataDirectoryBusy).toBe(true);
        expect(root.querySelector('[data-act="data-dir-change"]').classList.contains('busy')).toBe(true);
        expect(root.querySelector('[data-act="data-dir-change"]').disabled).toBe(true);

        await cancelAction;
        expect(ui.dataDirectoryBusy).toBe(false);
        expect(ui.toast).not.toHaveBeenCalled();
        expect(root.querySelector('[data-act="data-dir-change"]').classList.contains('busy')).toBe(false);
        expect(root.querySelector('[data-act="data-dir-change"]').disabled).toBe(false);

        mode = 'malformed';
        const badAction = ui.onAction('data-dir-change', root.querySelector('[data-act="data-dir-change"]'));
        expect(ui.dataDirectoryBusy).toBe(true);
        await badAction;

        expect(ui.dataDirectoryBusy).toBe(false);
        expect(ui.toast).toHaveBeenCalledWith(expect.any(String), true);
        expect(root.querySelector('[data-act="data-dir-change"]').classList.contains('busy')).toBe(false);
        expect(root.querySelector('[data-act="data-dir-change"]').disabled).toBe(false);
    });

    it('renders iOS displayPath and Open in Files button, surfaces errors, and suppresses remote/Lite mode', async () => {
        window.LukerIOS = {
            getDataDirectory: jest.fn(async () => ({
                path: '/var/mobile/Containers/Data/Application/123/Documents',
                displayPath: 'Files → On My iPhone → Luker',
                usesLocalRuntime: true,
                locked: false,
            })),
            openDataDirectory: jest.fn()
                .mockResolvedValueOnce({ ok: false, error: 'Cannot open Files app' })
                .mockRejectedValueOnce(new Error('Native open failed')),
        };
        mountStorageWindow();
        await flushMicrotasks();

        const pathEl = root.querySelector('.dw-data-dir-path');
        expect(pathEl.textContent).toBe('Files → On My iPhone → Luker');
        expect(pathEl.getAttribute('title')).toBe('/var/mobile/Containers/Data/Application/123/Documents');
        expect(root.querySelector('[data-act="data-dir-change"]')).toBeNull();

        const openBtn = root.querySelector('[data-act="data-dir-open"]');
        expect(openBtn).not.toBeNull();
        expect(openBtn.disabled).toBe(false);
        expect(openBtn.querySelector('svg.dw-ic path')).not.toBeNull();

        await ui.onAction('data-dir-open', openBtn);
        expect(ui.toast).toHaveBeenLastCalledWith('Cannot open Files app', true);

        await ui.onAction('data-dir-open', openBtn);
        expect(ui.toast).toHaveBeenLastCalledWith('Native open failed', true);

        ui.destroy();
        window.LukerIOS = {
            getDataDirectory: jest.fn(async () => ({
                path: '/var/mobile/Containers/Data/Application/123/Documents',
                displayPath: 'Files → On My iPhone → Luker',
                usesLocalRuntime: false,
            })),
            openDataDirectory: jest.fn(),
        };
        mountStorageWindow();
        await flushMicrotasks();
        expect(root.querySelector('.dw-data-dir')).toBeNull();
    });

    it('provides Open in Files translations in zh-cn and zh-tw locales', () => {
        const zhCn = JSON.parse(fs.readFileSync(new URL('../public/locales/zh-cn.json', import.meta.url), 'utf8'));
        const zhTw = JSON.parse(fs.readFileSync(new URL('../public/locales/zh-tw.json', import.meta.url), 'utf8'));
        expect(zhCn['Open in Files']).toBe('在文件 App 中打开');
        expect(zhTw['Open in Files']).toBe('在檔案 App 中開啟');
    });
});
