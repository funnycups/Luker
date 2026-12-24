// SPDX-License-Identifier: AGPL-3.0-or-later
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import nodeFetch from 'node-fetch';
import request from 'supertest';

import { router as presetsRouter } from '../../src/endpoints/presets.js';
import {
    MAX_JSON_DEPTH,
    MAX_PRESET_BYTES,
    MAX_REDIRECTS,
    PresetUrlImportError,
    createImportUrlHandler,
    fetchRemotePresetJson,
    normalizeRemotePresetUrl,
    validateImportedPresetObject,
} from '../../src/endpoints/preset-url-import.js';

const exec = promisify(execFile);

function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve(server.address().port);
        });
    });
}

function closeServer(server) {
    return new Promise((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
        server.closeAllConnections?.();
    });
}

function buildNestedObject(depth) {
    let node = { leaf: true };
    for (let i = 1; i < depth; i++) {
        node = { child: node };
    }
    return node;
}

describe('normalizeRemotePresetUrl', () => {
    test('rewrites GitHub blob URLs to raw.githubusercontent.com preserving query and stripping hash', () => {
        const first = normalizeRemotePresetUrl('https://github.com/owner/repo/blob/main/presets/clean.json?foo=1#top');
        expect(first.sourceUrl).toBe('https://github.com/owner/repo/blob/main/presets/clean.json?foo=1#top');
        expect(first.resolvedUrl).toBe('https://raw.githubusercontent.com/owner/repo/main/presets/clean.json?foo=1');
        expect(first.parsed.hostname).toBe('raw.githubusercontent.com');

        const second = normalizeRemotePresetUrl('https://www.github.com/owner/repo/blob/main/a.json');
        expect(second.resolvedUrl).toBe('https://raw.githubusercontent.com/owner/repo/main/a.json');
    });

    test('preserves non-blob GitHub URLs and regular URLs while stripping hash fragments', () => {
        const nonBlob = normalizeRemotePresetUrl('https://github.com/owner/repo/releases/download/v1/preset.json?dl=1#section');
        expect(nonBlob.resolvedUrl).toBe('https://github.com/owner/repo/releases/download/v1/preset.json?dl=1');

        const regular = normalizeRemotePresetUrl('https://example.com/presets/demo.json?v=2#frag');
        expect(regular.resolvedUrl).toBe('https://example.com/presets/demo.json?v=2');
    });

    test.each([
        ['', 'missing_url'],
        ['   ', 'missing_url'],
        [null, 'missing_url'],
        [undefined, 'missing_url'],
        ['not-a-url', 'invalid_url'],
        ['https://', 'invalid_url'],
        ['example.com/preset.json', 'invalid_url'],
        ['ftp://example.com/preset.json', 'unsupported_protocol'],
        ['file:///etc/passwd', 'unsupported_protocol'],
        ['data:application/json,{}', 'unsupported_protocol'],
        ['javascript:alert(1)', 'unsupported_protocol'],
        ['https://user:pass@example.com/preset.json', 'url_credentials_forbidden'],
        ['https://token@example.com/preset.json', 'url_credentials_forbidden'],
        ['https://:secret@example.com/preset.json', 'url_credentials_forbidden'],
        ['https://example.com:8443/preset.json', 'non_default_port'],
        ['https://example.com:80/preset.json', 'non_default_port'],
        ['http://example.com:8080/preset.json', 'non_default_port'],
        ['http://localhost/preset.json', 'ssrf_blocked'],
        ['https://sub.localhost/preset.json', 'ssrf_blocked'],
        ['http://localhost./preset.json', 'ssrf_blocked'],
        ['http://ip6-localhost/preset.json', 'ssrf_blocked'],
        ['http://127.0.0.1/preset.json', 'ssrf_blocked'],
        ['http://[::1]/preset.json', 'ssrf_blocked'],
        ['http://169.254.169.254/latest/meta-data', 'ssrf_blocked'],
        ['http://10.0.0.1/preset.json', 'ssrf_blocked'],
        ['http://192.168.1.1/preset.json', 'ssrf_blocked'],
    ])('rejects %j with %s', (input, expectedCode) => {
        let caught;
        try {
            normalizeRemotePresetUrl(input);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(PresetUrlImportError);
        expect(caught.status).toBe(400);
        expect(caught.code).toBe(expectedCode);
    });
});

describe('validateImportedPresetObject', () => {
    test('accepts valid non-empty plain objects up to depth 32', () => {
        const valid = { temperature: 0.7, prompts: [{ identifier: 'main', content: 'Hello' }] };
        expect(validateImportedPresetObject(valid)).toBe(valid);

        const maxAllowed = buildNestedObject(MAX_JSON_DEPTH);
        expect(validateImportedPresetObject(maxAllowed)).toBe(maxAllowed);
    });

    test.each([
        null,
        undefined,
        'string',
        123,
        true,
        [],
        [{ a: 1 }],
    ])('rejects non-object value %j with not_json_object', (value) => {
        let caught;
        try {
            validateImportedPresetObject(value);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(PresetUrlImportError);
        expect(caught.status).toBe(422);
        expect(caught.code).toBe('not_json_object');
    });

    test('rejects empty object with empty_preset', () => {
        let caught;
        try {
            validateImportedPresetObject({});
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(PresetUrlImportError);
        expect(caught.status).toBe(422);
        expect(caught.code).toBe('empty_preset');
    });

    test('rejects forbidden keys parsed via JSON.parse with forbidden_key', () => {
        for (const payload of [
            '{"__proto__":{"polluted":true}}',
            '{"nested":{"constructor":{"x":1}}}',
            '{"list":[{"prototype":{}}]}',
        ]) {
            const parsed = JSON.parse(payload);
            let caught;
            try {
                validateImportedPresetObject(parsed);
            } catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(PresetUrlImportError);
            expect(caught.status).toBe(422);
            expect(caught.code).toBe('forbidden_key');
        }
    });

    test('rejects nesting depth > 32 with max_depth_exceeded', () => {
        const tooDeep = buildNestedObject(MAX_JSON_DEPTH + 1);
        let caught;
        try {
            validateImportedPresetObject(tooDeep);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(PresetUrlImportError);
        expect(caught.status).toBe(422);
        expect(caught.code).toBe('max_depth_exceeded');
    });
});

describe('POST /api/presets/import-url integration', () => {
    /** @type {http.Server} */
    let upstreamServer;
    let upstreamPort;
    /** @type {http.Server} */
    let proxyServer;
    let proxyPort;
    /** @type {https.Server} */
    let tlsServer;
    let tlsPort;
    let tlsDir;
    let tlsCaPem;

    /** @type {string[]} */
    let upstreamHits;
    /** @type {string[]} */
    let proxyHits;
    /** @type {(req: http.IncomingMessage, res: http.ServerResponse) => void} */
    let upstreamHandler;
    /** @type {Map<string, Array<{ address: string, family: 4 | 6 }>>} */
    let dnsRecords;
    /** @type {(url: string) => string} */
    let activeProxyResolver;
    /** @type {Array<{ url: string, agent: unknown }>} */
    let dispatchedRequests;

    beforeAll(async () => {
        upstreamServer = http.createServer((req, res) => {
            upstreamHits.push(req.url || '/');
            upstreamHandler(req, res);
        });
        upstreamPort = await listen(upstreamServer);

        proxyServer = http.createServer((req, res) => {
            proxyHits.push(String(req.url || ''));
            const target = new URL(String(req.url));
            const proxyReq = http.request({
                hostname: '127.0.0.1',
                port: upstreamPort,
                path: `${target.pathname}${target.search}`,
                method: req.method,
                headers: { ...req.headers, host: target.host },
            }, (proxyRes) => {
                res.writeHead(proxyRes.statusCode, proxyRes.headers);
                proxyRes.pipe(res);
            });
            proxyReq.on('error', () => {
                res.writeHead(502);
                res.end();
            });
            req.pipe(proxyReq);
        });
        proxyPort = await listen(proxyServer);

        tlsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'luker-preset-tls-'));
        await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=Preset Test CA'], { cwd: tlsDir });
        await exec('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=tls.example.com'], { cwd: tlsDir });
        await fs.writeFile(path.join(tlsDir, 'ext'), 'subjectAltName=DNS:tls.example.com\nextendedKeyUsage=serverAuth\n');
        await exec('openssl', ['x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.pem', '-days', '1', '-extfile', 'ext'], { cwd: tlsDir });
        const [key, cert, caPem] = await Promise.all(['server.key', 'server.pem', 'ca.pem'].map(name => fs.readFile(path.join(tlsDir, name))));
        tlsCaPem = caPem;
        tlsServer = https.createServer({ key, cert }, (_req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ temperature: 0.5 }));
        });
        tlsPort = await listen(tlsServer);
    });

    afterAll(async () => {
        await closeServer(upstreamServer);
        await closeServer(proxyServer);
        await closeServer(tlsServer);
        await fs.rm(tlsDir, { recursive: true, force: true });
    });

    beforeEach(() => {
        upstreamHits = [];
        proxyHits = [];
        dispatchedRequests = [];
        activeProxyResolver = () => '';
        dnsRecords = new Map([
            ['raw.githubusercontent.com', [{ address: '93.184.216.34', family: 4 }]],
            ['presets.example.com', [{ address: '93.184.216.34', family: 4 }]],
            ['hop1.example.com', [{ address: '93.184.216.34', family: 4 }]],
            ['hop2.example.com', [{ address: '93.184.216.34', family: 4 }]],
            ['hop3.example.com', [{ address: '93.184.216.34', family: 4 }]],
            ['hop4.example.com', [{ address: '93.184.216.34', family: 4 }]],
            ['tls.example.com', [{ address: '93.184.216.34', family: 4 }]],
            ['wrong-host.example.com', [{ address: '93.184.216.34', family: 4 }]],
            ['private-dns.example.com', [{ address: '127.0.0.1', family: 4 }]],
            ['internal.nip.io', [{ address: '127.0.0.1', family: 4 }]],
        ]);
        upstreamHandler = (_req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ temperature: 0.7, prompt_order: [] }));
        };
    });

    function createFixtureFetch({ routeThroughProxy = false } = {}) {
        return async (url, init = {}) => {
            dispatchedRequests.push({ url: String(url), agent: init.agent });
            const parsed = new URL(String(url));
            if (parsed.hostname === 'dead.example.com') {
                const deadPort = await (() => new Promise((resolve) => {
                    const srv = http.createServer();
                    srv.listen(0, '127.0.0.1', () => {
                        const { port } = srv.address();
                        srv.close(() => resolve(port));
                    });
                }))();
                return nodeFetch(`http://127.0.0.1:${deadPort}${parsed.pathname}`, {
                    method: init.method,
                    signal: init.signal,
                    headers: init.headers,
                });
            }
            if (parsed.protocol === 'https:' && (parsed.hostname === 'tls.example.com' || parsed.hostname === 'wrong-host.example.com')) {
                const agent = new https.Agent({
                    ca: init.agent?.ca,
                    servername: parsed.hostname,
                    checkServerIdentity: (_host, cert) => tls.checkServerIdentity(parsed.hostname, cert),
                });
                return nodeFetch(`https://127.0.0.1:${tlsPort}${parsed.pathname}${parsed.search}`, {
                    method: init.method,
                    redirect: init.redirect,
                    signal: init.signal,
                    headers: { ...(init.headers || {}), host: parsed.host },
                    agent,
                });
            }
            if (routeThroughProxy && init.agent) {
                return nodeFetch(String(url), init);
            }
            const configuredAnswers = dnsRecords.get(parsed.hostname);
            if (init.agent && (!configuredAnswers || configuredAnswers.some(entry => entry.address !== '93.184.216.34'))) {
                return nodeFetch(String(url), init);
            }
            const rest = { ...init, headers: { ...(init.headers || {}), host: parsed.host } };
            delete rest.agent;
            return nodeFetch(`http://127.0.0.1:${upstreamPort}${parsed.pathname}${parsed.search}`, rest);
        };
    }

    function createApp({ ca, routeThroughProxy = false } = {}) {
        const app = express();
        app.use(express.json());
        app.post('/api/presets/import-url', createImportUrlHandler({
            resolveAll: async (hostname) => {
                const answers = dnsRecords.get(hostname);
                if (!answers) {
                    throw Object.assign(new Error(`queryA ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
                }
                return answers;
            },
            resolveProxy: async (url) => activeProxyResolver(url),
            fetchImpl: createFixtureFetch({ routeThroughProxy }),
            ca,
        }));
        return app;
    }

    test('constants match documented limits', () => {
        expect(MAX_PRESET_BYTES).toBe(2 * 1024 * 1024);
        expect(MAX_REDIRECTS).toBe(3);
        expect(MAX_JSON_DEPTH).toBe(32);
    });

    test('mounts POST /import-url on src/endpoints/presets.js router', async () => {
        const app = express();
        app.use(express.json());
        app.use('/api/presets', presetsRouter);

        const missingRes = await request(app).post('/api/presets/import-url').send({});
        expect(missingRes.status).toBe(400);
        expect(missingRes.body).toMatchObject({ ok: false, code: 'missing_url' });

        const ssrfRes = await request(app).post('/api/presets/import-url').send({ url: 'http://127.0.0.1/preset.json' });
        expect(ssrfRes.status).toBe(400);
        expect(ssrfRes.body).toMatchObject({ ok: false, code: 'ssrf_blocked' });
    });

    test('imports valid preset JSON from GitHub blob URL and derives preset name', async () => {
        const res = await request(createApp())
            .post('/api/presets/import-url')
            .send({ url: 'https://github.com/owner/repo/blob/main/presets/Clean%20Preset.json?v=1#top' });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            ok: true,
            name: 'Clean Preset',
            sourceUrl: 'https://github.com/owner/repo/blob/main/presets/Clean%20Preset.json?v=1#top',
            resolvedUrl: 'https://raw.githubusercontent.com/owner/repo/main/presets/Clean%20Preset.json?v=1',
            preset: { temperature: 0.7, prompt_order: [] },
        });
        expect(upstreamHits).toEqual(['/owner/repo/main/presets/Clean%20Preset.json?v=1']);
        expect(dispatchedRequests[0].agent).toBeDefined();
    });

    test('falls back to "Imported Preset" when resolved path has no filename stem', async () => {
        const res = await request(createApp())
            .post('/api/presets/import-url')
            .send({ url: 'https://presets.example.com/' });

        expect(res.status).toBe(200);
        expect(res.body.name).toBe('Imported Preset');
    });

    test('direct path enforces private DNS and DNS rebinding checks in GuardedHttpAgent', async () => {
        let caughtPrivate;
        try {
            await fetchRemotePresetJson('http://rebind.example.com/preset.json', {
                resolveAll: async () => [{ address: '127.0.0.1', family: 4 }],
                resolveProxy: async () => '',
            });
        } catch (error) {
            caughtPrivate = error;
        }
        expect(caughtPrivate).toBeInstanceOf(PresetUrlImportError);
        expect(caughtPrivate.status).toBe(400);
        expect(caughtPrivate.code).toBe('ssrf_blocked');

        let caughtEmptyDns;
        try {
            await fetchRemotePresetJson('http://empty-dns.example.com/preset.json', {
                resolveAll: async () => [],
                resolveProxy: async () => '',
            });
        } catch (error) {
            caughtEmptyDns = error;
        }
        expect(caughtEmptyDns).toBeInstanceOf(PresetUrlImportError);
        expect(caughtEmptyDns.status).toBe(502);
        expect(caughtEmptyDns.code).toBe('dns_error');

        // Rebinding across hops: hop 1 resolves to public IP and redirects back to same host, hop 2 rebinds in DNS to 127.0.0.1.
        upstreamHandler = (req, res) => {
            if (req.url === '/rebind-hop.json') {
                dnsRecords.set('presets.example.com', [{ address: '127.0.0.1', family: 4 }]);
                res.writeHead(302, { Location: 'http://presets.example.com/rebound.json' });
                res.end();
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ temperature: 0.7 }));
        };
        const rebindRes = await request(createApp())
            .post('/api/presets/import-url')
            .send({ url: 'http://presets.example.com/rebind-hop.json' });
        expect(rebindRes.status).toBe(400);
        expect(rebindRes.body).toMatchObject({ ok: false, code: 'ssrf_blocked' });
        expect(upstreamHits).toEqual(['/rebind-hop.json']);
    });

    test('follows up to 3 redirect hops and updates resolvedUrl and name', async () => {
        upstreamHandler = (req, res) => {
            if (req.url === '/start.json') {
                res.writeHead(302, { Location: 'http://hop1.example.com/step1.json' });
                res.end();
                return;
            }
            if (req.url === '/step1.json') {
                res.writeHead(301, { Location: 'http://hop2.example.com/step2.json' });
                res.end();
                return;
            }
            if (req.url === '/step2.json') {
                res.writeHead(307, { Location: 'http://hop3.example.com/final-preset.json' });
                res.end();
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ temperature: 0.9 }));
        };

        const res = await request(createApp())
            .post('/api/presets/import-url')
            .send({ url: 'http://presets.example.com/start.json' });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            ok: true,
            name: 'final-preset',
            sourceUrl: 'http://presets.example.com/start.json',
            resolvedUrl: 'http://hop3.example.com/final-preset.json',
            preset: { temperature: 0.9 },
        });
    });

    test('rejects more than 3 redirect hops with 502 redirect_limit_exceeded', async () => {
        upstreamHandler = (req, res) => {
            const nextMap = {
                '/start.json': 'http://hop1.example.com/h1.json',
                '/h1.json': 'http://hop2.example.com/h2.json',
                '/h2.json': 'http://hop3.example.com/h3.json',
                '/h3.json': 'http://hop4.example.com/h4.json',
            };
            res.writeHead(302, { Location: nextMap[req.url] || 'http://hop4.example.com/h4.json' });
            res.end();
        };

        const res = await request(createApp())
            .post('/api/presets/import-url')
            .send({ url: 'http://presets.example.com/start.json' });

        expect(res.status).toBe(502);
        expect(res.body).toMatchObject({ ok: false, code: 'redirect_limit_exceeded' });
    });

    test('blocks redirect hops targeting 127.0.0.1 or private DNS with 400 ssrf_blocked', async () => {
        upstreamHandler = (req, res) => {
            if (req.url === '/to-ip.json') {
                res.writeHead(302, { Location: 'http://127.0.0.1/secret.json' });
                res.end();
                return;
            }
            res.writeHead(302, { Location: 'http://private-dns.example.com/secret.json' });
            res.end();
        };

        const ipRes = await request(createApp())
            .post('/api/presets/import-url')
            .send({ url: 'http://presets.example.com/to-ip.json' });
        expect(ipRes.status).toBe(400);
        expect(ipRes.body).toMatchObject({ ok: false, code: 'ssrf_blocked' });

        const dnsRes = await request(createApp())
            .post('/api/presets/import-url')
            .send({ url: 'http://presets.example.com/to-dns.json' });
        expect(dnsRes.status).toBe(400);
        expect(dnsRes.body).toMatchObject({ ok: false, code: 'ssrf_blocked' });
        expect(upstreamHits).toEqual(['/to-ip.json', '/to-dns.json']);
        expect(dispatchedRequests).toHaveLength(3);
    });

    test('rejects redirect without Location or with invalid Location with 502 invalid_redirect', async () => {
        upstreamHandler = (req, res) => {
            if (req.url === '/no-loc') {
                res.writeHead(302);
                res.end();
                return;
            }
            res.writeHead(302, { Location: 'http://[::1' });
            res.end();
        };

        const missingLoc = await request(createApp())
            .post('/api/presets/import-url')
            .send({ url: 'http://presets.example.com/no-loc' });
        expect(missingLoc.status).toBe(502);
        expect(missingLoc.body).toMatchObject({ ok: false, code: 'invalid_redirect' });

        const badLoc = await request(createApp())
            .post('/api/presets/import-url')
            .send({ url: 'http://presets.example.com/bad-loc' });
        expect(badLoc.status).toBe(502);
        expect(badLoc.body).toMatchObject({ ok: false, code: 'invalid_redirect' });
    });

    test('skips local DNS resolution when routing through an active proxy while still blocking literal private hosts', async () => {
        activeProxyResolver = () => `http://127.0.0.1:${proxyPort}`;

        // Domain absent from local DNS (resolveAll throws ENOTFOUND) still succeeds via proxy with original hostname.
        const proxyOnlyRes = await request(createApp({ routeThroughProxy: true }))
            .post('/api/presets/import-url')
            .send({ url: 'http://proxy-only.example.com/preset.json' });

        expect(proxyOnlyRes.status).toBe(200);
        expect(proxyOnlyRes.body).toMatchObject({
            ok: true,
            name: 'preset',
            preset: { temperature: 0.7, prompt_order: [] },
        });
        expect(proxyHits).toEqual(['http://proxy-only.example.com/preset.json']);

        // Literal private targets and localhost are still blocked before touching the proxy.
        proxyHits = [];
        for (const blockedLiteral of ['http://127.0.0.1/preset.json', 'http://localhost/preset.json', 'http://[::1]/preset.json']) {
            const blockedRes = await request(createApp({ routeThroughProxy: true }))
                .post('/api/presets/import-url')
                .send({ url: blockedLiteral });
            expect(blockedRes.status).toBe(400);
            expect(blockedRes.body).toMatchObject({ ok: false, code: 'ssrf_blocked' });
        }
        expect(proxyHits).toHaveLength(0);
    });

    test('forwards requests with original hostname through active proxy via guarded agent', async () => {
        activeProxyResolver = () => `http://127.0.0.1:${proxyPort}`;

        const res = await request(createApp({ ca: tlsCaPem, routeThroughProxy: true }))
            .post('/api/presets/import-url')
            .send({ url: 'http://presets.example.com/proxied.json' });

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
            ok: true,
            name: 'proxied',
            preset: { temperature: 0.7, prompt_order: [] },
        });
        expect(proxyHits).toEqual(['http://presets.example.com/proxied.json']);
        expect(dispatchedRequests).toHaveLength(1);
        expect(dispatchedRequests[0].agent?.ca).toBe(tlsCaPem);
    });

    test('destroys guarded proxy agent when fetchRemotePresetJson signal aborts', async () => {
        const controller = new AbortController();
        let capturedAgent = null;
        await expect(fetchRemotePresetJson('https://presets.example.com/proxied-abort.json', {
            signal: controller.signal,
            ca: tlsCaPem,
            resolveAll: async () => [{ address: '93.184.216.34', family: 4 }],
            resolveProxy: async () => `http://127.0.0.1:${proxyPort}`,
            fetchImpl: async (_url, init) => {
                capturedAgent = init.agent;
                controller.abort(new DOMException('Cancelled', 'AbortError'));
                throw new DOMException('Cancelled', 'AbortError');
            },
        })).rejects.toMatchObject({ name: 'AbortError' });
        expect(capturedAgent?.ca).toBe(tlsCaPem);
        expect(capturedAgent?.disposed).toBe(true);
    });

    test('rejects responses exceeding 2 MiB via Content-Length and chunked streaming with 413 response_too_large', async () => {
        upstreamHandler = (req, res) => {
            if (req.url === '/declared-large.json') {
                res.writeHead(200, {
                    'content-type': 'application/json',
                    'content-length': String(MAX_PRESET_BYTES + 1),
                });
                res.end('{"a":1}');
                return;
            }
            if (req.url === '/chunked-large.json') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.write('{"data":"');
                const chunk = 'a'.repeat(512 * 1024);
                for (let i = 0; i < 5; i++) {
                    res.write(chunk);
                }
                res.end('"}');
                return;
            }
            const prefix = '{"blob":"';
            const suffix = '"}';
            const fill = 'x'.repeat(MAX_PRESET_BYTES - Buffer.byteLength(prefix + suffix, 'utf8'));
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(prefix + fill + suffix);
        };

        const headerRes = await request(createApp())
            .post('/api/presets/import-url')
            .send({ url: 'http://presets.example.com/declared-large.json' });
        expect(headerRes.status).toBe(413);
        expect(headerRes.body).toMatchObject({ ok: false, code: 'response_too_large' });

        const streamRes = await request(createApp())
            .post('/api/presets/import-url')
            .send({ url: 'http://presets.example.com/chunked-large.json' });
        expect(streamRes.status).toBe(413);
        expect(streamRes.body).toMatchObject({ ok: false, code: 'response_too_large' });

        const exactRes = await request(createApp())
            .post('/api/presets/import-url')
            .send({ url: 'http://presets.example.com/exact-limit.json' });
        expect(exactRes.status).toBe(200);
        expect(exactRes.body.ok).toBe(true);
    });

    test('returns distinct 422 codes for invalid JSON, non-object, empty object, depth > 32, and forbidden keys', async () => {
        upstreamHandler = (req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            if (req.url === '/bad-json') res.end('<html>not json</html>');
            else if (req.url === '/array') res.end('[1, 2, 3]');
            else if (req.url === '/empty') res.end('{}');
            else if (req.url === '/deep') res.end(JSON.stringify(buildNestedObject(MAX_JSON_DEPTH + 1)));
            else if (req.url === '/proto') res.end('{"__proto__":{"polluted":true}}');
        };

        for (const [pathname, expectedCode] of [
            ['/bad-json', 'invalid_json'],
            ['/array', 'not_json_object'],
            ['/empty', 'empty_preset'],
            ['/deep', 'max_depth_exceeded'],
            ['/proto', 'forbidden_key'],
        ]) {
            const res = await request(createApp())
                .post('/api/presets/import-url')
                .send({ url: `http://presets.example.com${pathname}` });
            expect(res.status).toBe(422);
            expect(res.body).toMatchObject({ ok: false, code: expectedCode });
        }
    });

    test('maps DNS, TLS, upstream HTTP, and connection errors to 502 error codes', async () => {
        const dnsRes = await request(createApp())
            .post('/api/presets/import-url')
            .send({ url: 'https://missing-host.example.com/preset.json' });
        expect(dnsRes.status).toBe(502);
        expect(dnsRes.body).toMatchObject({ ok: false, code: 'dns_error' });

        const untrustedTlsRes = await request(createApp())
            .post('/api/presets/import-url')
            .send({ url: 'https://tls.example.com/preset.json' });
        expect(untrustedTlsRes.status).toBe(502);
        expect(untrustedTlsRes.body).toMatchObject({ ok: false, code: 'tls_error' });

        const wrongHostTlsRes = await request(createApp({ ca: tlsCaPem }))
            .post('/api/presets/import-url')
            .send({ url: 'https://wrong-host.example.com/preset.json' });
        expect(wrongHostTlsRes.status).toBe(502);
        expect(wrongHostTlsRes.body).toMatchObject({ ok: false, code: 'tls_error' });

        const trustedTlsRes = await request(createApp({ ca: tlsCaPem }))
            .post('/api/presets/import-url')
            .send({ url: 'https://tls.example.com/preset.json' });
        expect(trustedTlsRes.status).toBe(200);
        expect(trustedTlsRes.body).toMatchObject({ ok: true, preset: { temperature: 0.5 } });

        upstreamHandler = (_req, res) => {
            res.writeHead(404);
            res.end('Not Found');
        };
        const httpErrRes = await request(createApp())
            .post('/api/presets/import-url')
            .send({ url: 'http://presets.example.com/missing.json' });
        expect(httpErrRes.status).toBe(502);
        expect(httpErrRes.body).toMatchObject({ ok: false, code: 'upstream_http_error', status: 404 });

        dnsRecords.set('dead.example.com', [{ address: '93.184.216.34', family: 4 }]);
        const connFailRes = await request(createApp())
            .post('/api/presets/import-url')
            .send({ url: 'http://dead.example.com/preset.json' });
        expect(connFailRes.status).toBe(502);
        expect(connFailRes.body).toMatchObject({ ok: false, code: 'connection_failed' });
    });

    test('Review Focus #5: client socket disconnect aborts hanging upstream HTTP request immediately', async () => {
        let notifyConnected;
        let notifyClosed;
        let upstreamClosedFlag = false;
        const upstreamConnected = new Promise(resolve => { notifyConnected = resolve; });
        const upstreamClosed = new Promise(resolve => { notifyClosed = resolve; });

        upstreamHandler = (req, res) => {
            res.on('close', () => {
                upstreamClosedFlag = true;
                notifyClosed();
            });
            req.socket.on('close', () => {
                upstreamClosedFlag = true;
                notifyClosed();
            });
            notifyConnected();
        };

        const appServer = http.createServer(createApp());
        const appPort = await listen(appServer);

        try {
            const payload = JSON.stringify({ url: 'http://presets.example.com/hanging.json' });
            const clientReq = http.request({
                hostname: '127.0.0.1',
                port: appPort,
                path: '/api/presets/import-url',
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'content-length': Buffer.byteLength(payload),
                },
            });
            clientReq.on('error', () => {});
            clientReq.write(payload);
            clientReq.end();

            await upstreamConnected;
            expect(upstreamClosedFlag).toBe(false);

            clientReq.destroy();
            await upstreamClosed;
            expect(upstreamClosedFlag).toBe(true);
        } finally {
            await closeServer(appServer);
        }
    });

    test('Review Focus #5: client socket disconnect mid-stream aborts active upstream body read', async () => {
        let notifyBodyStarted;
        let notifyClosed;
        let upstreamClosedFlag = false;
        const bodyStarted = new Promise(resolve => { notifyBodyStarted = resolve; });
        const upstreamClosed = new Promise(resolve => { notifyClosed = resolve; });

        upstreamHandler = (req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.write('{"temperature":');
            res.on('close', () => {
                upstreamClosedFlag = true;
                notifyClosed();
            });
            req.socket.on('close', () => {
                upstreamClosedFlag = true;
                notifyClosed();
            });
            notifyBodyStarted();
        };

        const appServer = http.createServer(createApp());
        const appPort = await listen(appServer);

        try {
            const payload = JSON.stringify({ url: 'http://presets.example.com/slow-stream.json' });
            const clientReq = http.request({
                hostname: '127.0.0.1',
                port: appPort,
                path: '/api/presets/import-url',
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'content-length': Buffer.byteLength(payload),
                },
            });
            clientReq.on('error', () => {});
            clientReq.write(payload);
            clientReq.end();

            await bodyStarted;
            expect(upstreamClosedFlag).toBe(false);

            clientReq.destroy();
            await upstreamClosed;
            expect(upstreamClosedFlag).toBe(true);
        } finally {
            await closeServer(appServer);
        }
    });

    test('enforces 2 MiB limit on WHATWG ReadableStream responses', async () => {
        const encoder = new TextEncoder();
        let canceled = false;
        const stream = new ReadableStream({
            start(controller) {
                controller.enqueue(encoder.encode('{"blob":"'));
                controller.enqueue(new Uint8Array(MAX_PRESET_BYTES));
            },
            cancel() {
                canceled = true;
            },
        });

        await expect(fetchRemotePresetJson('https://presets.example.com/web-stream.json', {
            resolveAll: async () => [{ address: '93.184.216.34', family: 4 }],
            resolveProxy: async () => '',
            fetchImpl: async () => new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }),
        })).rejects.toMatchObject({ status: 413, code: 'response_too_large' });
        expect(canceled).toBe(true);
    });

    test('Final Fix #6: synchronous close on custom EventEmitter stream never overrides 413 response_too_large or AbortError', async () => {
        const makeSyncCloseResponse = () => {
            const body = new EventEmitter();
            body.readableEnded = false;
            body.pause = () => {};
            body.destroy = () => {
                body.emit('close');
            };
            return {
                ok: true,
                status: 200,
                headers: new Map(),
                body,
            };
        };

        const oversizedBodyRes = makeSyncCloseResponse();
        const oversizedPromise = fetchRemotePresetJson('https://presets.example.com/sync-close-large.json', {
            resolveAll: async () => [{ address: '93.184.216.34', family: 4 }],
            resolveProxy: async () => '',
            fetchImpl: async () => {
                setTimeout(() => {
                    oversizedBodyRes.body.emit('data', Buffer.alloc(MAX_PRESET_BYTES + 1, 'a'));
                }, 0);
                return oversizedBodyRes;
            },
        });
        await expect(oversizedPromise).rejects.toMatchObject({ status: 413, code: 'response_too_large' });

        const abortBodyRes = makeSyncCloseResponse();
        const controller = new AbortController();
        const abortPromise = fetchRemotePresetJson('https://presets.example.com/sync-close-abort.json', {
            signal: controller.signal,
            resolveAll: async () => [{ address: '93.184.216.34', family: 4 }],
            resolveProxy: async () => '',
            fetchImpl: async () => {
                setTimeout(() => controller.abort(new DOMException('Cancelled', 'AbortError')), 0);
                return abortBodyRes;
            },
        });
        await expect(abortPromise).rejects.toMatchObject({ name: 'AbortError' });
    });

    test('Final Fix #6: unexpected internal AbortError while client is connected maps to 502 connection_failed instead of 499', async () => {
        const app = express();
        app.use(express.json());
        app.post('/api/presets/import-url', createImportUrlHandler({
            resolveAll: async () => [{ address: '93.184.216.34', family: 4 }],
            resolveProxy: async () => '',
            fetchImpl: async () => {
                const err = new Error('Internal transport abort');
                err.name = 'AbortError';
                err.code = 'ABORT_ERR';
                throw err;
            },
        }));

        const res = await request(app)
            .post('/api/presets/import-url')
            .send({ url: 'https://presets.example.com/internal-abort.json' });

        expect(res.status).toBe(502);
        expect(res.body).toMatchObject({
            ok: false,
            code: 'connection_failed',
        });
    });
});
