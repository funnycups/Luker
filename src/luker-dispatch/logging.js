// SPDX-License-Identifier: AGPL-3.0-or-later
import { AsyncLocalStorage } from 'node:async_hooks';
import { redactError } from '../util/redact.js';

const loggingContext = new AsyncLocalStorage();

export function withDispatchLogging(isPrivate, callback) {
    return loggingContext.run({ isPrivate }, callback);
}

export const dispatchLog = new Proxy({}, {
    get(_target, method) {
        const actual = globalThis.console[method];
        if (typeof actual !== 'function') return actual;
        return (...args) => {
            if (!loggingContext.getStore()?.isPrivate) {
                const safeArgs = args.map(arg => (arg instanceof Error ? redactError(arg) : arg));
                return Reflect.apply(actual, globalThis.console, safeArgs);
            }
        };
    },
});
