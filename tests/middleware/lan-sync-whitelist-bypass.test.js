import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';

const VALID_BEARER = `Bearer ${'a'.repeat(64)}`;
const VALID_TRANSFER_TOKEN = 'a1b2c3d4'.repeat(8);
const VALID_TRANSFER_PATH = `/api/users/transfer/backup/${VALID_TRANSFER_TOKEN}`;

function createRequest({ method = 'GET', requestPath = '/api/sync/v1/health', headers = {}, remoteAddress = '192.168.1.20' }) {
    const normalizedHeaders = Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
    );
    if (!('host' in normalizedHeaders)) {
        normalizedHeaders.host = '192.168.1.10:8000';
    }
    return {
        method,
        path: requestPath,
        originalUrl: requestPath,
        url: requestPath,
        headers: normalizedHeaders,
        socket: { remoteAddress },
        connection: { remoteAddress },
        get(name) {
            return normalizedHeaders[String(name).toLowerCase()];
        },
        header(name) {
            return normalizedHeaders[String(name).toLowerCase()];
        },
    };
}

function createResponse() {
    const res = {
        statusCode: 200,
        headers: {},
        body: undefined,
        setHeader(name, value) {
            res.headers[String(name).toLowerCase()] = value;
            return res;
        },
        set(name, value) {
            res.headers[String(name).toLowerCase()] = value;
            return res;
        },
        type(value) {
            res.headers['content-type'] = value;
            return res;
        },
        writeHead(code, headers = {}) {
            res.statusCode = code;
            for (const [name, value] of Object.entries(headers)) {
                res.headers[String(name).toLowerCase()] = value;
            }
            return res;
        },
        status(code) {
            res.statusCode = code;
            return res;
        },
        send(body) {
            res.body = body;
            return res;
        },
        end(body) {
            if (body !== undefined) {
                res.body = body;
            }
            return res;
        },
    };
    return res;
}

function runMiddlewareChain(middlewares, req) {
    const res = createResponse();
    let index = 0;

    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (result) => {
            if (!settled) {
                settled = true;
                resolve(result);
            }
        };
        const origSend = res.send.bind(res);
        res.send = (body) => {
            const ret = origSend(body);
            finish({ nextCalled: false, statusCode: res.statusCode, body: res.body });
            return ret;
        };
        const origEnd = res.end.bind(res);
        res.end = (body) => {
            const ret = origEnd(body);
            finish({ nextCalled: false, statusCode: res.statusCode, body: res.body });
            return ret;
        };

        const next = (err) => {
            if (err) {
                if (!settled) {
                    settled = true;
                    reject(err);
                }
                return;
            }
            const mw = middlewares[index++];
            if (!mw) {
                finish({ nextCalled: true, statusCode: res.statusCode, body: res.body });
                return;
            }
            try {
                const maybePromise = mw(req, res, next);
                if (maybePromise && typeof maybePromise.then === 'function') {
                    maybePromise.catch((error) => {
                        if (!settled) {
                            settled = true;
                            reject(error);
                        }
                    });
                }
            } catch (error) {
                if (!settled) {
                    settled = true;
                    reject(error);
                }
            }
        };
        next();
    });
}

