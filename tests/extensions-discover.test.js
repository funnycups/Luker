import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';

// extensions.js reads these config values at module load or per request; the env var
// overrides avoid needing a config.yaml in the test environment
process.env.SILLYTAVERN_GIT_BACKEND = 'auto';
process.env.SILLYTAVERN_EXTENSIONS_ENABLED = 'true';

// The extensions endpoint resolves the built-in extensions folder relative to the repo root
const repoRoot = path.resolve(fileURLToPath(import.meta.url), '..', '..');
const originalCwd = process.cwd();
beforeAll(() => process.chdir(repoRoot));
afterAll(() => process.chdir(originalCwd));

describe('extensions discover', () => {
    /** @type {import('node:http').Server} */
    let server;
    let baseUrl;
    let userExtensionsDir;
    let globalExtensionsDir;
    let originalGlobalExtensionsDir;

    beforeAll(async () => {
        userExtensionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-extensions-'));

        // A valid extension with a manifest
        fs.mkdirSync(path.join(userExtensionsDir, 'Valid-Extension'));
        fs.writeFileSync(path.join(userExtensionsDir, 'Valid-Extension', 'manifest.json'), JSON.stringify({ display_name: 'Valid' }));

        // A leftover folder without a manifest (e.g. locked .git remnant after manual deletion)
        fs.mkdirSync(path.join(userExtensionsDir, 'Deleted-Husk'));
        fs.mkdirSync(path.join(userExtensionsDir, 'Deleted-Husk', '.git'));

        // A half-finished install or update staged next to its target
        fs.mkdirSync(path.join(userExtensionsDir, '.luker-staging-extension-0123'));
        fs.writeFileSync(path.join(userExtensionsDir, '.luker-staging-extension-0123', 'manifest.json'), JSON.stringify({ display_name: 'Staged' }));

        globalExtensionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-global-extensions-'));
        fs.mkdirSync(path.join(globalExtensionsDir, 'Global-Extension'));
        fs.writeFileSync(path.join(globalExtensionsDir, 'Global-Extension', 'manifest.json'), JSON.stringify({ display_name: 'Global' }));
        fs.mkdirSync(path.join(globalExtensionsDir, '.luker-staging-extension-4567'));
        fs.writeFileSync(path.join(globalExtensionsDir, '.luker-staging-extension-4567', 'manifest.json'), JSON.stringify({ display_name: 'Staged' }));
        const constants = await import('../src/constants.js');
        originalGlobalExtensionsDir = constants.PUBLIC_DIRECTORIES.globalExtensions;
        constants.setGlobalExtensionsDirectory(globalExtensionsDir);

        const { default: express } = await import('express');
        const { router } = await import('../src/endpoints/extensions.js');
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

    afterAll(async () => {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        fs.rmSync(userExtensionsDir, { recursive: true, force: true });
        const constants = await import('../src/constants.js');
        constants.setGlobalExtensionsDirectory(originalGlobalExtensionsDir);
        fs.rmSync(globalExtensionsDir, { recursive: true, force: true });
    });

    test('lists folders with a manifest and skips folders without one', async () => {
        const response = await fetch(`${baseUrl}/discover`);
        expect(response.status).toBe(200);
        const extensions = await response.json();
        const names = extensions.map(x => x.name);
        expect(names).toContain('third-party/Valid-Extension');
        expect(names).not.toContain('third-party/Deleted-Husk');
    });

    test('skips staging directories of installs and updates in progress', async () => {
        const response = await fetch(`${baseUrl}/discover`);
        const names = (await response.json()).map(x => x.name);
        expect(names).toContain('third-party/Global-Extension');
        expect(names.filter(name => name.includes('.luker-staging-'))).toEqual([]);
    });
});
