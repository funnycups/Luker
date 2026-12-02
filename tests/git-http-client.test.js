import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import * as git from 'isomorphic-git';
import { ProxyAgent } from 'proxy-agent';

import {
    buildCloneUrlCandidates,
    createGitHttpClient,
    normalizeRepoUrl,
    shouldRetryWithoutDepth,
    shouldTryNextRemoteCandidate,
} from '../src/git/http-client.js';

async function collectBody(body) {
    const chunks = [];
    for await (const chunk of body) {
        chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}

function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve(server.address().port);
        });
    });
}

function close(server) {
    return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
    });
}

describe('src/git/http-client', () => {
    test('preserves POST method and request body across 301/302/307/308 redirects and returns final URL', async () => {
        const received = [];
        const server = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                const bodyText = Buffer.concat(chunks).toString('utf8');
                received.push({ method: req.method, url: req.url, body: bodyText, contentType: req.headers['content-type'], ua: req.headers['user-agent'] });
                if (req.url === '/r301') {
                    res.writeHead(301, { Location: '/r302' });
                    res.end();
                    return;
                }
                if (req.url === '/r302') {
                    res.writeHead(302, { Location: '/r308' });
                    res.end();
                    return;
                }
                if (req.url === '/r308') {
                    res.writeHead(308, { Location: '/final' });
                    res.end();
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end(`ok:${req.method}:${bodyText}`);
            });
        });
        const port = await listen(server);
        try {
            const client = createGitHttpClient({ retryBaseDelayMs: 5 });
            const res = await client.request({
                url: `http://127.0.0.1:${port}/r301`,
                method: 'POST',
                headers: { 'content-type': 'application/x-git-upload-pack-request' },
                body: [Buffer.from('0032want abc\n0000')],
            });

            expect(res.statusCode).toBe(200);
            expect(res.url).toBe(`http://127.0.0.1:${port}/final`);
            expect((await collectBody(res.body)).toString('utf8')).toBe('ok:POST:0032want abc\n0000');
            expect(received.map(r => [r.method, r.url, r.body])).toEqual([
                ['POST', '/r301', '0032want abc\n0000'],
                ['POST', '/r302', '0032want abc\n0000'],
                ['POST', '/r308', '0032want abc\n0000'],
                ['POST', '/final', '0032want abc\n0000'],
            ]);
            expect(received[0].ua).toMatch(/^git\//);
        } finally {
            await close(server);
        }
    });

    test('strips Authorization and Cookie headers on cross-host redirects', async () => {
        const targetHeaders = [];
        const targetServer = http.createServer((req, res) => {
            targetHeaders.push({ ...req.headers });
            res.writeHead(200);
            res.end('ok');
        });
        const targetPort = await listen(targetServer);

        const redirectServer = http.createServer((_req, res) => {
            res.writeHead(302, { Location: `http://localhost:${targetPort}/dest` });
            res.end();
        });
        const redirectPort = await listen(redirectServer);

        try {
            const client = createGitHttpClient({ retryBaseDelayMs: 5 });
            const res = await client.request({
                url: `http://127.0.0.1:${redirectPort}/start`,
                method: 'GET',
                headers: {
                    Authorization: 'Basic secret',
                    Cookie: 'session=secret',
                },
            });
            expect(res.statusCode).toBe(200);
            await collectBody(res.body);
            expect(targetHeaders[0].authorization).toBeUndefined();
            expect(targetHeaders[0].cookie).toBeUndefined();
        } finally {
            await close(redirectServer);
            await close(targetServer);
        }
    });

    test('decompresses gzip and deflate responses', async () => {
        const server = http.createServer((req, res) => {
            if (req.url === '/gzip') {
                res.writeHead(200, { 'Content-Encoding': 'gzip' });
                res.end(zlib.gzipSync(Buffer.from('hello gzip')));
                return;
            }
            res.writeHead(200, { 'Content-Encoding': 'deflate' });
            res.end(zlib.deflateSync(Buffer.from('hello deflate')));
        });
        const port = await listen(server);
        try {
            const client = createGitHttpClient({ retryBaseDelayMs: 5 });
            const r1 = await client.request({ url: `http://127.0.0.1:${port}/gzip`, method: 'GET' });
            expect((await collectBody(r1.body)).toString('utf8')).toBe('hello gzip');
            const r2 = await client.request({ url: `http://127.0.0.1:${port}/deflate`, method: 'GET' });
            expect((await collectBody(r2.body)).toString('utf8')).toBe('hello deflate');
        } finally {
            await close(server);
        }
    });

    test('retries transient socket resets and HTTP 503/429 responses', async () => {
        let resetAttempts = 0;
        let statusAttempts = 0;
        const server = http.createServer((req, res) => {
            if (req.url === '/flaky-socket') {
                resetAttempts += 1;
                if (resetAttempts === 1) {
                    req.socket.destroy();
                    return;
                }
                res.writeHead(200);
                res.end('recovered-socket');
                return;
            }
            if (req.url === '/flaky-status') {
                statusAttempts += 1;
                if (statusAttempts <= 2) {
                    res.writeHead(statusAttempts === 1 ? 503 : 429);
                    res.end('retry later');
                    return;
                }
                res.writeHead(200);
                res.end('recovered-status');
            }
        });
        const port = await listen(server);
        try {
            const client = createGitHttpClient({ maxRetries: 2, retryBaseDelayMs: 5 });
            const r1 = await client.request({ url: `http://127.0.0.1:${port}/flaky-socket`, method: 'GET' });
            expect(r1.statusCode).toBe(200);
            expect((await collectBody(r1.body)).toString('utf8')).toBe('recovered-socket');
            expect(resetAttempts).toBe(2);

            const r2 = await client.request({ url: `http://127.0.0.1:${port}/flaky-status`, method: 'POST', body: [Buffer.from('payload')] });
            expect(r2.statusCode).toBe(200);
            expect((await collectBody(r2.body)).toString('utf8')).toBe('recovered-status');
            expect(statusAttempts).toBe(3);
        } finally {
            await close(server);
        }
    });

    test('propagates mid-stream errors even if they occur before consumer pulls next chunk', async () => {
        const server = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Length': '1000' });
            res.write('partial');
            // Abruptly sever TCP connection before Content-Length is satisfied.
            setTimeout(() => res.socket.destroy(), 15);
        });
        const port = await listen(server);
        try {
            const client = createGitHttpClient({ maxRetries: 0 });
            const res = await client.request({ url: `http://127.0.0.1:${port}/truncated`, method: 'GET' });
            // Wait long enough for the socket destroy to fire before we start consuming.
            await new Promise(resolve => setTimeout(resolve, 60));
            await expect(collectBody(res.body)).rejects.toThrow();
        } finally {
            await close(server);
        }
    });

    test('respects http.globalAgent when configured with a ProxyAgent', async () => {
        const proxiedUrls = [];
        const proxyServer = http.createServer((req, res) => {
            proxiedUrls.push(req.url);
            res.writeHead(200);
            res.end('via-proxy');
        });
        const proxyPort = await listen(proxyServer);
        const origAgent = http.globalAgent;
        const proxyAgent = new ProxyAgent({
            getProxyForUrl: () => `http://127.0.0.1:${proxyPort}`,
            keepAlive: false,
        });
        http.globalAgent = proxyAgent;
        try {
            const client = createGitHttpClient({ maxRetries: 0 });
            const res = await client.request({ url: 'http://example.invalid/repo/info/refs', method: 'GET' });
            expect(res.statusCode).toBe(200);
            expect((await collectBody(res.body)).toString('utf8')).toBe('via-proxy');
            expect(proxiedUrls).toEqual(['http://example.invalid/repo/info/refs']);
        } finally {
            http.globalAgent = origAgent;
            proxyAgent.destroy();
            await close(proxyServer);
        }
    });

    describe('end-to-end isomorphic-git clone through 301 redirect', () => {
        let scratch;
        let server;
        let port;

        beforeAll(async () => {
            scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-git-http-301-'));
            const emptyGitConfig = path.join(scratch, 'empty-gitconfig');
            fs.writeFileSync(emptyGitConfig, '');
            const gitRun = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
                cwd,
                encoding: 'utf8',
                env: { ...process.env, GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_NOSYSTEM: '1' },
            }).trim();

            const srcDir = path.join(scratch, 'src');
            fs.mkdirSync(srcDir, { recursive: true });
            gitRun(srcDir, 'init', '-q', '-b', 'main');
            fs.writeFileSync(path.join(srcDir, 'manifest.json'), JSON.stringify({ display_name: 'MovedExt', version: '1.0.0' }));
            gitRun(srcDir, 'add', '.');
            gitRun(srcDir, 'commit', '-q', '-m', 'init');

            const httpRoot = path.join(scratch, 'http-root');
            fs.mkdirSync(httpRoot, { recursive: true });
            gitRun(scratch, 'clone', '-q', '--bare', srcDir, path.join(httpRoot, 'new-owner', 'new-repo.git'));

            server = http.createServer((req, res) => {
                const parsed = new URL(req.url, 'http://127.0.0.1');
                if (parsed.pathname.startsWith('/old-owner/old-repo')) {
                    const suffix = parsed.pathname.slice('/old-owner/old-repo'.length);
                    res.writeHead(301, { Location: `/new-owner/new-repo.git${suffix}${parsed.search}` });
                    res.end();
                    return;
                }
                const child = spawn('git', ['http-backend'], {
                    env: {
                        ...process.env,
                        GIT_CONFIG_GLOBAL: emptyGitConfig,
                        GIT_CONFIG_NOSYSTEM: '1',
                        GIT_PROJECT_ROOT: httpRoot,
                        GIT_HTTP_EXPORT_ALL: '1',
                        PATH_INFO: parsed.pathname,
                        QUERY_STRING: parsed.search.slice(1),
                        REQUEST_METHOD: req.method,
                        CONTENT_TYPE: req.headers['content-type'] || '',
                        REMOTE_ADDR: '127.0.0.1',
                    },
                });
                req.pipe(child.stdin);
                const chunks = [];
                child.stdout.on('data', chunk => chunks.push(chunk));
                child.on('close', () => {
                    const out = Buffer.concat(chunks);
                    const sep = out.indexOf('\r\n\r\n');
                    let status = 200;
                    for (const line of out.subarray(0, sep).toString().split('\r\n')) {
                        const colon = line.indexOf(':');
                        const k = line.slice(0, colon).trim();
                        const v = line.slice(colon + 1).trim();
                        if (k.toLowerCase() === 'status') status = parseInt(v, 10);
                        else res.setHeader(k, v);
                    }
                    res.statusCode = status;
                    res.end(out.subarray(sep + 4));
                });
            });
            port = await listen(server);
        });

        afterAll(async () => {
            await close(server);
            fs.rmSync(scratch, { recursive: true, force: true });
        });

        test('clones a repository whose URL returns 301 on both info/refs and git-upload-pack', async () => {
            const dest = path.join(scratch, 'cloned');
            const client = createGitHttpClient({ retryBaseDelayMs: 5 });
            await git.clone({
                fs,
                http: client,
                dir: dest,
                url: `http://127.0.0.1:${port}/old-owner/old-repo`,
                singleBranch: true,
                depth: 1,
            });
            expect(JSON.parse(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'))).toEqual({
                display_name: 'MovedExt',
                version: '1.0.0',
            });
        });
    });

    describe('remote URL normalization and fallback predicates', () => {
        test('preserves embedded https:// scheme in proxy-prefix mirror URLs', () => {
            const mirrorUrl = 'https://mirror.example/https://github.com/owner/repo/tree/main';
            expect(normalizeRepoUrl(mirrorUrl)).toBe('https://mirror.example/https://github.com/owner/repo');
            expect(buildCloneUrlCandidates(mirrorUrl)).toEqual([
                mirrorUrl,
                'https://mirror.example/https://github.com/owner/repo',
                'https://mirror.example/https://github.com/owner/repo.git',
            ]);
        });

        test('classifies non-422 shallow and candidate fallback errors', () => {
            expect(shouldRetryWithoutDepth({ code: 'RemoteCapabilityError', message: 'Remote does not support shallow' })).toBe(true);
            expect(shouldRetryWithoutDepth({ data: { statusCode: 422 } })).toBe(true);
            expect(shouldRetryWithoutDepth({ data: { statusCode: 400 } })).toBe(true);
            expect(shouldRetryWithoutDepth({ data: { statusCode: 401 } })).toBe(false);

            expect(shouldTryNextRemoteCandidate({ code: 'SmartHttpError' })).toBe(true);
            expect(shouldTryNextRemoteCandidate({ data: { statusCode: 404 } })).toBe(true);
            expect(shouldTryNextRemoteCandidate({ data: { statusCode: 422 } })).toBe(true);
            expect(shouldTryNextRemoteCandidate({ code: 'ECONNREFUSED' })).toBe(false);
        });
    });
});
