// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import initRequestProxy, {
    captureRequestProxyState,
    resolveProxyForUrl,
    restoreRequestProxyState,
    setSystemProxyResolver,
} from '../src/request-proxy.js';
import { executeServerUpdate, fetchLatestRelease } from '../src/updater.js';
import { createServerLifecycle } from '../src/server/lifecycle.js';
import { resolveUpdateCliProxySettings, runUpdateCli } from '../scripts/update-cli.mjs';

const tempDirs = [];
const activeServers = [];
const originalPath = process.env.PATH;

function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function git(cwd, args) {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
}

function startServer(handler) {
    const server = http.createServer(handler);
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const entry = {
                server,
                port: server.address().port,
                baseUrl: `http://127.0.0.1:${server.address().port}`,
                stop() {
                    return new Promise((stopResolve) => {
                        server.close(() => stopResolve());
                        server.closeAllConnections?.();
                    });
                },
            };
            activeServers.push(entry);
            resolve(entry);
        });
    });
}

/**
 * Starts a local HTTP forward proxy that records every proxied URL and either
 * serves a synthetic JSON response for `release-api.example` or forwards
 * `git-remote.example` requests to a static dumb-HTTP bare git repository.
 */
async function startForwardProxy({ bareRepoDir, releaseTag = 'v2.10.0' } = {}) {
    const seen = [];
    const entry = await startServer((req, res) => {
        seen.push({
            method: req.method,
            url: req.url,
            userAgent: String(req.headers['user-agent'] || ''),
        });

        let parsed;
        try {
            parsed = new URL(req.url);
        } catch {
            res.writeHead(400);
            res.end('Bad proxy request');
            return;
        }

        if (parsed.hostname === 'release-api.example') {
            const payload = parsed.pathname.endsWith('/releases/latest')
                ? {
                    tag_name: releaseTag,
                    name: `Luker ${releaseTag}`,
                    html_url: `https://example.invalid/releases/tag/${releaseTag}`,
                    published_at: '2026-12-01T00:00:00Z',
                    body: '',
                    assets: [],
                }
                : [
                    {
                        tag_name: releaseTag,
                        name: `Luker ${releaseTag}`,
                        html_url: `https://example.invalid/releases/tag/${releaseTag}`,
                        published_at: '2026-12-01T00:00:00Z',
                        prerelease: false,
                        draft: false,
                        body: '',
                        assets: [],
                    },
                ];
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(payload));
            return;
        }

        if (parsed.hostname === 'git-remote.example' && bareRepoDir) {
            const relPath = decodeURIComponent(parsed.pathname).replace(/^\/repo\.git\/?/, '');
            const fullPath = path.resolve(bareRepoDir, relPath);
            if (!fullPath.startsWith(path.resolve(bareRepoDir)) || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
                res.writeHead(404);
                res.end('Not found');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            fs.createReadStream(fullPath).pipe(res);
            return;
        }

        res.writeHead(404);
        res.end('Unhandled proxy target');
    });

    return { ...entry, seen };
}

