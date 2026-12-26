// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

process.env.SILLYTAVERN_GIT_BACKEND = 'auto';
process.env.SILLYTAVERN_EXTENSIONS_ENABLED = 'true';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const originalCwd = process.cwd();

function httpGetJson(url) {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                try {
                    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    resolve({ status: res.statusCode, body });
                } catch (err) {
                    reject(err);
                }
            });
        }).on('error', reject);
    });
}

describe('GET /api/extensions/discover includeManifests', () => {
    /** @type {import('node:http').Server} */
    let server;
    let baseUrl;
    let userExtensionsDir;
    let globalExtensionsDir;
    let originalGlobalExtensionsDir;
    let warnSpy;

    beforeAll(async () => {
        process.chdir(REPO_ROOT);
        userExtensionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-ext-user-'));
        globalExtensionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-ext-global-'));

        fs.mkdirSync(path.join(userExtensionsDir, 'Valid-Local'));
        fs.writeFileSync(
            path.join(userExtensionsDir, 'Valid-Local', 'manifest.json'),
            JSON.stringify({ display_name: 'Valid Local', loading_order: 5, js: 'index.js' }),
        );

        fs.mkdirSync(path.join(userExtensionsDir, 'Broken-Json'));
        fs.writeFileSync(
            path.join(userExtensionsDir, 'Broken-Json', 'manifest.json'),
            '{ invalid json',
        );

        fs.mkdirSync(path.join(userExtensionsDir, 'Array-Manifest'));
        fs.writeFileSync(
            path.join(userExtensionsDir, 'Array-Manifest', 'manifest.json'),
            '[]',
        );

        fs.mkdirSync(path.join(userExtensionsDir, 'Shared-Name'));
        fs.writeFileSync(
            path.join(userExtensionsDir, 'Shared-Name', 'manifest.json'),
            JSON.stringify({ display_name: 'From Local' }),
        );

        fs.mkdirSync(path.join(globalExtensionsDir, 'Shared-Name'));
        fs.writeFileSync(
            path.join(globalExtensionsDir, 'Shared-Name', 'manifest.json'),
            JSON.stringify({ display_name: 'From Global' }),
        );

        fs.mkdirSync(path.join(globalExtensionsDir, 'Valid-Global'));
        fs.writeFileSync(
            path.join(globalExtensionsDir, 'Valid-Global', 'manifest.json'),
            JSON.stringify({ display_name: 'Valid Global' }),
        );

        const constants = await import('../../src/constants.js');
        originalGlobalExtensionsDir = constants.PUBLIC_DIRECTORIES.globalExtensions;
        constants.setGlobalExtensionsDirectory(globalExtensionsDir);

        const { default: express } = await import('express');
        const { router } = await import('../../src/endpoints/extensions.js');
        const app = express();
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: 'test-user' },
                directories: { extensions: userExtensionsDir },
            };
            next();
        });
        app.use(router);
        server = app.listen(0, '127.0.0.1');
        await new Promise(resolve => server.once('listening', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    beforeEach(() => {
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        warnSpy.mockRestore();
    });

    afterAll(async () => {
        if (server) {
            server.closeAllConnections?.();
            await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
        }
        const constants = await import('../../src/constants.js');
        constants.setGlobalExtensionsDirectory(originalGlobalExtensionsDir);
        fs.rmSync(userExtensionsDir, { recursive: true, force: true });
        fs.rmSync(globalExtensionsDir, { recursive: true, force: true });
        process.chdir(originalCwd);
    });

    test('returns legacy [{ type, name }] without manifest key when query param is omitted', async () => {
        const response = await httpGetJson(`${baseUrl}/discover`);
        expect(response.status).toBe(200);
        const extensions = response.body;
        const local = extensions.find(x => x.name === 'third-party/Valid-Local');
        expect(local).toEqual({ type: 'local', name: 'third-party/Valid-Local' });
        for (const entry of extensions) {
            expect(Object.hasOwn(entry, 'manifest')).toBe(false);
        }
    });

    test('inlines parsed manifests, prioritizes local over global, and returns null with warning for malformed JSON or non-objects', async () => {
        const response = await httpGetJson(`${baseUrl}/discover?includeManifests=true`);
        expect(response.status).toBe(200);
        const extensions = response.body;

        const local = extensions.find(x => x.name === 'third-party/Valid-Local');
        expect(local).toEqual({
            type: 'local',
            name: 'third-party/Valid-Local',
            manifest: { display_name: 'Valid Local', loading_order: 5, js: 'index.js' },
        });

        const globalExt = extensions.find(x => x.name === 'third-party/Valid-Global');
        expect(globalExt).toEqual({
            type: 'global',
            name: 'third-party/Valid-Global',
            manifest: { display_name: 'Valid Global' },
        });

        const overridden = extensions.filter(x => x.name === 'third-party/Shared-Name');
        expect(overridden).toEqual([
            {
                type: 'local',
                name: 'third-party/Shared-Name',
                manifest: { display_name: 'From Local' },
            },
        ]);

        const broken = extensions.find(x => x.name === 'third-party/Broken-Json');
        expect(broken).toEqual({
            type: 'local',
            name: 'third-party/Broken-Json',
            manifest: null,
        });

        const arrayManifest = extensions.find(x => x.name === 'third-party/Array-Manifest');
        expect(arrayManifest).toEqual({
            type: 'local',
            name: 'third-party/Array-Manifest',
            manifest: null,
        });

        expect(warnSpy).toHaveBeenCalled();
    });
});
