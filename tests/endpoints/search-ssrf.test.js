import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { router as searchRouter } from '../../src/endpoints/search.js';
import { SecretManager, SECRET_KEYS } from '../../src/secrets/manager.js';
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

describe('search routes SSRF and multi-user secret guards', () => {
    let tmpDir;
    let configPath;
    let userRoot;
    let upstreamServer;
    let upstreamPort;
    let upstreamHits;
    const savedAllowKeysEnv = process.env.LUKER_ALLOWKEYSEXPOSURE;

    beforeAll(async () => {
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
            upstreamHits.push({ url: req.url, headers: req.headers });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ results: [] }));
        });
        upstreamPort = await listen(upstreamServer);
    });

    afterAll(async () => {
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
        fs.writeFileSync(configPath, 'enableUserAccounts: false\nallowKeysExposure: false\n', 'utf8');
        reloadConfigCache();
    });

    function makeApp({ admin = false } = {}) {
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
        return app;
    }

    test('blocks non-admin multi-user calls targeting 127.0.0.1 on /searxng, /images (searxng), and /koboldcpp', async () => {
        const baseUrl = `http://127.0.0.1:${upstreamPort}`;
        const app = makeApp({ admin: false });

        const searxRes = await request(app)
            .post('/api/search/searxng')
            .send({ baseUrl, query: 'hello' });
        expect(searxRes.status).toBeGreaterThanOrEqual(400);

        const imgRes = await request(app)
            .post('/api/search/images')
            .send({ provider: 'searxng', query: 'cat', options: { baseUrl } });
        expect(imgRes.status).toBeGreaterThanOrEqual(400);

        const koboldRes = await request(app)
            .post('/api/search/koboldcpp')
            .send({ url: baseUrl, query: 'hello' });
        expect(koboldRes.status).toBeGreaterThanOrEqual(400);

        expect(upstreamHits).toHaveLength(0);
    });

    test('rejects URL credentials on /searxng and /koboldcpp with 4xx', async () => {
        const app = makeApp({ admin: true });
        const searxRes = await request(app)
            .post('/api/search/searxng')
            .send({ baseUrl: `http://user:pass@127.0.0.1:${upstreamPort}`, query: 'hello' });
        expect(searxRes.status).toBe(400);

        const koboldRes = await request(app)
            .post('/api/search/koboldcpp')
            .send({ url: `http://user:pass@127.0.0.1:${upstreamPort}`, query: 'hello' });
        expect(koboldRes.status).toBe(400);
        expect(upstreamHits).toHaveLength(0);
    });

    test('blocks /koboldcpp when SECRET_KEYS.KOBOLDCPP is saved and target URL is not configured', async () => {
        fs.writeFileSync(configPath, 'enableUserAccounts: false\nallowKeysExposure: false\n', 'utf8');
        reloadConfigCache();
        new SecretManager({ root: userRoot }).writeSecret(SECRET_KEYS.KOBOLDCPP, 'sk-kcpp-saved', 'KCPP');

        const res = await request(makeApp({ admin: true }))
            .post('/api/search/koboldcpp')
            .send({ url: `http://127.0.0.1:${upstreamPort}`, query: 'hello' });
        expect(res.status).toBe(403);
        expect(upstreamHits).toHaveLength(0);
    });
});
