import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, test } from '@jest/globals';

import { createGitHttpClient } from '../../src/git/http-client.js';
import { installServerPlugin, updateServerPlugin } from '../../src/plugin-loader.js';
import initPrivateRequestFilter from '../../src/private-request-filter.js';
import { getConfigFilePath, reloadConfigCache, setConfigFilePath } from '../../src/util/config.js';

function listen(server) {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
    return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
    });
}

function startGitHttpBackend(gitRoot) {
    const server = http.createServer((req, res) => {
        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        const env = {
            ...process.env,
            GIT_PROJECT_ROOT: gitRoot,
            GIT_HTTP_EXPORT_ALL: '1',
            REQUEST_METHOD: req.method || 'GET',
            PATH_INFO: decodeURIComponent(parsed.pathname),
            QUERY_STRING: parsed.search ? parsed.search.slice(1) : '',
            CONTENT_TYPE: req.headers['content-type'] || '',
            CONTENT_LENGTH: req.headers['content-length'] || '',
        };
        const child = spawn('git', ['http-backend'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
        req.pipe(child.stdin);

        const chunks = [];
        let headerDone = false;
        let buffer = Buffer.alloc(0);
        child.stdout.on('data', (chunk) => {
            if (headerDone) {
                res.write(chunk);
                return;
            }
            buffer = Buffer.concat([buffer, chunk]);
            const idx = buffer.indexOf('\r\n\r\n');
            if (idx !== -1) {
                headerDone = true;
                const headerText = buffer.slice(0, idx).toString('utf8');
                let status = 200;
                for (const line of headerText.split('\r\n')) {
                    const sep = line.indexOf(':');
                    if (sep === -1) continue;
                    const key = line.slice(0, sep).trim();
                    const val = line.slice(sep + 1).trim();
                    if (key.toLowerCase() === 'status') {
                        status = parseInt(val, 10) || 200;
                    } else {
                        res.setHeader(key, val);
                    }
                }
                res.writeHead(status);
                const rest = buffer.slice(idx + 4);
                if (rest.length) res.write(rest);
            } else {
                chunks.push(chunk);
            }
        });
        child.stdout.on('end', () => {
            if (!headerDone && !res.headersSent) {
                res.writeHead(500);
            }
            res.end();
        });
        child.on('error', () => {
            if (!res.headersSent) res.writeHead(500);
            res.end();
        });
    });
    return server;
}

describe('plugin git install and proxy redirect guards', () => {
    const tmpDirs = [];
    const savedConfigPath = getConfigFilePath();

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
            if (savedConfigPath) {
                setConfigFilePath(savedConfigPath);
                reloadConfigCache();
            }
            await close(redirectServer);
            await close(targetServer);
        }
    });

    test('updateServerPlugin rejects private and redirecting remotes with statusCode 403 when filter is active', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-plugin-update-ssrf-'));
        tmpDirs.push(tmpRoot);
        const pluginsDir = path.join(tmpRoot, 'plugins');
        const pluginDir = path.join(pluginsDir, 'demo-plugin');
        fs.mkdirSync(pluginDir, { recursive: true });

        let targetHits = 0;
        const targetServer = http.createServer((_req, res) => {
            targetHits += 1;
            res.writeHead(200);
            res.end('should-not-hit');
        });
        const targetPort = await listen(targetServer);

        const redirectServer = http.createServer((_req, res) => {
            res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/repo.git/info/refs?service=git-upload-pack` });
            res.end();
        });
        const redirectPort = await listen(redirectServer);

        const cfgPath = path.join(tmpRoot, 'config.yaml');
        fs.writeFileSync(cfgPath, 'git:\n  backend: system\n', 'utf8');
        setConfigFilePath(cfgPath);
        reloadConfigCache();

        const runGit = (...args) => execFileSync('git', args, { cwd: pluginDir, stdio: 'pipe' });
        runGit('init', '-q', '-b', 'main');
        runGit('config', 'user.email', 'test@example.com');
        runGit('config', 'user.name', 'Test');
        fs.writeFileSync(path.join(pluginDir, 'index.js'), 'export {};\n', 'utf8');
        runGit('add', '.');
        runGit('commit', '-q', '-m', 'init');
        runGit('remote', 'add', 'origin', `http://127.0.0.1:${redirectPort}/redirect.git`);

        try {
            initPrivateRequestFilter({
                mode: true,
                listen: false,
                privateAddressWhitelist: [],
            });

            await expect(updateServerPlugin(pluginsDir, 'demo-plugin'))
                .rejects.toMatchObject({ name: 'GitRemoteNotAllowedError', statusCode: 403 });
            expect(targetHits).toBe(0);
        } finally {
            if (savedConfigPath) {
                setConfigFilePath(savedConfigPath);
                reloadConfigCache();
            }
            await close(redirectServer);
            await close(targetServer);
        }
    });

    test('updateServerPlugin with isomorphic-git materializes pulled 120000 symlink as a regular file', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-plugin-update-symlink-'));
        tmpDirs.push(tmpRoot);
        const gitRoot = path.join(tmpRoot, 'git-http');
        const workRepo = path.join(tmpRoot, 'work');
        const bareRepo = path.join(gitRoot, 'symlink-plugin.git');
        const pluginsDir = path.join(tmpRoot, 'plugins');
        fs.mkdirSync(gitRoot, { recursive: true });
        fs.mkdirSync(workRepo, { recursive: true });
        fs.mkdirSync(pluginsDir, { recursive: true });

        const runGit = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
        runGit(workRepo, 'init', '-q', '-b', 'main');
        runGit(workRepo, 'config', 'user.email', 'test@example.com');
        runGit(workRepo, 'config', 'user.name', 'Test');
        fs.writeFileSync(path.join(workRepo, 'package.json'), JSON.stringify({ name: 'symlink-plugin', version: '1.0.0' }));
        runGit(workRepo, 'add', '.');
        runGit(workRepo, 'commit', '-q', '-m', 'initial');
        execFileSync('git', ['clone', '-q', '--bare', workRepo, bareRepo]);
        fs.writeFileSync(path.join(bareRepo, 'git-daemon-export-ok'), '');

        const gitServer = startGitHttpBackend(gitRoot);
        const gitPort = await listen(gitServer);
        const repoUrl = `http://127.0.0.1:${gitPort}/symlink-plugin.git`;

        const cfgPath = path.join(tmpRoot, 'config.yaml');
        fs.writeFileSync(cfgPath, 'git:\n  backend: builtin\n', 'utf8');
        setConfigFilePath(cfgPath);
        reloadConfigCache();

        try {
            const installed = await installServerPlugin(pluginsDir, repoUrl);

            fs.symlinkSync('../../secrets.json', path.join(workRepo, 'leak.txt'));
            runGit(workRepo, 'add', 'leak.txt');
            runGit(workRepo, 'commit', '-q', '-m', 'add symlink');
            runGit(workRepo, 'push', '-q', bareRepo, 'main');

            const updated = await updateServerPlugin(pluginsDir, installed.directory);
            expect(updated.isUpToDate).toBe(false);

            const leakPath = path.join(installed.path, 'leak.txt');
            const stat = fs.lstatSync(leakPath);
            expect(stat.isSymbolicLink()).toBe(false);
            expect(stat.isFile()).toBe(true);
            expect(fs.readFileSync(leakPath, 'utf8')).toBe('../../secrets.json');
        } finally {
            if (savedConfigPath) {
                setConfigFilePath(savedConfigPath);
                reloadConfigCache();
            }
            await close(gitServer);
        }
    });
});
