import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import storage from 'node-persist';
import request from 'supertest';

import { router as usersAdminRouter } from '../src/endpoints/users-admin.js';
import { createSystemUpdateRouter, runStartupUpdateCheck } from '../src/endpoints/system-update.js';
import { DEFAULT_ONBOARDING_RING, getUpdateRing, saveUpdateRing } from '../src/update-settings.js';
import { parseUpdateCliArgs, resolveUpdateCliDataRoot, runUpdateCli } from '../scripts/update-cli.mjs';

const tempDirs = [];
const activeStubs = [];
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function startHttpStub(handler) {
    const requests = [];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        requests.push({ method: req.method, path: url.pathname, query: url.search });
        handler(req, res, url);
    });

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const stub = {
                baseUrl: `http://127.0.0.1:${server.address().port}`,
                requests,
                stop() {
                    return new Promise((stopResolve, stopReject) => {
                        if (!server.listening) {
                            stopResolve();
                            return;
                        }
                        server.close(error => (error ? stopReject(error) : stopResolve()));
                    });
                },
            };
            activeStubs.push(stub);
            resolve(stub);
        });
    });
}

function createTestApp({ admin = true } = {}) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { profile: { handle: admin ? 'admin' : 'guest', admin } };
        next();
    });
    app.use('/', createSystemUpdateRouter());
    app.use('/api/users', usersAdminRouter);
    return app;
}

