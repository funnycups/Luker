// SPDX-License-Identifier: AGPL-3.0-or-later
import { Buffer } from 'node:buffer';
import http from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import corsProxyMiddleware from '../src/middleware/corsProxy.js';
import { downloadGeneratedImageBuffer, fetchGeneratedMediaResponse } from '../src/luker-dispatch/providers/sd/download-image.js';
import initPrivateRequestFilter from '../src/private-request-filter.js';
import initRequestProxy, { captureRequestProxyState, restoreRequestProxyState } from '../src/request-proxy.js';
import { createServerLifecycle } from '../src/server/lifecycle.js';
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
            const lifecycle = createServerLifecycle({
                app: { use: () => {}, _router: { stack: [] } },
                cliArgs: {
                    listen: listenOnNetwork,
                    requestProxyEnabled: false,
                    requestProxyUrl: '',
                    requestProxyBypass: [],
                    systemProxyUrl: '',
                    systemProxyBypass: [],
                    enableKeepAlive: false,
                },
                dataRoot: '/tmp/luker-proxy-toggle-unused',
                webpackMiddleware: { runWebpackCompiler: async () => {}, dispose: () => {} },
                inFlightRequests: new Map(),
                apply404Middleware: () => {},
                deps: {
                    getVersion: async () => ({ lukerVersion: '2.11.0', gitManageable: false }),
                    runStartupUpdateCheck: async () => {},
                    getUserDirectoriesList: async () => [],
                    migrateGroupChatsMetadataFormat: async () => {},
                    checkForNewContent: async () => {},
                    migrateLegacyThemesForAllUsers: async () => {},
                    migrateFlatSecrets: () => {},
                    cleanUploads: () => {},
                    migrateAccessLog: () => {},
                    diskCache: { verify: async () => {}, dispose: () => {} },
                    settingsInit: async () => {},
                    statsInit: async () => {},
                    initializeAllUserMetadata: async () => {},
                    applyPendingSafeMode: async () => {},
                    loadPlugins: async () => async () => {},
                    getDockerPrivateRanges: async () => dockerRanges,
                    hasSystemProxyResolver: () => false,
                    createOsSystemProxyResolver: () => resolver,
                    getConfigValue: (key, fallback) => (configMap.has(key) ? configMap.get(key) : fallback),
                    processRef: { title: 'luker', on: () => {}, stderr: { write: () => {} } },
                },
            });
            await lifecycle.preSetupTasks();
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
});
