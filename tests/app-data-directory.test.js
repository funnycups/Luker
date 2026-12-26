import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
    chooseNativeDataDirectory,
    DATA_DIRECTORY_RESULT_EVENT,
    getNativeDataDirectoryBridge,
    normalizeDataDirectoryInfo,
    openNativeDataDirectory,
    readNativeDataDirectory,
} from '../public/scripts/app-data-directory.js';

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

afterEach(() => {
    jest.restoreAllMocks();
});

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