function git(cwd, args) {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createGitUpdateFixture() {
    const root = makeTempDir('luker-update-cli-git-');
    const bareDir = path.join(root, 'remote.git');
    const seedDir = path.join(root, 'seed');
    const workDir = path.join(root, 'work');

    git(root, ['init', '--bare', bareDir]);
    git(root, ['clone', bareDir, seedDir]);
    git(seedDir, ['config', 'user.email', 'test@example.com']);
    git(seedDir, ['config', 'user.name', 'Test User']);
    git(seedDir, ['checkout', '-b', 'release']);

    fs.writeFileSync(path.join(seedDir, 'package.json'), JSON.stringify({
        name: '@funnycups/luker',
        version: '2.9.0',
        repository: { url: 'https://github.com/funnycups/Luker.git' },
    }, null, 2));
    git(seedDir, ['add', 'package.json']);
    git(seedDir, ['commit', '-m', 'chore: initial 2.9.0']);
    git(seedDir, ['tag', 'v2.9.0']);

    fs.writeFileSync(path.join(seedDir, 'README.md'), 'v2.10.0 release\n');
    git(seedDir, ['add', 'README.md']);
    git(seedDir, ['commit', '-m', 'feat: 2.10.0']);
    git(seedDir, ['tag', 'v2.10.0']);
    const tag2100Commit = git(seedDir, ['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(seedDir, 'DEV.txt'), 'unreleased dev commit\n');
    git(seedDir, ['add', 'DEV.txt']);
    git(seedDir, ['commit', '-m', 'feat: dev ahead']);
    const devHeadCommit = git(seedDir, ['rev-parse', 'HEAD']);

    git(seedDir, ['push', 'origin', 'release', '--tags']);
    git(root, ['clone', '-b', 'release', bareDir, workDir]);
    git(workDir, ['config', 'user.email', 'test@example.com']);
    git(workDir, ['config', 'user.name', 'Test User']);
    git(workDir, ['checkout', '--detach', 'v2.9.0']);

    return { bareDir, workDir, tag2100Commit, devHeadCommit };
}

beforeEach(async () => {
    const storageDir = makeTempDir('luker-update-endpoints-storage-');
    await storage.init({
        dir: storageDir,
        ttl: false,
        expiredInterval: 0,
    });
});

afterEach(async () => {
    jest.restoreAllMocks();
    delete process.env.LUKER_GITHUB_API_BASE;
    while (activeStubs.length > 0) {
        await activeStubs.pop().stop();
    }
    while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
});

describe('update ring and update center HTTP endpoints', () => {
    test('POST /api/users/update/ring saves valid ring for admin, rejects invalid ring with 400, and rejects non-admin with 403', async () => {
        const adminApp = createTestApp({ admin: true });
        const guestApp = createTestApp({ admin: false });

        const guestRes = await request(guestApp)
            .post('/api/users/update/ring')
            .send({ ring: 'release' });
        expect(guestRes.status).toBe(403);

        for (const invalidRing of ['beta', '', null, 123, undefined]) {
            const badRes = await request(adminApp)
                .post('/api/users/update/ring')
                .send({ ring: invalidRing });
            expect(badRes.status).toBe(400);
        }

        const okRes = await request(adminApp)
            .post('/api/users/update/ring')
            .send({ ring: 'PreRelease' });
        expect(okRes.status).toBe(200);
        expect(okRes.body.ring).toBe('prerelease');
        expect(typeof okRes.body.updatedAt).toBe('number');
        expect(await getUpdateRing()).toBe('prerelease');
    });

    test('POST /api/users/update/start rejects unset ring, invalid ring, invalid targetTag, and invalid targetVersion with 400', async () => {
        const adminApp = createTestApp({ admin: true });
        const guestApp = createTestApp({ admin: false });

        const guestRes = await request(guestApp)
            .post('/api/users/update/start')
            .send({ ring: 'release' });
        expect(guestRes.status).toBe(403);

        // Unset ring -> 400
        const unsetRes = await request(adminApp)
            .post('/api/users/update/start')
            .send({});
        expect(unsetRes.status).toBe(400);
        expect(unsetRes.body.error).toMatch(/Update ring is not configured/i);

        // Explicit null / empty ring falls back to getUpdateRing() cleanly
        for (const fallbackRing of [null, '']) {
            const nullRingRes = await request(adminApp)
                .post('/api/users/update/start')
                .send({ ring: fallbackRing });
            expect(nullRingRes.status).toBe(400);
            expect(nullRingRes.body.error).toMatch(/Update ring is not configured/i);
        }

        // Invalid ring -> 400
        const badRingRes = await request(adminApp)
            .post('/api/users/update/start')
            .send({ ring: 'nightly' });
        expect(badRingRes.status).toBe(400);

        // Invalid targetVersion before ring unsetness -> 400 Invalid target version
        const badVersionRes = await request(adminApp)
            .post('/api/users/update/start')
            .send({ targetVersion: '2.9.0; rm -rf /' });
        expect(badVersionRes.status).toBe(400);
        expect(badVersionRes.body.error).toMatch(/Invalid target version/i);

        // Invalid targetTag before ring unsetness -> 400 Invalid target tag
        const badTagRes = await request(adminApp)
            .post('/api/users/update/start')
            .send({ targetTag: 'refs/heads/release' });
        expect(badTagRes.status).toBe(400);
        expect(badTagRes.body.error).toMatch(/Invalid target tag/i);
    });

    test('POST /api/users/update/apk-latest and /desktop-latest honor ring: release vs prerelease', async () => {
        const adminApp = createTestApp({ admin: true });
        const stub = await startHttpStub((_req, res, url) => {
            if (url.pathname.endsWith('/releases/latest')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    tag_name: 'v2.9.0',
                    name: 'Luker v2.9.0',
                    html_url: 'https://example.invalid/releases/tag/v2.9.0',
                    published_at: '2026-11-28T00:00:00Z',
                    body: '',
                    assets: [
                        {
                            name: 'Luker-v2.9.0-arm64-v8a.apk',
                            browser_download_url: 'https://example.invalid/dl/Luker-v2.9.0-arm64-v8a.apk',
                            size: 1000,
                        },
                        {
                            name: 'Luker-v2.9.0-mac-arm64.dmg',
                            browser_download_url: 'https://example.invalid/dl/Luker-v2.9.0-mac-arm64.dmg',
                            size: 2000,
                        },
                    ],
                }));
                return;
            }
            if (url.pathname.endsWith('/releases')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify([
                    {
                        tag_name: 'v2.10.0-rc.1',
                        name: 'Luker v2.10.0-rc.1',
                        html_url: 'https://example.invalid/releases/tag/v2.10.0-rc.1',
                        published_at: '2026-11-29T00:00:00Z',
                        prerelease: true,
                        draft: false,
                        body: '',
                        assets: [
                            {
                                name: 'Luker-v2.10.0-rc.1-arm64-v8a.apk',
                                browser_download_url: 'https://example.invalid/dl/Luker-v2.10.0-rc.1-arm64-v8a.apk',
                                size: 1100,
                            },
                            {
                                name: 'Luker-v2.10.0-rc.1-mac-arm64.dmg',
                                browser_download_url: 'https://example.invalid/dl/Luker-v2.10.0-rc.1-mac-arm64.dmg',
                                size: 2100,
                            },
                        ],
                    },
                ]));
                return;
            }
            res.writeHead(404);
            res.end();
        });
        process.env.LUKER_GITHUB_API_BASE = stub.baseUrl;

        const apkRelease = await request(adminApp)
            .post('/api/users/update/apk-latest')
            .send({ ring: 'release', abis: ['arm64-v8a'] });
        expect(apkRelease.status).toBe(200);
        expect(apkRelease.body.tagName).toBe('v2.9.0');
        expect(apkRelease.body.apk.name).toBe('Luker-v2.9.0-arm64-v8a.apk');

        const apkPre = await request(adminApp)
            .post('/api/users/update/apk-latest')
            .send({ ring: 'prerelease', abis: ['arm64-v8a'] });
        expect(apkPre.status).toBe(200);
        expect(apkPre.body.tagName).toBe('v2.10.0-rc.1');
        expect(apkPre.body.apk.name).toBe('Luker-v2.10.0-rc.1-arm64-v8a.apk');

        const desktopRelease = await request(adminApp)
            .post('/api/users/update/desktop-latest')
            .send({ ring: 'release', platform: 'darwin', arch: 'arm64' });
        expect(desktopRelease.status).toBe(200);
        expect(desktopRelease.body.tagName).toBe('v2.9.0');
        expect(desktopRelease.body.asset.name).toBe('Luker-v2.9.0-mac-arm64.dmg');

        const desktopPre = await request(adminApp)
            .post('/api/users/update/desktop-latest')
            .send({ ring: 'prerelease', platform: 'darwin', arch: 'arm64' });
        expect(desktopPre.status).toBe(200);
        expect(desktopPre.body.tagName).toBe('v2.10.0-rc.1');
        expect(desktopPre.body.asset.name).toBe('Luker-v2.10.0-rc.1-mac-arm64.dmg');

        const badApk = await request(adminApp)
            .post('/api/users/update/apk-latest')
            .send({ ring: 'invalid' });
        expect(badApk.status).toBe(400);
    });

    test('GET /version exposes updateRing and POST /api/system/update-check resolves saved or explicit ring', async () => {
        const app = createTestApp();

        const versionUnset = await request(app).get('/version');
        expect(versionUnset.status).toBe(200);
        expect(versionUnset.body.updateRing).toBeNull();
        expect(typeof versionUnset.body.updateCheckDisabled).toBe('boolean');

        const unconfiguredCheck = await request(app)
            .post('/api/system/update-check')
            .send({ manual: false });
        expect(unconfiguredCheck.status).toBe(200);
        expect(unconfiguredCheck.body.ringConfigured).toBe(false);
        expect(unconfiguredCheck.body.ring).toBeNull();
        expect(unconfiguredCheck.body.status).toBe('up_to_date');

        const badRingCheck = await request(app)
            .post('/api/system/update-check')
            .send({ ring: 'invalid-ring' });
        expect(badRingCheck.status).toBe(400);

        const stub = await startHttpStub((_req, res, url) => {
            if (url.pathname.endsWith('/releases/latest')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    tag_name: 'v99.0.0',
                    name: 'Luker v99.0.0',
                    html_url: 'https://example.invalid/releases/tag/v99.0.0',
                    published_at: '2026-11-30T00:00:00Z',
                    body: 'Notes',
                    assets: [],
                }));
                return;
            }
            res.writeHead(404);
            res.end();
        });
        process.env.LUKER_GITHUB_API_BASE = stub.baseUrl;

        await saveUpdateRing('release');
        const versionSaved = await request(app).get('/version');
        expect(versionSaved.status).toBe(200);
        expect(versionSaved.body.updateRing).toBe('release');

        const checkSaved = await request(app)
            .post('/api/system/update-check')
            .send({ manual: true });
        expect(checkSaved.status).toBe(200);
        expect(checkSaved.body.ringConfigured).toBe(true);
        expect(checkSaved.body.ring).toBe('release');
        expect(checkSaved.body.status).toBe('update_available');
        expect(checkSaved.body.target.tagName).toBe('v99.0.0');
    });

    test('runStartupUpdateCheck skips non-git deployments and runs on custom git branches using savedRing or DEFAULT_ONBOARDING_RING', async () => {
        const stub = await startHttpStub((_req, res, url) => {
            if (url.pathname.endsWith('/releases')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify([
                    {
                        tag_name: 'v99.1.0-rc.1',
                        name: 'Luker v99.1.0-rc.1',
                        html_url: 'https://example.invalid/releases/tag/v99.1.0-rc.1',
                        published_at: '2026-11-30T00:00:00Z',
                        prerelease: true,
                        draft: false,
                        body: '',
                        assets: [],
                    },
                ]));
                return;
            }
            res.writeHead(404);
            res.end();
        });
        process.env.LUKER_GITHUB_API_BASE = stub.baseUrl;

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

        const skipped = await runStartupUpdateCheck({
            lukerVersion: '2.9.0',
            gitRevision: null,
            gitBranch: null,
            gitTag: null,
            defaultBranch: null,
            gitManageable: false,
            deploymentKind: 'packaged',
            isDocker: false,
            isNpmPackage: false,
            isGitRepo: false,
        });
        expect(skipped).toBeNull();
        expect(stub.requests).toHaveLength(0);

        const result = await runStartupUpdateCheck({
            lukerVersion: '2.9.0',
            gitRevision: 'abc123456',
            gitBranch: 'luker',
            gitTag: null,
            defaultBranch: 'release',
            gitManageable: true,
            deploymentKind: 'git',
            isDocker: false,
            isNpmPackage: false,
            isGitRepo: true,
        });
        expect(result.ring).toBe(DEFAULT_ONBOARDING_RING);
        expect(result.status).toBe('update_available');
        expect(await getUpdateRing()).toBeNull();
        expect(logSpy.mock.calls.some(args => String(args[0]).includes('INFO:'))).toBe(true);
    });
});

