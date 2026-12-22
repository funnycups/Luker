import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

const { default: realFetch } = await import('node-fetch');
const realOutboundGuard = await import('../../src/net/outbound-guard.js');

let capturedAgent = null;
let capturedAgentsInstance = null;

jest.unstable_mockModule('../../src/net/outbound-guard.js', () => ({
    ...realOutboundGuard,
    createGuardedHttpAgents: (opts) => {
        capturedAgentsInstance = realOutboundGuard.createGuardedHttpAgents(opts);
        return capturedAgentsInstance;
    },
}));

jest.unstable_mockModule('node-fetch', () => ({
    default: async (url, init = {}) => {
        capturedAgent = init.agent ?? null;
        return realFetch(url, init);
    },
}));

const { router: searchRouter } = await import('../../src/endpoints/search.js');
const { initStorage } = await import('../../src/storage/index.js');
const { reloadConfigCache, setConfigFilePath } = await import('../../src/util.js');

describe('search requireCustomSearchUrl per-hop guarded agent selection', () => {
    let tmpDir;
    let configPath;
    let userRoot;
    let redirectServer;
    let redirectPort;

    beforeAll(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-search-redirect-agent-'));
        configPath = path.join(tmpDir, 'config.yaml');
        userRoot = path.join(tmpDir, 'user');
        fs.mkdirSync(userRoot, { recursive: true });
        fs.writeFileSync(configPath, 'enableUserAccounts: true\nallowKeysExposure: false\n', 'utf8');
        setConfigFilePath(configPath);
        reloadConfigCache();
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => ({ root: userRoot }),
        });

        redirectServer = http.createServer((_req, res) => {
            res.writeHead(301, { Location: 'https://example.invalid/search?format=json' });
            res.end();
        });
        await new Promise((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
        redirectPort = redirectServer.address().port;
    });

    afterAll(async () => {
        await new Promise((resolve) => {
            redirectServer.closeAllConnections?.();
            redirectServer.close(resolve);
        });
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    beforeEach(() => {
        capturedAgent = null;
        capturedAgentsInstance = null;
    });

    function makeApp() {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: 'member', admin: false },
                directories: { root: userRoot },
            };
            next();
        });
        app.use('/api/search', searchRouter);
        return app;
    }

    test('passes a per-hop protocol selector to node-fetch for http/https redirects', async () => {
        const res = await request(makeApp())
            .post('/api/search/searxng')
            .send({ baseUrl: 'http://searx.example', query: 'hello' });

        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(typeof capturedAgent).toBe('function');
        expect(capturedAgent(new URL('http://searx.example/search'))).toBe(capturedAgentsInstance.httpAgent);
        expect(capturedAgent(new URL('https://searx.example/search'))).toBe(capturedAgentsInstance.httpsAgent);

        const localAgents = realOutboundGuard.createGuardedHttpAgents({
            allowPrivate: true,
            resolveAll: async () => {
                throw Object.assign(new Error('dns reached for https hop'), { code: 'HTTPS_HOP_REACHED' });
            },
        });
        try {
            const staticAgentErr = await realFetch(`http://127.0.0.1:${redirectPort}/search`, {
                agent: localAgents.httpAgent,
            }).catch(err => err);
            expect(staticAgentErr?.code).toBe('ERR_INVALID_PROTOCOL');

            const dynamicAgentErr = await realFetch(`http://127.0.0.1:${redirectPort}/search`, {
                agent: (targetUrl) => (targetUrl?.protocol === 'https:' ? localAgents.httpsAgent : localAgents.httpAgent),
            }).catch(err => err);
            expect(dynamicAgentErr?.code).toBe('HTTPS_HOP_REACHED');
        } finally {
            localAgents.destroy();
        }
    });
});