function createDumbHttpGitFixture() {
    const rootDir = makeTempDir('luker-proxy-git-');
    const bareDir = path.join(rootDir, 'remote.git');
    const seedDir = path.join(rootDir, 'seed');
    const workDir = path.join(rootDir, 'work');

    fs.mkdirSync(bareDir, { recursive: true });
    git(bareDir, ['init', '--bare', '-q', '-b', 'release']);

    git(rootDir, ['clone', '-q', bareDir, seedDir]);
    git(seedDir, ['config', 'user.email', 'test@example.com']);
    git(seedDir, ['config', 'user.name', 'Test User']);
    git(seedDir, ['checkout', '-q', '-B', 'release']);

    fs.writeFileSync(path.join(seedDir, 'version.txt'), '2.9.0\n');
    git(seedDir, ['add', 'version.txt']);
    git(seedDir, ['commit', '-q', '-m', 'chore: release 2.9.0']);
    git(seedDir, ['tag', '-a', 'v2.9.0', '-m', 'Release v2.9.0']);
    git(seedDir, ['push', '-q', '-u', 'origin', 'release']);
    git(seedDir, ['push', '-q', 'origin', 'v2.9.0']);

    git(rootDir, ['clone', '-q', bareDir, workDir]);
    git(workDir, ['config', 'user.email', 'test@example.com']);
    git(workDir, ['config', 'user.name', 'Test User']);
    // Isolate test checkouts from host credential helpers (e.g. osxkeychain / GCM)
    // so synthetic proxy credentials never trigger OS keychain prompts.
    git(workDir, ['config', 'credential.helper', '']);

    // Add a newer release tag on the remote and publish dumb-HTTP metadata.
    fs.writeFileSync(path.join(seedDir, 'version.txt'), '2.10.0\n');
    git(seedDir, ['add', 'version.txt']);
    git(seedDir, ['commit', '-q', '-m', 'chore: release 2.10.0']);
    const tag2100Commit = git(seedDir, ['rev-parse', 'HEAD']);
    git(seedDir, ['tag', '-a', 'v2.10.0', '-m', 'Release v2.10.0']);
    git(seedDir, ['push', '-q', 'origin', 'release']);
    git(seedDir, ['push', '-q', 'origin', 'v2.10.0']);
    git(bareDir, ['update-server-info']);

    // Point workDir's origin at an unresolvable remote hostname that only works
    // when git routes through the forward proxy.
    git(workDir, ['remote', 'set-url', 'origin', 'http://git-remote.example/repo.git']);

    return { rootDir, bareDir, workDir, tag2100Commit };
}

let proxySnapshot = null;

afterEach(async () => {
    process.env.PATH = originalPath;
    setSystemProxyResolver(null);
    if (proxySnapshot) {
        restoreRequestProxyState(proxySnapshot);
        proxySnapshot = null;
    }
    while (activeServers.length > 0) {
        await activeServers.pop().stop();
    }
    while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
});

