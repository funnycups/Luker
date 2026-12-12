import { describe, expect, test } from '@jest/globals';
import { createRun } from './harness/resources/run.js';
import { manageContainerLifecycle, settleCleanup } from './e2e/_lib/container-lifecycle.js';
import { startMysqlContainer, startPostgresContainer } from './e2e/_lib/db-containers.js';

describe('container lifecycle management', () => {
    test('settleCleanup runs every step in order and surfaces all failures', async () => {
        const order = [];
        const first = new Error('proxy close failed');
        const second = new Error('container stop failed');
        await expect(settleCleanup([
            () => { order.push('proxy'); throw first; },
            () => { order.push('admin'); },
            async () => { order.push('storage'); throw second; },
        ], 'teardown')).rejects.toMatchObject({
            name: 'AggregateError',
            errors: [first, second],
        });
        expect(order).toEqual(['proxy', 'admin', 'storage']);
    });

    test('disposes scope-bound containers in LIFO order after dependent resources and deduplicates stop()', async () => {
        const events = [];
        const run = await createRun({ profile: 'unit' });
        const scope = await run.scope({ kind: 'scenario', label: 'container-lifo' });

        const handle = await manageContainerLifecycle({
            scope,
            label: 'test-db',
            start: async () => ({
                stop: async (opts) => { events.push(['container.stop', opts]); },
            }),
            init: (_container, stop) => ({ stop }),
        });

        await scope.acquire({
            kind: 'server',
            label: 'dependent-server',
            allocate: async (res) => {
                res.onDispose(async () => { events.push(['server.stop']); });
                return {};
            },
            dispose: async (record) => { await record.disposeFn(); },
        });

        const result = await run.finish({ status: 'passed' });
        expect(result.errors).toEqual([]);
        expect(events).toEqual([
            ['server.stop'],
            ['container.stop', { remove: true, removeVolumes: true }],
        ]);

        // Subsequent explicit stop is a safe no-op after scope disposal.
        await handle.stop();
        expect(events).toHaveLength(2);
    });

    test('stops and removes container immediately when post-start initialization throws', async () => {
        const stopCalls = [];
        const initError = new Error('CREATE DATABASE failed');

        const run = await createRun({ profile: 'unit' });
        const scope = await run.scope({ kind: 'scenario', label: 'init-failure' });
        await expect(manageContainerLifecycle({
            scope,
            label: 'failing-db',
            start: async () => ({
                stop: async (opts) => { stopCalls.push(opts); },
            }),
            init: async () => { throw initError; },
        })).rejects.toThrow('CREATE DATABASE failed');
        expect(stopCalls).toEqual([{ remove: true, removeVolumes: true }]);
        await run.finish({ status: 'failed' });
    });

    test('aggregates primary and cleanup errors when unscoped init and stop both fail', async () => {
        const initError = new Error('init boom');
        const stopError = new Error('stop boom');
        await expect(manageContainerLifecycle({
            label: 'double-fail',
            start: async () => ({
                stop: async () => { throw stopError; },
            }),
            init: async () => { throw initError; },
        })).rejects.toMatchObject({
            name: 'AggregateError',
            errors: [initError, stopError],
        });
    });

    test('rejects invalid database names before starting a Docker container', async () => {
        await expect(startMysqlContainer({ databases: ['valid_db', 'bad;name'] }))
            .rejects.toThrow(/unsafe database name/);
        await expect(startPostgresContainer({ databases: ['bad-name'] }))
            .rejects.toThrow(/unsafe database name/);
    });
});