describe('isPrivateLanSyncProtocolRequest and whitelist/hostWhitelist bypass', () => {
    let tmpRoot;
    let prevDataRoot;
    const prevEnv = {};
    let isPrivateLanSyncProtocolRequest;
    let whitelistMiddleware;
    let hostWhitelistMiddleware;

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
        ({ default: hostWhitelistMiddleware } = await import('../../src/middleware/hostWhitelist.js'));
        whitelistMiddleware = await getWhitelistMiddleware();
    });

    afterAll(() => {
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
            const req = createRequest({ ...spec, remoteAddress });
            expect(isPrivateLanSyncProtocolRequest(req)).toBe(true);
            const result = await runMiddlewareChain([whitelistMiddleware, hostWhitelistMiddleware], req);
            expect(result.nextCalled).toBe(true);
        }
    });

    test('blocks public socket IPs through both predicate and whitelist middleware', async () => {
        for (const remoteAddress of ['203.0.113.9', '2001:db8::1']) {
            const req = createRequest({
                method: 'GET',
                requestPath: '/api/sync/v1/health',
                remoteAddress,
            });
            expect(isPrivateLanSyncProtocolRequest(req)).toBe(false);
            const result = await runMiddlewareChain([whitelistMiddleware, hostWhitelistMiddleware], req);
            expect(result.nextCalled).toBe(false);
            expect(result.statusCode).toBe(403);
        }
    });

    test.each([
        ['x-forwarded-for', '192.168.1.50'],
        ['x-real-ip', '192.168.1.50'],
        ['cf-connecting-ip', '203.0.113.9'],
        ['forwarded', 'for=192.168.1.50'],
    ])('rejects private/loopback sockets carrying forwarding header %s', async (headerName, headerValue) => {
        for (const remoteAddress of ['127.0.0.1', '172.17.0.1']) {
            const req = createRequest({
                method: 'GET',
                requestPath: '/api/sync/v1/health',
                headers: { [headerName]: headerValue },
                remoteAddress,
            });
            expect(isPrivateLanSyncProtocolRequest(req)).toBe(false);
            const result = await runMiddlewareChain([whitelistMiddleware, hostWhitelistMiddleware], req);
            expect(result.nextCalled).toBe(false);
            expect(result.statusCode).toBe(403);
        }
    });

    test('hostWhitelistMiddleware allows direct private protocol requests with non-listed Host and blocks proxied or non-protocol requests', async () => {
        const allowedReq = createRequest({
            method: 'GET',
            requestPath: '/api/sync/v1/health',
            headers: { host: 'my-pc.local:8000' },
            remoteAddress: '192.168.1.20',
        });
        expect((await runMiddlewareChain([hostWhitelistMiddleware], allowedReq)).nextCalled).toBe(true);

        const proxiedReq = createRequest({
            method: 'GET',
            requestPath: '/api/sync/v1/health',
            headers: { host: 'my-pc.local:8000', 'x-forwarded-for': '192.168.1.50' },
            remoteAddress: '127.0.0.1',
        });
        expect((await runMiddlewareChain([hostWhitelistMiddleware], proxiedReq)).statusCode).toBe(403);

        const rootReq = createRequest({
            method: 'GET',
            requestPath: '/',
            headers: { host: 'my-pc.local:8000' },
            remoteAddress: '192.168.1.20',
        });
        expect((await runMiddlewareChain([hostWhitelistMiddleware], rootReq)).statusCode).toBe(403);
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
            const req = createRequest({ ...spec, remoteAddress: '192.168.1.20' });
            expect(isPrivateLanSyncProtocolRequest(req)).toBe(false);
            const result = await runMiddlewareChain([whitelistMiddleware, hostWhitelistMiddleware], req);
            expect(result.nextCalled).toBe(false);
            expect(result.statusCode).toBe(403);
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
            const req = createRequest({
                method: 'GET',
                requestPath: `/api/users/transfer/backup/${token}`,
                headers: { host: 'source-device.local:8000' },
                remoteAddress,
            });
            expect(isPrivateLanSyncProtocolRequest(req)).toBe(true);
            const result = await runMiddlewareChain([whitelistMiddleware, hostWhitelistMiddleware], req);
            expect(result.nextCalled).toBe(true);
        }

        // Also works when Express has not populated req.path yet (pre-router middleware reading originalUrl).
        const preRouterReq = createRequest({
            method: 'GET',
            requestPath: `${VALID_TRANSFER_PATH}?download=1`,
            headers: { host: 'source-device.local:8000' },
            remoteAddress,
        });
        delete preRouterReq.path;
        expect(isPrivateLanSyncProtocolRequest(preRouterReq)).toBe(true);
        expect((await runMiddlewareChain([whitelistMiddleware, hostWhitelistMiddleware], preRouterReq)).nextCalled).toBe(true);
    });

    test('rejects LAN migration transfer bypass on public sockets, proxied requests, non-GET methods, invalid tokens, and traversal paths', async () => {
        for (const remoteAddress of ['203.0.113.9', '2001:db8::1']) {
            const req = createRequest({
                method: 'GET',
                requestPath: VALID_TRANSFER_PATH,
                remoteAddress,
            });
            expect(isPrivateLanSyncProtocolRequest(req)).toBe(false);
            expect((await runMiddlewareChain([whitelistMiddleware, hostWhitelistMiddleware], req)).statusCode).toBe(403);
        }

        for (const [headerName, headerValue] of [
            ['x-forwarded-for', '192.168.1.50'],
            ['x-real-ip', '192.168.1.50'],
            ['cf-connecting-ip', '203.0.113.9'],
            ['forwarded', 'for=192.168.1.50'],
        ]) {
            const req = createRequest({
                method: 'GET',
                requestPath: VALID_TRANSFER_PATH,
                headers: { [headerName]: headerValue },
                remoteAddress: '192.168.1.20',
            });
            expect(isPrivateLanSyncProtocolRequest(req)).toBe(false);
            expect((await runMiddlewareChain([whitelistMiddleware, hostWhitelistMiddleware], req)).statusCode).toBe(403);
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
            const req = createRequest({ ...spec, remoteAddress: '192.168.1.20' });
            expect(isPrivateLanSyncProtocolRequest(req)).toBe(false);
            const result = await runMiddlewareChain([whitelistMiddleware, hostWhitelistMiddleware], req);
            expect(result.nextCalled).toBe(false);
            expect(result.statusCode).toBe(403);
        }
    });
});