describe('unified proxy integration across updater, CLI, and server lifecycle', () => {
    test('routes both updater GitHub API fetch and single-invocation git fetch through the active system proxy without modifying git config', async () => {
        const { bareDir, workDir, tag2100Commit } = createDumbHttpGitFixture();
        const proxy = await startForwardProxy({ bareRepoDir: bareDir, releaseTag: 'v2.10.0' });
        const logs = [];
        const beforeEnvHttpsProxy = process.env.HTTPS_PROXY;

        proxySnapshot = captureRequestProxyState();
        initRequestProxy({
            enabled: false,
            url: '',
            bypass: [],
            osSystemProxyResolver: async () => `http://user:secret-pass@127.0.0.1:${proxy.port}`,
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
            quiet: true,
        });

        // 1. Default updater HTTP fetch uses Luker outbound fetch and honors global proxy configuration.
        const latest = await fetchLatestRelease({ apiBase: 'http://release-api.example' });
        expect(latest?.tagName).toBe('v2.10.0');
        expect(proxy.seen.some(req => req.url === 'http://release-api.example/repos/funnycups/Luker/releases/latest')).toBe(true);

        // 2. Full executeServerUpdate fetches git objects through the proxy and checks out v2.10.0.
        const result = await executeServerUpdate({
            ring: 'release',
            repoDir: workDir,
            apiBase: 'http://release-api.example',
            skipDependencyInstall: true,
            onLog: (entry) => logs.push(entry.message),
        });

        expect(result.updated).toBe(true);
        expect(git(workDir, ['rev-parse', 'HEAD'])).toBe(tag2100Commit);
        expect(proxy.seen.some(req => req.url.startsWith('http://git-remote.example/repo.git/info/refs'))).toBe(true);

        // 3. Proxy credentials are redacted in updater logs, and neither git config nor process.env was mutated.
        const joinedLogs = logs.join('\n');
        expect(joinedLogs).toContain(`Using proxy for git remote: http://***:***@127.0.0.1:${proxy.port}`);
        expect(joinedLogs).not.toContain('secret-pass');
        const localConfig = git(workDir, ['config', '--local', '--list']);
        expect(localConfig).not.toMatch(/http\.proxy|https\.proxy/i);
        expect(process.env.HTTPS_PROXY).toBe(beforeEnvHttpsProxy);
    });

    test('passes PAC-resolved single-invocation proxy env to npm update subprocess', async () => {
        const pkgDir = makeTempDir('luker-npm-proxy-');
        const binDir = makeTempDir('luker-npm-bin-');
        const recordFile = path.join(pkgDir, 'npm-env.json');

        fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: '@funnycups/luker',
            version: '2.9.0',
        }));

        const fakeNpmPath = path.join(binDir, process.platform === 'win32' ? 'npm.cmd' : 'npm');
        if (process.platform === 'win32') {
            fs.writeFileSync(fakeNpmPath, [
                '@echo off',
                `node -e "const fs=require('fs'); fs.writeFileSync(process.argv[1], JSON.stringify({ HTTP_PROXY: process.env.HTTP_PROXY || '', HTTPS_PROXY: process.env.HTTPS_PROXY || '', args: process.argv.slice(2) }));" "${recordFile}" %*`,
            ].join('\r\n'));
        } else {
            fs.writeFileSync(fakeNpmPath, [
                '#!/bin/sh',
                `node -e "const fs=require('fs'); fs.writeFileSync(process.argv[1], JSON.stringify({ HTTP_PROXY: process.env.HTTP_PROXY || '', HTTPS_PROXY: process.env.HTTPS_PROXY || '', args: process.argv.slice(2) }));" "${recordFile}" "$@"`,
            ].join('\n'));
            fs.chmodSync(fakeNpmPath, 0o755);
        }

        const pacServer = await startServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/x-ns-proxy-autoconfig' });
            res.end('function FindProxyForURL(url, host) { return \'PROXY 127.0.0.1:17999; DIRECT\'; }');
        });

        proxySnapshot = captureRequestProxyState();
        initRequestProxy({
            enabled: false,
            url: '',
            bypass: [],
            osSystemProxyResolver: async () => `pac+${pacServer.baseUrl}/proxy.pac`,
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
            quiet: true,
        });

        process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
        const prevForceGlobal = globalThis.FORCE_GLOBAL_MODE;
        globalThis.FORCE_GLOBAL_MODE = true;
        try {
            const result = await executeServerUpdate({
                ring: 'release',
                targetVersion: '2.10.0',
                repoDir: pkgDir,
                npmRegistryBase: 'https://registry.npmjs.org',
                onLog: () => {},
            });
            expect(result.updated).toBe(true);
        } finally {
            globalThis.FORCE_GLOBAL_MODE = prevForceGlobal;
        }

        const captured = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
        expect(captured.HTTPS_PROXY).toBe('http://127.0.0.1:17999');
        expect(captured.HTTP_PROXY).toBe('http://127.0.0.1:17999');
        expect(process.env.HTTPS_PROXY).not.toBe('http://127.0.0.1:17999');
    });

    test('runUpdateCli loads config.yaml requestProxy or falls back to OS system proxy and restores global state after completion', async () => {
        const { bareDir, workDir, tag2100Commit } = createDumbHttpGitFixture();
        const proxy = await startForwardProxy({ bareRepoDir: bareDir, releaseTag: 'v2.10.0' });
        const dataRoot = makeTempDir('luker-cli-proxy-data-');

        // 1. resolveUpdateCliProxySettings honors config.yaml over default/config.yaml and env overrides.
        const cfgDir = makeTempDir('luker-cli-proxy-cfg-');
        fs.mkdirSync(path.join(cfgDir, 'default'), { recursive: true });
        fs.writeFileSync(path.join(cfgDir, 'default', 'config.yaml'), 'requestProxy:\n  enabled: false\n  url: ""\n  bypass: []\n');
        fs.writeFileSync(path.join(cfgDir, 'config.yaml'), `requestProxy:\n  enabled: true\n  url: ${proxy.baseUrl}\n  bypass:\n    - localhost\n`);

        expect(resolveUpdateCliProxySettings({ repoDir: cfgDir, env: {} })).toEqual({
            enabled: true,
            url: proxy.baseUrl,
            bypass: ['localhost'],
            systemProxyFile: '',
            systemProxyUrl: '',
            systemProxyBypass: [],
        });

        // 2. runUpdateCli uses osSystemProxyResolver end-to-end and cleans up global proxy state afterward.
        expect(await resolveProxyForUrl('https://github.com/org/repo')).toBe('');

        const cliRes = await runUpdateCli({
            argv: ['--ring', 'release'],
            repoDir: workDir,
            dataRoot,
            env: {},
            apiBase: 'http://release-api.example',
            skipDependencyInstall: true,
            osSystemProxyResolver: async () => proxy.baseUrl,
            onLog: () => {},
        });

        expect(cliRes.result.updated).toBe(true);
        expect(git(workDir, ['rev-parse', 'HEAD'])).toBe(tag2100Commit);
        expect(proxy.seen.some(req => req.url.startsWith('http://release-api.example/'))).toBe(true);
        expect(proxy.seen.some(req => req.url.startsWith('http://git-remote.example/repo.git/'))).toBe(true);
        expect(await resolveProxyForUrl('https://github.com/org/repo')).toBe('');
    });

    test('createServerLifecycle initializes request proxy with native OS resolver before startup update check and plugin loading', async () => {
        const order = [];
        const initPrivateFilterSpy = jest.fn(() => {
            order.push('initPrivateRequestFilter');
            return false;
        });
        const initRequestProxySpy = jest.fn(() => {
            order.push('initRequestProxy');
        });
        const osResolver = Object.assign(async () => 'http://127.0.0.1:7890', {
            hasActiveProxy: jest.fn(async () => true),
            clearCache: jest.fn(),
        });

        const lifecycle = createServerLifecycle({
            app: { use: () => {}, _router: { stack: [] } },
            cliArgs: {
                listen: false,
                requestProxyEnabled: false,
                requestProxyUrl: '',
                requestProxyBypass: [],
                systemProxyUrl: '',
                systemProxyBypass: [],
                enableKeepAlive: false,
            },
            dataRoot: makeTempDir('luker-lifecycle-proxy-'),
            webpackMiddleware: { runWebpackCompiler: async () => {}, dispose: () => {} },
            inFlightRequests: new Map(),
            apply404Middleware: () => {},
            deps: {
                getVersion: async () => ({ lukerVersion: '2.11.0', gitManageable: true }),
                runStartupUpdateCheck: async () => { order.push('runStartupUpdateCheck'); },
                getUserDirectoriesList: async () => [],
                migrateGroupChatsMetadataFormat: async () => {},
                checkForNewContent: async () => {},
                migrateLegacyThemesForAllUsers: async () => {},
                migrateFlatSecrets: () => {},
                cleanUploads: () => {},
                migrateAccessLog: () => {},
                diskCache: { verify: async () => {}, dispose: () => {} },
                settingsInit: async () => {},
                statsInit: async () => {},
                initializeAllUserMetadata: async () => {},
                applyPendingSafeMode: async () => {},
                loadPlugins: async () => {
                    order.push('loadPlugins');
                    return async () => {};
                },
                getDockerPrivateRanges: async () => [],
                initPrivateRequestFilter: initPrivateFilterSpy,
                initRequestProxy: initRequestProxySpy,
                hasSystemProxyResolver: () => false,
                createOsSystemProxyResolver: () => osResolver,
                getConfigValue: (_key, fallback) => fallback,
                processRef: { title: 'luker', on: () => {}, stderr: { write: () => {} } },
            },
        });

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            await lifecycle.preSetupTasks();
        } finally {
            logSpy.mockRestore();
        }

        expect(order).toEqual([
            'initPrivateRequestFilter',
            'initRequestProxy',
            'runStartupUpdateCheck',
            'loadPlugins',
        ]);
        expect(initPrivateFilterSpy).toHaveBeenCalledWith(expect.objectContaining({
            requestProxyEnabled: false,
        }));
        expect(osResolver.hasActiveProxy).not.toHaveBeenCalled();
        expect(initRequestProxySpy).toHaveBeenCalledWith(expect.objectContaining({
            osSystemProxyResolver: osResolver,
        }));
    });

    test('redacts proxy credentials from failed subprocess logs/errors, parses JSON array bypass env in CLI, and ignores invalid explicit proxy URL in lifecycle', async () => {
        // 1. CLI JSON array bypass & boolean env parsing
        const cfgDir = makeTempDir('luker-cli-json-env-');
        expect(resolveUpdateCliProxySettings({
            repoDir: cfgDir,
            env: {
                LUKER_REQUEST_PROXY_ENABLED: 'false',
                LUKER_REQUEST_PROXY_URL: 'http://127.0.0.1:7890',
                LUKER_REQUEST_PROXY_BYPASS: '["localhost","*.corp.internal"]',
            },
        })).toEqual({
            enabled: false,
            url: 'http://127.0.0.1:7890',
            bypass: ['localhost', '*.corp.internal'],
            systemProxyFile: '',
            systemProxyUrl: '',
            systemProxyBypass: [],
        });

        // 2. Redaction of proxy credentials in npm subprocess stderr and error output
        const pkgDir = makeTempDir('luker-npm-redact-');
        const binDir = makeTempDir('luker-npm-redact-bin-');
        fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
            name: '@funnycups/luker',
            version: '2.9.0',
        }));

        const fakeNpmPath = path.join(binDir, process.platform === 'win32' ? 'npm.cmd' : 'npm');
        if (process.platform === 'win32') {
            fs.writeFileSync(fakeNpmPath, '@echo off\r\necho npm ERR! network proxy http://user:ultra-secret-pw@127.0.0.1:17999 failed 1>&2\r\nexit /b 1\r\n');
        } else {
            fs.writeFileSync(fakeNpmPath, '#!/bin/sh\necho "npm ERR! network proxy http://user:ultra-secret-pw@127.0.0.1:17999 failed" >&2\nexit 1\n');
            fs.chmodSync(fakeNpmPath, 0o755);
        }

        process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
        const prevForceGlobal = globalThis.FORCE_GLOBAL_MODE;
        globalThis.FORCE_GLOBAL_MODE = true;
        const capturedLogs = [];
        try {
            await expect(executeServerUpdate({
                ring: 'release',
                targetVersion: '2.10.0',
                repoDir: pkgDir,
                npmRegistryBase: 'https://registry.npmjs.org',
                onLog: (entry) => capturedLogs.push(entry.message),
            })).rejects.toThrow();
        } finally {
            globalThis.FORCE_GLOBAL_MODE = prevForceGlobal;
        }
        expect(capturedLogs.join('\n')).not.toContain('ultra-secret-pw');
        expect(capturedLogs.join('\n')).toContain('http://***:***@127.0.0.1:17999');

        // 3. Lifecycle does not delegate untrusted SSRF filtering when explicit requestProxy has an invalid/empty URL
        const initPrivateFilterSpy = jest.fn(() => false);
        const lifecycle = createServerLifecycle({
            app: { use: () => {}, _router: { stack: [] } },
            cliArgs: {
                listen: false,
                requestProxyEnabled: true,
                requestProxyUrl: '',
                requestProxyBypass: [],
                systemProxyUrl: '',
                systemProxyBypass: [],
                enableKeepAlive: false,
            },
            dataRoot: makeTempDir('luker-lifecycle-invalid-proxy-'),
            webpackMiddleware: { runWebpackCompiler: async () => {}, dispose: () => {} },
            inFlightRequests: new Map(),
            apply404Middleware: () => {},
            deps: {
                getVersion: async () => ({ lukerVersion: '2.11.0', gitManageable: false }),
                runStartupUpdateCheck: async () => {},
                getUserDirectoriesList: async () => [],
                migrateGroupChatsMetadataFormat: async () => {},
                checkForNewContent: async () => {},
                migrateLegacyThemesForAllUsers: async () => {},
                migrateFlatSecrets: () => {},
                cleanUploads: () => {},
                migrateAccessLog: () => {},
                diskCache: { verify: async () => {}, dispose: () => {} },
                settingsInit: async () => {},
                statsInit: async () => {},
                initializeAllUserMetadata: async () => {},
                applyPendingSafeMode: async () => {},
                loadPlugins: async () => async () => {},
                getDockerPrivateRanges: async () => [],
                initPrivateRequestFilter: initPrivateFilterSpy,
                initRequestProxy: () => {},
                hasSystemProxyResolver: () => false,
                createOsSystemProxyResolver: () => Object.assign(async () => '', {
                    hasActiveProxy: async () => false,
                    clearCache: () => {},
                }),
                getConfigValue: (_key, fallback) => fallback,
                processRef: { title: 'luker', on: () => {}, stderr: { write: () => {} } },
            },
        });

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            await lifecycle.preSetupTasks();
        } finally {
            logSpy.mockRestore();
        }
        expect(initPrivateFilterSpy).toHaveBeenCalledWith(expect.objectContaining({
            requestProxyEnabled: false,
        }));

        // 4. Lifecycle trims whitespace-only systemProxyUrl so native OS proxy resolver still activates
        const osResolverForWhitespace = Object.assign(async () => 'http://127.0.0.1:7890', {
            hasActiveProxy: jest.fn(async () => true),
            clearCache: jest.fn(),
        });
        const initProxyWhitespaceSpy = jest.fn();
        const lifecycleWhitespace = createServerLifecycle({
            app: { use: () => {}, _router: { stack: [] } },
            cliArgs: {
                listen: false,
                requestProxyEnabled: false,
                requestProxyUrl: '',
                requestProxyBypass: [],
                systemProxyUrl: '   ',
                systemProxyBypass: [],
                enableKeepAlive: false,
            },
            dataRoot: makeTempDir('luker-lifecycle-ws-proxy-'),
            webpackMiddleware: { runWebpackCompiler: async () => {}, dispose: () => {} },
            inFlightRequests: new Map(),
            apply404Middleware: () => {},
            deps: {
                getVersion: async () => ({ lukerVersion: '2.11.0', gitManageable: false }),
                runStartupUpdateCheck: async () => {},
                getUserDirectoriesList: async () => [],
                migrateGroupChatsMetadataFormat: async () => {},
                checkForNewContent: async () => {},
                migrateLegacyThemesForAllUsers: async () => {},
                migrateFlatSecrets: () => {},
                cleanUploads: () => {},
                migrateAccessLog: () => {},
                diskCache: { verify: async () => {}, dispose: () => {} },
                settingsInit: async () => {},
                statsInit: async () => {},
                initializeAllUserMetadata: async () => {},
                applyPendingSafeMode: async () => {},
                loadPlugins: async () => async () => {},
                getDockerPrivateRanges: async () => [],
                initPrivateRequestFilter: () => false,
                initRequestProxy: initProxyWhitespaceSpy,
                hasSystemProxyResolver: () => false,
                createOsSystemProxyResolver: () => osResolverForWhitespace,
                getConfigValue: (_key, fallback) => fallback,
                processRef: { title: 'luker', on: () => {}, stderr: { write: () => {} } },
            },
        });
        const logSpy2 = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            await lifecycleWhitespace.preSetupTasks();
        } finally {
            logSpy2.mockRestore();
        }
        expect(osResolverForWhitespace.hasActiveProxy).not.toHaveBeenCalled();
        expect(initProxyWhitespaceSpy).toHaveBeenCalledWith(expect.objectContaining({
            osSystemProxyResolver: osResolverForWhitespace,
        }));
    });

    test('runUpdateCli releases captured request proxy snapshot when config.yaml fails to parse', async () => {
        const brokenDir = makeTempDir('luker-cli-broken-yaml-');
        fs.writeFileSync(path.join(brokenDir, 'config.yaml'), 'requestProxy:\n  enabled: [unclosed\n');

        proxySnapshot = captureRequestProxyState();
        initRequestProxy({
            enabled: true,
            url: 'http://127.0.0.1:18991',
            bypass: [],
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
            quiet: true,
        });
        const installedBeforeCli = http.globalAgent;
        const destroySpy = jest.spyOn(installedBeforeCli, 'destroy');

        await expect(runUpdateCli({
            argv: ['--ring', 'release'],
            repoDir: brokenDir,
            env: {},
            onLog: () => {},
        })).rejects.toThrow();

        initRequestProxy({
            enabled: false,
            url: '',
            bypass: [],
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
            quiet: true,
        });
        expect(destroySpy).toHaveBeenCalledTimes(1);
    });
});
