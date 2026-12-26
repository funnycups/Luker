import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { createDispatchContext } from '../../src/luker-dispatch/context.js';

// Reset in-memory inspector state between tests. request-inspector keeps a
// module-level Map keyed by user handle; using a unique handle per fixture
// keeps tests isolated.
let handleSeq = 0;

describe('createDispatchContext', () => {
    function baseFixture(overrides = {}) {
        const emitted = [];
        const ac = new AbortController();
        const handle = `alice-${++handleSeq}`;
        const request = {
            body: { model: 'test-model', ...(overrides.body || {}) },
            user: { profile: { handle }, directories: {} },
            headers: {},
        };
        const task = {
            id: `ctx-test-${handleSeq}`,
            owner: handle,
            abortController: ac,
        };
        const ctx = createDispatchContext({
            request, task, abortController: ac,
            onEmit: (event) => emitted.push(event),
        });
        return { ctx, emitted, ac, task, request, handle };
    }

    test('body/user/signal/fetch exposed', () => {
        const { ctx, ac, handle } = baseFixture();
        expect(ctx.body.model).toBe('test-model');
        expect(ctx.user.handle).toBe(handle);
        expect(ctx.signal).toBe(ac.signal);
        expect(typeof ctx.fetch).toBe('function');
    });

    test('emit.head then chunk then end appends events in order', () => {
        const { ctx, emitted } = baseFixture();
        ctx.emit.head({ status: 200, headers: { 'content-type': 'text/event-stream' } });
        ctx.emit.chunk(new Uint8Array([1, 2, 3]));
        ctx.emit.end();
        expect(emitted.map(e => e.kind)).toEqual(['head', 'chunk', 'end']);
        expect(emitted[0].data).toEqual({ status: 200, headers: { 'content-type': 'text/event-stream' } });
        expect(Array.from(emitted[1].data)).toEqual([1, 2, 3]);
    });

    describe('emit.head propagates whitelisted upstream headers', () => {
        // Dispatches SHOULD pass `resp.headers` (Headers instance from
        // node-fetch) instead of the historical `{}`. The context method
        // picks a small whitelist so client-side proxied fetch can surface
        // ratelimit / retry-after via Response.headers.get(). Prior to
        // this, request-retry.js (public/scripts/request-retry.js:63,131)
        // read `Retry-After` from a synthetic Response with no headers,
        // so all ratelimit-driven backoffs used the default schedule.
        test('plain object with mixed headers → only whitelisted kept, lowercased', () => {
            const { ctx, emitted } = baseFixture();
            ctx.emit.head({
                status: 429,
                headers: {
                    'Content-Type': 'application/json',
                    'Retry-After': '30',
                    'x-ratelimit-remaining': '0',
                    'set-cookie': 'session=abc',       // stripped
                    'x-custom-debug': 'zzz',           // stripped
                },
            });
            expect(emitted[0].data.headers).toEqual({
                'content-type': 'application/json',
                'retry-after': '30',
                'x-ratelimit-remaining': '0',
            });
        });

        test('Headers instance (node-fetch shape) → picked via forEach', () => {
            const { ctx, emitted } = baseFixture();
            // Headers is a WHATWG global in modern Node.
            const h = new Headers();
            h.set('content-type', 'text/event-stream');
            h.set('retry-after', '5');
            h.set('anthropic-ratelimit-tokens-remaining', '1234');
            h.set('authorization', 'Bearer sk-secret'); // stripped
            ctx.emit.head({ status: 200, headers: h });
            expect(emitted[0].data.headers).toEqual({
                'content-type': 'text/event-stream',
                'retry-after': '5',
                'anthropic-ratelimit-tokens-remaining': '1234',
            });
        });

        test('ratelimit- and x-ratelimit- prefixes all pass through', () => {
            const { ctx, emitted } = baseFixture();
            ctx.emit.head({
                status: 200,
                headers: {
                    'ratelimit-limit': '100',
                    'ratelimit-remaining': '10',
                    'ratelimit-reset': '60',
                    'x-ratelimit-limit-requests': '1000',
                    'x-ratelimit-remaining-requests': '999',
                    'anthropic-ratelimit-requests-limit': '50',
                    'x-request-id': 'req-abc',
                    'x-goog-request-id': 'goog-xyz',
                },
            });
            expect(Object.keys(emitted[0].data.headers).sort()).toEqual([
                'anthropic-ratelimit-requests-limit',
                'ratelimit-limit',
                'ratelimit-remaining',
                'ratelimit-reset',
                'x-goog-request-id',
                'x-ratelimit-limit-requests',
                'x-ratelimit-remaining-requests',
                'x-request-id',
            ]);
        });

        test('empty object → empty object (back-compat with dispatches passing {})', () => {
            const { ctx, emitted } = baseFixture();
            ctx.emit.head({ status: 200, headers: {} });
            expect(emitted[0].data.headers).toEqual({});
        });

        test('null / undefined headers → empty object', () => {
            const { ctx, emitted } = baseFixture();
            ctx.emit.head({ status: 200, headers: null });
            ctx.emit.head({ status: 200, headers: undefined });
            // second emit is post-terminal? no — head is not terminal.
            expect(emitted[0].data.headers).toEqual({});
            expect(emitted[1].data.headers).toEqual({});
        });

        test('undefined header values are skipped', () => {
            const { ctx, emitted } = baseFixture();
            ctx.emit.head({
                status: 200,
                headers: { 'content-type': undefined, 'retry-after': '10' },
            });
            expect(emitted[0].data.headers).toEqual({ 'retry-after': '10' });
        });

        test('secret / auth headers are stripped even when explicitly set', () => {
            const { ctx, emitted } = baseFixture();
            ctx.emit.head({
                status: 200,
                headers: {
                    'authorization': 'Bearer sk-1',
                    'cookie': 'session=abc',
                    'set-cookie': 'session=def',
                    'x-api-key': 'sk-2',
                    'content-type': 'application/json',
                },
            });
            expect(emitted[0].data.headers).toEqual({ 'content-type': 'application/json' });
        });
    });

    test('emit.error terminates and rejects subsequent emit', () => {
        const { ctx, emitted } = baseFixture();
        ctx.emit.error(new Error('boom'));
        expect(emitted).toHaveLength(1);
        expect(emitted[0].kind).toBe('error');
        // subsequent emits are no-op (already terminal)
        ctx.emit.chunk(new Uint8Array([9]));
        expect(emitted).toHaveLength(1);
    });

    describe('emit.error propagates err.cause', () => {
        // Several SD providers throw `new Error(msg, { cause: … })` or set
        // `err.cause = errText` after reading an upstream error body. The
        // cause carries the actionable validation detail (fal.ai loc/msg
        // pair, workersai raw text, aimlapi upstream text, sdcpp/webui
        // text). Without appending cause here, the client-side ws-delivery
        // reads `msg.message` which only carries the generic prefix.
        test('string cause appended after ": "', () => {
            const { ctx, emitted } = baseFixture();
            const err = new Error('Cloudflare Workers AI returned an error');
            err.cause = '{"errors":[{"message":"invalid model"}]}';
            ctx.emit.error(err);
            expect(emitted).toHaveLength(1);
            expect(emitted[0].data.message).toBe(
                'Cloudflare Workers AI returned an error: {"errors":[{"message":"invalid model"}]}',
            );
        });

        test('cause option constructor form (new Error(msg, {cause}))', () => {
            const { ctx, emitted } = baseFixture();
            const err = new Error('FAL.AI failed to generate image.', {
                cause: 'prompt: field required',
            });
            ctx.emit.error(err);
            expect(emitted[0].data.message).toBe(
                'FAL.AI failed to generate image.: prompt: field required',
            );
        });

        test('object cause serializes to JSON', () => {
            const { ctx, emitted } = baseFixture();
            const err = new Error('BFL failed to generate image.', {
                cause: { status: 'failed', reason: 'nsfw' },
            });
            ctx.emit.error(err);
            expect(emitted[0].data.message).toBe(
                'BFL failed to generate image.: {"status":"failed","reason":"nsfw"}',
            );
        });

        test('nested Error cause uses its message', () => {
            const { ctx, emitted } = baseFixture();
            const inner = new Error('ECONNREFUSED 127.0.0.1:1234');
            const err = new Error('SD dispatch upstream unreachable', { cause: inner });
            ctx.emit.error(err);
            expect(emitted[0].data.message).toBe(
                'SD dispatch upstream unreachable: ECONNREFUSED 127.0.0.1:1234',
            );
        });

        test('no cause → message unchanged (backwards compat)', () => {
            const { ctx, emitted } = baseFixture();
            ctx.emit.error(new Error('bare error'));
            expect(emitted[0].data.message).toBe('bare error');
        });

        test('null / undefined cause treated as absent', () => {
            const { ctx, emitted } = baseFixture();
            const err = new Error('with null cause');
            err.cause = null;
            ctx.emit.error(err);
            expect(emitted[0].data.message).toBe('with null cause');
        });

        test('empty string cause does not append trailing ": "', () => {
            const { ctx, emitted } = baseFixture();
            const err = new Error('empty cause');
            err.cause = '';
            ctx.emit.error(err);
            expect(emitted[0].data.message).toBe('empty cause');
        });

        test('non-Error thrown values still serialize', () => {
            const { ctx, emitted } = baseFixture();
            ctx.emit.error('raw string throw');
            expect(emitted[0].data.message).toBe('raw string throw');
        });
    });

    test('emit.end after emit.end is no-op', () => {
        const { ctx, emitted } = baseFixture();
        ctx.emit.end();
        ctx.emit.end();
        expect(emitted).toHaveLength(1);
    });

    describe('inspection (image)', () => {
        test('startImage sets request.__inspectorId; completeImage marks success', () => {
            const { ctx, request } = baseFixture();
            expect(request.__inspectorId).toBeUndefined();
            ctx.inspection.startImage({ source: 'sd_webui', prompt: 'a cat', model: 'sd15', width: 512, height: 512 });
            expect(typeof request.__inspectorId).toBe('string');
            // Should not throw.
            ctx.inspection.completeImage({ format: 'png', sizeBytes: 1024 });
        });

        test('failImage accepts Error object', () => {
            const { ctx } = baseFixture();
            ctx.inspection.startImage({ source: 'sd_webui', prompt: 'x' });
            expect(() => ctx.inspection.failImage(new Error('boom'), 500)).not.toThrow();
        });

        test('failImage accepts string', () => {
            const { ctx } = baseFixture();
            ctx.inspection.startImage({ source: 'sd_webui', prompt: 'x' });
            expect(() => ctx.inspection.failImage('bad', 500)).not.toThrow();
        });

        test('abort is safe to call without a running inspection', () => {
            const { ctx } = baseFixture();
            expect(() => ctx.inspection.abort()).not.toThrow();
        });

        test('attach accepts extra apiKey/wirePayload args (backwards-compatible)', () => {
            const { ctx } = baseFixture();
            ctx.inspection.startImage({ source: 'sd_webui', prompt: 'x' });
            expect(() => ctx.inspection.attach('https://example.test/txt2img', 'sk-x', { prompt: 'x' })).not.toThrow();
            // Also OK with just url (old signature).
            expect(() => ctx.inspection.attach('https://example.test/txt2img')).not.toThrow();
        });

        test('setStreamMode and inspection.attach synchronize effective stream mode', async () => {
            const { findEntry } = await import('../../src/request-inspector.js');
            const modes = [];
            const ac = new AbortController();
            const handle = `stream-sync-${++handleSeq}`;
            const request = {
                body: { model: 'jamba-1.5-large', stream: true },
                user: { profile: { handle }, directories: {} },
                headers: {},
            };
            const ctx = createDispatchContext({
                request,
                abortController: ac,
                onEmit: () => {},
                onStreamMode: (mode) => modes.push(mode),
            });
            ctx.inspection.start();
            expect(findEntry(request).stream).toBe(true);
            ctx.inspection.attach('https://api.ai21.com/studio/v1/chat/completions', 'k', { stream: false });
            expect(modes).toEqual([false]);
            expect(findEntry(request).stream).toBe(false);
            ctx.setStreamMode(true);
            expect(modes).toEqual([false, true]);
            expect(findEntry(request).stream).toBe(true);
        });
    });

    test('ctx.fetch with pre-aborted signal and POST string body rejects cleanly without uncaughtException', () => {
        const contextUrl = new URL('../../src/luker-dispatch/context.js', import.meta.url).href;
        const configUtilUrl = new URL('../../src/util/config.js', import.meta.url).href;
        const defaultConfigPath = new URL('../../default/config.yaml', import.meta.url).pathname;
        const code = `
            let uncaught = null;
            process.on('uncaughtException', (err) => {
                uncaught = err?.name + ': ' + err?.message;
            });
            const { setConfigFilePath, reloadConfigCache } = await import(${JSON.stringify(configUtilUrl)});
            setConfigFilePath(${JSON.stringify(defaultConfigPath)});
            reloadConfigCache();
            const { createDispatchContext } = await import(${JSON.stringify(contextUrl)});
            const ac = new AbortController();
            ac.abort();
            const ctx = createDispatchContext({
                request: { body: {}, user: { profile: { handle: 'u' }, directories: {} }, headers: {} },
                abortController: ac,
                onEmit: () => {},
            });
            let rejected = null;
            try {
                await ctx.fetch('http://127.0.0.1:1/', {
                    method: 'POST',
                    body: JSON.stringify({ hello: 'world' }),
                    headers: { 'Content-Type': 'application/json' },
                    signal: ctx.signal,
                });
            } catch (err) {
                rejected = { name: err?.name, message: err?.message };
            }
            await new Promise(r => setTimeout(r, 50));
            console.log(JSON.stringify({ uncaught, rejected }));
        `;
        const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
        const parsed = JSON.parse(out.trim().split('\n').pop());
        expect(parsed.uncaught).toBeNull();
        expect(parsed.rejected?.name).toBe('AbortError');
    });

    test('createDispatchHttpError, attachDispatchHttpStatus, and emit.error options propagate HTTP status', async () => {
        const {
            createDispatchContext,
            createDispatchHttpError,
            attachDispatchHttpStatus,
        } = await import('../../src/luker-dispatch/context.js');

        const created = createDispatchHttpError('missing key', 400, 'missing_key');
        expect(created).toBeInstanceOf(Error);
        expect(created.status).toBe(400);
        expect(created.code).toBe('missing_key');

        const raw = new Error('bad url');
        const tagged = attachDispatchHttpStatus(raw, 400);
        expect(tagged).toBe(raw);
        expect(tagged.status).toBe(400);

        const existing403 = Object.assign(new Error('forbidden'), { status: 403 });
        expect(attachDispatchHttpStatus(existing403, 400).status).toBe(403);

        const emitted = [];
        const ctx = createDispatchContext({
            request: { body: {}, user: { profile: { handle: 'u' }, directories: {} }, headers: {} },
            abortController: new AbortController(),
            onEmit: (ev) => emitted.push(ev),
        });
        ctx.emit.error(new Error('preflight invalid'), { status: 400, code: 'invalid_config' });
        expect(emitted).toEqual([{
            kind: 'error',
            data: { message: 'preflight invalid', status: 400, code: 'invalid_config' },
        }]);
    });

    test('routes ctx.fetch through the profile network proxy', async () => {
        const proxyHits = [];
        const targetServer = http.createServer((_req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('proxied-ok');
        });
        const proxyServer = http.createServer((req, res) => {
            proxyHits.push(String(req.url));
            const destination = new URL(String(req.url));
            const upstream = http.request({
                hostname: destination.hostname,
                port: destination.port,
                path: `${destination.pathname}${destination.search}`,
                method: req.method,
                headers: req.headers,
            }, upstreamResponse => {
                res.writeHead(upstreamResponse.statusCode, upstreamResponse.headers);
                upstreamResponse.pipe(res);
            });
            upstream.on('error', () => {
                res.writeHead(502);
                res.end();
            });
            req.pipe(upstream);
        });
        const listen = (s) => new Promise((resolve, reject) => {
            s.once('error', reject);
            s.listen(0, '127.0.0.1', () => { s.off('error', reject); resolve(s.address().port); });
        });
        const close = (s) => new Promise(resolve => s.close(resolve));

        const targetPort = await listen(targetServer);
        const proxyPort = await listen(proxyServer);
        const targetUrl = `http://127.0.0.1:${targetPort}/v1/models`;
        const proxyUrl = `http://127.0.0.1:${proxyPort}`;

        try {
            const abortController = new AbortController();
            const ctx = createDispatchContext({
                request: {
                    body: { model: 'test-model', network_proxy: proxyUrl },
                    user: { profile: { handle: 'proxy-context-test' }, directories: {} },
                    headers: {},
                },
                task: { id: 'proxy-context-job', owner: 'proxy-context-test', abortController },
                abortController,
                onEmit: () => {},
            });
            const response = await ctx.fetch(targetUrl);
            expect(await response.text()).toBe('proxied-ok');
            expect(proxyHits).toHaveLength(1);
            expect(proxyHits[0]).toContain(targetUrl);
        } finally {
            await close(proxyServer);
            await close(targetServer);
        }
    });
});
