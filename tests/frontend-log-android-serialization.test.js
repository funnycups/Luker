import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';

describe('frontend-log-manager Android WebView console serialization', () => {
    let originalConsole;

    beforeEach(() => {
        jest.resetModules();
        originalConsole = {
            trace: console.trace,
            debug: console.debug,
            log: console.log,
            info: console.info,
            warn: console.warn,
            error: console.error,
        };
        delete globalThis.window;
    });

    afterEach(() => {
        Object.assign(console, originalConsole);
        delete globalThis.window;
    });

    test('serializes object and Error arguments for base console when running inside Android WebView', async () => {
        const baseError = jest.fn();
        const baseDebug = jest.fn();
        console.error = baseError;
        console.debug = baseDebug;

        globalThis.window = {
            location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
            addEventListener: jest.fn(),
            LukerAndroid: { pushDebugTrail: jest.fn() },
        };

        const mod = await import('../public/scripts/frontend-log-manager.js');
        mod.installFrontendLogCapture();
        mod.setFrontendConsoleDebugLoggingEnabled(true, { announce: false });

        console.debug('[FrontendFetch]', { kind: 'request', method: 'POST', path: '/api/worldinfo/get' });
        console.error('[init] failed', new TypeError('boom'), { step: 'extensions' });

        expect(baseDebug).toHaveBeenCalledTimes(1);
        const debugArgs = baseDebug.mock.calls[0];
        expect(debugArgs.every((arg) => typeof arg === 'string')).toBe(true);
        expect(debugArgs.join(' ')).toContain('[FrontendFetch]');
        expect(debugArgs.join(' ')).toContain('"path":"/api/worldinfo/get"');
        expect(debugArgs.join(' ')).not.toContain('[object Object]');

        expect(baseError).toHaveBeenCalledTimes(1);
        const errorArgs = baseError.mock.calls[0];
        expect(errorArgs.every((arg) => typeof arg === 'string')).toBe(true);
        expect(errorArgs.join(' ')).toContain('TypeError: boom');
        expect(errorArgs.join(' ')).toContain('"step":"extensions"');
    });

    test('preserves raw object arguments for DevTools when not running inside Android WebView', async () => {
        const baseDebug = jest.fn();
        console.debug = baseDebug;

        globalThis.window = {
            location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
            addEventListener: jest.fn(),
        };

        const mod = await import('../public/scripts/frontend-log-manager.js');
        mod.installFrontendLogCapture();
        mod.setFrontendConsoleDebugLoggingEnabled(true, { announce: false });

        const payload = { kind: 'request', method: 'GET', path: '/api/settings/get' };
        console.debug('[FrontendFetch]', payload);

        expect(baseDebug).toHaveBeenCalledTimes(1);
        expect(baseDebug.mock.calls[0][2]).toBe(payload);
    });

    test('serializes each object argument only once per console call in Android WebView', async () => {
        const baseDebug = jest.fn();
        console.debug = baseDebug;

        globalThis.window = {
            location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
            addEventListener: jest.fn(),
            LukerAndroid: { pushDebugTrail: jest.fn() },
        };

        const mod = await import('../public/scripts/frontend-log-manager.js');
        mod.installFrontendLogCapture();
        mod.setFrontendConsoleDebugLoggingEnabled(true, { announce: false });
        mod.clearFrontendLogs();

        let ownKeysCount = 0;
        const tracked = new Proxy({ kind: 'probe', ok: true }, {
            ownKeys(target) {
                ownKeysCount += 1;
                return Reflect.ownKeys(target);
            },
        });

        console.debug('android-once', tracked);

        expect(ownKeysCount).toBe(1);
        expect(baseDebug).toHaveBeenCalledTimes(1);
        expect(baseDebug.mock.calls[0][2]).toBe('{"kind":"probe","ok":true}');
        expect(mod.getFrontendLogsSnapshot().entries[0].message).toBe('android-once {"kind":"probe","ok":true}');
    });
});
