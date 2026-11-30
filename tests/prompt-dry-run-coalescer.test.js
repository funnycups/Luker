import { describe, test, expect } from '@jest/globals';
import { createSingleFlightCoalescer } from '../public/scripts/lib/prompt-dry-run-coalescer.js';

describe('createSingleFlightCoalescer', () => {
    test('coalesces overlapping triggers into at most one trailing rerun with zero overlap', async () => {
        let active = 0;
        let maxConcurrent = 0;
        let calls = 0;
        const gates = [];

        const coalescer = createSingleFlightCoalescer(async () => {
            calls += 1;
            active += 1;
            maxConcurrent = Math.max(maxConcurrent, active);
            try {
                await new Promise((resolve) => { gates.push(resolve); });
            } finally {
                active -= 1;
            }
        });

        const p1 = coalescer.trigger();
        expect(coalescer.isRunning()).toBe(true);
        // Fire 4 overlapping triggers while run #1 is in flight
        const p2 = coalescer.trigger();
        const p3 = coalescer.trigger();
        const p4 = coalescer.trigger();
        const p5 = coalescer.trigger();

        expect(calls).toBe(1);
        expect(maxConcurrent).toBe(1);

        // Complete run #1 -> exactly one trailing run (#2) starts
        gates.shift()();
        await new Promise((r) => setTimeout(r, 0));
        expect(calls).toBe(2);
        expect(maxConcurrent).toBe(1);

        // Complete run #2 -> all callers settle cleanly and no 3rd run starts
        gates.shift()();
        await Promise.all([p1, p2, p3, p4, p5]);
        expect(calls).toBe(2);
        expect(coalescer.isRunning()).toBe(false);
    });

    test('recovers cleanly after a rejected run and still honors trailing triggers', async () => {
        let attempt = 0;
        let releaseFirst;
        const firstGate = new Promise((resolve) => { releaseFirst = resolve; });

        const coalescer = createSingleFlightCoalescer(async () => {
            attempt += 1;
            if (attempt === 1) {
                await firstGate;
                throw new Error('dry run failed');
            }
        });

        const first = coalescer.trigger();
        const trailing = coalescer.trigger();
        releaseFirst();
        await expect(first).rejects.toThrow('dry run failed');
        await trailing;

        expect(attempt).toBe(2);
        expect(coalescer.isRunning()).toBe(false);

        // Subsequent triggers work normally
        await coalescer.trigger();
        expect(attempt).toBe(3);
    });
});
