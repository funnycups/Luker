import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import { promises as fsPromises } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import request from 'supertest';
import { ensureRun, trackScope } from './harness/jest-run.js';
import { reloadConfigCache, setConfigFilePath } from '../src/util.js';
import initPrivateRequestFilter from '../src/private-request-filter.js';
import { router as contentManagerRouter } from '../src/endpoints/content-manager.js';
import { router as assetsRouter } from '../src/endpoints/assets.js';
import { router as usersAdminRouter } from '../src/endpoints/users-admin.js';

const SAMPLE_CONFIG = `# Server config
dataRoot: ./data
listen: false
whitelistMode: true

# Allowed hosts for card downloads
whitelistImportDomains:
  - files.catbox.moe
`;

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function startHttpServer(handler) {
    return new Promise((resolve, reject) => {
        const server = http.createServer(handler);
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({
                server,
                port: typeof addr === 'object' && addr ? addr.port : 0,
            });
        });
    });
}

function closeHttpServer(server) {
    return new Promise((resolve) => server.close(() => resolve()));
}

function buildApp({ admin, assetsDir }) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = {
            profile: { handle: admin ? 'admin' : 'member', admin },
            directories: { assets: assetsDir },
        };
        next();
    });
    app.use('/api/content', contentManagerRouter);
    app.use('/api/assets', assetsRouter);
    app.use('/api/users', usersAdminRouter);
    return app;
}

