import express from 'express';

/**
 * Creates a lightweight Express router that dynamically loads and delegates to
 * an underlying router module on the first matching request.
 *
 * Loading failures clear the cached promise and forward the error to Express
 * error-handling middleware via `next(error)` so callers see the real failure
 * and subsequent requests can retry.
 *
 * @param {() => Promise<Record<string, any> | import('express').RequestHandler>} loader
 * @param {string} [exportName='router']
 * @returns {import('express').Router & { load: () => Promise<import('express').RequestHandler>, isLazyRouter: true }}
 */
export function createLazyRouter(loader, exportName = 'router') {
    if (typeof loader !== 'function') {
        throw new TypeError('createLazyRouter: loader must be a function');
    }

    const wrapper = /** @type {import('express').Router & { load: () => Promise<import('express').RequestHandler>, isLazyRouter: true }} */ (
        express.Router()
    );
    /** @type {import('express').RequestHandler | null} */
    let resolvedRouter = null;
    /** @type {Promise<import('express').RequestHandler> | null} */
    let loadPromise = null;

    function loadRouter() {
        if (resolvedRouter) {
            return Promise.resolve(resolvedRouter);
        }
        if (!loadPromise) {
            loadPromise = Promise.resolve()
                .then(() => loader())
                .then((loaded) => {
                    const candidate = typeof loaded === 'function'
                        ? loaded
                        : loaded?.[exportName];
                    if (typeof candidate !== 'function') {
                        throw new TypeError(
                            `createLazyRouter: expected function export "${exportName}" from lazy router loader`,
                        );
                    }
                    resolvedRouter = candidate;
                    return candidate;
                })
                .catch((error) => {
                    loadPromise = null;
                    throw error;
                });
        }
        return loadPromise;
    }

    wrapper.isLazyRouter = true;
    wrapper.load = loadRouter;

    wrapper.use((req, res, next) => {
        if (resolvedRouter) {
            return resolvedRouter(req, res, next);
        }
        loadRouter().then(
            (router) => router(req, res, next),
            (error) => next(error),
        );
    });

    return wrapper;
}
