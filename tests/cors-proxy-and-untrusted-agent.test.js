// SPDX-License-Identifier: AGPL-3.0-or-later
import { Buffer } from 'node:buffer';
import http from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import corsProxyMiddleware from '../src/middleware/corsProxy.js';
import { downloadGeneratedImageBuffer } from '../src/luker-dispatch/providers/sd/download-image.js';
import initPrivateRequestFilter from '../src/private-request-filter.js';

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
        if (!server) return resolve();
        server.close(err => (err ? reject(err) : resolve()));
        server.closeAllConnections?.();
    });
}

describe('corsProxyMiddleware and downloadGeneratedImageBuffer privateAddressWhitelist integration', () => {
    const IMAGE_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    /** @type {http.Server} */
    let backendServer;
    let backendPort;
    let backendHits = [];

    beforeAll(async () => {
        backendServer = http.createServer((req, res) => {
            backendHits.push({ method: req.method, url: req.url });
            if (req.url === '/img.png') {
                res.writeHead(200, { 'Content-Type': 'image/png' });
                res.end(IMAGE_BYTES);
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, path: req.url }));
        });
        backendPort = await listen(backendServer);
    });

    beforeEach(() => {
        backendHits = [];
    });

    afterEach(() => {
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

    afterAll(async () => {
        await closeServer(backendServer);
    });

    function buildProxyApp({ poisonSpy = null } = {}) {
        const app = express();
        app.use(express.json());
        if (poisonSpy) {
            app.use((req, res, next) => {
                res.on('close', () => poisonSpy(res.locals.__idempotencyPoisoned));
                next();
            });
        }
        app.use('/proxy/:url(*)', corsProxyMiddleware);
        return app;
    }

    test('/proxy/ rejects circular requests to self across localhost and 127.0.0.1', async () => {
        const app = buildProxyApp();
        const appServer = http.createServer(app);
        const appPort = await listen(appServer);
        try {
            const selfLoopback = await request(`http://127.0.0.1:${appPort}`)
                .get(`/proxy/http://localhost:${appPort}/api/status`);
            expect(selfLoopback.status).toBe(400);
            expect(selfLoopback.text).toContain('Circular requests are not allowed');
        } finally {
            await closeServer(appServer);
        }
    });

    test('/proxy/ honors privateAddressWhitelist.allowedRanges and Docker auto ranges while blocking unwhitelisted private IPs', async () => {
        const app = buildProxyApp();
        const clientAgent = new http.Agent();

        // 1. VPS auto mode with 127.0.0.1/32 whitelisted -> allowed
        initPrivateRequestFilter({
            listen: true,
            userAccounts: false,
            mode: 'auto',
            privateAddressWhitelist: ['127.0.0.1/32'],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });

        const allowedRes = await request(app)
            .get(`/proxy/http://127.0.0.1:${backendPort}/v1/models`)
            .agent(clientAgent);
        expect(allowedRes.status).toBe(200);
        expect(JSON.parse(allowedRes.text)).toEqual({ ok: true, path: '/v1/models' });
        expect(backendHits).toHaveLength(1);

        // 2. VPS auto mode with empty whitelist -> blocked
        backendHits = [];
        initPrivateRequestFilter({
            listen: true,
            userAccounts: false,
            mode: 'auto',
            privateAddressWhitelist: [],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });

        const blockedRes = await request(app)
            .get(`/proxy/http://127.0.0.1:${backendPort}/v1/models`)
            .agent(clientAgent);
        expect(blockedRes.status).toBe(500);
        expect(backendHits).toHaveLength(0);

        // 3. Docker auto mode allows automatic dockerRanges on /proxy/ (global agent)
        initPrivateRequestFilter({
            listen: true,
            userAccounts: false,
            mode: 'auto',
            privateAddressWhitelist: [],
            dockerRanges: ['127.0.0.1/32'],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });

        const dockerRes = await request(app)
            .get(`/proxy/http://127.0.0.1:${backendPort}/docker-service`)
            .agent(clientAgent);
        expect(dockerRes.status).toBe(200);
        expect(JSON.parse(dockerRes.text)).toEqual({ ok: true, path: '/docker-service' });
        expect(backendHits).toHaveLength(1);

        // 4. Explicit mode: false allows private targets even with listen: true and empty whitelist
        backendHits = [];
        initPrivateRequestFilter({
            listen: true,
            userAccounts: true,
            mode: false,
            privateAddressWhitelist: [],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });

        const disabledRes = await request(app)
            .get(`/proxy/http://127.0.0.1:${backendPort}/unfiltered`)
            .agent(clientAgent);
        expect(disabledRes.status).toBe(200);
        expect(JSON.parse(disabledRes.text)).toEqual({ ok: true, path: '/unfiltered' });
        expect(backendHits).toHaveLength(1);

        clientAgent.destroy();
    });

    test('downloadGeneratedImageBuffer enforces strict local auto default, respects allowedRanges & mode:false, and withholds automatic Docker ranges', async () => {
        const crossHostImgUrl = `http://127.0.0.1:${backendPort}/img.png`;
        const providerEndpoint = 'https://api.image-provider.example/v1/images/generations';

        // 1. Local single-user auto mode (listen=false, userAccounts=false) stays strict even with default 127.0.0.0/8 whitelist
        initPrivateRequestFilter({
            listen: false,
            userAccounts: false,
            mode: 'auto',
            privateAddressWhitelist: ['127.0.0.0/8', '::1/128'],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });
        await expect(downloadGeneratedImageBuffer(crossHostImgUrl, providerEndpoint))
            .rejects
            .toThrow('Blocked request to private IP address: 127.0.0.1');
        expect(backendHits).toHaveLength(0);

        // 2. VPS/network mode (listen=true, mode=auto) respects explicit allowedRanges
        initPrivateRequestFilter({
            listen: true,
            userAccounts: false,
            mode: 'auto',
            privateAddressWhitelist: ['127.0.0.1/32'],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });
        const vpsBuf = await downloadGeneratedImageBuffer(crossHostImgUrl, providerEndpoint);
        expect(vpsBuf).toEqual(IMAGE_BYTES);
        expect(backendHits).toHaveLength(1);

        // Unwhitelisted private addresses remain blocked in VPS mode
        backendHits = [];
        initPrivateRequestFilter({
            listen: true,
            userAccounts: false,
            mode: 'auto',
            privateAddressWhitelist: ['10.10.0.0/16'],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });
        await expect(downloadGeneratedImageBuffer(crossHostImgUrl, providerEndpoint))
            .rejects
            .toThrow('Blocked request to private IP address: 127.0.0.1');
        expect(backendHits).toHaveLength(0);

        // 3. Docker auto mode does NOT expose automatic dockerRanges to cross-host untrusted media URLs
        initPrivateRequestFilter({
            listen: true,
            userAccounts: false,
            mode: 'auto',
            privateAddressWhitelist: ['10.10.0.0/16'],
            dockerRanges: ['127.0.0.1/32'],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });
        await expect(downloadGeneratedImageBuffer(crossHostImgUrl, providerEndpoint))
            .rejects
            .toThrow('Blocked request to private IP address: 127.0.0.1');
        expect(backendHits).toHaveLength(0);

        // When explicitly added to privateAddressWhitelist in Docker auto mode, configuredOnlyAgent allows it
        initPrivateRequestFilter({
            listen: true,
            userAccounts: false,
            mode: 'auto',
            privateAddressWhitelist: ['127.0.0.1/32'],
            dockerRanges: ['172.18.0.0/16'],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });
        const dockerWhitelistedBuf = await downloadGeneratedImageBuffer(crossHostImgUrl, providerEndpoint);
        expect(dockerWhitelistedBuf).toEqual(IMAGE_BYTES);
        expect(backendHits).toHaveLength(1);

        // 4. Explicit mode: false allows cross-host private media URLs
        backendHits = [];
        initPrivateRequestFilter({
            listen: true,
            userAccounts: false,
            mode: false,
            privateAddressWhitelist: [],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });
        const modeFalseBuf = await downloadGeneratedImageBuffer(crossHostImgUrl, providerEndpoint);
        expect(modeFalseBuf).toEqual(IMAGE_BYTES);
        expect(backendHits).toHaveLength(1);
    });
});
