// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import { EventEmitter, inferExtensionIdFromStack } from '../../public/lib/eventemitter.js';

describe('EventEmitter inferExtensionIdFromStack', () => {
    test('recognizes legacy built-in and third-party extension stack frames', () => {
        expect(
            inferExtensionIdFromStack(
                'Error\n    at inferListenerOrigin (http://localhost/lib/eventemitter.js:59:19)\n    at http://localhost/scripts/extensions/memory-graph/main.js:12:4',
            ),
        ).toBe('memory-graph');

        expect(
            inferExtensionIdFromStack(
                'Error\n    at inferListenerOrigin (http://localhost/lib/eventemitter.js:59:19)\n    at http://localhost/scripts/extensions/third-party/my-ext/index.js:3:1',
            ),
        ).toBe('third-party/my-ext');
    });

    test('recognizes bundled built-in and lazy chunk frames', () => {
        expect(
            inferExtensionIdFromStack(
                'Error\n    at inferListenerOrigin (http://localhost/_assets/app.core.111122223333.js:10:5)\n    at http://localhost/_assets/ext.memory-graph.a1b2c3d4e5f6.js:12:4',
            ),
        ).toBe('memory-graph');

        expect(
            inferExtensionIdFromStack(
                'Error\n    at inferListenerOrigin (http://localhost/_assets/app.core.111122223333.js:10:5)\n    at http://localhost/_assets/lazy.ext.orchestrator.lens.9f8e7d6c5b4a.js:88:12',
            ),
        ).toBe('orchestrator');
    });

    test('skips shared extension bundle frames to find the calling extension', () => {
        expect(
            inferExtensionIdFromStack(
                [
                    'Error',
                    '    at inferListenerOrigin (http://localhost/_assets/app.core.111122223333.js:10:5)',
                    '    at registerSharedListener (http://localhost/_assets/ext.shared.112233445566.js:4:2)',
                    '    at init (http://localhost/_assets/ext.memory-graph.a1b2c3d4e5f6.js:12:4)',
                ].join('\n'),
            ),
        ).toBe('memory-graph');

        expect(
            inferExtensionIdFromStack(
                [
                    'Error',
                    '    at helper (http://localhost/_assets/lazy.ext.shared.modal.112233445566.js:4:2)',
                    '    at init (http://localhost/_assets/ext.regex.deadbeef0000.js:9:1)',
                ].join('\n'),
            ),
        ).toBe('regex');

        expect(
            inferExtensionIdFromStack(
                'Error\n    at helper (http://localhost/_assets/ext.shared.112233445566.js:4:2)\n    at core (http://localhost/_assets/app.core.111122223333.js:20:3)',
            ),
        ).toBe('');
    });

    test('normalizes Windows separators and ignores non-matching frames or non-strings', () => {
        expect(
            inferExtensionIdFromStack(
                'Error\n    at http://localhost\\_assets\\ext.memory-graph.a1b2c3d4e5f6.js:12:4',
            ),
        ).toBe('memory-graph');

        expect(inferExtensionIdFromStack('Error\n    at http://localhost/_assets/app.core.111122223333.js:1:1')).toBe('');
        expect(inferExtensionIdFromStack('Error\n    at http://localhost/_assets/ext.memory-graph.a1b2c3d4e5f6.json:1:1')).toBe('');
        expect(inferExtensionIdFromStack(null)).toBe('');
        expect(inferExtensionIdFromStack(undefined)).toBe('');
    });

    test('preserves explicit pluginId metadata on EventEmitter.on()', () => {
        const emitter = new EventEmitter();
        emitter.on('test_event', () => {}, { pluginId: 'memory-graph', priority: 5 });
        const [meta] = emitter.getListenersMeta('test_event');
        expect(meta.pluginId).toBe('memory-graph');
        expect(meta.priority).toBe(5);
    });
});
