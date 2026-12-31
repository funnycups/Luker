// SPDX-License-Identifier: AGPL-3.0-or-later
import { Buffer } from 'node:buffer';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { router as minimaxRouter } from '../src/endpoints/minimax.js';
import { SECRET_KEYS, SecretManager } from '../src/endpoints/secrets.js';
import corsProxyMiddleware from '../src/middleware/corsProxy.js';
import { downloadGeneratedImageBuffer, fetchGeneratedMediaResponse } from '../src/luker-dispatch/providers/sd/download-image.js';
import initPrivateRequestFilter from '../src/private-request-filter.js';
import initRequestProxy, { captureRequestProxyState, restoreRequestProxyState } from '../src/request-proxy.js';
import { configureOutboundNetworking } from '../src/server/lifecycle.js';
import { createOsSystemProxyResolver } from '../src/system-proxy.js';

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
            backendHits.push({ method: req.method, url: req.url, headers: req.headers });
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

    function buildProxyApp() {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            const overrideLocalAddr = req.headers['x-test-local-address'];
            if (typeof overrideLocalAddr === 'string' && overrideLocalAddr) {
                Object.defineProperty(req.socket, 'localAddress', {
                    value: overrideLocalAddr,
                    configurable: true,
                });
            }
            next();
        });
        app.use('/proxy/:url(*)', corsProxyMiddleware);
        return app;
    }

    test('/proxy/ rejects circular requests across loopback variants even with spoofed Host headers, rejects non-http(s) protocols, and strips Authorization headers', async () => {
        const app = buildProxyApp();
        const appServer = http.createServer(app);
        const appPort = await listen(appServer);
        try {
            const circularTargets = [
                `http://localhost:${appPort}/api/status`,
                `http://localhost.:${appPort}/api/status`,
                `http://sub.localhost:${appPort}/api/status`,
                `http://127.0.0.1:${appPort}/api/status`,
                `http://127.0.0.2:${appPort}/api/status`,
                `http://0.0.0.0:${appPort}/api/status`,
                `http://[::1]:${appPort}/api/status`,
                `http://[::]:${appPort}/api/status`,
                `http://[::ffff:127.0.0.2]:${appPort}/api/status`,
            ];
            for (const target of circularTargets) {
                const res = await request(`http://127.0.0.1:${appPort}`)
                    .get(`/proxy/${target}`)
                    .set('Host', 'spoofed.example:9999');
                expect(res.status).toBe(400);
                expect(res.text).toContain('Circular requests are not allowed');
            }

            for (const disallowedTarget of [
                'data:text/plain,hello',
                'file:///etc/passwd',
                'ftp://example.com/resource',
            ]) {
                const res = await request(`http://127.0.0.1:${appPort}`)
                    .get(`/proxy/${disallowedTarget}`);
                expect(res.status).toBe(400);
                expect(res.text).toContain('Only http and https URLs are allowed');
            }

            // Rejects targets pointing at the socket's own non-loopback localAddress on the listen port
            const localAddrRes = await request(`http://127.0.0.1:${appPort}`)
                .get(`/proxy/http://192.168.1.10:${appPort}/api/status`)
                .set('Host', 'spoofed.example:9999')
                .set('x-test-local-address', '::ffff:192.168.1.10');
            expect(localAddrRes.status).toBe(400);
            expect(localAddrRes.text).toContain('Circular requests are not allowed');

            // Forwarding to a distinct backend port strips Luker PAT Authorization, Cookie, and Proxy-Authorization
            // while preserving third-party Bearer / Basic credentials unless Basic matches server Basic Auth.
            const proxied = await request(`http://127.0.0.1:${appPort}`)
                .get(`/proxy/http://127.0.0.1:${backendPort}/auth-check`)
                .set('Authorization', 'Bearer lkr_secret_pat')
                .set('Cookie', 'session=secret')
                .set('Proxy-Authorization', 'Basic dXNlcjpwYXNz')
                .set('X-Custom-Header', 'keep-me');
            expect(proxied.status).toBe(200);
            expect(backendHits).toHaveLength(1);
            expect(backendHits[0].headers.authorization).toBeUndefined();
            expect(backendHits[0].headers.cookie).toBeUndefined();
            expect(backendHits[0].headers['proxy-authorization']).toBeUndefined();
            expect(backendHits[0].headers['x-custom-header']).toBe('keep-me');

            backendHits = [];
            const externalBearerRes = await request(`http://127.0.0.1:${appPort}`)
                .get(`/proxy/http://127.0.0.1:${backendPort}/third-party-api`)
                .set('Authorization', 'Bearer sk-third-party-api-key');
            expect(externalBearerRes.status).toBe(200);
            expect(backendHits).toHaveLength(1);
            expect(backendHits[0].headers.authorization).toBe('Bearer sk-third-party-api-key');

            const prevCliArgs = globalThis.COMMAND_LINE_ARGS;
            globalThis.COMMAND_LINE_ARGS = { ...(prevCliArgs || {}), basicAuthMode: true };
            try {
                backendHits = [];
                const matchingServerBasic = Buffer.from('user:password', 'utf8').toString('base64');
                const strippedBasicRes = await request(`http://127.0.0.1:${appPort}`)
                    .get(`/proxy/http://127.0.0.1:${backendPort}/basic-self`)
                    .set('Authorization', `Basic ${matchingServerBasic}`);
                expect(strippedBasicRes.status).toBe(200);
                expect(backendHits[0].headers.authorization).toBeUndefined();

                backendHits = [];
                const externalBasic = Buffer.from('ext-api-user:ext-api-secret', 'utf8').toString('base64');
                const keptBasicRes = await request(`http://127.0.0.1:${appPort}`)
                    .get(`/proxy/http://127.0.0.1:${backendPort}/basic-external`)
                    .set('Authorization', `Basic ${externalBasic}`);
                expect(keptBasicRes.status).toBe(200);
                expect(backendHits[0].headers.authorization).toBe(`Basic ${externalBasic}`);
            } finally {
                globalThis.COMMAND_LINE_ARGS = prevCliArgs;
            }
        } finally {
            await closeServer(appServer);
        }
    });

    test('/proxy/ manually validates every 3xx redirect hop against circular targets, non-http(s) schemes, cross-origin auth leaks, and redirect loops', async () => {
        const app = buildProxyApp();
        const appServer = http.createServer(app);
        const appPort = await listen(appServer);

        const redirectServer = http.createServer((req, res) => {
            if (req.url === '/to-self') {
                res.writeHead(302, { Location: `http://127.0.0.1:${appPort}/api/status` });
                res.end();
                return;
            }
            if (req.url === '/to-file') {
                res.writeHead(302, { Location: 'file:///etc/passwd' });
                res.end();
                return;
            }
            if (req.url === '/to-cross-origin') {
                res.writeHead(302, { Location: `http://127.0.0.1:${backendPort}/landed` });
                res.end();
                return;
            }
            if (req.url?.startsWith('/loop')) {
                res.writeHead(302, { Location: '/loop-next' });
                res.end();
                return;
            }
            res.writeHead(404).end();
        });
        const redirectPort = await listen(redirectServer);

        try {
            const selfRedirect = await request(`http://127.0.0.1:${appPort}`)
                .get(`/proxy/http://127.0.0.1:${redirectPort}/to-self`);
            expect(selfRedirect.status).toBe(400);
            expect(selfRedirect.text).toContain('Circular requests are not allowed');

            const fileRedirect = await request(`http://127.0.0.1:${appPort}`)
                .get(`/proxy/http://127.0.0.1:${redirectPort}/to-file`);
            expect(fileRedirect.status).toBe(400);
            expect(fileRedirect.text).toContain('Only http and https URLs are allowed');

            backendHits = [];
            const crossOriginRedirect = await request(`http://127.0.0.1:${appPort}`)
                .get(`/proxy/http://127.0.0.1:${redirectPort}/to-cross-origin`)
                .set('Authorization', 'Bearer sk-external-token');
            expect(crossOriginRedirect.status).toBe(200);
            expect(backendHits).toHaveLength(1);
            expect(backendHits[0].url).toBe('/landed');
            expect(backendHits[0].headers.authorization).toBeUndefined();

            const loopRedirect = await request(`http://127.0.0.1:${appPort}`)
                .get(`/proxy/http://127.0.0.1:${redirectPort}/loop`);
            expect(loopRedirect.status).toBe(502);
            expect(loopRedirect.text).toContain('Too many redirects');
        } finally {
            await closeServer(redirectServer);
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

    test('downloadGeneratedImageBuffer honors allowedRanges in local and network auto modes, allows same-hostname multi-port endpoints without forwarding auth headers, and withholds automatic Docker ranges', async () => {
        const crossHostImgUrl = `http://127.0.0.1:${backendPort}/img.png`;
        const providerEndpoint = 'https://api.image-provider.example/v1/images/generations';

        // 1a. Local single-user auto mode with empty allowedRanges blocks private cross-host media URLs
        initPrivateRequestFilter({
            listen: false,
            userAccounts: false,
            mode: 'auto',
            privateAddressWhitelist: [],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });
        await expect(downloadGeneratedImageBuffer(crossHostImgUrl, providerEndpoint))
            .rejects
            .toThrow('Blocked request to private IP address: 127.0.0.1');
        expect(backendHits).toHaveLength(0);

        // 1b. Same-hostname multi-port self-hosted gateway + object store bypasses untrusted agent even with empty allowedRanges,
        // while withholding sameHostHeaders because the port differs.
        const sameHostnameOtherPortEndpoint = `http://127.0.0.1:${backendPort === 4000 ? 4001 : 4000}/v1/images/generations`;
        const sameHostMultiPortRes = await fetchGeneratedMediaResponse(
            crossHostImgUrl,
            sameHostnameOtherPortEndpoint,
            null,
            { sameHostHeaders: { Authorization: 'Bearer should-not-forward' } },
        );
        expect(sameHostMultiPortRes.ok).toBe(true);
        expect(Buffer.from(await sameHostMultiPortRes.arrayBuffer())).toEqual(IMAGE_BYTES);
        expect(backendHits).toHaveLength(1);
        expect(backendHits[0].headers.authorization).toBeUndefined();

        // Exact same host (including port) still forwards sameHostHeaders.
        backendHits = [];
        const exactSameHostRes = await fetchGeneratedMediaResponse(
            crossHostImgUrl,
            `http://127.0.0.1:${backendPort}/v1/images/generations`,
            null,
            { sameHostHeaders: { Authorization: 'Bearer same-host-token' } },
        );
        expect(exactSameHostRes.ok).toBe(true);
        expect(Buffer.from(await exactSameHostRes.arrayBuffer())).toEqual(IMAGE_BYTES);
        expect(backendHits).toHaveLength(1);
        expect(backendHits[0].headers.authorization).toBe('Bearer same-host-token');

        // 1c. Local single-user auto mode respects explicit allowedRanges just like VPS/network mode
        backendHits = [];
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
        const localWhitelistedBuf = await downloadGeneratedImageBuffer(crossHostImgUrl, providerEndpoint);
        expect(localWhitelistedBuf).toEqual(IMAGE_BYTES);
        expect(backendHits).toHaveLength(1);

        // 2. VPS/network mode (listen=true, mode=auto) respects explicit allowedRanges
        backendHits = [];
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

    test('reflects runtime OS system proxy toggles (off -> on -> off and on -> off) across untrusted requests and Docker auto ranges', async () => {
        const providerEndpoint = 'https://api.image-provider.example/v1/images/generations';
        const externalImgUrl = 'http://public-media.invalid/img.png';
        const privateImgUrl = `http://127.0.0.1:${backendPort}/img.png`;

        const proxyHits = [];
        const proxyServer = http.createServer((req, res) => {
            proxyHits.push({ method: req.method, url: req.url });
            res.writeHead(200, { 'Content-Type': 'image/png' });
            res.end(IMAGE_BYTES);
        });
        const proxyPort = await listen(proxyServer);
        const proxySnapshot = captureRequestProxyState();

        let clock = 1000;
        let osProxyEnabled = false;
        const makeOsResolver = () => createOsSystemProxyResolver({
            platform: 'win32',
            env: {},
            cacheTtlMs: 2000,
            now: () => clock,
            execFileImpl: async () => ({
                stdout: osProxyEnabled
                    ? `ProxyEnable REG_DWORD 0x1\r\nProxyServer REG_SZ 127.0.0.1:${proxyPort}\r\n`
                    : `ProxyEnable REG_DWORD 0x0\r\nProxyServer REG_SZ 127.0.0.1:${proxyPort}\r\n`,
            }),
        });

        const bootWithLifecycle = async ({
            listenOnNetwork = false,
            mode = 'auto',
            allowedRanges = ['127.0.0.0/8', '::1/128'],
            dockerRanges = [],
            resolver,
        }) => {
            const configMap = new Map([
                ['enableUserAccounts', false],
                ['privateAddressWhitelist.mode', mode],
                ['privateAddressWhitelist.allowedRanges', allowedRanges],
                ['privateAddressWhitelist.log.blockedRequests', false],
                ['privateAddressWhitelist.log.allowedRequests', false],
                ['privateAddressWhitelist.allowUnresolvedHosts', false],
            ]);
            await configureOutboundNetworking({
                cliArgs: {
                    listen: listenOnNetwork,
                    requestProxyEnabled: false,
                    requestProxyUrl: '',
                    requestProxyBypass: [],
                    systemProxyUrl: '',
                    systemProxyBypass: [],
                    enableKeepAlive: false,
                },
                getDockerPrivateRangesFn: async () => dockerRanges,
                hasSystemProxyResolverFn: () => false,
                createOsSystemProxyResolverFn: () => resolver,
                getConfigValueFn: (key, fallback) => (configMap.has(key) ? configMap.get(key) : fallback),
            });
        };

        try {
            // Direction 1: Server boots with OS proxy OFF -> user turns OS proxy ON -> user turns OS proxy OFF
            osProxyEnabled = false;
            const resolver1 = makeOsResolver();
            await bootWithLifecycle({
                listenOnNetwork: false,
                mode: 'auto',
                allowedRanges: [],
                resolver: resolver1,
            });

            await expect(downloadGeneratedImageBuffer(privateImgUrl, providerEndpoint))
                .rejects
                .toThrow('Blocked request to private IP address: 127.0.0.1');
            expect(backendHits).toHaveLength(0);

            // Turn OS system proxy ON at runtime
            osProxyEnabled = true;
            clock += 3000;
            const proxiedBuf = await downloadGeneratedImageBuffer(externalImgUrl, providerEndpoint);
            expect(proxiedBuf).toEqual(IMAGE_BYTES);
            expect(proxyHits).toHaveLength(1);
            expect(proxyHits[0].url).toBe(externalImgUrl);

            // Loopback bypasses OS proxy and remains strictly blocked for untrusted URLs
            await expect(downloadGeneratedImageBuffer(privateImgUrl, providerEndpoint))
                .rejects
                .toThrow('Blocked request to private IP address: 127.0.0.1');
            expect(backendHits).toHaveLength(0);

            // Turn OS system proxy OFF again at runtime
            osProxyEnabled = false;
            clock += 3000;
            await expect(downloadGeneratedImageBuffer(privateImgUrl, providerEndpoint))
                .rejects
                .toThrow('Blocked request to private IP address: 127.0.0.1');
            expect(backendHits).toHaveLength(0);

            // Direction 2A: Server boots with OS proxy ON in local auto mode -> user turns OS proxy OFF
            initRequestProxy({ enabled: false, url: '', bypass: [], enableKeepAlive: false, privateRequestFilterEnabled: false, quiet: true });
            osProxyEnabled = true;
            clock += 3000;
            const resolver2 = makeOsResolver();
            await bootWithLifecycle({
                listenOnNetwork: false,
                mode: 'auto',
                allowedRanges: [],
                resolver: resolver2,
            });

            proxyHits.length = 0;
            const bootOnProxiedBuf = await downloadGeneratedImageBuffer(externalImgUrl, providerEndpoint);
            expect(bootOnProxiedBuf).toEqual(IMAGE_BYTES);
            expect(proxyHits).toHaveLength(1);

            // Turn OS proxy OFF after booting ON -> local auto mode must enforce strict private IP blocking!
            osProxyEnabled = false;
            clock += 3000;
            await expect(downloadGeneratedImageBuffer(privateImgUrl, providerEndpoint))
                .rejects
                .toThrow('Blocked request to private IP address: 127.0.0.1');
            expect(backendHits).toHaveLength(0);

            // Direction 2B: Server boots with OS proxy ON in Docker auto mode -> user turns OS proxy OFF
            initRequestProxy({ enabled: false, url: '', bypass: [], enableKeepAlive: false, privateRequestFilterEnabled: false, quiet: true });
            osProxyEnabled = true;
            clock += 3000;
            const resolver3 = makeOsResolver();
            await bootWithLifecycle({
                listenOnNetwork: true,
                mode: 'auto',
                allowedRanges: ['10.10.0.0/16'],
                dockerRanges: ['127.0.0.1/32'],
                resolver: resolver3,
            });

            proxyHits.length = 0;
            expect(await downloadGeneratedImageBuffer(externalImgUrl, providerEndpoint)).toEqual(IMAGE_BYTES);
            expect(proxyHits).toHaveLength(1);

            // Turn OS proxy OFF -> Docker auto range must still be withheld from untrusted URLs while /proxy/ allows it
            osProxyEnabled = false;
            clock += 3000;
            await expect(downloadGeneratedImageBuffer(privateImgUrl, providerEndpoint))
                .rejects
                .toThrow('Blocked request to private IP address: 127.0.0.1');
            expect(backendHits).toHaveLength(0);

            const app = buildProxyApp();
            const clientAgent = new http.Agent();
            try {
                const dockerCorsRes = await request(app)
                    .get(`/proxy/http://127.0.0.1:${backendPort}/docker-after-proxy-off`)
                    .agent(clientAgent);
                expect(dockerCorsRes.status).toBe(200);
                expect(backendHits).toHaveLength(1);
            } finally {
                clientAgent.destroy();
            }

            // Preserves mode: false across OS proxy on -> off transitions
            backendHits = [];
            initRequestProxy({ enabled: false, url: '', bypass: [], enableKeepAlive: false, privateRequestFilterEnabled: false, quiet: true });
            osProxyEnabled = true;
            clock += 3000;
            const resolver4 = makeOsResolver();
            await bootWithLifecycle({
                listenOnNetwork: true,
                mode: false,
                allowedRanges: [],
                resolver: resolver4,
            });
            osProxyEnabled = false;
            clock += 3000;
            expect(await downloadGeneratedImageBuffer(privateImgUrl, providerEndpoint)).toEqual(IMAGE_BYTES);
            expect(backendHits).toHaveLength(1);
        } finally {
            restoreRequestProxyState(proxySnapshot);
            await closeServer(proxyServer);
        }
    });

    test('downloadGeneratedImageBuffer keeps privateAddressWhitelist enforced with per-request network_proxy and rejects PAC or forged proxies', async () => {
        const providerEndpoint = 'https://api.image-provider.example/v1/images/generations';
        const externalImgUrl = 'http://public-media.invalid/img.png';
        const redirectToPrivateUrl = 'http://public-media.invalid/redirect-private';
        const privateImgUrl = `http://127.0.0.1:${backendPort}/img.png`;
        const metadataUrl = 'http://169.254.169.254/latest/meta-data/';

        const proxyHits = [];
        const proxyServer = http.createServer((req, res) => {
            proxyHits.push({ method: req.method, url: req.url });
            if (req.url === redirectToPrivateUrl) {
                res.writeHead(302, { Location: privateImgUrl });
                res.end();
                return;
            }
            res.writeHead(200, { 'Content-Type': 'image/png' });
            res.end(IMAGE_BYTES);
        });
        const proxyPort = await listen(proxyServer);
        const profileProxyUrl = `http://127.0.0.1:${proxyPort}`;

        try {
            // 1. Local single-user auto mode with empty whitelist:
            //    - valid per-request proxy reaches external CDN URLs
            //    - loopback / metadata / 302-redirect-to-private remain blocked without touching proxy or private backend
            //    - PAC and malformed/forged proxies are rejected rather than bypassing getUntrustedRequestAgent
            initPrivateRequestFilter({
                listen: false,
                userAccounts: false,
                mode: 'auto',
                privateAddressWhitelist: [],
                logBlocked: false,
                logAllowed: false,
                allowUnresolvedHosts: false,
                enableKeepAlive: false,
            });

            const externalBuf = await downloadGeneratedImageBuffer(externalImgUrl, providerEndpoint, null, {
                networkProxy: profileProxyUrl,
            });
            expect(externalBuf).toEqual(IMAGE_BYTES);
            expect(proxyHits).toEqual([{ method: 'GET', url: externalImgUrl }]);

            proxyHits.length = 0;
            backendHits = [];
            await expect(downloadGeneratedImageBuffer(privateImgUrl, providerEndpoint, null, {
                networkProxy: profileProxyUrl,
            })).rejects.toThrow('Blocked request to private IP address: 127.0.0.1');
            expect(proxyHits).toHaveLength(0);
            expect(backendHits).toHaveLength(0);

            await expect(downloadGeneratedImageBuffer(metadataUrl, providerEndpoint, null, {
                networkProxy: profileProxyUrl,
            })).rejects.toThrow('Blocked request to private IP address: 169.254.169.254');
            expect(proxyHits).toHaveLength(0);

            await expect(downloadGeneratedImageBuffer(redirectToPrivateUrl, providerEndpoint, null, {
                networkProxy: profileProxyUrl,
            })).rejects.toThrow('Blocked request to private IP address: 127.0.0.1');
            expect(proxyHits).toEqual([{ method: 'GET', url: redirectToPrivateUrl }]);
            expect(backendHits).toHaveLength(0);

            const pacBypassUrl = `pac+data:application/x-ns-proxy-autoconfig,${encodeURIComponent('function FindProxyForURL() { return "DIRECT"; }')}`;
            await expect(downloadGeneratedImageBuffer(privateImgUrl, providerEndpoint, null, {
                networkProxy: pacBypassUrl,
            })).rejects.toThrow(/Unsupported proxy protocol/);
            expect(backendHits).toHaveLength(0);

            await expect(downloadGeneratedImageBuffer(privateImgUrl, providerEndpoint, {
                body: { network_proxy: 'not-a-valid-proxy' },
            })).rejects.toThrow(/Invalid proxy URL/);
            expect(backendHits).toHaveLength(0);

            // 2. Network/multi-user auto mode (global PrivateRequestAgent, getUntrustedRequestAgent() === undefined):
            //    per-request proxy must still block private IPs while proxying external URLs.
            proxyHits.length = 0;
            backendHits = [];
            initPrivateRequestFilter({
                listen: true,
                userAccounts: true,
                mode: 'auto',
                privateAddressWhitelist: [],
                logBlocked: false,
                logAllowed: false,
                allowUnresolvedHosts: false,
                enableKeepAlive: false,
            });
            expect(await downloadGeneratedImageBuffer(externalImgUrl, providerEndpoint, null, {
                networkProxy: profileProxyUrl,
            })).toEqual(IMAGE_BYTES);
            expect(proxyHits).toHaveLength(1);

            await expect(downloadGeneratedImageBuffer(privateImgUrl, providerEndpoint, null, {
                networkProxy: profileProxyUrl,
            })).rejects.toThrow('Blocked request to private IP address: 127.0.0.1');
            expect(backendHits).toHaveLength(0);

            // 3. Docker auto mode withholds automatic dockerRanges even when per-request proxy is set.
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
            await expect(downloadGeneratedImageBuffer(privateImgUrl, providerEndpoint, null, {
                networkProxy: profileProxyUrl,
            })).rejects.toThrow('Blocked request to private IP address: 127.0.0.1');
            expect(backendHits).toHaveLength(0);

            // 4. Explicit mode: false allows proxying private targets via per-request proxy.
            proxyHits.length = 0;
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
            expect(await downloadGeneratedImageBuffer(privateImgUrl, providerEndpoint, null, {
                networkProxy: profileProxyUrl,
            })).toEqual(IMAGE_BYTES);
            expect(proxyHits).toEqual([{ method: 'GET', url: privateImgUrl }]);

            // 5. Wildcard/rebind DNS hostname resolving to a blocked private IP is blocked before hitting the proxy,
            //    while a hostname resolving to a public IP still routes through the proxy.
            proxyHits.length = 0;
            backendHits = [];
            initPrivateRequestFilter({
                listen: false,
                userAccounts: false,
                mode: 'auto',
                privateAddressWhitelist: [],
                logBlocked: false,
                logAllowed: false,
                allowUnresolvedHosts: false,
                enableKeepAlive: false,
            });
            const origLookup = dns.promises.lookup.bind(dns.promises);
            const lookupSpy = jest.spyOn(dns.promises, 'lookup').mockImplementation(async (hostname, opts) => {
                if (hostname === 'rebind-loopback.example') {
                    return opts?.all ? [{ address: '127.0.0.1', family: 4 }] : { address: '127.0.0.1', family: 4 };
                }
                if (hostname === 'public-cdn.example') {
                    return opts?.all ? [{ address: '93.184.216.34', family: 4 }] : { address: '93.184.216.34', family: 4 };
                }
                return origLookup(hostname, opts);
            });
            try {
                await expect(downloadGeneratedImageBuffer('http://rebind-loopback.example/img.png', providerEndpoint, null, {
                    networkProxy: profileProxyUrl,
                })).rejects.toThrow('Blocked request to private IP address: 127.0.0.1 (rebind-loopback.example)');
                expect(proxyHits).toHaveLength(0);
                expect(backendHits).toHaveLength(0);

                const cdnBuf = await downloadGeneratedImageBuffer('http://public-cdn.example/img.png', providerEndpoint, null, {
                    networkProxy: profileProxyUrl,
                });
                expect(cdnBuf).toEqual(IMAGE_BYTES);
                expect(proxyHits).toEqual([{ method: 'GET', url: 'http://public-cdn.example/img.png' }]);
            } finally {
                lookupSpy.mockRestore();
            }
        } finally {
            await closeServer(proxyServer);
        }
    });

    test('POST /api/minimax/generate-voice blocks untrusted response data.url targeting private IPs unless whitelisted', async () => {
        const userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-minimax-ssrf-'));
        const minimaxHits = [];
        let minimaxPort = 0;
        const minimaxUpstream = http.createServer((req, res) => {
            minimaxHits.push(req.url);
            if (req.url === '/v1/t2a_v2') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    base_resp: { status_code: 0 },
                    data: { url: `http://127.0.0.1:${minimaxPort}/minimax-audio.mp3` },
                }));
                return;
            }
            if (req.url === '/minimax-audio.mp3') {
                res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
                res.end(Buffer.from('ID3-minimax-audio'));
                return;
            }
            res.writeHead(404).end();
        });
        minimaxPort = await listen(minimaxUpstream);

        try {
            const manager = new SecretManager({ root: userRoot });
            manager.writeSecret(SECRET_KEYS.MINIMAX, 'minimax-key', 'Primary');
            const app = express();
            app.use(express.json());
            app.use((req, _res, next) => {
                req.user = { profile: { handle: 'alice' }, directories: { root: userRoot } };
                next();
            });
            app.use('/api/minimax', minimaxRouter);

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

            // Trusted API host (explicitly whitelisted only for apiHost? No: apiHost uses standard agent, data.url uses untrusted agent)
            const blockedRes = await request(app)
                .post('/api/minimax/generate-voice')
                .send({ text: 'hello', voiceId: 'v1', apiHost: `http://127.0.0.1:${minimaxPort}` });
            expect(blockedRes.status).toBe(500);
            expect(blockedRes.body.error).toMatch(/Blocked request to private IP address/);
            expect(minimaxHits).toEqual(['/v1/t2a_v2']);

            minimaxHits.length = 0;
            initPrivateRequestFilter({
                listen: false,
                userAccounts: false,
                mode: 'auto',
                privateAddressWhitelist: ['127.0.0.1/32'],
                logBlocked: false,
                logAllowed: false,
                allowUnresolvedHosts: false,
                enableKeepAlive: false,
                requestProxyEnabled: false,
            });

            const allowedRes = await request(app)
                .post('/api/minimax/generate-voice')
                .send({ text: 'hello', voiceId: 'v1', apiHost: `http://127.0.0.1:${minimaxPort}` });
            expect(allowedRes.status).toBe(200);
            expect(allowedRes.headers['content-type']).toMatch(/audio\/mpeg/);
            expect(Buffer.from(allowedRes.body)).toEqual(Buffer.from('ID3-minimax-audio'));
            expect(minimaxHits).toEqual(['/v1/t2a_v2', '/minimax-audio.mp3']);
        } finally {
            await closeServer(minimaxUpstream);
            fs.rmSync(userRoot, { recursive: true, force: true });
        }
    });
});
