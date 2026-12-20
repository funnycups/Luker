/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * @jest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

describe('connection-manager request-throttler', () => {
    let prevToastr;
    let prevJQuery;
    let toastInfos;
    let clearedToasts;

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
        prevToastr = globalThis.toastr;
        prevJQuery = globalThis.$;
        toastInfos = [];
        clearedToasts = [];
        globalThis.$ = (el) => el;
        globalThis.toastr = {
            info: jest.fn((el, title, opts) => {
                const handle = { el, title, opts };
                toastInfos.push(handle);
                return handle;
            }),
            clear: jest.fn((handle) => {
                clearedToasts.push(handle);
            }),
        };
    });

    afterEach(() => {
        jest.useRealTimers();
        globalThis.toastr = prevToastr;
        globalThis.$ = prevJQuery;
    });

    test('createRequestThrottler bypasses throttling when rpm <= 0, invalid, or key is empty', async () => {
        const { createRequestThrottler } = await import('../../public/scripts/extensions/connection-manager/request-throttler.js');
        const throttler = createRequestThrottler();

        await expect(throttler.acquire('p1', 0)).resolves.toBeUndefined();
        await expect(throttler.acquire('p1', -5)).resolves.toBeUndefined();
        await expect(throttler.acquire('p1', null)).resolves.toBeUndefined();
        await expect(throttler.acquire('p1', Number.NaN)).resolves.toBeUndefined();
        await expect(throttler.acquire('', 1)).resolves.toBeUndefined();
        expect(toastInfos).toHaveLength(0);
    });

    test('enforces sliding 60s window per bucket key, queues excess requests FIFO, and clears toast on drain', async () => {
        const { createRequestThrottler } = await import('../../public/scripts/extensions/connection-manager/request-throttler.js');
        const throttler = createRequestThrottler();
        const order = [];

        // RPM = 2: first two requests pass immediately, independent bucket p2 is unaffected
        await throttler.acquire('p1', 2, { label: 'Primary' }).then(() => order.push('p1-1'));
        jest.advanceTimersByTime(10_000);
        await throttler.acquire('p1', 2, { label: 'Primary' }).then(() => order.push('p1-2'));
        await throttler.acquire('p2', 1, { label: 'Secondary' }).then(() => order.push('p2-1'));
        expect(order).toEqual(['p1-1', 'p1-2', 'p2-1']);
        expect(toastInfos).toHaveLength(0);

        // 3rd and 4th requests on p1 must queue
        let settled3 = false;
        let settled4 = false;
        const p3 = throttler.acquire('p1', 2, { label: 'Primary' }).then(() => {
            settled3 = true;
            order.push('p1-3');
        });
        const p4 = throttler.acquire('p1', 2, { label: 'Primary' }).then(() => {
            settled4 = true;
            order.push('p1-4');
        });

        await Promise.resolve();
        expect(settled3).toBe(false);
        expect(settled4).toBe(false);
        expect(toastInfos).toHaveLength(1);
        expect(toastInfos[0].el.textContent).toContain('Primary');

        // At t = 59s (49s after 2nd request, 59s after 1st), neither queued slot is free yet
        jest.advanceTimersByTime(49_000);
        await Promise.resolve();
        expect(settled3).toBe(false);

        // Cross t = 60.01s -> 1st slot expires, p3 resolves while p4 stays queued until t = 70.01s
        jest.advanceTimersByTime(1_100);
        await p3;
        expect(settled3).toBe(true);
        expect(settled4).toBe(false);

        jest.advanceTimersByTime(10_100);
        await p4;
        expect(order).toEqual(['p1-1', 'p1-2', 'p2-1', 'p1-3', 'p1-4']);
        expect(clearedToasts).toHaveLength(1);
    });

    test('rejects pre-aborted signals and removes mid-queue aborted waiters cleanly without blocking later waiters', async () => {
        const { createRequestThrottler } = await import('../../public/scripts/extensions/connection-manager/request-throttler.js');
        const throttler = createRequestThrottler();

        const preAborted = new AbortController();
        preAborted.abort();
        await expect(throttler.acquire('p1', 1, { signal: preAborted.signal })).rejects.toMatchObject({ name: 'AbortError' });

        // Consume the single RPM=1 slot
        await throttler.acquire('p1', 1, { label: 'Primary' });

        const midAbort = new AbortController();
        const abortedWaiter = throttler.acquire('p1', 1, { signal: midAbort.signal, label: 'Primary' });
        let survivorResolved = false;
        const survivorWaiter = throttler.acquire('p1', 1, { label: 'Primary' }).then(() => {
            survivorResolved = true;
        });

        midAbort.abort();
        await expect(abortedWaiter).rejects.toMatchObject({ name: 'AbortError' });
        expect(survivorResolved).toBe(false);

        // Advancing past 60s releases survivorWaiter immediately into the freed slot
        jest.advanceTimersByTime(60_100);
        await survivorWaiter;
        expect(survivorResolved).toBe(true);
    });
});
