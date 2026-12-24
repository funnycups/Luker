import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { promises as fsPromises } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { ensureRun, trackScope } from './harness/jest-run.js';
import initPrivateRequestFilter from '../src/private-request-filter.js';
import { reloadConfigCache, setConfigFilePath } from '../src/util.js';
import * as contentManagerModule from '../src/endpoints/content-manager.js';
import {
    HostNotWhitelistedError,
    MAX_REDIRECT_HOPS,
    buildHostNotWhitelistedPayload,
    fetchFromWhitelistedHost,
    getActiveWhitelistEnvOverride,
    getHostFromUrl,
    getWhitelistedImportDomains,
    isHostWhitelisted,
    normalizeApprovedHosts,
    normalizeWhitelistHost,
    persistApprovedImportHost,
    rewriteImportWhitelistBlock,
} from '../src/import-whitelist.js';

const PASS_SAFETY = () => ({ codes: [], errors: [] });

const SAMPLE_CONFIG = `# Luker config
dataRoot: ./data
listen: false
whitelistMode: true

# Allowed hosts for card downloads
whitelistImportDomains:
  - files.catbox.moe # keep comment
  - raw.githubusercontent.com
`;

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

describe('normalizeWhitelistHost & getHostFromUrl', () => {
    test('normalizes valid domains, IPv4, and IPv6 hosts', () => {
        expect(normalizeWhitelistHost('Example.COM')).toBe('example.com');
        expect(normalizeWhitelistHost('  cdn.Example.org.  ')).toBe('cdn.example.org');
        expect(normalizeWhitelistHost('127.0.0.1')).toBe('127.0.0.1');
        expect(normalizeWhitelistHost('[::1]')).toBe('[::1]');
    });

    test.each([
        '',
        '   ',
        'https://example.com',
        'example.com:8080',
        'example.com/path',
        'example.com?x=1',
        'user@example.com',
        'bad host',
        'http://',
    ])('rejects invalid host %p', (value) => {
        expect(normalizeWhitelistHost(value)).toBe('');
    });

    test('getHostFromUrl extracts normalized hostname only for http/https URLs', () => {
        expect(getHostFromUrl('https://Files.Catbox.moe/card.png')).toBe('files.catbox.moe');
        expect(getHostFromUrl('http://127.0.0.1:8080/a.png')).toBe('127.0.0.1');
        expect(getHostFromUrl('file:///etc/passwd')).toBe('');
        expect(getHostFromUrl('ftp://example.com/card.png')).toBe('');
        expect(getHostFromUrl('not-a-url')).toBe('');
    });

    test('normalizeApprovedHosts keeps only valid normalized hosts', () => {
        const set = normalizeApprovedHosts(['Example.COM', 'https://bad', '127.0.0.1', null, 'example.com.']);
        expect([...set]).toEqual(['example.com', '127.0.0.1']);
        expect([...normalizeApprovedHosts('example.com')]).toEqual([]);
    });
});

describe('rewriteImportWhitelistBlock — pure transform', () => {
    test('appends new domain while preserving existing comments and entries', () => {
        const out = rewriteImportWhitelistBlock(SAMPLE_CONFIG, 'Images.Example.org');
        expect(out).toContain('# Allowed hosts for card downloads');
        expect(out).toContain('files.catbox.moe # keep comment');
        expect(out).toContain('raw.githubusercontent.com');
        expect(out).toContain('images.example.org');
    });

    test('does not duplicate an existing domain (case-insensitive / trailing dot)', () => {
        const out = rewriteImportWhitelistBlock(SAMPLE_CONFIG, 'FILES.CATBOX.MOE.');
        const matches = out.match(/files\.catbox\.moe/gi) || [];
        expect(matches.length).toBe(1);
    });

    test('handles empty YAML key (null value) and missing key', () => {
        const emptyYaml = 'dataRoot: ./data\nwhitelistImportDomains:\n';
        const outEmpty = rewriteImportWhitelistBlock(emptyYaml, 'cards.example.net');
        expect(outEmpty).toContain('cards.example.net');

        const missingYaml = 'dataRoot: ./data\n';
        const outMissing = rewriteImportWhitelistBlock(missingYaml, 'cards.example.net');
        expect(outMissing).toContain('whitelistImportDomains:');
        expect(outMissing).toContain('cards.example.net');
    });

    test('throws on invalid host or malformed non-sequence whitelistImportDomains', () => {
        expect(() => rewriteImportWhitelistBlock(SAMPLE_CONFIG, 'https://bad/path')).toThrow();
        expect(() => rewriteImportWhitelistBlock('whitelistImportDomains:\n  nested: true\n', 'example.com')).toThrow();
    });
});

