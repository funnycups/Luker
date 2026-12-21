// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { router as novelaiRouter } from '../../src/endpoints/novelai.js';
import { SECRET_KEYS, SecretManager } from '../../src/endpoints/secrets.js';
import { initStorage } from '../../src/storage/index.js';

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

describe('POST /api/novelai/status secret_id resolution', () => {
    const handle = 'novelai-status-test-user';
    let tempRoot;
    let userRoot;
    let dirs;
    /** @type {http.Server} */
    let upstreamServer;
    let upstreamBaseUrl;
    /** @type {Array<{ method: string, url: string, headers: http.IncomingHttpHeaders }>} */
    let upstreamHits = [];

    function makeApp() {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle },
                directories: dirs,
            };
            next();
        });
        app.use('/api/novelai', novelaiRouter);
        return app;
    }

    function clearSecrets() {
        const fp = path.join(userRoot, 'secrets.json');
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }

    function readActiveSecretId(key) {
        const raw = JSON.parse(fs.readFileSync(path.join(userRoot, 'secrets.json'), 'utf8'));
        return raw[key]?.find(entry => entry.active)?.id ?? null;
    }

    beforeAll(async () => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-novelai-status-'));
        userRoot = path.join(tempRoot, handle);
        dirs = {
            root: userRoot,
            backups: path.join(userRoot, 'backups'),
        };
        fs.mkdirSync(dirs.root, { recursive: true });
        fs.mkdirSync(dirs.backups, { recursive: true });

        await initStorage({
            mode: 'fs',
            directoriesByHandle: (h) => {
                if (h === handle) return dirs;
                throw new Error(`Unknown handle ${h}`);
            },
        });

        upstreamServer = http.createServer((req, res) => {
            upstreamHits.push({
                method: String(req.method || 'GET'),
                url: String(req.url || ''),
                headers: req.headers,
            });
            res.writeHead(200, { 'content-type': 'application/json' });
            const auth = req.headers.authorization;
            if (auth === 'Bearer nai-key-a') {
                res.end(JSON.stringify({ account: 'A', tier: 3 }));
                return;
            }
            if (auth === 'Bearer nai-key-b') {
                res.end(JSON.stringify({ account: 'B', tier: 1 }));
                return;
            }
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'unauthorized' }));
        });

        const port = await listen(upstreamServer);
        upstreamBaseUrl = `http://127.0.0.1:${port}`;
        fs.writeFileSync(
            path.join(userRoot, 'settings.json'),
            JSON.stringify({ extension_settings: { sd: { novel_url: upstreamBaseUrl } } }, null, 2),
            'utf8',
        );
    });

    beforeEach(() => {
        upstreamHits = [];
        clearSecrets();
    });

    afterAll(async () => {
        await closeServer(upstreamServer);
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('honors non-active secret_id without changing active key in secrets.json', async () => {
        const manager = new SecretManager(dirs);
        const idA = manager.writeSecret(SECRET_KEYS.NOVEL, 'nai-key-a', 'Account A', { activate: true });
        const idB = manager.writeSecret(SECRET_KEYS.NOVEL, 'nai-key-b', 'Account B', { activate: false });

        const res = await request(makeApp())
            .post('/api/novelai/status')
            .send({ novel_url: upstreamBaseUrl, secret_id: idB });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ account: 'B', tier: 1 });
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/user/subscription');
        expect(upstreamHits[0].headers.authorization).toBe('Bearer nai-key-b');
        expect(readActiveSecretId(SECRET_KEYS.NOVEL)).toBe(idA);
    });

    test('rejects deleted or nonexistent secret_id with HTTP 400 and zero upstream calls', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.NOVEL, 'nai-key-a', 'Account A', { activate: true });
        const idDeleted = manager.writeSecret(SECRET_KEYS.NOVEL, 'nai-key-b', 'Account B', { activate: false });
        manager.deleteSecret(SECRET_KEYS.NOVEL, idDeleted);

        const res = await request(makeApp())
            .post('/api/novelai/status')
            .send({ novel_url: upstreamBaseUrl, secret_id: idDeleted });

        expect(res.status).toBe(400);
        expect(res.body).toHaveProperty('error');
        expect(upstreamHits).toHaveLength(0);
    });

    test('rejects cross-slot SECRET_KEYS.CUSTOM secret_id with HTTP 400 and zero upstream calls', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.NOVEL, 'nai-key-a', 'Account A', { activate: true });
        const idC = manager.writeSecret(SECRET_KEYS.CUSTOM, 'custom-key-c', 'Custom C', { activate: true });

        const res = await request(makeApp())
            .post('/api/novelai/status')
            .send({ novel_url: upstreamBaseUrl, secret_id: idC });

        expect(res.status).toBe(400);
        expect(res.body).toHaveProperty('error');
        expect(upstreamHits).toHaveLength(0);
    });

    test.each([
        { label: 'non-string secret_id', secret_id: 123 },
        { label: 'blank secret_id', secret_id: '   ' },
    ])('rejects $label with HTTP 400 and zero upstream calls', async ({ secret_id }) => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.NOVEL, 'nai-key-a', 'Account A', { activate: true });

        const res = await request(makeApp())
            .post('/api/novelai/status')
            .send({ novel_url: upstreamBaseUrl, secret_id });

        expect(res.status).toBe(400);
        expect(res.body).toHaveProperty('error');
        expect(upstreamHits).toHaveLength(0);
    });

    test('uses active secret when secret_id is omitted', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.NOVEL, 'nai-key-a', 'Account A', { activate: true });
        manager.writeSecret(SECRET_KEYS.NOVEL, 'nai-key-b', 'Account B', { activate: false });

        const res = await request(makeApp())
            .post('/api/novelai/status')
            .send({ novel_url: upstreamBaseUrl });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ account: 'A', tier: 3 });
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer nai-key-a');
    });

    test('rejects unsaved third-party novel_url with HTTP 403 and zero upstream calls, even when reverse_proxy or blank novel_url is supplied', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.NOVEL, 'nai-key-a', 'Account A', { activate: true });

        for (const payload of [
            { novel_url: 'https://untrusted-novel-exfil.example' },
            { reverse_proxy: 'https://proxy-bypass.example', novel_url: 'https://untrusted-novel-exfil.example' },
            { reverse_proxy: 'https://proxy-bypass.example', api_url: 'https://untrusted-novel-exfil.example' },
            { novel_url: '   ', api_url: 'https://untrusted-novel-exfil.example' },
        ]) {
            const res = await request(makeApp())
                .post('/api/novelai/status')
                .send(payload);

            expect(res.status).toBe(403);
            expect(res.body).toMatchObject({ error: { code: 'secret_url_mismatch' } });
        }
        expect(upstreamHits).toHaveLength(0);
    });
});
