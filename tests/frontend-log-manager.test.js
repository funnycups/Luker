// SPDX-License-Identifier: AGPL-3.0-or-later
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
    FRONTEND_LOG_BYTE_BUDGET_BYTES,
    clearFrontendLogs,
    getFrontendLogsSnapshot,
    installFrontendLogCapture,
    setFrontendConsoleDebugLoggingEnabled,
} from '../public/scripts/frontend-log-manager.js';
import { installLazyPresetSlots } from '../public/scripts/util/lazy-preset-slots.js';

function ensureTestWindow() {
    if (!globalThis.window) {
        globalThis.window = {
            location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
            addEventListener: () => {},
        };
    }
}

describe('frontend-log-manager byte budget', () => {
    beforeEach(() => {
        ensureTestWindow();
        installFrontendLogCapture();
        clearFrontendLogs();
    });

    test('evicts oldest oversized entries once the byte budget is exceeded', () => {
        const chunk = 'x'.repeat(3 * 1024 * 1024);
        for (let i = 0; i < 6; i++) {
            console.log(`entry-${i}`, chunk);
        }

        const { entries } = getFrontendLogsSnapshot({ limit: Infinity });
        expect(entries.length).toBeLessThan(6);
        expect(entries.length).toBeGreaterThanOrEqual(1);
        expect(entries[entries.length - 1].message.startsWith('entry-5 ')).toBe(true);
        const retainedChars = entries.reduce((sum, e) => sum + e.message.length, 0);
        expect(retainedChars * 2).toBeLessThanOrEqual(FRONTEND_LOG_BYTE_BUDGET_BYTES);
    });

    test('preserves the newest entry even when a single entry exceeds the whole budget', () => {
        console.log('earlier-entry', 'small');
        const huge = 'y'.repeat(Math.ceil(FRONTEND_LOG_BYTE_BUDGET_BYTES / 2) + 1024);
        console.log('giant-entry', huge);

        const { entries } = getFrontendLogsSnapshot({ limit: Infinity });
        expect(entries).toHaveLength(1);
        expect(entries[0].message.startsWith('giant-entry ')).toBe(true);
    });

    test('clearFrontendLogs resets byte accounting so subsequent small logs are retained', () => {
        const chunk = 'z'.repeat(3 * 1024 * 1024);
        for (let i = 0; i < 4; i++) {
            console.log(`fill-${i}`, chunk);
        }
        clearFrontendLogs();

        console.log('fresh-1');
        console.log('fresh-2');

        const { entries } = getFrontendLogsSnapshot({ limit: Infinity });
        expect(entries.map((e) => e.message)).toEqual(['fresh-1', 'fresh-2']);
    });
});

describe('frontend-log-manager cross-realm error serialization', () => {
    beforeEach(() => {
        ensureTestWindow();
        installFrontendLogCapture();
        clearFrontendLogs();
    });

    test('serializes cross-realm Error instances instead of collapsing to empty braces', () => {
        const crossRealmError = vm.runInNewContext('new TypeError("cross-realm helper is not a function")');
        expect(crossRealmError instanceof Error).toBe(false);

        console.error('Unexpected error while preparing prompts', crossRealmError);

        const { entries } = getFrontendLogsSnapshot();
        const entry = entries.find((item) => item.message.startsWith('Unexpected error while preparing prompts'));
        expect(entry).toBeDefined();
        expect(entry.level).toBe('error');
        expect(entry.message).toContain('TypeError: cross-realm helper is not a function');
        expect(entry.message).not.toBe('Unexpected error while preparing prompts {}');
    });

    test('serializes cross-realm Error instances nested inside plain objects', () => {
        const crossRealmError = vm.runInNewContext('new RangeError("index out of bounds")');
        expect(crossRealmError instanceof Error).toBe(false);

        console.error('Nested failure', { detail: crossRealmError });

        const { entries } = getFrontendLogsSnapshot();
        const entry = entries.find((item) => item.message.startsWith('Nested failure'));
        expect(entry).toBeDefined();
        expect(entry.message).toContain('RangeError: index out of bounds');
    });

    test('keeps plain objects with name and message properties serialized as JSON', () => {
        console.error('Plain payload', { name: 'TypeError', message: 'plain object payload' });

        const { entries } = getFrontendLogsSnapshot();
        const entry = entries.find((item) => item.message.startsWith('Plain payload'));
        expect(entry).toBeDefined();
        expect(entry.message).toBe('Plain payload {"name":"TypeError","message":"plain object payload"}');
    });
});

