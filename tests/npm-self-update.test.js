import { afterEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import {
    buildNpmGlobalUpdateArgs,
    detectNpmGlobalPrefix,
    executeServerUpdate,
    normalizeGitTagTarget,
    normalizeNpmUpdateTarget,
} from '../src/updater.js';
import { router as usersAdminRouter } from '../src/endpoints/users-admin.js';

const tempDirs = [];
const activeStubs = [];
const originalPath = process.env.PATH;

function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function startHttpStub(handler) {
    const requests = [];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        requests.push({ method: req.method, path: url.pathname });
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

afterEach(async () => {
    process.env.PATH = originalPath;
    while (activeStubs.length > 0) {
        await activeStubs.pop().stop();
    }
    while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
});

describe('npm self-update helpers', () => {
    test('detectNpmGlobalPrefix resolves POSIX and Windows global prefixes and ignores non-global paths', () => {
        expect(detectNpmGlobalPrefix(
            '/usr/local/lib/node_modules/@funnycups/luker',
            '@funnycups/luker',
            { platform: 'darwin' },
        )).toBe('/usr/local');

        expect(detectNpmGlobalPrefix(
            '/tmp/custom-prefix/lib/node_modules/@funnycups/luker',
            '@funnycups/luker',
            { platform: 'linux' },
        )).toBe('/tmp/custom-prefix');

        expect(detectNpmGlobalPrefix(
            'C:\\Users\\demo\\AppData\\Roaming\\npm\\node_modules\\@funnycups\\luker',
            '@funnycups/luker',
            { platform: 'win32' },
        )).toBe('C:\\Users\\demo\\AppData\\Roaming\\npm');

        expect(detectNpmGlobalPrefix(
            '/Users/demo/projects/Luker',
            '@funnycups/luker',
            { platform: 'darwin' },
        )).toBeNull();

        expect(detectNpmGlobalPrefix(
            '/home/node/app',
            '@funnycups/luker',
            { platform: 'linux' },
        )).toBeNull();

        expect(detectNpmGlobalPrefix(
            '/Users/demo/.npm/_npx/abcdef/node_modules/@funnycups/luker',
            '@funnycups/luker',
            { platform: 'darwin' },
        )).toBeNull();
    });

    test('normalizeNpmUpdateTarget validates strict SemVer strings and rejects unsafe inputs', () => {
        expect(normalizeNpmUpdateTarget('v2.9.0')).toBe('2.9.0');
        expect(normalizeNpmUpdateTarget('2.9.0-rc.7')).toBe('2.9.0-rc.7');
        expect(normalizeNpmUpdateTarget('v2.9.0-rc.6.dev.20261128.12.g8d9ac4c')).toBe('2.9.0-rc.6.dev.20261128.12.g8d9ac4c');

        expect(normalizeNpmUpdateTarget('2.9.0 && echo pwned')).toBeNull();
        expect(normalizeNpmUpdateTarget('https://evil.invalid/pkg.tgz')).toBeNull();
        expect(normalizeNpmUpdateTarget('latest')).toBeNull();
        expect(normalizeNpmUpdateTarget('')).toBeNull();
        expect(normalizeNpmUpdateTarget(123)).toBeNull();
    });

    test('buildNpmGlobalUpdateArgs builds safe npm install -g arguments with optional prefix', () => {
        expect(buildNpmGlobalUpdateArgs({
            packageName: '@funnycups/luker',
            targetVersion: 'v2.9.0',
            prefix: '/opt/homebrew',
        })).toEqual([
            'install',
            '-g',
            '--no-audit',
            '--no-fund',
            '--prefix',
            '/opt/homebrew',
            '@funnycups/luker@2.9.0',
        ]);

        expect(buildNpmGlobalUpdateArgs({
            packageName: '@funnycups/luker',
            targetVersion: '2.9.0-rc.7',
        })).toEqual([
            'install',
            '-g',
            '--no-audit',
            '--no-fund',
            '@funnycups/luker@2.9.0-rc.7',
        ]);
    });

    test('POST /api/users/update/start rejects invalid targetVersion with 400', async () => {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = { profile: { handle: 'admin', admin: true } };
            next();
        });
        app.use('/api/users', usersAdminRouter);

        const res = await request(app)
            .post('/api/users/update/start')
            .send({ targetVersion: '2.9.0; rm -rf /' });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/Invalid target version/i);
    });

    test('normalizeGitTagTarget validates strict SemVer tags, normalizes leading v, and rejects unsafe inputs', () => {
        expect(normalizeGitTagTarget('v2.9.0')).toBe('v2.9.0');
        expect(normalizeGitTagTarget('2.9.0')).toBe('v2.9.0');
        expect(normalizeGitTagTarget('V2.9.1-rc.1')).toBe('v2.9.1-rc.1');
        expect(normalizeGitTagTarget('  2.9.1-rc.1  ')).toBe('v2.9.1-rc.1');

        expect(normalizeGitTagTarget('v2.9.0 && echo pwned')).toBeNull();
        expect(normalizeGitTagTarget('v2.9.0; rm -rf /')).toBeNull();
        expect(normalizeGitTagTarget('v2.9.0..v2.9.1')).toBeNull();
        expect(normalizeGitTagTarget('--upload-pack=evil')).toBeNull();
        expect(normalizeGitTagTarget('refs/heads/release')).toBeNull();
        expect(normalizeGitTagTarget('latest')).toBeNull();
        expect(normalizeGitTagTarget('')).toBeNull();
        expect(normalizeGitTagTarget(null)).toBeNull();
        expect(normalizeGitTagTarget(123)).toBeNull();
    });

    test('executeServerUpdate on npm deployment resolves dist-tags.dev for dev ring', async () => {
        const prefixDir = makeTempDir('luker-npm-prefix-');
        const pkgDir = process.platform === 'win32'
            ? path.join(prefixDir, 'node_modules', '@funnycups', 'luker')
            : path.join(prefixDir, 'lib', 'node_modules', '@funnycups', 'luker');
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: '@funnycups/luker',
            version: '2.9.0-rc.6.dev.20261128.1.g1111111',
        }));

        const binDir = makeTempDir('luker-npm-bin-');
        const argsCaptureFile = path.join(binDir, 'captured-args.json');
        const npmBinPath = path.join(binDir, 'npm');
        fs.writeFileSync(
            npmBinPath,
            `#!${process.execPath}\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(argsCaptureFile)}, JSON.stringify(process.argv.slice(2)));\nconsole.log('installed ok');\n`,
            { mode: 0o755 },
        );
        process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;

        let devTag = '2.9.0-rc.6.dev.20261128.1.g1111111';
        const stub = await startHttpStub((_req, res, url) => {
            if (url.pathname === '/@funnycups%2Fluker') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    name: '@funnycups/luker',
                    'dist-tags': { dev: devTag },
                }));
                return;
            }
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Not found' }));
        });

        // 1. Already at dist-tags.dev -> no npm install invocation
        const sameResult = await executeServerUpdate({
            ring: 'dev',
            repoDir: pkgDir,
            npmRegistryBase: stub.baseUrl,
        });
        expect(sameResult).toEqual({
            updated: false,
            restartRecommended: false,
            targetVersion: '2.9.0-rc.6.dev.20261128.1.g1111111',
        });
        expect(fs.existsSync(argsCaptureFile)).toBe(false);

        // 2. Newer dist-tags.dev -> invokes npm install -g with --prefix and exact snapshot version
        devTag = '2.9.1-0.dev.20261129.5.gabcdef1';
        const logs = [];
        const upgradeResult = await executeServerUpdate({
            ring: 'dev',
            repoDir: pkgDir,
            npmRegistryBase: stub.baseUrl,
            onLog: entry => logs.push(entry),
        });
        expect(upgradeResult).toEqual({
            updated: true,
            restartRecommended: true,
            targetVersion: '2.9.1-0.dev.20261129.5.gabcdef1',
        });
        expect(JSON.parse(fs.readFileSync(argsCaptureFile, 'utf8'))).toEqual([
            'install',
            '-g',
            '--no-audit',
            '--no-fund',
            '--prefix',
            prefixDir,
            '@funnycups/luker@2.9.1-0.dev.20261129.5.gabcdef1',
        ]);
        expect(logs.some(entry => entry.message.includes('installed ok'))).toBe(true);
    });

    test('executeServerUpdate on npm deployment resolves release ring via GitHub API and rejects invalid ring', async () => {
        const prefixDir = makeTempDir('luker-npm-rel-prefix-');
        const pkgDir = process.platform === 'win32'
            ? path.join(prefixDir, 'node_modules', '@funnycups', 'luker')
            : path.join(prefixDir, 'lib', 'node_modules', '@funnycups', 'luker');
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: '@funnycups/luker',
            version: '2.9.0',
        }));

        const binDir = makeTempDir('luker-npm-rel-bin-');
        const argsCaptureFile = path.join(binDir, 'captured-release-args.json');
        fs.writeFileSync(
            path.join(binDir, 'npm'),
            `#!${process.execPath}\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(argsCaptureFile)}, JSON.stringify(process.argv.slice(2)));\n`,
            { mode: 0o755 },
        );
        process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;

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
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Not found' }));
        });

        await expect(executeServerUpdate({
            ring: 'invalid',
            repoDir: pkgDir,
        })).rejects.toThrow(/Invalid update ring/i);

        const result = await executeServerUpdate({
            ring: 'release',
            repoDir: pkgDir,
            apiBase: stub.baseUrl,
        });
        expect(result).toEqual({
            updated: true,
            restartRecommended: true,
            targetVersion: '2.10.0',
        });
        expect(JSON.parse(fs.readFileSync(argsCaptureFile, 'utf8'))).toEqual([
            'install',
            '-g',
            '--no-audit',
            '--no-fund',
            '--prefix',
            prefixDir,
            '@funnycups/luker@2.10.0',
        ]);
    });
});
