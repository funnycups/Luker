/**
 * @jest-environment jsdom
 */

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import {
    captureRootSystemBarsSignature,
    installNativeSystemBarsWatchers,
} from '../../public/scripts/shell/native-system-bars-watcher.js';

function flushMicrotasks() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
    document.documentElement.className = '';
    document.documentElement.removeAttribute('style');
    document.head.innerHTML = '';
});

describe('native system bars watcher', () => {
    test('ignores viewport height and mobile positioning root style mutations', async () => {
        const rafQueue = [];
        const win = {
            requestAnimationFrame: (cb) => {
                rafQueue.push(cb);
                return rafQueue.length;
            },
            cancelAnimationFrame: () => {},
        };
        const onSync = jest.fn();

        const controller = installNativeSystemBarsWatchers({
            doc: document,
            win,
            onSync,
        });

        try {
            document.documentElement.style.setProperty('--doc-height', '461px');
            document.documentElement.style.position = 'fixed';
            await flushMicrotasks();
            document.documentElement.style.position = '';
            document.documentElement.style.setProperty('--doc-height', '821px');
            await flushMicrotasks();

            while (rafQueue.length > 0) {
                rafQueue.shift()();
            }

            expect(onSync).not.toHaveBeenCalled();
            expect(captureRootSystemBarsSignature(document.documentElement))
                .toBe(captureRootSystemBarsSignature(document.documentElement));
        } finally {
            controller.dispose();
        }
    });

    test('coalesces multiple theme style, class, and head stylesheet mutations into one frame sync', async () => {
        const rafCallbacks = new Map();
        let nextRafId = 1;
        const win = {
            requestAnimationFrame: (cb) => {
                const id = nextRafId++;
                rafCallbacks.set(id, cb);
                return id;
            },
            cancelAnimationFrame: (id) => {
                rafCallbacks.delete(id);
            },
        };
        const onSync = jest.fn();

        const controller = installNativeSystemBarsWatchers({
            doc: document,
            win,
            onSync,
        });

        try {
            document.documentElement.classList.add('custom-day');
            document.documentElement.style.setProperty('--SmartThemeBlurTintColor', 'rgb(10, 20, 30)');
            document.documentElement.style.setProperty('--SmartThemeBodyColor', 'rgb(240, 240, 240)');
            const styleEl = document.createElement('style');
            styleEl.textContent = '#top-bar { background: red; }';
            document.head.appendChild(styleEl);

            await flushMicrotasks();
            expect(onSync).not.toHaveBeenCalled();
            expect(rafCallbacks.size).toBe(1);

            for (const cb of [...rafCallbacks.values()]) {
                rafCallbacks.clear();
                cb();
            }
            expect(onSync).toHaveBeenCalledTimes(1);

            // Adding unrelated <meta> to <head> must not schedule a sync.
            document.head.appendChild(document.createElement('meta'));
            await flushMicrotasks();
            expect(rafCallbacks.size).toBe(0);
        } finally {
            controller.dispose();
        }
    });

    test('markSynced cancels queued frame sync and refreshes root snapshot; matchMedia fires immediately', async () => {
        const rafCallbacks = new Map();
        let nextRafId = 1;
        const mqListeners = new Set();
        const win = {
            requestAnimationFrame: (cb) => {
                const id = nextRafId++;
                rafCallbacks.set(id, cb);
                return id;
            },
            cancelAnimationFrame: (id) => {
                rafCallbacks.delete(id);
            },
            matchMedia: () => ({
                matches: true,
                addEventListener: (_type, fn) => mqListeners.add(fn),
                removeEventListener: (_type, fn) => mqListeners.delete(fn),
            }),
        };
        const onSync = jest.fn();

        const controller = installNativeSystemBarsWatchers({
            doc: document,
            win,
            onSync,
        });

        try {
            document.documentElement.classList.add('theme-light');
            await flushMicrotasks();
            expect(rafCallbacks.size).toBe(1);

            controller.markSynced();
            expect(rafCallbacks.size).toBe(0);

            // Re-writing --doc-height after markSynced still produces zero syncs.
            document.documentElement.style.setProperty('--doc-height', '600px');
            await flushMicrotasks();
            expect(rafCallbacks.size).toBe(0);

            // OS prefers-color-scheme change triggers immediate sync.
            for (const fn of mqListeners) fn({ matches: false });
            expect(onSync).toHaveBeenCalledTimes(1);
        } finally {
            controller.dispose();
        }
        expect(mqListeners.size).toBe(0);
    });
});
