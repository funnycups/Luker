import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';

const VALID_BEARER = `Bearer ${'a'.repeat(64)}`;
const VALID_TRANSFER_TOKEN = 'a1b2c3d4'.repeat(8);
const VALID_TRANSFER_PATH = `/api/users/transfer/backup/${VALID_TRANSFER_TOKEN}`;

function buildPredicateInput({ method = 'GET', requestPath = '/api/sync/v1/health', headers = {}, remoteAddress = '192.168.1.20', omitPath = false }) {
    const normalizedHeaders = Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
    );
    if (!('host' in normalizedHeaders)) {
        normalizedHeaders.host = '192.168.1.10:8000';
    }
    const req = {
        method,
        originalUrl: requestPath,
        url: requestPath,
        headers: normalizedHeaders,
        socket: { remoteAddress },
        get(name) {
            return normalizedHeaders[String(name).toLowerCase()];
        },
    };
    if (!omitPath) {
        req.path = requestPath;
    }
    return req;
}

describe('isPrivateLanSyncProtocolRequest and whitelist/hostWhitelist bypass', () => {
    let tmpRoot;
    let prevDataRoot;
    const prevEnv = {};
    let isPrivateLanSyncProtocolRequest;
    let combinedServer;
    let combinedPort;
    let hostOnlyServer;
    let hostOnlyPort;

    function sendRawHttp(port, { method = 'GET', requestPath = '/api/sync/v1/health', headers = {}, remoteAddress = '192.168.1.20' }) {
        return new Promise((resolve, reject) => {
            const reqHeaders = {
                Host: headers.host ?? headers.Host ?? '192.168.1.10:8000',
                'x-test-remote-ip': remoteAddress,
            };
            for (const [k, v] of Object.entries(headers)) {
                if (k.toLowerCase() !== 'host') {
                    reqHeaders[k] = v;
                }
            }
            const req = http.request({
                host: '127.0.0.1',
                port,
                method,
                path: requestPath,
                headers: reqHeaders,
            }, (res) => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    resolve({
                        status: res.statusCode,
                        text: Buffer.concat(chunks).toString('utf8'),
                    });
                });
            });
            req.on('error', reject);
            req.end();
        });
    }

    beforeAll(async () => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-wl-bypass-'));
        const errorsDir = path.join(tmpRoot, '_errors');
        fs.mkdirSync(errorsDir, { recursive: true });
        fs.writeFileSync(path.join(errorsDir, 'forbidden-by-whitelist.html'), 'forbidden:{{ipDetails}}');
        fs.writeFileSync(path.join(errorsDir, 'host-not-allowed.html'), 'host-not-allowed');

        const envOverrides = {
            LUKER_WHITELIST_MODE: 'true',
            LUKER_WHITELIST_DOCKER_HOSTS: 'false',
            LUKER_WHITELIST: JSON.stringify(['192.0.2.1']),
            LUKER_HOSTWHITELIST_ENABLED: 'true',
            LUKER_HOSTWHITELIST_SCAN: 'false',
            LUKER_HOSTWHITELIST_HOSTS: JSON.stringify(['allowed.example']),
        };
        for (const [key, value] of Object.entries(envOverrides)) {
            prevEnv[key] = process.env[key];
            process.env[key] = value;
        }

        prevDataRoot = globalThis.DATA_ROOT;
        globalThis.DATA_ROOT = tmpRoot;

        ({ isPrivateLanSyncProtocolRequest } = await import('../../src/middleware/lanSyncWhitelistBypass.js'));
        const { default: getWhitelistMiddleware } = await import('../../src/middleware/whitelist.js');
        const { default: hostWhitelistMiddleware } = await import('../../src/middleware/hostWhitelist.js');
        const whitelistMiddleware = await getWhitelistMiddleware();

        const attachTestRemoteIp = (req, _res, next) => {
            const overrideIp = req.headers['x-test-remote-ip'];
            if (typeof overrideIp === 'string' && overrideIp) {
                Object.defineProperty(req.socket, 'remoteAddress', {
                    value: overrideIp,
                    configurable: true,
                });
            }
            next();
        };

        const combinedApp = express();
        combinedApp.use(attachTestRemoteIp, whitelistMiddleware, hostWhitelistMiddleware, (_req, res) => {
            res.status(200).send('ok');
        });
        combinedServer = http.createServer(combinedApp);
        await new Promise((resolve) => combinedServer.listen(0, '127.0.0.1', resolve));
        combinedPort = combinedServer.address().port;

        const hostOnlyApp = express();
        hostOnlyApp.use(attachTestRemoteIp, hostWhitelistMiddleware, (_req, res) => {
            res.status(200).send('ok');
        });
        hostOnlyServer = http.createServer(hostOnlyApp);
        await new Promise((resolve) => hostOnlyServer.listen(0, '127.0.0.1', resolve));
        hostOnlyPort = hostOnlyServer.address().port;
    });

    afterAll(async () => {
        await Promise.all([
            combinedServer ? new Promise(resolve => combinedServer.close(resolve)) : Promise.resolve(),
            hostOnlyServer ? new Promise(resolve => hostOnlyServer.close(resolve)) : Promise.resolve(),
        ]);
        globalThis.DATA_ROOT = prevDataRoot;
        for (const [key, value] of Object.entries(prevEnv)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        if (tmpRoot) {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test.each([
        '192.168.1.20',
        '::ffff:192.168.1.20',
        '100.64.1.2',
        '127.0.0.1',
        '::1',
        'fd00::1',
        '169.254.1.5',
        'fe80::1',
    ])('allows direct private/loopback socket %s on health, offer with credential, and session with 64-hex bearer', async (remoteAddress) => {
        const allowedRequests = [
            { method: 'GET', requestPath: '/api/sync/v1/health', headers: {} },
            { method: 'POST', requestPath: '/api/sync/v1/session/offer', headers: { 'X-Sync-Pair-Code': 'c'.repeat(64) } },
            { method: 'POST', requestPath: '/api/sync/v1/session/offer', headers: { 'X-Sync-Pair-Short-Token': '12345678' } },
            { method: 'POST', requestPath: '/api/sync/v1/session/offer', headers: { 'X-Sync-Peer-Secret': 'd'.repeat(64) } },
            { method: 'GET', requestPath: '/api/sync/v1/session/manifest', headers: { Authorization: VALID_BEARER } },
            { method: 'POST', requestPath: '/api/sync/v1/session/ref', headers: { Authorization: VALID_BEARER } },
        ];

        for (const spec of allowedRequests) {
            expect(isPrivateLanSyncProtocolRequest(buildPredicateInput({ ...spec, remoteAddress }))).toBe(true);
            const res = await sendRawHttp(combinedPort, { ...spec, remoteAddress });
            expect(res.status).toBe(200);
        }
    });

    test('blocks public socket IPs through both predicate and real Express middleware', async () => {
        for (const remoteAddress of ['203.0.113.9', '2001:db8::1']) {
            const spec = { method: 'GET', requestPath: '/api/sync/v1/health', remoteAddress };
            expect(isPrivateLanSyncProtocolRequest(buildPredicateInput(spec))).toBe(false);
            const res = await sendRawHttp(combinedPort, spec);
            expect(res.status).toBe(403);
        }
    });

    test.each([
        ['x-forwarded-for', '192.168.1.50'],
        ['x-real-ip', '192.168.1.50'],
        ['cf-connecting-ip', '203.0.113.9'],
        ['forwarded', 'for=192.168.1.50'],
    ])('rejects private/loopback sockets carrying forwarding header %s', async (headerName, headerValue) => {
        for (const remoteAddress of ['127.0.0.1', '172.17.0.1']) {
            const spec = {
                method: 'GET',
                requestPath: '/api/sync/v1/health',
                headers: { [headerName]: headerValue },
                remoteAddress,
            };
            expect(isPrivateLanSyncProtocolRequest(buildPredicateInput(spec))).toBe(false);
            const res = await sendRawHttp(combinedPort, spec);
            expect(res.status).toBe(403);
        }
    });

    test('hostWhitelistMiddleware allows configured and *.localhost hosts while blocking unlisted or proxied non-listed hosts', async () => {
        expect((await sendRawHttp(hostOnlyPort, {
            method: 'GET',
            requestPath: '/api/sync/v1/health',
            headers: { host: 'my-pc.local:8000' },
            remoteAddress: '192.168.1.20',
        })).status).toBe(200);

        expect((await sendRawHttp(hostOnlyPort, {
            method: 'GET',
            requestPath: '/api/sync/v1/health',
            headers: { host: 'my-pc.local:8000', 'x-forwarded-for': '192.168.1.50' },
            remoteAddress: '127.0.0.1',
        })).status).toBe(403);

        expect((await sendRawHttp(hostOnlyPort, {
            method: 'GET',
            requestPath: '/',
            headers: { host: 'my-pc.local:8000' },
            remoteAddress: '192.168.1.20',
        })).status).toBe(403);

        expect((await sendRawHttp(hostOnlyPort, {
            method: 'GET',
            requestPath: '/',
            headers: { host: 'ALLOWED.EXAMPLE:443' },
            remoteAddress: '192.168.1.20',
        })).status).toBe(200);

        const rejectedRes = await sendRawHttp(hostOnlyPort, {
            method: 'GET',
            requestPath: '/',
            headers: { host: 'unlisted.example' },
            remoteAddress: '192.168.1.20',
        });
        expect(rejectedRes.status).toBe(403);
        expect(rejectedRes.text).toBe('host-not-allowed');

        for (const host of ['localhost:8000', 'sub.localhost:8000', '127.0.0.1:8000']) {
            const res = await sendRawHttp(hostOnlyPort, {
                method: 'GET',
                requestPath: '/',
                headers: { host },
                remoteAddress: '127.0.0.1',
            });
            expect(res.status).toBe(200);
        }
    });

    test('blocks non-protocol paths, unauthenticated offer, and malformed session requests from private sockets', async () => {
        const blockedSpecs = [
            { method: 'GET', requestPath: '/', headers: {} },
            { method: 'GET', requestPath: '/api/sync/v1/backends', headers: {} },
            { method: 'POST', requestPath: '/api/sync/v1/session/offer', headers: {} },
            { method: 'POST', requestPath: '/api/sync/v1/session/offer', headers: { 'X-Sync-Pair-Code': '   ' } },
            { method: 'POST', requestPath: '/api/sync/v1/session/offer', headers: { Authorization: VALID_BEARER } },
            { method: 'GET', requestPath: '/api/sync/v1/session/offer', headers: { Authorization: VALID_BEARER } },
            { method: 'GET', requestPath: '/api/sync/v1/session/manifest', headers: {} },
            { method: 'GET', requestPath: '/api/sync/v1/session/manifest', headers: { Authorization: 'Bearer not-hex' } },
            { method: 'POST', requestPath: '/api/sync/v1/session/manifest', headers: { Authorization: VALID_BEARER } },
            { method: 'GET', requestPath: '/api/sync/v1/session/../backends', headers: { Authorization: VALID_BEARER } },
            { method: 'DELETE', requestPath: '/api/sync/v1/session/manifest', headers: { Authorization: VALID_BEARER } },
        ];

        for (const spec of blockedSpecs) {
            expect(isPrivateLanSyncProtocolRequest(buildPredicateInput({ ...spec, remoteAddress: '192.168.1.20' }))).toBe(false);
            const res = await sendRawHttp(combinedPort, { ...spec, remoteAddress: '192.168.1.20' });
            expect(res.status).toBe(403);
        }
    });

    test.each([
        '192.168.1.20',
        '::ffff:192.168.1.20',
        '100.64.1.2',
        '127.0.0.1',
        '::1',
        'fd00::1',
        '169.254.1.5',
        'fe80::1',
    ])('allows direct private/loopback socket %s on GET LAN migration transfer backup with 64-hex token', async (remoteAddress) => {
        for (const token of [VALID_TRANSFER_TOKEN, VALID_TRANSFER_TOKEN.toUpperCase()]) {
            const spec = {
                method: 'GET',
                requestPath: `/api/users/transfer/backup/${token}`,
                headers: { host: 'source-device.local:8000' },
                remoteAddress,
            };
            expect(isPrivateLanSyncProtocolRequest(buildPredicateInput(spec))).toBe(true);
            expect((await sendRawHttp(combinedPort, spec)).status).toBe(200);
        }

        const preRouterSpec = {
            method: 'GET',
            requestPath: `${VALID_TRANSFER_PATH}?download=1`,
            headers: { host: 'source-device.local:8000' },
            remoteAddress,
            omitPath: true,
        };
        expect(isPrivateLanSyncProtocolRequest(buildPredicateInput(preRouterSpec))).toBe(true);
        expect((await sendRawHttp(combinedPort, preRouterSpec)).status).toBe(200);
    });

    test('rejects LAN migration transfer bypass on public sockets, proxied requests, non-GET methods, invalid tokens, and traversal paths', async () => {
        for (const remoteAddress of ['203.0.113.9', '2001:db8::1']) {
            const spec = { method: 'GET', requestPath: VALID_TRANSFER_PATH, remoteAddress };
            expect(isPrivateLanSyncProtocolRequest(buildPredicateInput(spec))).toBe(false);
            expect((await sendRawHttp(combinedPort, spec)).status).toBe(403);
        }

        for (const [headerName, headerValue] of [
            ['x-forwarded-for', '192.168.1.50'],
            ['x-real-ip', '192.168.1.50'],
            ['cf-connecting-ip', '203.0.113.9'],
            ['forwarded', 'for=192.168.1.50'],
        ]) {
            const spec = {
                method: 'GET',
                requestPath: VALID_TRANSFER_PATH,
                headers: { [headerName]: headerValue },
                remoteAddress: '192.168.1.20',
            };
            expect(isPrivateLanSyncProtocolRequest(buildPredicateInput(spec))).toBe(false);
            expect((await sendRawHttp(combinedPort, spec)).status).toBe(403);
        }

        const rejectedSpecs = [
            { method: 'POST', requestPath: VALID_TRANSFER_PATH },
            { method: 'PUT', requestPath: VALID_TRANSFER_PATH },
            { method: 'DELETE', requestPath: VALID_TRANSFER_PATH },
            { method: 'HEAD', requestPath: VALID_TRANSFER_PATH },
            { method: 'GET', requestPath: '/api/users/transfer/backup/' },
            { method: 'GET', requestPath: `/api/users/transfer/backup/${'a'.repeat(63)}` },
            { method: 'GET', requestPath: `/api/users/transfer/backup/${'a'.repeat(65)}` },
            { method: 'GET', requestPath: `/api/users/transfer/backup/${'g'.repeat(64)}` },
            { method: 'GET', requestPath: `${VALID_TRANSFER_PATH}/` },
            { method: 'GET', requestPath: `${VALID_TRANSFER_PATH}/extra` },
            { method: 'GET', requestPath: `/api/users/transfer/backup/../${VALID_TRANSFER_TOKEN}` },
            { method: 'GET', requestPath: `/%2e%2e/api/users/transfer/backup/${VALID_TRANSFER_TOKEN}` },
            { method: 'GET', requestPath: `/api/users/transfer%2fbackup/${VALID_TRANSFER_TOKEN}` },
            { method: 'GET', requestPath: `/api/admin/../../api/users/transfer/backup/${VALID_TRANSFER_TOKEN}` },
        ];

        for (const spec of rejectedSpecs) {
            const fullSpec = { ...spec, remoteAddress: '192.168.1.20' };
            expect(isPrivateLanSyncProtocolRequest(buildPredicateInput(fullSpec))).toBe(false);
            const res = await sendRawHttp(combinedPort, fullSpec);
            expect(res.status).toBe(403);
        }
    });
});