describe('scripts/update-cli.mjs and Windows .bat scripts', () => {
    test('parseUpdateCliArgs parses valid --ring overrides and rejects invalid arguments', () => {
        expect(parseUpdateCliArgs([])).toEqual({ ring: null, help: false, configPath: null, dataRoot: null });
        expect(parseUpdateCliArgs(['--ring', 'release'])).toEqual({ ring: 'release', help: false, configPath: null, dataRoot: null });
        expect(parseUpdateCliArgs(['--ring=PreRelease'])).toEqual({ ring: 'prerelease', help: false, configPath: null, dataRoot: null });
        expect(parseUpdateCliArgs(['--ring', 'dev'])).toEqual({ ring: 'dev', help: false, configPath: null, dataRoot: null });
        expect(parseUpdateCliArgs(['--ignore-unknown-args', '--port', '8080', '--listen', '--dataRoot', './my-data', '--configPath=./my-config.yaml'])).toEqual({
            ring: null,
            help: false,
            configPath: './my-config.yaml',
            dataRoot: './my-data',
        });
        expect(parseUpdateCliArgs(['--ignore-unknown-args', '--ring', 'dev', '--unknown-flag'])).toEqual({
            ring: 'dev',
            help: false,
            configPath: null,
            dataRoot: null,
        });

        expect(() => parseUpdateCliArgs(['--ring'])).toThrow(/ring/i);
        expect(() => parseUpdateCliArgs(['--ring', 'beta'])).toThrow(/Invalid/i);
        expect(() => parseUpdateCliArgs(['--unknown-flag'])).toThrow(/Unknown/i);
        expect(() => parseUpdateCliArgs(['--ignore-unknown-args', '--ring', 'beta'])).toThrow(/Invalid/i);
        expect(() => parseUpdateCliArgs(['--ignore-unknown-args', '--dataRoot'])).toThrow(/Missing value/i);
    });

    test('resolveUpdateCliDataRoot reads config.yaml or falls back to default/config.yaml', () => {
        const dir = makeTempDir('luker-cli-config-');
        fs.mkdirSync(path.join(dir, 'default'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'default', 'config.yaml'), 'dataRoot: ./default-data\n');

        expect(resolveUpdateCliDataRoot({ repoDir: dir, env: {} })).toBe(path.join(dir, 'default-data'));

        fs.writeFileSync(path.join(dir, 'config.yaml'), 'dataRoot: ./custom-data\n');
        expect(resolveUpdateCliDataRoot({ repoDir: dir, env: {} })).toBe(path.join(dir, 'custom-data'));
    });

    test('runUpdateCli uses persisted ring when present, defaults to prerelease without creating stray dirs, and honors --ring override', async () => {
        const { workDir, tag2100Commit, devHeadCommit } = createGitUpdateFixture();
        const dataRoot = makeTempDir('luker-cli-data-');
        const stub = await startHttpStub((_req, res, url) => {
            if (url.pathname.endsWith('/releases/latest')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    tag_name: 'v2.10.0',
                    name: 'Luker v2.10.0',
                    html_url: 'https://example.invalid/releases/tag/v2.10.0',
                    published_at: '2026-11-30T00:00:00Z',
                    body: '',
                    assets: [],
                }));
                return;
            }
            if (url.pathname.endsWith('/releases')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify([
                    {
                        tag_name: 'v2.10.0',
                        name: 'Luker v2.10.0',
                        html_url: 'https://example.invalid/releases/tag/v2.10.0',
                        published_at: '2026-11-30T00:00:00Z',
                        prerelease: false,
                        draft: false,
                        body: '',
                        assets: [],
                    },
                ]));
                return;
            }
            res.writeHead(404);
            res.end();
        });

        // 1. No _storage dir -> defaults to 'prerelease' and does NOT create _storage
        const noStorageRes = await runUpdateCli({
            argv: [],
            repoDir: workDir,
            dataRoot,
            apiBase: stub.baseUrl,
            skipDependencyInstall: true,
            onLog: () => {},
        });
        expect(noStorageRes.ring).toBe(DEFAULT_ONBOARDING_RING);
        expect(noStorageRes.result.updated).toBe(true);
        expect(git(workDir, ['rev-parse', 'HEAD'])).toBe(tag2100Commit);
        expect(fs.existsSync(path.join(dataRoot, '_storage'))).toBe(false);

        // 2. Persisted 'dev' in <dataRoot>/_storage -> checks out release branch at devHeadCommit
        const storageDir = path.join(dataRoot, '_storage');
        fs.mkdirSync(storageDir, { recursive: true });
        await storage.init({ dir: storageDir, ttl: false, expiredInterval: 0 });
        await saveUpdateRing('dev');

        const persistedRes = await runUpdateCli({
            argv: [],
            repoDir: workDir,
            dataRoot,
            apiBase: stub.baseUrl,
            skipDependencyInstall: true,
            onLog: () => {},
        });
        expect(persistedRes.ring).toBe('dev');
        expect(git(workDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('release');
        expect(git(workDir, ['rev-parse', 'HEAD'])).toBe(devHeadCommit);

        // 3. Explicit --ring release overrides persisted 'dev'
        const overrideRes = await runUpdateCli({
            argv: ['--ring', 'release'],
            repoDir: workDir,
            dataRoot,
            apiBase: stub.baseUrl,
            skipDependencyInstall: true,
            onLog: () => {},
        });
        expect(overrideRes.ring).toBe('release');
        expect(git(workDir, ['rev-parse', 'HEAD'])).toBe(tag2100Commit);
    });

    test('scripts/update-cli.mjs CLI exits non-zero on invalid --ring', () => {
        const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/update-cli.mjs'), '--ring', 'invalid'], {
            encoding: 'utf8',
        });
        expect(res.status).not.toBe(0);
        expect(res.stderr).toMatch(/Invalid/i);
    });

    test('UpdateAndStart.bat and UpdateForkAndStart.bat use CRLF, reference luker.cups.moe, and drop legacy SillyTavern/staging behavior', () => {
        const updateAndStart = fs.readFileSync(path.join(REPO_ROOT, 'UpdateAndStart.bat'), 'utf8');
        const updateFork = fs.readFileSync(path.join(REPO_ROOT, 'UpdateForkAndStart.bat'), 'utf8');

        expect(updateAndStart).toContain('\r\n');
        expect(updateAndStart).not.toMatch(/[^\r]\n/);
        expect(updateAndStart).toContain('\x1b[91m');
        expect(updateAndStart).toContain('if not exist node_modules call npm install --no-save --no-audit --no-fund --loglevel=error --no-progress --omit=dev --ignore-scripts');
        expect(updateAndStart).toContain('node scripts/update-cli.mjs --ignore-unknown-args %*');
        const preInstallIdx = updateAndStart.indexOf('if not exist node_modules call npm install');
        const cliIdx = updateAndStart.indexOf('node scripts/update-cli.mjs --ignore-unknown-args %*');
        const postInstallIdx = updateAndStart.indexOf('call npm install --no-save', cliIdx);
        expect(preInstallIdx).toBeGreaterThan(-1);
        expect(cliIdx).toBeGreaterThan(preInstallIdx);
        expect(postInstallIdx).toBeGreaterThan(cliIdx);
        expect(updateAndStart).not.toMatch(/else\s*\(/i);
        expect(updateAndStart).toContain('https://luker.cups.moe');
        expect(updateAndStart).not.toContain('docs.sillytavern.app');

        expect(updateFork).toContain('\r\n');
        expect(updateFork).not.toMatch(/[^\r]\n/);
        expect(updateFork).toContain('\x1b[91m');
        expect(updateFork).toContain('https://luker.cups.moe');
        expect(updateFork).not.toContain('docs.sillytavern.app');
        expect(updateFork).not.toMatch(/staging/i);
        expect(updateFork).toMatch(/detached/i);
        expect(updateFork).not.toMatch(/set \/p[^\r\n]*\^/i);
        expect(updateFork).toContain('Do you want to switch to \'release\' (r), or stay on the current detached HEAD (any other key)?');
        expect(updateFork).toContain('Do you want to switch to \'release\' (r), or stay on \'!CURRENT_BRANCH!\' (any other key)?');
        expect(updateFork).toContain('git show-ref --verify --quiet refs/heads/release');
        expect(updateFork).toContain('git fetch origin release && git checkout -B release origin/release');
        expect(updateFork).toMatch(/git fetch upstream\r\n\s+if !errorlevel! neq 0 goto update-error/);
        expect(updateFork).toMatch(/git rebase upstream\/%TARGET_BRANCH% --autostash\r\n\s+if !errorlevel! neq 0 goto update-error/);
    });
});