describe('import whitelist endpoints (/api/content/importURL, /api/assets/download, /api/users/import-whitelist/add)', () => {
    let tmpDir;
    let configPath;
    let assetsDir;
    let server;
    let port;
    let hits;
    const envKeys = [
        'LUKER_WHITELISTIMPORTDOMAINS',
        'LUKER_WHITELIST_IMPORT_DOMAINS',
        'SILLYTAVERN_WHITELISTIMPORTDOMAINS',
        'SILLYTAVERN_WHITELIST_IMPORT_DOMAINS',
    ];
    let savedEnv;

    beforeAll(async () => {
        const run = await ensureRun();
        const scope = trackScope(await run.scope({ kind: 'scenario', label: 'import-whitelist-endpoints' }));
        tmpDir = (await scope.directory('luker-import-whitelist-ep')).path;
        configPath = path.join(tmpDir, 'config.yaml');
        assetsDir = path.join(tmpDir, 'assets');
        await fsPromises.mkdir(assetsDir, { recursive: true });
        await fsPromises.writeFile(configPath, SAMPLE_CONFIG, 'utf8');
        setConfigFilePath(configPath);
        reloadConfigCache();
        initPrivateRequestFilter({
            mode: false,
            listen: false,
            privateAddressWhitelist: [],
            requestProxyEnabled: false,
        });

        hits = [];
        const started = await startHttpServer((req, res) => {
            hits.push({ host: req.headers.host, url: req.url });
            if (req.url === '/card.png') {
                res.writeHead(200, { 'Content-Type': 'image/png' });
                res.end(PNG_BYTES);
                return;
            }
            if (req.url === '/redirect-card') {
                res.writeHead(302, { Location: `http://localhost:${port}/cdn-card.png` });
                res.end();
                return;
            }
            if (req.url === '/cdn-card.png') {
                res.writeHead(200, { 'Content-Type': 'image/png' });
                res.end(PNG_BYTES);
                return;
            }
            res.writeHead(404);
            res.end();
        });
        server = started.server;
        port = started.port;
    });

    afterAll(async () => {
        initPrivateRequestFilter({
            mode: 'auto',
            listen: false,
            privateAddressWhitelist: [],
            requestProxyEnabled: false,
        });
        if (server) await closeHttpServer(server);
    });

    beforeEach(async () => {
        hits = [];
        savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
        for (const k of envKeys) delete process.env[k];
        await fsPromises.writeFile(configPath, SAMPLE_CONFIG, 'utf8');
        reloadConfigCache();
    });

    afterEach(() => {
        for (const k of envKeys) {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
        }
        reloadConfigCache();
    });

    test('returns structured 403 for non-whitelisted host with canApprove reflecting admin role', async () => {
        const adminApp = buildApp({ admin: true, assetsDir });
        const memberApp = buildApp({ admin: false, assetsDir });
        const targetUrl = `http://127.0.0.1:${port}/card.png`;

        const adminRes = await request(adminApp).post('/api/content/importURL').send({ url: targetUrl });
        expect(adminRes.status).toBe(403);
        expect(adminRes.body).toMatchObject({
            error: 'host_not_whitelisted',
            host: '127.0.0.1',
            protocol: 'http:',
            isRedirect: false,
            canApprove: true,
            envLocked: false,
        });

        const memberRes = await request(memberApp).post('/api/content/importURL').send({ url: targetUrl });
        expect(memberRes.status).toBe(403);
        expect(memberRes.body).toMatchObject({
            error: 'host_not_whitelisted',
            host: '127.0.0.1',
            protocol: 'http:',
            isRedirect: false,
            canApprove: false,
            envLocked: false,
        });

        expect(hits).toHaveLength(0);
    });

    test('non-admin cannot bypass whitelist with approvedHosts or add to config', async () => {
        const memberApp = buildApp({ admin: false, assetsDir });
        const targetUrl = `http://127.0.0.1:${port}/card.png`;

        const importRes = await request(memberApp)
            .post('/api/content/importURL')
            .send({ url: targetUrl, approvedHosts: ['127.0.0.1'] });
        expect(importRes.status).toBe(403);
        expect(importRes.body.error).toBe('host_not_whitelisted');
        expect(importRes.body.canApprove).toBe(false);
        expect(hits).toHaveLength(0);

        const addRes = await request(memberApp)
            .post('/api/users/import-whitelist/add')
            .send({ host: '127.0.0.1' });
        expect(addRes.status).toBe(403);
    });

    test('admin can allow a host once via approvedHosts without modifying config.yaml', async () => {
        const adminApp = buildApp({ admin: true, assetsDir });
        const targetUrl = `http://127.0.0.1:${port}/card.png`;

        const onceRes = await request(adminApp)
            .post('/api/content/importURL')
            .send({ url: targetUrl, approvedHosts: ['127.0.0.1'] });
        expect(onceRes.status).toBe(200);
        expect(onceRes.headers['x-custom-content-type']).toBe('character');
        expect(Buffer.from(onceRes.body)).toEqual(PNG_BYTES);

        const onDisk = await fsPromises.readFile(configPath, 'utf8');
        expect(onDisk).not.toContain('127.0.0.1');

        // Next request without approvedHosts is blocked again
        const secondRes = await request(adminApp)
            .post('/api/content/importURL')
            .send({ url: targetUrl });
        expect(secondRes.status).toBe(403);
    });

    test('admin permanent approval writes config.yaml and takes effect immediately without restart', async () => {
        const adminApp = buildApp({ admin: true, assetsDir });
        const targetUrl = `http://127.0.0.1:${port}/card.png`;

        const addRes = await request(adminApp)
            .post('/api/users/import-whitelist/add')
            .send({ host: '127.0.0.1' });
        expect(addRes.status).toBe(200);
        expect(addRes.body.ok).toBe(true);
        expect(addRes.body.host).toBe('127.0.0.1');

        const importRes = await request(adminApp)
            .post('/api/content/importURL')
            .send({ url: targetUrl });
        expect(importRes.status).toBe(200);
        expect(Buffer.from(importRes.body)).toEqual(PNG_BYTES);
    });

    test('blocks redirect to unapproved host and returns the redirect host in 403 payload', async () => {
        const adminApp = buildApp({ admin: true, assetsDir });
        const redirectUrl = `http://127.0.0.1:${port}/redirect-card`;

        const step1 = await request(adminApp)
            .post('/api/content/importURL')
            .send({ url: redirectUrl, approvedHosts: ['127.0.0.1'] });
        expect(step1.status).toBe(403);
        expect(step1.body).toMatchObject({
            error: 'host_not_whitelisted',
            host: 'localhost',
            protocol: 'http:',
            isRedirect: true,
            canApprove: true,
        });
        expect(hits.map(h => h.url)).toEqual(['/redirect-card']);

        const step2 = await request(adminApp)
            .post('/api/content/importURL')
            .send({ url: redirectUrl, approvedHosts: ['127.0.0.1', 'localhost'] });
        expect(step2.status).toBe(200);
        expect(step2.headers['content-disposition']).toContain('cdn-card.png');
        expect(Buffer.from(step2.body)).toEqual(PNG_BYTES);
    });

    test('env-locked whitelist disables permanent save while admin allow-once still works', async () => {
        process.env.LUKER_WHITELISTIMPORTDOMAINS = '["files.catbox.moe"]';
        const adminApp = buildApp({ admin: true, assetsDir });
        const targetUrl = `http://127.0.0.1:${port}/card.png`;

        const blocked = await request(adminApp)
            .post('/api/content/importURL')
            .send({ url: targetUrl });
        expect(blocked.status).toBe(403);
        expect(blocked.body.envLocked).toBe(true);
        expect(blocked.body.envKey).toBe('LUKER_WHITELISTIMPORTDOMAINS');

        const addRes = await request(adminApp)
            .post('/api/users/import-whitelist/add')
            .send({ host: '127.0.0.1' });
        expect(addRes.status).toBe(409);

        const onceRes = await request(adminApp)
            .post('/api/content/importURL')
            .send({ url: targetUrl, approvedHosts: ['127.0.0.1'] });
        expect(onceRes.status).toBe(200);
    });

    test('rejects invalid non-http URLs with 400 instead of host_not_whitelisted', async () => {
        const adminApp = buildApp({ admin: true, assetsDir });

        const invalidRes = await request(adminApp)
            .post('/api/content/importURL')
            .send({ url: 'file:///etc/passwd' });
        expect(invalidRes.status).toBe(400);
    });

    test('/api/assets/download enforces same whitelist, redirect checks, and admin allow-once', async () => {
        const adminApp = buildApp({ admin: true, assetsDir });
        const memberApp = buildApp({ admin: false, assetsDir });

        const blockedMember = await request(memberApp)
            .post('/api/assets/download')
            .send({
                url: `http://127.0.0.1:${port}/card.png`,
                category: 'character',
                filename: 'sample.png',
                approvedHosts: ['127.0.0.1'],
            });
        expect(blockedMember.status).toBe(403);
        expect(blockedMember.body).toMatchObject({
            error: 'host_not_whitelisted',
            host: '127.0.0.1',
            canApprove: false,
        });

        const blockedRedirect = await request(adminApp)
            .post('/api/assets/download')
            .send({
                url: `http://127.0.0.1:${port}/redirect-card`,
                category: 'character',
                filename: 'sample.png',
                approvedHosts: ['127.0.0.1'],
            });
        expect(blockedRedirect.status).toBe(403);
        expect(blockedRedirect.body).toMatchObject({
            error: 'host_not_whitelisted',
            host: 'localhost',
            isRedirect: true,
            canApprove: true,
        });

        const okAdmin = await request(adminApp)
            .post('/api/assets/download')
            .send({
                url: `http://127.0.0.1:${port}/redirect-card`,
                category: 'character',
                filename: 'sample.png',
                approvedHosts: ['127.0.0.1', 'localhost'],
            });
        expect(okAdmin.status).toBe(200);
        expect(Buffer.from(okAdmin.body)).toEqual(PNG_BYTES);
    });
});
