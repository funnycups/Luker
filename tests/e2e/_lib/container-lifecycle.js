import { failureFrom, failureGroup } from '../../harness/resources/errors.js';

/**
 * Run cleanup steps in order, executing every step even if an earlier one fails.
 * Rethrows the single error or an AggregateError if any step throws.
 *
 * @param {Array<() => unknown | Promise<unknown>>} steps
 * @param {string} [label]
 */
export async function settleCleanup(steps, label = 'Test cleanup failed') {
    const errors = [];
    for (const step of steps) {
        try {
            await step();
        } catch (error) {
            errors.push(failureFrom(error, `${label}: non-Error rejection`));
        }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw failureGroup(errors, `${label}: ${errors.map(e => e.message).join('; ')}`);
}

/**
 * Create an idempotent stop callback that removes the container and any
 * associated anonymous volumes.
 *
 * @param {{ stop: (opts: { remove: boolean, removeVolumes: boolean }) => Promise<unknown> }} container
 * @returns {() => Promise<void>}
 */
function createIdempotentStop(container) {
    let stopped = false;
    let inFlight = null;
    return () => {
        if (stopped) return Promise.resolve();
        if (inFlight) return inFlight;
        inFlight = Promise.resolve()
            .then(() => container.stop({ remove: true, removeVolumes: true }))
            .then(() => {
                stopped = true;
            })
            .finally(() => {
                inFlight = null;
            });
        return inFlight;
    };
}

async function registerJestRunCleanup(stop) {
    if (globalThis.__lukerJestManagedEnvironment !== true) return;
    const { registerRunCleanup } = await import('../../harness/jest-run.js');
    registerRunCleanup(stop);
}

/**
 * Start a Docker test container with guaranteed cleanup on initialization
 * failure, optional binding to a managed ResourceScope (disposed in LIFO
 * order), and automatic Jest run-finish registration when running inside
 * ManagedTestEnvironment without an explicit scope.
 *
 * @template TContainer, TResult
 * @param {object} options
 * @param {object} [options.scope]  Optional managed ResourceScope.
 * @param {string} options.label    Resource label for diagnostics.
 * @param {() => Promise<TContainer>} options.start
 * @param {(container: TContainer, stop: () => Promise<void>) => TResult | Promise<TResult>} options.init
 * @returns {Promise<TResult>}
 */
export async function manageContainerLifecycle({ scope, label, start, init }) {
    if (scope !== undefined && scope !== null) {
        const resolvedScope = typeof scope.resolveScope === 'function' ? await scope.resolveScope() : scope;
        if (!resolvedScope || typeof resolvedScope.acquire !== 'function') {
            throw new TypeError(`manageContainerLifecycle(${label}): scope must be a managed resource scope`);
        }
        return resolvedScope.acquire({
            kind: 'docker-container',
            label,
            allocate: async (handle) => {
                const container = await start();
                const stop = createIdempotentStop(container);
                handle.onDispose(stop);
                return await init(container, stop);
            },
            dispose: async (record) => {
                if (typeof record.disposeFn === 'function') {
                    await record.disposeFn();
                }
            },
        });
    }

    const container = await start();
    const stop = createIdempotentStop(container);
    let result;
    try {
        result = await init(container, stop);
    } catch (primary) {
        try {
            await stop();
        } catch (cleanup) {
            throw failureGroup(
                [failureFrom(primary), failureFrom(cleanup)],
                `Container startup and cleanup failed (${label})`,
            );
        }
        throw primary;
    }
    try {
        await registerJestRunCleanup(stop);
    } catch (primary) {
        try {
            await stop();
        } catch (cleanup) {
            throw failureGroup(
                [failureFrom(primary), failureFrom(cleanup)],
                `Container cleanup registration and teardown failed (${label})`,
            );
        }
        throw primary;
    }
    return result;
}
