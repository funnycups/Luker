import { beforeAll, describe, expect, jest, test } from '@jest/globals';

let captureDryRunPayload;

beforeAll(async () => {
    jest.unstable_mockModule('../../public/script.js', () => ({
        Generate: jest.fn(),
        eventSource: null,
    }));
    const mod = await import('../../public/scripts/iteration-library/simulation-review/dry-run-capture.js');
    captureDryRunPayload = mod.captureDryRunPayload;
});

describe('captureDryRunPayload', () => {
    test('captures event payload and unsubscribes listener on success', async () => {
        const listeners = new Map();
        const eventSource = {
            makeLast: jest.fn((name, fn) => {
                listeners.set(name, fn);
            }),
            removeListener: jest.fn((name, fn) => {
                if (listeners.get(name) === fn) listeners.delete(name);
            }),
        };
        const Generate = jest.fn(async () => {
            listeners.get('prompt_ready')?.({ chat: [{ role: 'user', content: 'hi' }] });
        });

        const payload = await captureDryRunPayload(
            { eventSource, Generate },
            'prompt_ready',
            { quietPrompt: 'hi' },
        );

        expect(payload).toEqual({ chat: [{ role: 'user', content: 'hi' }] });
        expect(eventSource.removeListener).toHaveBeenCalledTimes(1);
        expect(listeners.size).toBe(0);
    });

    test('logs error, removes listener, and rethrows when dryRun Generate fails', async () => {
        const listeners = new Map();
        const eventSource = {
            makeLast: jest.fn((name, fn) => {
                listeners.set(name, fn);
            }),
            removeListener: jest.fn((name, fn) => {
                if (listeners.get(name) === fn) listeners.delete(name);
            }),
        };
        const boom = new Error('prompt assembly boom');
        const Generate = jest.fn(async () => {
            throw boom;
        });
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        try {
            await expect(
                captureDryRunPayload({ eventSource, Generate }, 'prompt_ready'),
            ).rejects.toThrow('prompt assembly boom');
            expect(errSpy).toHaveBeenCalled();
            expect(eventSource.removeListener).toHaveBeenCalledTimes(1);
            expect(listeners.size).toBe(0);
        } finally {
            errSpy.mockRestore();
        }
    });
});
