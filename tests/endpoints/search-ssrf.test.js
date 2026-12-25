import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';

import { router as searchRouter } from '../../src/endpoints/search.js';
import initPrivateRequestFilter from '../../src/private-request-filter.js';
import { initStorage } from '../../src/storage/index.js';
import { reloadConfigCache, setConfigFilePath } from '../../src/util.js';

function listen(server) {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
    return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
    });
}

describe('search routes SSRF and global private request filter integration', () => {
    let tmpDir;
    let configPath;
    let userRoot;
    let upstreamServer;
    let upstreamPort;
    let upstreamHits;
    let savedHttpGlobalAgent;
    let savedHttpsGlobalAgent;
    const savedAllowKeysEnv = process.env.LUKER_ALLOWKEYSEXPOSURE;

    beforeAll(async () => {
        savedHttpGlobalAgent = http.globalAgent;
        savedHttpsGlobalAgent = https.globalAgent;
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-search-ssrf-'));
        configPath = path.join(tmpDir, 'config.yaml');
        userRoot = path.join(tmpDir, 'user');
        fs.mkdirSync(userRoot, { recursive: true });
        fs.writeFileSync(configPath, 'enableUserAccounts: true\nallowKeysExposure: false\n', 'utf8');
        delete process.env.LUKER_ALLOWKEYSEXPOSURE;
        setConfigFilePath(configPath);
        reloadConfigCache();
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => ({ root: userRoot }),
        });

        upstreamHits = [];
        upstreamServer = http.createServer((req, res) => {
            upstreamHits.push({ method: req.method, url: req.url, headers: req.headers });
            if (req.url === '/page') {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end('<html><head><title>Self-Hosted</title></head><body><img src="/hero.png" width="512" height="512" /></body></html>');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ results: [] }));
        });
        upstreamPort = await listen(upstreamServer);
    });

    afterAll(async () => {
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
        http.globalAgent = savedHttpGlobalAgent;
        https.globalAgent = savedHttpsGlobalAgent;
        if (savedAllowKeysEnv === undefined) delete process.env.LUKER_ALLOWKEYSEXPOSURE;
        else process.env.LUKER_ALLOWKEYSEXPOSURE = savedAllowKeysEnv;
        await close(upstreamServer);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    beforeEach(() => {
        upstreamHits = [];
        const secretsFile = path.join(userRoot, 'secrets.json');
        if (fs.existsSync(secretsFile)) fs.unlinkSync(secretsFile);
        fs.writeFileSync(configPath, 'enableUserAccounts: true\nallowKeysExposure: false\n', 'utf8');
        reloadConfigCache();
    });

    afterEach(() => {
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
        http.globalAgent = savedHttpGlobalAgent;
        https.globalAgent = savedHttpsGlobalAgent;
        fs.writeFileSync(configPath, 'enableUserAccounts: false\nallowKeysExposure: false\n', 'utf8');
        reloadConfigCache();
    });

    async function withAppServer({ admin = false } = {}, fn) {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: admin ? 'admin' : 'member', admin },
                directories: { root: userRoot },
            };
            next();
        });
        app.use('/api/search', searchRouter);
        const appServer = http.createServer(app);
        const appPort = await listen(appServer);
        const postJson = (pathname, body) => fetch(`http://127.0.0.1:${appPort}${pathname}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        try {
            await fn(postJson);
        } finally {
            await close(appServer);
        }
    }

    test('allows configured SearXNG and KoboldCpp backends on 127.0.0.1 in default local trusted mode while /visit remains strict', async () => {
        fs.writeFileSync(configPath, 'enableUserAccounts: false\nallowKeysExposure: false\n', 'utf8');
        reloadConfigCache();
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

        const baseUrl = `http://127.0.0.1:${upstreamPort}`;
        await withAppServer({ admin: true }, async (postJson) => {
            const searxRes = await postJson('/api/search/searxng', { baseUrl, query: 'hello' });
            expect(searxRes.status).toBe(200);

            const queryRes = await postJson('/api/search/query', {
                provider: 'searxng',
                query: 'hello',
                options: { baseUrl },
            });
            expect(queryRes.status).toBe(200);

            const imgRes = await postJson('/api/search/images', {
                provider: 'searxng',
                query: 'cat',
                options: { baseUrl },
            });
            expect(imgRes.status).toBe(200);

            const koboldRes = await postJson('/api/search/koboldcpp', { url: baseUrl, query: 'hello' });
            expect(koboldRes.status).toBe(200);
            expect(upstreamHits.length).toBeGreaterThanOrEqual(5);

            const hitsBeforeVisit = upstreamHits.length;
            const visitRes = await postJson('/api/search/visit', { url: `${baseUrl}/secret` });
            expect(visitRes.status).toBe(502);
            expect(await visitRes.text()).toMatch(/Blocked request to private IP address/);
            const pageImagesRes = await postJson('/api/search/page-images', { url: `${baseUrl}/page` });
            expect(pageImagesRes.status).toBe(502);
            expect(upstreamHits).toHaveLength(hitsBeforeVisit);
        });
    });

    test('blocks SearXNG and KoboldCpp targets on 127.0.0.1 when global private request filter is enabled with an empty whitelist', async () => {
        initPrivateRequestFilter({
            listen: false,
            userAccounts: true,
            mode: true,
            privateAddressWhitelist: [],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });

        const baseUrl = `http://127.0.0.1:${upstreamPort}`;
        await withAppServer({ admin: false }, async (postJson) => {
            const searxRes = await postJson('/api/search/searxng', { baseUrl, query: 'hello' });
            expect(searxRes.status).toBeGreaterThanOrEqual(400);

            const queryRes = await postJson('/api/search/query', {
                provider: 'searxng',
                query: 'hello',
                options: { baseUrl },
            });
            expect(queryRes.status).toBeGreaterThanOrEqual(400);

            const imgRes = await postJson('/api/search/images', {
                provider: 'searxng',
                query: 'cat',
                options: { baseUrl },
            });
            expect(imgRes.status).toBeGreaterThanOrEqual(400);

            const koboldRes = await postJson('/api/search/koboldcpp', { url: baseUrl, query: 'hello' });
            expect(koboldRes.status).toBeGreaterThanOrEqual(400);

            expect(upstreamHits).toHaveLength(0);
        });
    });

    test('allows SearXNG and KoboldCpp targets on 127.0.0.1 when global privateAddressWhitelist permits 127.0.0.0/8', async () => {
        initPrivateRequestFilter({
            listen: false,
            userAccounts: true,
            mode: true,
            privateAddressWhitelist: ['127.0.0.0/8'],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });

        const baseUrl = `http://127.0.0.1:${upstreamPort}`;
        await withAppServer({ admin: false }, async (postJson) => {
            const searxRes = await postJson('/api/search/searxng', { baseUrl, query: 'hello' });
            expect(searxRes.status).toBe(200);

            const queryRes = await postJson('/api/search/query', {
                provider: 'searxng',
                query: 'hello',
                options: { baseUrl },
            });
            expect(queryRes.status).toBe(200);

            const imgRes = await postJson('/api/search/images', {
                provider: 'searxng',
                query: 'cat',
                options: { baseUrl },
            });
            expect(imgRes.status).toBe(200);

            const koboldRes = await postJson('/api/search/koboldcpp', { url: baseUrl, query: 'hello' });
            expect(koboldRes.status).toBe(200);

            const visitRes = await postJson('/api/search/visit', { url: `${baseUrl}/page` });
            expect(visitRes.status).toBe(200);
            expect(await visitRes.text()).toContain('Self-Hosted');

            const pageImagesRes = await postJson('/api/search/page-images', { url: `${baseUrl}/page` });
            expect(pageImagesRes.status).toBe(200);
            const pageImagesPayload = await pageImagesRes.json();
            expect(pageImagesPayload.pageTitle).toBe('Self-Hosted');

            expect(upstreamHits.length).toBeGreaterThanOrEqual(7);
        });
    });

    test('rejects URL credentials on /searxng, /koboldcpp, /visit, and /page-images with 400', async () => {
        await withAppServer({ admin: true }, async (postJson) => {
            const credUrl = `http://alice:pw@127.0.0.1:${upstreamPort}`;
            const searxRes = await postJson('/api/search/searxng', { baseUrl: credUrl, query: 'hello' });
            expect(searxRes.status).toBe(400);

            const koboldRes = await postJson('/api/search/koboldcpp', { url: credUrl, query: 'hello' });
            expect(koboldRes.status).toBe(400);

            const visitRes = await postJson('/api/search/visit', { url: `${credUrl}/page` });
            expect(visitRes.status).toBe(400);

            const pageImagesRes = await postJson('/api/search/page-images', { url: `${credUrl}/page` });
            expect(pageImagesRes.status).toBe(400);

            expect(upstreamHits).toHaveLength(0);
        });
    });
});
