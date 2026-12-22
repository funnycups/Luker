import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, test } from '@jest/globals';

import { createGitHttpClient } from '../../src/git/http-client.js';
import { installServerPlugin } from '../../src/plugin-loader.js';
import initPrivateRequestFilter from '../../src/private-request-filter.js';

function listen(server) {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
    return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
    });
}

describe('plugin git install and proxy redirect guards', () => {
    const tmpDirs = [];

    afterEach(() => {
        initPrivateRequestFilter({
            mode: false,
            listen: false,
            privateAddressWhitelist: [],
            requestProxyEnabled: false,
        });
    });

    afterAll(() => {
        for (const dir of tmpDirs) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('installServerPlugin rejects option-injected and private URLs when filter is active', async () => {
        const pluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-plugin-guard-'));
        tmpDirs.push(pluginsDir);

        initPrivateRequestFilter({
            mode: true,
            listen: false,
            privateAddressWhitelist: [],
        });

        await expect(installServerPlugin(pluginsDir, '--upload-pack=sh'))
            .rejects.toMatchObject({ statusCode: 400 });

        await expect(installServerPlugin(pluginsDir, 'http://127.0.0.1/private-plugin.git'))
            .rejects.toThrow(/private|not allowed|blocked/i);
    });

    test('gitHttpClient blocks redirect hop targeting 127.0.0.1 even when requestProxyEnabled is true', async () => {
        let targetHits = 0;
        const targetServer = http.createServer((_req, res) => {
            targetHits += 1;
            res.writeHead(200);
            res.end('should-not-hit');
        });
        const targetPort = await listen(targetServer);

        const redirectServer = http.createServer((_req, res) => {
            res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/secret` });
            res.end();
        });
        const redirectPort = await listen(redirectServer);

        try {
            initPrivateRequestFilter({
                mode: true,
                listen: false,
                privateAddressWhitelist: [],
                requestProxyEnabled: true,
            });

            const client = createGitHttpClient({ retryBaseDelayMs: 5 });
            await expect(client.request({
                url: `http://127.0.0.1:${redirectPort}/start`,
                method: 'GET',
            })).rejects.toThrow(/Blocked request to private IP address/i);
            expect(targetHits).toBe(0);
        } finally {
            await close(redirectServer);
            await close(targetServer);
        }
    });
});
