// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

import { describe, expect, jest, test } from '@jest/globals';
import { createLazyMountController } from '../../public/scripts/lib/lazy-extension-drawer.js';

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('createLazyMountController', () => {
    test('rejects non-function mount callbacks', () => {
        expect(() => createLazyMountController(null)).toThrow(TypeError);
        expect(() => createLazyMountController(undefined)).toThrow(TypeError);
    });

    test('starts unmounted and mounts only once across subsequent calls', async () => {
        const mountFn = jest.fn(async () => {});
        const controller = createLazyMountController(mountFn);

        expect(controller.isMounted()).toBe(false);
        expect(controller.isMounting()).toBe(false);

        await controller.ensureMounted('host');

        expect(controller.isMounted()).toBe(true);
        expect(controller.isMounting()).toBe(false);
        expect(mountFn).toHaveBeenCalledTimes(1);
        expect(mountFn).toHaveBeenCalledWith('host');

        await controller.ensureMounted('host-again');
        await controller.ensureMounted();

        expect(controller.isMounted()).toBe(true);
        expect(mountFn).toHaveBeenCalledTimes(1);
    });

    test('deduplicates concurrent in-flight mount calls (single-flight)', async () => {
        const gate = createDeferred();
        const mountFn = jest.fn(() => gate.promise);
        const controller = createLazyMountController(mountFn);

        const first = controller.ensureMounted('first');
        const second = controller.ensureMounted('second');
        const third = controller.ensureMounted('third');

        expect(first).toBe(second);
        expect(second).toBe(third);
        expect(controller.isMounted()).toBe(false);
        expect(controller.isMounting()).toBe(true);
        expect(mountFn).toHaveBeenCalledTimes(1);
        expect(mountFn).toHaveBeenCalledWith('first');

        gate.resolve();
        await Promise.all([first, second, third]);

        expect(controller.isMounted()).toBe(true);
        expect(controller.isMounting()).toBe(false);
        expect(mountFn).toHaveBeenCalledTimes(1);
    });

    test('keeps mounted false on async rejection and allows a clean retry', async () => {
        const failure = new Error('template fetch failed');
        let attempt = 0;
        const mountFn = jest.fn(async () => {
            attempt += 1;
            if (attempt === 1) {
                throw failure;
            }
        });
        const controller = createLazyMountController(mountFn);

        await expect(controller.ensureMounted()).rejects.toBe(failure);
        expect(controller.isMounted()).toBe(false);
        expect(controller.isMounting()).toBe(false);
        expect(mountFn).toHaveBeenCalledTimes(1);

        await controller.ensureMounted();
        expect(controller.isMounted()).toBe(true);
        expect(controller.isMounting()).toBe(false);
        expect(mountFn).toHaveBeenCalledTimes(2);
    });

    test('propagates synchronous errors and remains retryable', async () => {
        const syncFailure = new Error('sync mount boom');
        let shouldFail = true;
        const mountFn = jest.fn(() => {
            if (shouldFail) {
                throw syncFailure;
            }
        });
        const controller = createLazyMountController(mountFn);

        await expect(controller.ensureMounted()).rejects.toBe(syncFailure);
        expect(controller.isMounted()).toBe(false);
        expect(controller.isMounting()).toBe(false);

        shouldFail = false;
        await controller.ensureMounted();
        expect(controller.isMounted()).toBe(true);
        expect(mountFn).toHaveBeenCalledTimes(2);
    });

    test('shares failure across concurrent callers and allows retry afterwards', async () => {
        const gate = createDeferred();
        const failure = new Error('network error');
        const mountFn = jest.fn()
            .mockImplementationOnce(() => gate.promise)
            .mockImplementationOnce(async () => {});
        const controller = createLazyMountController(mountFn);

        const first = controller.ensureMounted();
        const second = controller.ensureMounted();
        expect(first).toBe(second);

        gate.reject(failure);

        await expect(first).rejects.toBe(failure);
        await expect(second).rejects.toBe(failure);
        expect(controller.isMounted()).toBe(false);
        expect(controller.isMounting()).toBe(false);

        await controller.ensureMounted();
        expect(controller.isMounted()).toBe(true);
        expect(mountFn).toHaveBeenCalledTimes(2);
    });
});
