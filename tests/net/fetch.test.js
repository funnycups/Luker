// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, test } from '@jest/globals';

import { guardAbortedFetch } from '../../src/net/abort.js';
import lukerFetch, { Request } from '../../src/net/fetch.js';
import { createGuardedHttpAgents } from '../../src/net/outbound-guard.js';
import { readResponseBuffer } from '../../src/net/read-response-body.js';
import initPrivateRequestFilter from '../../src/private-request-filter.js';
import initRequestProxy, {
    captureRequestProxyState,
    createRequestProxyAgent,
    restoreRequestProxyState,
} from '../../src/request-proxy.js';

function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve(server.address().port);
        });
    });
}

function closeServer(server, sockets = null) {
    return new Promise((resolve) => {
        if (sockets) {
            for (const sock of sockets) {
                try { sock.destroy(); } catch { /* ignore */ }
            }
            sockets.clear();
        }
        if (!server) {
            resolve();
            return;
        }
        server.close(() => resolve());
        server.closeAllConnections?.();
    });
}

describe('src/net/fetch unified HTTP/2 + HTTP/1.1 outbound engine', () => {
    let certDir;
    let caPem;
    let serverKeyPem;
    let serverCertPem;
    let proxySnapshot;

    beforeAll(() => {
        proxySnapshot = captureRequestProxyState();
        certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-net-fetch-'));
        execFileSync('openssl', [
            'req', '-x509', '-newkey', 'rsa:2048',
            '-keyout', path.join(certDir, 'ca.key'),
            '-out', path.join(certDir, 'ca.crt'),
            '-days', '1', '-nodes', '-subj', '/CN=LukerTestCA',
            '-addext', 'basicConstraints=critical,CA:TRUE',
            '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
        ], { stdio: 'ignore' });
        execFileSync('openssl', [
            'req', '-newkey', 'rsa:2048',
            '-keyout', path.join(certDir, 'srv.key'),
            '-out', path.join(certDir, 'srv.csr'),
            '-nodes', '-subj', '/CN=localhost',
        ], { stdio: 'ignore' });
        fs.writeFileSync(
            path.join(certDir, 'ext.cnf'),
            'subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n',
        );
        execFileSync('openssl', [
            'x509', '-req',
            '-in', path.join(certDir, 'srv.csr'),
            '-CA', path.join(certDir, 'ca.crt'),
            '-CAkey', path.join(certDir, 'ca.key'),
            '-CAcreateserial',
            '-out', path.join(certDir, 'srv.crt'),
            '-days', '1',
            '-extfile', path.join(certDir, 'ext.cnf'),
        ], { stdio: 'ignore' });

        caPem = fs.readFileSync(path.join(certDir, 'ca.crt'));
        serverKeyPem = fs.readFileSync(path.join(certDir, 'srv.key'));
        serverCertPem = fs.readFileSync(path.join(certDir, 'srv.crt'));
    });

    afterEach(() => {
        restoreRequestProxyState(proxySnapshot);
        proxySnapshot = captureRequestProxyState();
        initPrivateRequestFilter({
            listen: false,
            userAccounts: false,
            mode: 'auto',
            privateAddressWhitelist: ['127.0.0.0/8', '::1/128'],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
            requestProxyEnabled: false,
        });
    });

    afterAll(() => {
        restoreRequestProxyState(proxySnapshot);
        if (certDir) {
            fs.rmSync(certDir, { recursive: true, force: true });
        }
    });

    test('keeps non-streaming HTTP/2 requests alive via PING/ACK frames and strips forbidden H1 headers', async () => {
        let receivedPings = 0;
        let receivedHeaders = null;
        let releaseUpstreamResponse = null;
        const twoPingsSeen = new Promise((resolve) => {
            releaseUpstreamResponse = resolve;
        });
        const h2Sockets = new Set();

        const h2Server = http2.createSecureServer({ key: serverKeyPem, cert: serverCertPem }, (req, res) => {
            receivedHeaders = { ...req.headers };
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', async () => {
                const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                await twoPingsSeen;
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    httpVersion: req.httpVersion,
                    echo: payload.prompt,
                    pings: receivedPings,
                }));
            });
        });
        h2Server.on('secureConnection', s => h2Sockets.add(s));
        h2Server.on('session', (sess) => {
            sess.on('ping', () => {
                receivedPings += 1;
                if (receivedPings >= 2) {
                    releaseUpstreamResponse();
                }
            });
        });
        const h2Port = await listen(h2Server);

        const proxySockets = new Set();
        const connectAuthSeen = [];
        const proxyServer = http.createServer();
        proxyServer.on('connect', (req, clientSock, head) => {
            proxySockets.add(clientSock);
            connectAuthSeen.push(req.headers['proxy-authorization'] || '');
            const [targetHost, targetPort] = String(req.url).split(':');
            const upSock = net.connect(Number(targetPort), targetHost, () => {
                proxySockets.add(upSock);
                clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                if (head?.length) upSock.write(head);
                clientSock.pipe(upSock);
                upSock.pipe(clientSock);
                clientSock.on('error', () => upSock.destroy());
                upSock.on('error', () => clientSock.destroy());
            });
        });
        const proxyPort = await listen(proxyServer);

        try {
            const agent = createRequestProxyAgent(`http://proxyuser:proxypass@127.0.0.1:${proxyPort}`);
            const resp = await lukerFetch(`https://localhost:${h2Port}/v1/chat/completions`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Connection': 'keep-alive',
                    'Keep-Alive': 'timeout=5',
                    'Transfer-Encoding': 'chunked',
                    'TE': 'gzip',
                    'X-Custom': 'kept',
                },
                body: JSON.stringify({ prompt: 'long reasoning turn' }),
                agent,
                ca: caPem,
                h2PingIntervalMs: 50,
            });

            expect(resp.status).toBe(200);
            expect(resp.statusText).toBe('OK');
            const json = await resp.json();
            expect(json.httpVersion).toBe('2.0');
            expect(json.echo).toBe('long reasoning turn');
            expect(json.pings).toBeGreaterThanOrEqual(2);
            expect(connectAuthSeen[0]).toBe(`Basic ${Buffer.from('proxyuser:proxypass').toString('base64')}`);
            expect(receivedHeaders['x-custom']).toBe('kept');
            expect(receivedHeaders.connection).toBeUndefined();
            expect(receivedHeaders['keep-alive']).toBeUndefined();
            expect(receivedHeaders.te).toBeUndefined();
        } finally {
            await closeServer(proxyServer, proxySockets);
            await closeServer(h2Server, h2Sockets);
        }
    });

    test('handles coalesced 100 Continue + 200 CONNECT proxy headers, preserves prefetched tunnel bytes, rejects 101 upgrades, and delivers buffered H2 bodies after peer close', async () => {
        // 1. HTTPS over an HTTP CONNECT proxy that coalesces `100 Continue` + `200 Connection Established`
        const h1TlsSockets = new Set();
        const h1TlsServer = https.createServer({ key: serverKeyPem, cert: serverCertPem }, (_req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('tls-coalesced-ok');
        });
        h1TlsServer.on('secureConnection', s => h1TlsSockets.add(s));
        const h1TlsPort = await listen(h1TlsServer);

        const tlsCoalesceProxySockets = new Set();
        const tlsCoalesceProxy = net.createServer((clientSock) => {
            tlsCoalesceProxySockets.add(clientSock);
            let buf = Buffer.alloc(0);
            const onData = (chunk) => {
                buf = Buffer.concat([buf, chunk]);
                const endIdx = buf.indexOf('\r\n\r\n');
                if (endIdx === -1) return;
                clientSock.off('data', onData);
                const leftoverFromClient = buf.subarray(endIdx + 4);
                const upSock = net.connect(h1TlsPort, '127.0.0.1', () => {
                    tlsCoalesceProxySockets.add(upSock);
                    clientSock.write(
                        'HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 Connection Established\r\n\r\n',
                    );
                    if (leftoverFromClient.length > 0) {
                        upSock.write(leftoverFromClient);
                    }
                    clientSock.pipe(upSock);
                    upSock.pipe(clientSock);
                });
                clientSock.on('error', () => upSock.destroy());
                upSock.on('error', () => clientSock.destroy());
            };
            clientSock.on('data', onData);
        });
        const tlsCoalesceProxyPort = await listen(tlsCoalesceProxy);

        // 2. Unexpected HTTP/1.1 101 Switching Protocols server
        const upgradeSockets = new Set();
        const upgradeServer = net.createServer((sock) => {
            upgradeSockets.add(sock);
            sock.once('data', () => {
                sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
            });
        });
        const upgradePort = await listen(upgradeServer);

        // 3. HTTP/2 server that sends body + END_STREAM and immediately closes the session before client reads body
        const h2CloseSockets = new Set();
        const h2CloseServer = http2.createSecureServer({ key: serverKeyPem, cert: serverCertPem });
        h2CloseServer.on('secureConnection', s => h2CloseSockets.add(s));
        h2CloseServer.on('stream', (stream) => {
            stream.respond({ ':status': 200, 'content-type': 'application/json' });
            stream.end(JSON.stringify({ bufferedBeforeClose: true }), () => {
                stream.session?.close();
            });
        });
        const h2ClosePort = await listen(h2CloseServer);

        try {
            const coalescedTlsResp = await lukerFetch(`https://localhost:${h1TlsPort}/check`, {
                proxy: `http://127.0.0.1:${tlsCoalesceProxyPort}`,
                ca: caPem,
            });
            expect(await coalescedTlsResp.text()).toBe('tls-coalesced-ok');

            await expect(lukerFetch(`http://127.0.0.1:${upgradePort}/ws`)).rejects.toMatchObject({
                code: 'EPROTO',
            });

            const closedSessionDeferred = new Promise((resolve) => {
                h2CloseServer.once('session', (sess) => {
                    sess.once('close', resolve);
                });
            });
            const h2Resp = await lukerFetch(`https://localhost:${h2ClosePort}/fast-close`, { ca: caPem });
            await closedSessionDeferred;
            expect(await h2Resp.json()).toEqual({ bufferedBeforeClose: true });
        } finally {
            await closeServer(h2CloseServer, h2CloseSockets);
            await closeServer(upgradeServer, upgradeSockets);
            await closeServer(tlsCoalesceProxy, tlsCoalesceProxySockets);
            await closeServer(h1TlsServer, h1TlsSockets);
        }
    });

    test('negotiates HTTP/1.1 in a single TLS handshake when upstream only supports http/1.1', async () => {
        let handshakeCount = 0;
        const sockets = new Set();
        const h1Server = https.createServer({ key: serverKeyPem, cert: serverCertPem }, (req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ httpVersion: req.httpVersion, url: req.url }));
        });
        h1Server.on('secureConnection', (s) => {
            sockets.add(s);
            handshakeCount += 1;
        });
        const port = await listen(h1Server);

        try {
            const resp = await lukerFetch(`https://localhost:${port}/v1/models`, { ca: caPem });
            expect(resp.status).toBe(200);
            expect(await resp.json()).toEqual({ httpVersion: '1.1', url: '/v1/models' });
            expect(handshakeCount).toBe(1);
        } finally {
            await closeServer(h1Server, sockets);
        }
    });

    test('decompresses gzip, brotli, zlib-wrapped deflate, and raw deflate across HTTP/2 and HTTP/1.1', async () => {
        const sample = JSON.stringify({ message: 'compressed payload '.repeat(40) });
        const sockets = new Set();
        const h2Server = http2.createSecureServer({ key: serverKeyPem, cert: serverCertPem }, (req, res) => {
            const mode = req.url.slice(1);
            let bodyBuf;
            let encoding = mode;
            if (mode === 'gzip') bodyBuf = zlib.gzipSync(sample);
            else if (mode === 'br') bodyBuf = zlib.brotliCompressSync(sample);
            else if (mode === 'deflate-zlib') { bodyBuf = zlib.deflateSync(sample); encoding = 'deflate'; }
            else if (mode === 'deflate-raw') { bodyBuf = zlib.deflateRawSync(sample); encoding = 'deflate'; }
            res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': encoding });
            res.end(bodyBuf);
        });
        h2Server.on('secureConnection', s => sockets.add(s));
        const port = await listen(h2Server);

        try {
            for (const mode of ['gzip', 'br', 'deflate-zlib', 'deflate-raw']) {
                const resp = await lukerFetch(`https://localhost:${port}/${mode}`, { ca: caPem });
                expect(resp.headers.get('content-encoding')).toBeNull();
                expect(await resp.json()).toEqual(JSON.parse(sample));
            }
        } finally {
            await closeServer(h2Server, sockets);
        }
    });

    test('enforces redirect modes (follow, manual, error), strips sensitive headers cross-origin, and blocks redirects into private IPs under untrusted policy', async () => {
        const seenB = [];
        const serverB = http.createServer((req, res) => {
            seenB.push({ method: req.method, headers: req.headers, url: req.url });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ landed: true }));
        });
        const portB = await listen(serverB);

        const serverA = http.createServer((req, res) => {
            res.writeHead(302, { Location: `http://127.0.0.1:${portB}/dest` });
            res.end();
        });
        const portA = await listen(serverA);

        try {
            await expect(lukerFetch(`http://127.0.0.1:${portA}/start`, {
                redirect: 'error',
            })).rejects.toMatchObject({ type: 'no-redirect' });

            const manualResp = await lukerFetch(`http://127.0.0.1:${portA}/start`, {
                redirect: 'manual',
            });
            expect(manualResp.status).toBe(302);
            expect(manualResp.headers.get('location')).toBe(`http://127.0.0.1:${portB}/dest`);

            const followedResp = await lukerFetch(`http://127.0.0.1:${portA}/start`, {
                method: 'POST',
                headers: {
                    Authorization: 'Bearer secret-token',
                    'X-Api-Key': 'secret-key',
                    'Content-Type': 'application/json',
                },
                body: '{"a":1}',
                redirect: 'follow',
            });
            expect(followedResp.status).toBe(200);
            expect(followedResp.redirected).toBe(true);
            expect(followedResp.url).toBe(`http://127.0.0.1:${portB}/dest`);
            expect(seenB).toHaveLength(1);
            expect(seenB[0].method).toBe('GET');
            expect(seenB[0].headers.authorization).toBeUndefined();
            expect(seenB[0].headers['x-api-key']).toBeUndefined();

            // Block private IPs under untrusted policy even when a global proxy is configured.
            initPrivateRequestFilter({
                listen: false,
                userAccounts: false,
                mode: 'auto',
                privateAddressWhitelist: [],
                logBlocked: false,
                logAllowed: false,
                allowUnresolvedHosts: false,
                enableKeepAlive: false,
                requestProxyEnabled: false,
            });
            initRequestProxy({
                enabled: true,
                url: `http://127.0.0.1:${portA}`,
                bypass: [],
                enableKeepAlive: false,
                privateRequestFilterEnabled: false,
                quiet: true,
            });
            await expect(lukerFetch(`http://127.0.0.1:${portB}/dest`, {
                trustPolicy: 'untrusted',
            })).rejects.toThrow(/Blocked request to private IP address/);

            // Hosts that fail local DNS lookup (including >253-octet names rejected by libc before any
            // Fake-IP resolver) still route through an active HTTP proxy, and fail closed once direct.
            const proxyOnlyUrls = [];
            const proxyOnlyServer = http.createServer((req, res) => {
                proxyOnlyUrls.push(req.url);
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ proxied: true }));
            });
            const proxyOnlyPort = await listen(proxyOnlyServer);
            const locallyUnresolvableHost = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.invalid`;
            try {
                initRequestProxy({
                    enabled: true,
                    url: `http://127.0.0.1:${proxyOnlyPort}`,
                    bypass: [],
                    enableKeepAlive: false,
                    privateRequestFilterEnabled: false,
                    quiet: true,
                });
                const proxiedResp = await lukerFetch(`http://${locallyUnresolvableHost}/asset.json`, {
                    trustPolicy: 'untrusted',
                });
                expect(proxiedResp.status).toBe(200);
                expect(await proxiedResp.json()).toEqual({ proxied: true });
                expect(proxyOnlyUrls).toEqual([`http://${locallyUnresolvableHost}/asset.json`]);

                initRequestProxy({
                    enabled: false,
                    url: '',
                    bypass: [],
                    enableKeepAlive: false,
                    privateRequestFilterEnabled: false,
                    quiet: true,
                });
                await expect(lukerFetch(`http://${locallyUnresolvableHost}/asset.json`, {
                    trustPolicy: 'untrusted',
                })).rejects.toThrow(`Unable to resolve host: ${locallyUnresolvableHost}`);
            } finally {
                await closeServer(proxyOnlyServer);
            }
        } finally {
            await closeServer(serverA);
            await closeServer(serverB);
        }
    });

    test('serializes native Web FormData and rejects pre-aborted signals cleanly without uncaught exceptions', async () => {
        let receivedContentType = '';
        let receivedBody = '';
        const server = http.createServer((req, res) => {
            receivedContentType = req.headers['content-type'] || '';
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                receivedBody = Buffer.concat(chunks).toString('utf8');
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
            });
        });
        const port = await listen(server);

        try {
            const fd = new FormData();
            fd.append('field1', 'value1');
            fd.append('file', new Blob(['hello-blob'], { type: 'text/plain' }), 'hello.txt');
            const resp = await lukerFetch(`http://127.0.0.1:${port}/upload`, {
                method: 'POST',
                body: fd,
            });
            expect(resp.status).toBe(200);
            expect(receivedContentType).toMatch(/^multipart\/form-data; boundary=/);
            expect(receivedBody).toContain('hello-blob');
            expect(receivedBody).toContain('filename="hello.txt"');

            const ac = new AbortController();
            ac.abort('stop-now');
            await expect(lukerFetch(`http://127.0.0.1:${port}/upload`, {
                method: 'POST',
                body: 'payload',
                signal: ac.signal,
            })).rejects.toMatchObject({ name: 'AbortError', code: 'ABORT_ERR' });

            let innerCalled = false;
            const guarded = guardAbortedFetch(async () => {
                innerCalled = true;
                return new Response('ok');
            });
            await expect(guarded(`http://127.0.0.1:${port}/upload`, { signal: ac.signal }))
                .rejects.toMatchObject({ name: 'AbortError' });
            expect(innerCalled).toBe(false);

            // Explicit `signal: null` in init overrides an already-aborted `Request.signal`.
            const abortedReq = new Request(`http://127.0.0.1:${port}/upload`, {
                method: 'POST',
                body: 'override-signal',
                signal: ac.signal,
            });
            const overrideResp = await lukerFetch(abortedReq, { signal: null });
            expect(overrideResp.status).toBe(200);
        } finally {
            await closeServer(server);
        }
    });

    test('applies decompression backpressure on unconsumed or capped gzip streams, handles 205 null-body and HEAD 303 redirects, and rejects 407 HTTPS CONNECT tunnels on GuardedHttpAgent', async () => {
        let chunksWrittenByUpstream = 0;
        const h1Server = http.createServer((req, res) => {
            if (req.url === '/reset') {
                res.writeHead(205);
                res.end();
                return;
            }
            if (req.url === '/head-303') {
                res.writeHead(303, { Location: '/head-dest' });
                res.end();
                return;
            }
            if (req.url === '/head-dest') {
                res.writeHead(200, { 'x-seen-method': req.method });
                res.end(req.method === 'HEAD' ? undefined : 'unexpected-get-body');
                return;
            }
            if (req.url === '/big-gzip') {
                res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'gzip' });
                const gz = zlib.createGzip({ flush: zlib.constants.Z_SYNC_FLUSH });
                gz.pipe(res);
                let sent = 0;
                const pumpUpstream = () => {
                    while (sent < 40) {
                        sent += 1;
                        chunksWrittenByUpstream = sent;
                        // Random incompressible bytes so compressed frames fill TCP send/receive buffers too.
                        const block = Buffer.alloc(65536, sent);
                        for (let i = 0; i < block.length; i += 17) {
                            block[i] = (sent * 31 + i) & 0xff;
                        }
                        if (!gz.write(block)) {
                            gz.once('drain', pumpUpstream);
                            return;
                        }
                    }
                    gz.end();
                };
                res.on('close', () => {
                    try { gz.destroy(); } catch { /* ignore */ }
                });
                pumpUpstream();
            }
        });
        const h1Port = await listen(h1Server);

        let pingsOnPausedBody = 0;
        const h2Sockets = new Set();
        const h2Server = http2.createSecureServer({ key: serverKeyPem, cert: serverCertPem }, (req, res) => {
            if (req.url === '/empty-end-stream') {
                res.stream.respond({ ':status': 401 }, { endStream: true });
                return;
            }
            res.writeHead(500, { 'content-type': 'application/octet-stream' });
            res.write(Buffer.alloc(65536, 0x61));
            res.write(Buffer.alloc(65536, 0x62));
        });
        h2Server.on('secureConnection', s => h2Sockets.add(s));
        h2Server.on('session', (sess) => {
            sess.on('ping', () => {
                pingsOnPausedBody += 1;
            });
        });
        const h2Port = await listen(h2Server);

        const proxy407Sockets = new Set();
        const proxy407 = http.createServer();
        proxy407.on('connect', (_req, clientSock) => {
            proxy407Sockets.add(clientSock);
            clientSock.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\n\r\n');
            clientSock.end();
        });
        const proxy407Port = await listen(proxy407);

        try {
            // 1. 205 Reset Content returns null body without crashing Response constructor.
            const resetResp = await lukerFetch(`http://127.0.0.1:${h1Port}/reset`);
            expect(resetResp.status).toBe(205);
            expect(resetResp.body).toBeNull();

            // 2. HEAD across 303 See Other preserves HEAD method.
            const headResp = await lukerFetch(`http://127.0.0.1:${h1Port}/head-303`, { method: 'HEAD' });
            expect(headResp.status).toBe(200);
            expect(headResp.headers.get('x-seen-method')).toBe('HEAD');
            expect(headResp.body).toBeNull();

            // 3. Capped readResponseBuffer on large gzip stream aborts cleanly without eager full-stream buffering.
            const gzResp = await lukerFetch(`http://127.0.0.1:${h1Port}/big-gzip`);
            await expect(readResponseBuffer(gzResp, { maxBytes: 32 * 1024 })).rejects.toMatchObject({
                code: 'RESPONSE_BODY_TOO_LARGE',
            });
            expect(chunksWrittenByUpstream).toBeLessThan(40);

            // 4. H2 empty END_STREAM headers response and paused unconsumed error body cancel cleanly.
            const empty401 = await lukerFetch(`https://localhost:${h2Port}/empty-end-stream`, {
                ca: caPem,
                h2PingIntervalMs: 55,
            });
            expect(empty401.status).toBe(401);
            expect(await empty401.text()).toBe('');

            pingsOnPausedBody = 0;
            const paused500 = await lukerFetch(`https://localhost:${h2Port}/large-error`, {
                ca: caPem,
                h2PingIntervalMs: 55,
            });
            expect(paused500.status).toBe(500);
            expect(pingsOnPausedBody).toBe(0);
            await paused500.body.cancel();

            // 5. GuardedHttpAgent rejects 407 CONNECT proxy responses immediately instead of hanging.
            const { httpsAgent } = createGuardedHttpAgents({
                allowPrivate: true,
                resolveProxy: () => `http://127.0.0.1:${proxy407Port}`,
            });
            try {
                await expect(lukerFetch(`https://localhost:${h2Port}/empty-end-stream`, {
                    agent: httpsAgent,
                })).rejects.toMatchObject({ code: 'PROXY_ERROR' });
            } finally {
                httpsAgent.destroy();
            }
        } finally {
            await closeServer(proxy407, proxy407Sockets);
            await closeServer(h2Server, h2Sockets);
            await closeServer(h1Server);
        }
    });
});
