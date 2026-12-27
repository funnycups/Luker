import http from 'node:http';

import express from 'express';

import {
    assembleResourceFields,
    getCachedResourceAccount,
    getResourceResetEpoch,
    invalidateResourceReads,
    loadResourceBootstrap,
    readResourceJson,
    readResourceText,
    resetResourceReads,
} from '../../public/scripts/resource-read.js';

function listen(app) {
    const server = http.createServer(app);
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            resolve({ server, baseURL: `http://127.0.0.1:${port}` });
        });
    });
}

afterEach(() => {
    resetResourceReads();
});

test('rejects a changed field without publishing or retrying', async () => {
    let directoryRequests = 0;
    let releaseField;
    let fieldStarted;
    const fieldGate = new Promise((resolve) => { releaseField = resolve; });
    const fieldEntered = new Promise((resolve) => { fieldStarted = resolve; });

    const app = express();
    app.get('/directory', (request, response) => {
        directoryRequests += 1;
        response.json({
            containers: [{ path: '', keys: ['field'] }],
            fields: [{ path: '/field', etag: 'W/"v1"' }],
        });
    });
    app.get('/field', async (request, response) => {
        fieldStarted();
        await fieldGate;
        response.set('Cache-Control', 'private, no-cache');
        response.set('ETag', 'W/"v2"');
        response.type('application/json').send('"value2"');
    });

    const { server, baseURL } = await listen(app);
    const workObject = { field: 'value1' };
    try {
        const assembly = assembleResourceFields({
            directoryUrl: `${baseURL}/directory`,
            fieldUrl: path => `${baseURL}${path}`,
        });

        await fieldEntered;
        releaseField();

        await expect(assembly).rejects.toMatchObject({
            code: 'read_conflict',
            path: '/field',
            expected: 'W/"v1"',
            actual: 'W/"v2"',
        });
        expect(workObject).toEqual({ field: 'value1' });
        expect(directoryRequests).toBe(1);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

test('reports a field that disappeared after the directory as a conflict', async () => {
    const app = express();
    app.get('/directory', (request, response) => {
        response.json({
            containers: [{ path: '', keys: ['gone'] }],
            fields: [{ path: '/gone', etag: 'W/"gone"' }],
        });
    });
    app.get('/field', (request, response) => response.sendStatus(404));

    const { server, baseURL } = await listen(app);
    try {
        await expect(assembleResourceFields({
            directoryUrl: `${baseURL}/directory`,
            fieldUrl: () => `${baseURL}/field`,
        })).rejects.toMatchObject({ code: 'read_conflict', path: '/gone', expected: 'W/"gone"' });
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

test('assembles matching field values and preserves JSON types', async () => {
    const app = express();
    app.get('/directory', (request, response) => {
        response.json({
            containers: [{ path: '', keys: ['flag', 'nullable', 'list', 'nested'] }],
            fields: [
                { path: '/flag', etag: 'W/"flag"' },
                { path: '/nullable', etag: 'W/"nullable"' },
                { path: '/list', etag: 'W/"list"' },
                { path: '/nested', etag: 'W/"nested"' },
            ],
        });
    });
    for (const [path, etag, body] of [
        ['/flag', 'W/"flag"', 'true'],
        ['/nullable', 'W/"nullable"', 'null'],
        ['/list', 'W/"list"', '[1,"two"]'],
        ['/nested', 'W/"nested"', '{"a":1}'],
    ]) {
        app.get(path, (request, response) => {
            response.set('ETag', etag);
            response.type('application/json').send(body);
        });
    }

    const { server, baseURL } = await listen(app);
    try {
        const assembled = await assembleResourceFields({
            directoryUrl: `${baseURL}/directory`,
            fieldUrl: path => `${baseURL}${path}`,
        });
        expect(assembled.values.get('/flag')).toBe(true);
        expect(assembled.values.get('/nullable')).toBeNull();
        expect(assembled.values.get('/list')).toEqual([1, 'two']);
        expect(assembled.values.get('/nested')).toEqual({ a: 1 });
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

function addFieldDirectory(app, count) {
    app.get('/directory', (request, response) => response.json({
        fields: Array.from({ length: count }, (_, index) => ({
            path: `/field/${index}`,
            etag: `W/"field-${index}"`,
        })),
    }));
}

test('assembles a large directory within the field request concurrency budget', async () => {
    const app = express();
    addFieldDirectory(app, 200);
    let active = 0;
    let peak = 0;
    app.get('/field/:index', async (request, response) => {
        active += 1;
        peak = Math.max(peak, active);
        try {
            if (active > 64) return response.sendStatus(503);
            await new Promise(resolve => setTimeout(resolve, 5));
            response.set('ETag', `W/"field-${request.params.index}"`);
            return response.json({ index: Number(request.params.index) });
        } finally {
            active -= 1;
        }
    });
    const { server, baseURL } = await listen(app);
    try {
        const { values } = await assembleResourceFields({
            directoryUrl: `${baseURL}/directory`,
            fieldUrl: path => `${baseURL}${path}`,
        });
        expect(values.size).toBe(200);
        for (let index = 0; index < 200; index += 1) {
            expect(values.get(`/field/${index}`)).toEqual({ index });
        }
        expect(peak).toBeGreaterThan(1);
        expect(peak).toBeLessThanOrEqual(64);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

test('aborting a large assembly leaves queued fields unread', async () => {
    const app = express();
    addFieldDirectory(app, 200);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let started;
    const firstField = new Promise(resolve => { started = resolve; });
    app.get('/field/:index', async (request, response) => {
        started();
        await gate;
        response.set('ETag', `W/"field-${request.params.index}"`).json(null);
    });
    const { server, baseURL } = await listen(app);
    const controller = new AbortController();
    const requested = [];
    try {
        const pending = assembleResourceFields({
            directoryUrl: `${baseURL}/directory`,
            fieldUrl: path => { requested.push(path); return `${baseURL}${path}`; },
            signal: controller.signal,
        });
        await firstField;
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(requested.length).toBeLessThanOrEqual(64);
    } finally {
        release();
        await new Promise(resolve => server.close(resolve));
    }
});

test.each(['missing', 'changed'])('a %s field stops the remaining directory from being queued', async (failure) => {
    const app = express();
    addFieldDirectory(app, 200);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    app.get('/field/:index', async (request, response) => {
        if (request.params.index === '0') {
            if (failure === 'missing') return response.sendStatus(404);
            return response.set('ETag', 'W/"changed"').json(null);
        }
        await gate;
        return response.set('ETag', `W/"field-${request.params.index}"`).json(null);
    });
    const { server, baseURL } = await listen(app);
    const requested = [];
    try {
        await expect(assembleResourceFields({
            directoryUrl: `${baseURL}/directory`,
            fieldUrl: path => { requested.push(path); return `${baseURL}${path}`; },
        })).rejects.toMatchObject({ code: 'read_conflict', path: '/field/0' });
    } finally {
        release();
        await new Promise(resolve => server.close(resolve));
    }
    expect(requested.length).toBeLessThanOrEqual(64);
});

test('aborts sibling in-flight fields on conflict so a fresh assembly reads new validators', async () => {
    let version = 1;
    let slowRequests = 0;
    let firstSlowStarted;
    const slowEntered = new Promise(resolve => { firstSlowStarted = resolve; });
    let releaseFirstSlow;
    const firstSlowGate = new Promise(resolve => { releaseFirstSlow = resolve; });

    const app = express();
    app.get('/directory', (request, response) => {
        response.json({
            containers: [{ path: '', keys: ['fast', 'slow'] }],
            fields: [
                { path: '/fast', etag: `W/"fast-v${version}"` },
                { path: '/slow', etag: `W/"slow-v${version}"` },
            ],
        });
    });
    app.get('/fast', async (request, response) => {
        await slowEntered;
        if (version === 1) {
            version = 2;
        }
        response.set('Cache-Control', 'private, no-cache');
        response.set('ETag', `W/"fast-v${version}"`);
        response.type('application/json').send(`"fast-${version}"`);
    });
    app.get('/slow', async (request, response) => {
        slowRequests += 1;
        if (slowRequests === 1) {
            firstSlowStarted();
            await firstSlowGate;
            response.set('Cache-Control', 'private, no-cache');
            response.set('ETag', 'W/"slow-v1"');
            response.type('application/json').send('"slow-1"');
            return;
        }
        response.set('Cache-Control', 'private, no-cache');
        response.set('ETag', `W/"slow-v${version}"`);
        response.type('application/json').send(`"slow-${version}"`);
    });

    const { server, baseURL } = await listen(app);
    try {
        await expect(assembleResourceFields({
            directoryUrl: `${baseURL}/directory`,
            fieldUrl: path => `${baseURL}${path}`,
        })).rejects.toMatchObject({
            code: 'read_conflict',
            path: '/fast',
            expected: 'W/"fast-v1"',
            actual: 'W/"fast-v2"',
        });

        const fresh = await assembleResourceFields({
            directoryUrl: `${baseURL}/directory`,
            fieldUrl: path => `${baseURL}${path}`,
        });
        expect(fresh.values.get('/fast')).toBe('fast-2');
        expect(fresh.values.get('/slow')).toBe('slow-2');
        expect(slowRequests).toBe(2);
    } finally {
        releaseFirstSlow();
        resetResourceReads();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});

test('preserves each subscriber when one caller cancels a shared request', async () => {
    let requests = 0;
    const app = express();
    app.get('/shared', async (request, response) => {
        requests += 1;
        await new Promise(resolve => setTimeout(resolve, 100));
        response.type('application/json').send('"shared"');
    });

    const { server, baseURL } = await listen(app);
    const url = `${baseURL}/shared`;
    try {
        const controller = new AbortController();
        const cancelled = readResourceText(url, { signal: controller.signal });
        const survivor = readResourceText(url);

        controller.abort();

        await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
        await expect(survivor).resolves.toMatchObject({ text: '"shared"' });
        expect(requests).toBe(1);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});

test('starts a fresh read when the last subscriber aborts in the same turn', async () => {
    let requests = 0;
    let started;
    const firstRequest = new Promise(resolve => { started = resolve; });
    const app = express();
    app.get('/shared', (request, response) => {
        requests += 1;
        if (requests === 1) {
            started();
            return;
        }
        response.json('fresh');
    });

    const { server, baseURL } = await listen(app);
    const url = `${baseURL}/shared`;
    try {
        const controller = new AbortController();
        const cancelled = readResourceText(url, { signal: controller.signal });
        await firstRequest;

        controller.abort();
        const replacement = readResourceText(url);

        await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
        await expect(replacement).resolves.toMatchObject({ text: '"fresh"' });
        expect(requests).toBe(2);
    } finally {
        resetResourceReads();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});

test('shares a single replacement read across invalidated and new callers', async () => {
    let requests = 0;
    let firstStarted;
    let replacementStarted;
    let release;
    const firstRequest = new Promise(resolve => { firstStarted = resolve; });
    const replacementRequest = new Promise(resolve => { replacementStarted = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const app = express();
    app.get('/shared', async (request, response) => {
        requests += 1;
        if (requests === 1) {
            firstStarted();
            return;
        }
        replacementStarted();
        await gate;
        response.json('replacement');
    });

    const { server, baseURL } = await listen(app);
    const url = `${baseURL}/shared`;
    try {
        const initial = readResourceText(url);
        await firstRequest;

        invalidateResourceReads([url]);
        const replacement = readResourceText(url);
        await replacementRequest;
        const subscriber = readResourceText(url);
        release();

        await expect(Promise.all([initial, replacement, subscriber])).resolves.toEqual([
            expect.objectContaining({ text: '"replacement"' }),
            expect.objectContaining({ text: '"replacement"' }),
            expect.objectContaining({ text: '"replacement"' }),
        ]);
        expect(requests).toBe(2);
    } finally {
        release();
        resetResourceReads();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});

test('transparently retries an invalidated in-flight read without returning stale data', async () => {
    let requests = 0;
    let firstStarted;
    const requestStarted = new Promise((resolve) => { firstStarted = resolve; });
    const app = express();
    app.get('/slow', async (request, response) => {
        requests += 1;
        if (requests === 1) {
            firstStarted();
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, 100);
                response.once('close', () => {
                    clearTimeout(timer);
                    resolve();
                });
            });
            if (!response.writableEnded && !response.destroyed) {
                response.type('application/json').send('"stale"');
            }
            return;
        }
        response.type('application/json').send('"fresh"');
    });

    const { server, baseURL } = await listen(app);
    const url = `${baseURL}/slow`;
    try {
        const pending = readResourceText(url);
        await requestStarted;
        invalidateResourceReads([url]);

        await expect(pending).resolves.toMatchObject({ text: '"fresh"' });
        expect(requests).toBe(2);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});

test('aborts assembleResourceFields when an in-flight field or its directory is invalidated instead of assembling a mixed snapshot', async () => {
    let fieldBRequests = 0;
    let markFieldBStarted;
    const fieldBStarted = new Promise((resolve) => { markFieldBStarted = resolve; });
    let releaseFirstFieldB;
    const firstFieldBGate = new Promise((resolve) => { releaseFirstFieldB = resolve; });

    const app = express();
    app.get('/directory', (_request, response) => {
        response.json({
            containers: [{ path: '', keys: ['a', 'b'] }],
            fields: [
                { path: '/a', etag: 'W/"a-v1"' },
                { path: '/b', etag: 'W/"b-same"' },
            ],
        });
    });
    app.get('/a', (_request, response) => {
        response.set('ETag', 'W/"a-v1"').json('stale-a');
    });
    app.get('/b', async (_request, response) => {
        fieldBRequests += 1;
        if (fieldBRequests === 1) {
            markFieldBStarted();
            await firstFieldBGate;
            if (response.writableEnded || response.destroyed) return;
        }
        response.set('ETag', 'W/"b-same"').json('same-b');
    });

    const { server, baseURL } = await listen(app);
    try {
        const pending = assembleResourceFields({
            directoryUrl: `${baseURL}/directory`,
            fieldUrl: fieldPath => `${baseURL}${fieldPath}`,
        });
        await fieldBStarted;
        invalidateResourceReads([`${baseURL}/directory`, `${baseURL}/a`, `${baseURL}/b`]);
        releaseFirstFieldB();

        await expect(pending).rejects.toMatchObject({
            name: 'AbortError',
            resourceInvalidated: true,
        });
        expect(fieldBRequests).toBe(1);
    } finally {
        releaseFirstFieldB();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});

test('reports an invalid JSON body as a resource error', async () => {
    const app = express();
    app.get('/broken', (request, response) => {
        response.type('application/json').send('{not json');
    });

    const { server, baseURL } = await listen(app);
    try {
        await expect(readResourceJson(`${baseURL}/broken`)).rejects.toMatchObject({
            code: 'invalid_resource',
        });
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});

test('resetResourceReads increments resetEpoch and rejects late responses even after generations clear', async () => {
    const epochBefore = getResourceResetEpoch();
    const origFetch = globalThis.fetch;
    let resolveResponse;
    const responseGate = new Promise((resolve) => { resolveResponse = resolve; });

    globalThis.fetch = async () => {
        await responseGate;
        // Simulate a fetch that ignored abort and still resolved with stale body
        return {
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ etag: 'W/"stale"', 'content-type': 'application/json' }),
            text: async () => '"stale"',
        };
    };

    try {
        const pending = readResourceText('/api/test/reset-epoch');
        resetResourceReads();
        expect(getResourceResetEpoch()).toBe(epochBefore + 1);
        resolveResponse();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
        globalThis.fetch = origFetch;
    }
});

test('resetResourceReads aborts in-flight loadResourceBootstrap and fences stale account responses', async () => {
    const origFetch = globalThis.fetch;
    resetResourceReads();

    const signals = [];
    const resolvers = [];
    globalThis.fetch = (_url, init = {}) => {
        signals.push(init.signal);
        return new Promise((resolve, reject) => {
            resolvers.push({ resolve, reject });
        });
    };

    try {
        const staleBootstrap = loadResourceBootstrap();
        expect(signals).toHaveLength(1);
        expect(signals[0]?.aborted).toBe(false);

        resetResourceReads();
        expect(signals[0]?.aborted).toBe(true);

        const freshBootstrap = loadResourceBootstrap();
        expect(signals).toHaveLength(2);

        // Even if the stale fetch ignores abort and resolves with the old account, it must not poison cachedResourceAccount.
        resolvers[0].resolve({
            ok: true,
            status: 200,
            json: async () => ({ account: 'stale-account' }),
        });
        await expect(staleBootstrap).rejects.toMatchObject({ name: 'AbortError' });
        expect(getCachedResourceAccount()).toBeNull();

        resolvers[1].resolve({
            ok: true,
            status: 200,
            json: async () => ({ account: 'fresh-account' }),
        });
        await expect(freshBootstrap).resolves.toEqual({ account: 'fresh-account' });
        expect(getCachedResourceAccount()).toBe('fresh-account');
    } finally {
        globalThis.fetch = origFetch;
        resetResourceReads();
    }
});