describe('persistApprovedImportHost & live hot reload', () => {
    let tmpDir;
    let configPath;
    const envKeys = [
        'LUKER_WHITELISTIMPORTDOMAINS',
        'LUKER_WHITELIST_IMPORT_DOMAINS',
        'SILLYTAVERN_WHITELISTIMPORTDOMAINS',
        'SILLYTAVERN_WHITELIST_IMPORT_DOMAINS',
    ];
    let savedEnv;

    beforeAll(async () => {
        const run = await ensureRun();
        const scope = trackScope(await run.scope({ kind: 'scenario', label: 'import-whitelist-unit' }));
        tmpDir = (await scope.directory('luker-import-whitelist')).path;
        configPath = path.join(tmpDir, 'config.yaml');
        await fsPromises.writeFile(configPath, SAMPLE_CONFIG, 'utf8');
        setConfigFilePath(configPath);
        reloadConfigCache();
    });

    beforeEach(async () => {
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

    test('persists host to config.yaml and immediately activates it without restart', async () => {
        expect(isHostWhitelisted('new-host.example')).toBe(false);

        const res = await persistApprovedImportHost({
            configPath,
            safetyCheck: PASS_SAFETY,
            host: 'New-Host.Example',
        });

        expect(res.ok).toBe(true);
        expect(res.host).toBe('new-host.example');
        expect(isHostWhitelisted('new-host.example')).toBe(true);
        expect(getWhitelistedImportDomains()).toContain('new-host.example');

        const onDisk = await fsPromises.readFile(configPath, 'utf8');
        expect(onDisk).toContain('# Allowed hosts for card downloads');
        expect(onDisk).toContain('new-host.example');
    });

    test('refuses to persist when whitelistImportDomains is overridden by env var', async () => {
        process.env.LUKER_WHITELISTIMPORTDOMAINS = '["env.example"]';
        expect(getActiveWhitelistEnvOverride()).toEqual({ envKey: 'LUKER_WHITELISTIMPORTDOMAINS' });
        expect(isHostWhitelisted('env.example')).toBe(true);
        expect(isHostWhitelisted('files.catbox.moe')).toBe(false);

        const payload = buildHostNotWhitelistedPayload({
            host: 'blocked.example',
            protocol: 'https:',
            canApprove: true,
        });
        expect(payload).toMatchObject({
            error: 'host_not_whitelisted',
            host: 'blocked.example',
            protocol: 'https:',
            isRedirect: false,
            canApprove: true,
            envLocked: true,
            envKey: 'LUKER_WHITELISTIMPORTDOMAINS',
        });

        const res = await persistApprovedImportHost({
            configPath,
            safetyCheck: PASS_SAFETY,
            host: 'blocked.example',
        });
        expect(res.ok).toBe(false);
        expect(res.status).toBe(409);
        expect(res.code).toBe('ENV_OVERRIDE_ACTIVE');

        const onDisk = await fsPromises.readFile(configPath, 'utf8');
        expect(onDisk).not.toContain('blocked.example');
    });

    test('refuses to write when safetyCheck fails', async () => {
        const res = await persistApprovedImportHost({
            configPath,
            safetyCheck: () => ({ codes: ['CONFIG_UNSAFE_NO_AUTH'], errors: ['Unsafe config'] }),
            host: 'blocked.example',
        });
        expect(res.ok).toBe(false);
        expect(res.status).toBe(400);
        expect(res.codes).toEqual(['CONFIG_UNSAFE_NO_AUTH']);

        const onDisk = await fsPromises.readFile(configPath, 'utf8');
        expect(onDisk).not.toContain('blocked.example');
    });
});

describe('fetchFromWhitelistedHost — real HTTP redirect enforcement and global filter delegation', () => {
    let server;
    let port;
    let hits;
    let savedHttpGlobalAgent;
    let savedHttpsGlobalAgent;

    beforeAll(async () => {
        savedHttpGlobalAgent = http.globalAgent;
        savedHttpsGlobalAgent = https.globalAgent;
        hits = [];
        const started = await startHttpServer((req, res) => {
            hits.push({ host: req.headers.host, url: req.url });
            if (req.url === '/direct.png') {
                res.writeHead(200, { 'Content-Type': 'image/png' });
                res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
                return;
            }
            if (req.url === '/redirect-to-localhost') {
                res.writeHead(302, { Location: `http://localhost:${port}/final-card.png` });
                res.end();
                return;
            }
            if (req.url === '/final-card.png') {
                res.writeHead(200, { 'Content-Type': 'image/png' });
                res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
                return;
            }
            if (req.url === '/loop') {
                res.writeHead(302, { Location: `http://127.0.0.1:${port}/loop` });
                res.end();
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
            listen: false,
            userAccounts: false,
            mode: 'auto',
            privateAddressWhitelist: [],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });
        http.globalAgent = savedHttpGlobalAgent;
        https.globalAgent = savedHttpsGlobalAgent;
        if (server) await closeHttpServer(server);
    });

    beforeEach(() => {
        hits = [];
        initPrivateRequestFilter({
            listen: false,
            userAccounts: false,
            mode: 'auto',
            privateAddressWhitelist: [],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });
        http.globalAgent = savedHttpGlobalAgent;
        https.globalAgent = savedHttpsGlobalAgent;
    });

    test('re-exports fetchFromWhitelistedHost from content-manager with identical reference', () => {
        expect(contentManagerModule.fetchFromWhitelistedHost).toBe(fetchFromWhitelistedHost);
    });

    test('blocks unwhitelisted initial host before issuing any HTTP request', async () => {
        await expect(
            fetchFromWhitelistedHost(`http://127.0.0.1:${port}/direct.png`),
        ).rejects.toMatchObject({
            name: 'HostNotWhitelistedError',
            code: 'host_not_whitelisted',
            host: '127.0.0.1',
            protocol: 'http:',
            isRedirect: false,
        });
        expect(hits).toHaveLength(0);
    });

    test('delegates private IP filtering of approved hosts to the global private request filter', async () => {
        // Default local auto mode (global filter off): approved private host succeeds without custom agent override.
        const localRes = await fetchFromWhitelistedHost(`http://127.0.0.1:${port}/direct.png`, {
            approvedHosts: new Set(['127.0.0.1']),
        });
        expect(localRes.response.ok).toBe(true);
        expect(hits).toHaveLength(1);

        // Global filter enabled with empty whitelist: approved private host is blocked by global filter.
        hits = [];
        initPrivateRequestFilter({
            listen: false,
            userAccounts: true,
            mode: true,
            privateAddressWhitelist: [],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });
        await expect(
            fetchFromWhitelistedHost(`http://127.0.0.1:${port}/direct.png`, {
                approvedHosts: new Set(['127.0.0.1']),
            }),
        ).rejects.toThrow(/Blocked request to private IP address/i);
        expect(hits).toHaveLength(0);

        // Global filter enabled with 127.0.0.0/8 whitelisted: approved private host is allowed.
        initPrivateRequestFilter({
            listen: false,
            userAccounts: true,
            mode: true,
            privateAddressWhitelist: ['127.0.0.0/8'],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });
        const whitelistedRes = await fetchFromWhitelistedHost(`http://127.0.0.1:${port}/direct.png`, {
            approvedHosts: new Set(['127.0.0.1']),
        });
        expect(whitelistedRes.response.ok).toBe(true);
        expect(hits).toHaveLength(1);

        // Global filter explicitly disabled (mode: false): approved private host is allowed.
        hits = [];
        initPrivateRequestFilter({
            listen: true,
            userAccounts: true,
            mode: false,
            privateAddressWhitelist: [],
            logBlocked: false,
            logAllowed: false,
            allowUnresolvedHosts: false,
            enableKeepAlive: false,
        });
        const modeFalseRes = await fetchFromWhitelistedHost(`http://127.0.0.1:${port}/direct.png`, {
            approvedHosts: new Set(['127.0.0.1']),
        });
        expect(modeFalseRes.response.ok).toBe(true);
        expect(hits).toHaveLength(1);
    });

    test('blocks unwhitelisted redirect target host before fetching it', async () => {
        const err = await fetchFromWhitelistedHost(
            `http://127.0.0.1:${port}/redirect-to-localhost`,
            {
                approvedHosts: new Set(['127.0.0.1']),
            },
        ).catch(e => e);

        expect(err).toBeInstanceOf(HostNotWhitelistedError);
        expect(err).toMatchObject({
            code: 'host_not_whitelisted',
            host: 'localhost',
            protocol: 'http:',
            isRedirect: true,
        });
        // Only the initial hop hit the server; the unapproved redirect target was never fetched.
        expect(hits.map(h => h.url)).toEqual(['/redirect-to-localhost']);
    });

    test('follows redirects when every hop host is approved and returns finalUrl', async () => {
        const { response, finalUrl } = await fetchFromWhitelistedHost(
            `http://127.0.0.1:${port}/redirect-to-localhost`,
            {
                approvedHosts: new Set(['127.0.0.1', 'localhost']),
            },
        );

        expect(response.ok).toBe(true);
        expect(finalUrl).toBe(`http://localhost:${port}/final-card.png`);
        const buf = Buffer.from(await response.arrayBuffer());
        expect(buf.length).toBe(6);
        expect(hits.map(h => h.url)).toEqual(['/redirect-to-localhost', '/final-card.png']);
    });

    test('rejects excessive redirect chains including default 20-hop cap', async () => {
        await expect(
            fetchFromWhitelistedHost(`http://127.0.0.1:${port}/loop`, {
                approvedHosts: new Set(['127.0.0.1']),
                maxRedirects: 2,
            }),
        ).rejects.toThrow(/redirect/i);
        expect(hits).toHaveLength(3);

        hits = [];
        await expect(
            fetchFromWhitelistedHost(`http://127.0.0.1:${port}/loop`, {
                approvedHosts: new Set(['127.0.0.1']),
            }),
        ).rejects.toThrow(`exceeded ${MAX_REDIRECT_HOPS} hops`);
        expect(hits).toHaveLength(MAX_REDIRECT_HOPS + 1);
    });
});