describe('frontend-log-manager safe serialization', () => {
    beforeEach(() => {
        ensureTestWindow();
        installFrontendLogCapture();
        setFrontendConsoleDebugLoggingEnabled(false, { announce: false });
        clearFrontendLogs();
    });

    afterEach(() => {
        delete globalThis.window?.LukerAndroid;
    });

    test('serializes ordinary nested data objects and arrays as full JSON', () => {
        console.log('payload', {
            kind: 'request',
            count: 3,
            active: true,
            nested: { tags: ['a', 'b'], empty: null },
        });

        const { entries } = getFrontendLogsSnapshot();
        expect(entries).toHaveLength(1);
        expect(entries[0].message).toBe(
            'payload {"kind":"request","count":3,"active":true,"nested":{"tags":["a","b"],"empty":null}}',
        );
    });

    test('does not invoke unhydrated lazy preset slot getters when logging arrays or enclosing objects', () => {
        const loadSync = jest.fn(() => {
            throw new Error('sync hydration must not run during console logging');
        });
        const presets = [{ temperature: 0.5 }, null, null];
        installLazyPresetSlots(presets, {
            apiId: 'openai',
            nameForIndex: (index) => ['Active', 'DeferredA', 'DeferredB'][index] ?? '',
            loadSync,
        });

        console.trace('event', { source: 'test', presets });

        expect(loadSync).not.toHaveBeenCalled();
        const { entries } = getFrontendLogsSnapshot();
        expect(entries).toHaveLength(1);
        expect(entries[0].message).toBe(
            'event {"source":"test","presets":[{"temperature":0.5},"[UnhydratedPreset: DeferredA]","[UnhydratedPreset: DeferredB]"]}',
        );
    });

    test('records own accessor getters as [Getter] without evaluating them while preserving data properties', () => {
        const getterSpy = jest.fn(() => 'side-effect-value');
        const value = {
            id: 42,
            label: 'ok',
            get computed() {
                return getterSpy();
            },
            nested: {
                kept: true,
                get danger() {
                    getterSpy();
                    throw new Error('getter should not be evaluated');
                },
            },
        };

        console.log('inspect', value);

        expect(getterSpy).not.toHaveBeenCalled();
        const { entries } = getFrontendLogsSnapshot();
        expect(entries).toHaveLength(1);
        expect(entries[0].message).toBe(
            'inspect {"id":42,"label":"ok","computed":"[Getter]","nested":{"kept":true,"danger":"[Getter]"}}',
        );
    });

    test('marks circular references as [Circular] and deduplicates shared references via JSON Pointer without re-expanding', () => {
        const shared = { name: 'shared', nested: { ok: true } };
        const obj = { first: shared, second: shared, status: 'alive' };
        obj.self = obj;

        console.log('graph', obj);

        const { entries } = getFrontendLogsSnapshot();
        expect(entries).toHaveLength(1);
        expect(entries[0].message).toBe(
            'graph {"first":{"name":"shared","nested":{"ok":true}},"second":"[Ref: #/first]","status":"alive","self":"[Circular]"}',
        );
    });

    test('serializes deep diamond DAGs and dense cyclic meshes in linear time without exponential expansion', () => {
        let cur = { leaf: true };
        for (let i = 0; i < 40; i += 1) {
            cur = { id: i, left: cur, right: cur };
        }

        const mesh = Array.from({ length: 30 }, (_, i) => ({ id: i, name: `node-${i}`, refs: [] }));
        for (let i = 0; i < mesh.length; i += 1) {
            mesh[i].next = mesh[(i + 1) % mesh.length];
            mesh[i].prev = mesh[(i + mesh.length - 1) % mesh.length];
            mesh[i].jump = mesh[(i + 7) % mesh.length];
            mesh[i].refs.push(mesh[(i + 2) % mesh.length], mesh[(i + 5) % mesh.length]);
        }

        console.log('dag', cur);
        console.log('mesh', mesh[0]);

        const { entries } = getFrontendLogsSnapshot();
        expect(entries).toHaveLength(2);

        const parsedDag = JSON.parse(entries[0].message.slice('dag '.length));
        expect(parsedDag.id).toBe(39);
        expect(parsedDag.right).toBe('[Ref: #/left]');
        expect(entries[0].message.length).toBeLessThan(8192);

        const parsedMesh = JSON.parse(entries[1].message.slice('mesh '.length));
        expect(parsedMesh.id).toBe(0);
        expect(entries[1].message).toContain('"[Circular]"');
        expect(entries[1].message).toContain('"[Ref: #');
        expect(entries[1].message.length).toBeLessThan(32768);
    });

    test('handles null-prototype objects, __proto__ keys, and escaped JSON pointer segments cleanly', () => {
        const shared = { ok: true };
        const nullProto = Object.create(null);
        nullProto['a/b~c'] = shared;
        nullProto.dup = shared;
        Object.defineProperty(nullProto, '__proto__', {
            value: 'literal-proto',
            enumerable: true,
            writable: true,
            configurable: true,
        });

        console.log('edge', nullProto);

        const { entries } = getFrontendLogsSnapshot();
        expect(entries).toHaveLength(1);
        expect(entries[0].message).toBe(
            'edge {"a/b~c":{"ok":true},"dup":"[Ref: #/a~1b~0c]","__proto__":"literal-proto"}',
        );
    });

    test('serializes deeply nested acyclic chains iteratively without stack overflow', () => {
        const root = { depth: 0 };
        let tail = root;
        for (let i = 1; i <= 15000; i += 1) {
            tail.next = { depth: i };
            tail = tail.next;
        }

        console.log('chain', root);

        const { entries } = getFrontendLogsSnapshot();
        expect(entries).toHaveLength(1);
        const payload = entries[0].message.slice('chain '.length);
        expect(payload.startsWith('{"depth":0,"next":{"depth":1,')).toBe(true);
        expect(payload.includes('"depth":15000')).toBe(true);
    });

    test('short-circuits host objects, binary views, and built-in collections without traversing their properties', () => {
        const hostGetterSpy = jest.fn(() => {
            throw new Error('host getter must not run');
        });
        const fakeElement = {
            [Symbol.toStringTag]: 'HTMLDivElement',
            expando: 'should-not-traverse',
            get danger() {
                return hostGetterSpy();
            },
        };
        const fakeWindow = {
            [Symbol.toStringTag]: 'Window',
            huge: 'should-not-traverse',
        };
        const bytes = new Uint8Array(65536);
        const rawBuffer = new ArrayBuffer(1024);
        const view = new DataView(rawBuffer, 16, 64);
        const map = new Map([['a', 1], ['b', 2]]);
        const set = new Set(['x', 'y']);
        const url = new URL('http://127.0.0.1:8000/api/test?k=1');

        console.log('special', {
            el: fakeElement,
            win: fakeWindow,
            bytes,
            rawBuffer,
            view,
            map,
            set,
            url,
            promise: Promise.resolve(1),
        });

        expect(hostGetterSpy).not.toHaveBeenCalled();
        const { entries } = getFrontendLogsSnapshot();
        expect(entries).toHaveLength(1);
        const parsed = JSON.parse(entries[0].message.slice('special '.length));
        expect(parsed).toEqual({
            el: '[object HTMLDivElement]',
            win: '[object Window]',
            bytes: '[Uint8Array(65536 bytes)]',
            rawBuffer: '[ArrayBuffer(1024 bytes)]',
            view: '[DataView(64 bytes)]',
            map: '[Map(2)]',
            set: '[Set(2)]',
            url: 'http://127.0.0.1:8000/api/test?k=1',
            promise: '[object Promise]',
        });
    });

    test('aborts serialization early when an object exceeds the ring buffer byte budget and preserves prior logs', () => {
        console.log('earlier-entry', 'keep-me');
        const chunk = 'a'.repeat(1024 * 1024);
        const hugePayload = {
            tag: 'oversized',
            chunks: Array.from({ length: 10 }, () => chunk),
        };

        console.log('giant-object', hugePayload);

        const { entries } = getFrontendLogsSnapshot({ limit: Infinity });
        expect(entries).toHaveLength(2);
        expect(entries[0].message).toBe('earlier-entry keep-me');
        expect(entries[1].message).toContain('giant-object ');
        expect(entries[1].message).toContain('omitted');
        expect(entries[1].message).toContain('budget');
        expect(entries[1].message.length * 2).toBeLessThan(FRONTEND_LOG_BYTE_BUDGET_BYTES);
    });

    test('preserves Date, RegExp, BigInt, and nested Error values during safe serialization', () => {
        const when = new Date('2026-12-01T12:00:00.000Z');
        const err = new Error('boom');
        console.log('types', {
            when,
            pattern: /abc/gi,
            big: 123n,
            err,
        });

        const { entries } = getFrontendLogsSnapshot();
        expect(entries).toHaveLength(1);
        const parsed = JSON.parse(entries[0].message.slice('types '.length));
        expect(parsed.when).toBe('2026-12-01T12:00:00.000Z');
        expect(parsed.pattern).toBe('/abc/gi');
        expect(parsed.big).toBe('123n');
        expect(parsed.err).toContain('Error: boom');
    });
});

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
