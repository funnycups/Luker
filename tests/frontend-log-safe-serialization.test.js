// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
    clearFrontendLogs,
    getFrontendLogsSnapshot,
    installFrontendLogCapture,
    setFrontendConsoleDebugLoggingEnabled,
} from '../public/scripts/frontend-log-manager.js';
import { installLazyPresetSlots } from '../public/scripts/util/lazy-preset-slots.js';

describe('frontend-log-manager safe serialization', () => {
    beforeEach(() => {
        if (!globalThis.window) {
            globalThis.window = {
                location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
                addEventListener: () => {},
            };
        }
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

    test('marks circular references as [Circular] without collapsing the whole object and preserves shared non-circular references', () => {
        const shared = { name: 'shared' };
        const obj = { first: shared, second: shared, status: 'alive' };
        obj.self = obj;

        console.log('graph', obj);

        const { entries } = getFrontendLogsSnapshot();
        expect(entries).toHaveLength(1);
        expect(entries[0].message).toBe(
            'graph {"first":{"name":"shared"},"second":{"name":"shared"},"status":"alive","self":"[Circular]"}',
        );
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
