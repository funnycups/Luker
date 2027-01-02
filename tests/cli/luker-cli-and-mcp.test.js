import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import cookieSession from 'cookie-session';
import { csrfSync } from 'csrf-sync';
import express from 'express';
import storage from 'node-persist';

import { createAiPageBridgeHub } from '../../src/ai/page-bridge.js';
import { createAiService } from '../../src/ai/service.js';
import { createTurnLedgerManager } from '../../src/ai/turn-ledger.js';
import { createLukerClient } from '../../src/cli/client.js';
import {
    mergeHeaders,
    normalizeHeadersObject,
    parseEnvHeaders,
    parseHeaderFlags,
    resolveCliConnection,
} from '../../src/cli/config.js';
import { copyEndpoint, resolveSafeLocalChild } from '../../src/cli/cp.js';
import { runCli } from '../../src/cli/index.js';
import { buildMcpConfigSnippet, createLukerMcpServer, MCP_TOOL_DEFINITIONS } from '../../src/cli/mcp-server.js';
import { compareSemver, formatUpdateNotices, resolveCliInstallCommand } from '../../src/cli/updates.js';
import { createAiRouter } from '../../src/endpoints/ai.js';
import { createRendererCaptureRouter } from '../../src/endpoints/renderer-capture.js';
import { router as usersPublicRouter } from '../../src/endpoints/users-public.js';
import { router as usersPrivateRouter } from '../../src/endpoints/users-private.js';
import { diskCache } from '../../src/characters/cache.js';
import { cancelSettingsBackups, saveSettings } from '../../src/settings/service.js';
import { initStorage } from '../../src/storage/index.js';
import { createApiToken } from '../../src/users/api-tokens.js';
import { createAuthMiddleware, requireLoginMiddleware } from '../../src/users/auth-middleware.js';
import { getPasswordHash, getPasswordSalt, setSessionUser } from '../../src/users/crypto.js';
import { buildOAuthServerMetadata, defaultDeviceAuthManager } from '../../src/users/device-auth.js';
import { getUserDirectories } from '../../src/users/directories.js';
import { toKey } from '../../src/users/storage.js';

function ensureDirs(dirs) {
    for (const dir of Object.values(dirs)) {
        if (typeof dir === 'string' && dir) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }
}

function createCaptureIo(stdinText = '') {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    let outStr = '';
    let errStr = '';
    stdout.on('data', (c) => { outStr += c.toString('utf8'); });
    stderr.on('data', (c) => { errStr += c.toString('utf8'); });
    if (stdinText) {
        stdin.end(Buffer.from(stdinText, 'utf8'));
    } else {
        stdin.end();
    }
    return {
        io: { stdout, stderr, stdin },
        getOut: () => outStr,
        getErr: () => errStr,
    };
}

async function startRealServer({ tmpRoot, enableAccounts }) {
    const app = express();
    app.use(cookieSession({ name: 'cli-test-sess', secret: 'cli-test-secret' }));

    const auth = createAuthMiddleware({
        enableAccounts,
        autheliaAuth: false,
        authentikAuth: false,
        perUserBasicAuth: false,
        trustedProxies: [],
    });
    app.use(auth.setUserDataMiddleware);

    const csrf = csrfSync({
        getTokenFromState: (req) => req.session?.csrfToken,
        getTokenFromRequest: (req) => req.headers['x-csrf-token']?.toString(),
        storeTokenInState: (req, token) => {
            if (req.session) req.session.csrfToken = token;
        },
        skipCsrfProtection: (req) => req.authMethod === 'bearer' || /^\/api\/users\/device-auth\/(?:authorize|token)$/.test(req.path),
        size: 32,
    });
    app.get('/csrf-token', (req, res) => res.json({ token: csrf.generateToken(req) }));
    app.get('/.well-known/oauth-authorization-server', (req, res) => {
        res.json(buildOAuthServerMetadata(`${req.protocol}://${req.get('host')}`));
    });
    app.post('/__test/login', express.json(), async (req, res) => {
        const user = await storage.getItem(toKey(req.body.handle));
        if (!user) return res.sendStatus(404);
        setSessionUser(req.session, user);
        return res.json({ ok: true });
    });
    app.use(csrf.csrfSynchronisedProtection);
    app.use('/api/users', usersPublicRouter);
    app.use(requireLoginMiddleware);
    app.use(express.json({ limit: '50mb' }));

    const hub = createAiPageBridgeHub();
    const ledger = createTurnLedgerManager();
    const aiService = createAiService({
        pageBridgeHub: hub,
        turnLedger: ledger,
        scratchBaseDir: path.join(tmpRoot, '_scratch'),
        enableUserAccounts: enableAccounts,
    });

    app.use('/api/users', usersPrivateRouter);
    app.use('/api/ai', createAiRouter(aiService));
    app.use('/api/debug/capture', createRendererCaptureRouter({ isAdmin: auth.isRequestAdmin }));

    // Serve simulated user attachment images for app_capture download tests
    const testAttachments = new Map();
    app.get('/user/images/_ai_attachments/:name', (req, res) => {
        const entry = testAttachments.get(req.params.name);
        if (!entry) return res.sendStatus(404);
        res.setHeader('Content-Type', entry.mimeType);
        return res.send(entry.buffer);
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    return {
        baseUrl,
        aiService,
        hub,
        testAttachments,
        close: async () => {
            aiService.dispose();
            hub.dispose();
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(resolve));
        },
    };
}

describe('luker-cli and MCP Server end-to-end', () => {
    let tmpRoot;
    let prevDataRoot;
    let localTmp;

    beforeEach(async () => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-cli-e2e-'));
        localTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-cli-local-'));
        prevDataRoot = globalThis.DATA_ROOT;
        globalThis.DATA_ROOT = tmpRoot;

        await storage.init({
            dir: path.join(tmpRoot, '_storage'),
            ttl: false,
            expiredInterval: 0,
        });

        const defaultDirs = getUserDirectories('default-user');
        const adminDirs = getUserDirectories('boss');
        const userDirs = getUserDirectories('alice');
        for (const dirs of [defaultDirs, adminDirs, userDirs]) {
            ensureDirs(dirs);
        }

        const dirsMap = {
            'default-user': defaultDirs,
            boss: adminDirs,
            alice: userDirs,
        };
        await initStorage({
            mode: 'fs',
            directoriesByHandle: (h) => dirsMap[h] || getUserDirectories(h),
        });

        const salt = getPasswordSalt();
        await storage.setItem(toKey('boss'), {
            handle: 'boss',
            name: 'Boss',
            created: Date.now(),
            password: getPasswordHash('boss-pw', salt),
            salt,
            enabled: true,
            admin: true,
        });
        await storage.setItem(toKey('alice'), {
            handle: 'alice',
            name: 'Alice',
            created: Date.now(),
            password: getPasswordHash('alice-pw', salt),
            salt,
            enabled: true,
            admin: false,
        });

        for (const handle of ['default-user', 'boss', 'alice']) {
            await saveSettings({ handle, directories: getUserDirectories(handle) }, {
                main_api: 'openai',
                extension_settings: { variables: { global: { greeting: `hello-${handle}` } } },
            });
        }
    });

    afterEach(async () => {
        for (const handle of ['default-user', 'boss', 'alice']) {
            await cancelSettingsBackups(getUserDirectories(handle).root).catch(() => {});
        }
        diskCache.dispose();
        globalThis.DATA_ROOT = prevDataRoot;
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        fs.rmSync(localTmp, { recursive: true, force: true });
    });

    test('single-user loopback CLI works via CSRF handshake without PAT across VFS, cp, bash stdin, tx/undo, and refuses remote without token', async () => {
        const srv = await startRealServer({ tmpRoot, enableAccounts: false });
        const configPath = path.join(localTmp, 'cli-config.json');
        try {
            // Remote server without token fails fast with actionable message
            const remoteRun = createCaptureIo();
            const remoteCode = await runCli(['env', '--url', 'https://remote.example.com'], { ...remoteRun.io, configPath });
            expect(remoteCode).toBe(1);
            expect(remoteRun.getErr()).toMatch(/requires a Personal Access Token/i);

            // Local single-user loopback: env + automatic turn edit/cp/bash + diff + undo
            const envRun = createCaptureIo();
            expect(await runCli(['env', '--url', srv.baseUrl, '--json'], { ...envRun.io, configPath })).toBe(0);
            const envData = JSON.parse(envRun.getOut());
            expect(envData.isAdmin).toBe(true);
            expect(envData.storageEngine).toBeDefined();

            const editRun = createCaptureIo();
            expect(await runCli([
                'edit', '/settings/global_variables.json',
                '--old', '"greeting": "hello-default-user"',
                '--new', '"greeting": "edited-by-cli"',
                '--url', srv.baseUrl,
                '--json',
            ], { ...editRun.io, configPath })).toBe(0);
            const editRes = JSON.parse(editRun.getOut());
            expect(editRes.ok).toBe(true);
            expect(editRes.turnId).toMatch(/^auto_/);

            // bash reads pipeline from stdin
            const bashRun = createCaptureIo('jq -r .greeting /settings/global_variables.json\n');
            expect(await runCli(['bash', '--url', srv.baseUrl], { ...bashRun.io, configPath })).toBe(0);
            expect(bashRun.getOut().trim()).toBe('edited-by-cli');

            // Recursive directory cp: local -> vfs:/scratch/pkg -> local round-trip (including binary)
            const srcDir = path.join(localTmp, 'pkg-in');
            const dstDir = path.join(localTmp, 'pkg-out');
            fs.mkdirSync(path.join(srcDir, 'sub'), { recursive: true });
            const binBytes = Buffer.from([0x00, 0xff, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
            fs.writeFileSync(path.join(srcDir, 'index.txt'), 'cardapp-code');
            fs.writeFileSync(path.join(srcDir, 'sub', 'icon.bin'), binBytes);

            const cpUp = createCaptureIo();
            expect(await runCli(['cp', '-r', srcDir, 'vfs:/scratch/pkg', '--url', srv.baseUrl, '--json'], { ...cpUp.io, configPath })).toBe(0);
            expect(JSON.parse(cpUp.getOut()).copied).toHaveLength(2);

            const cpDown = createCaptureIo();
            expect(await runCli(['cp', '-r', 'vfs:/scratch/pkg', dstDir, '--url', srv.baseUrl, '--json'], { ...cpDown.io, configPath })).toBe(0);
            expect(fs.readFileSync(path.join(dstDir, 'index.txt'), 'utf8')).toBe('cardapp-code');
            expect(Buffer.compare(fs.readFileSync(path.join(dstDir, 'sub', 'icon.bin')), binBytes)).toBe(0);

            // Inspect diff and undo the automatically recorded turn
            const diffRun = createCaptureIo();
            expect(await runCli(['tx', 'diff', editRes.turnId, '--url', srv.baseUrl], { ...diffRun.io, configPath })).toBe(0);
            expect(diffRun.getOut()).toContain('-greeting: hello-default-user');
            expect(diffRun.getOut()).toContain('+greeting: edited-by-cli');

            const undoRun = createCaptureIo();
            expect(await runCli(['undo', editRes.turnId, '--url', srv.baseUrl, '--json'], { ...undoRun.io, configPath })).toBe(0);
            expect(JSON.parse(undoRun.getOut()).ok).toBe(true);

            const readBack = createCaptureIo();
            expect(await runCli(['read', '/settings/global_variables.json', '--raw', '--url', srv.baseUrl], { ...readBack.io, configPath })).toBe(0);
            expect(JSON.parse(readBack.getOut()).greeting).toBe('hello-default-user');

            // Skill discovery & read across enabled built-in extension skills
            const skillListRun = createCaptureIo();
            expect(await runCli(['skill', 'list', '--url', srv.baseUrl, '--json'], { ...skillListRun.io, configPath })).toBe(0);
            const listedSkills = JSON.parse(skillListRun.getOut()).skills;
            expect(listedSkills.some((s) => s.name === 'orchestrator' && s.scope === 'extension')).toBe(true);
            expect(listedSkills.some((s) => s.name === 'memory-graph' && s.scope === 'extension')).toBe(true);

            const skillReadRun = createCaptureIo();
            expect(await runCli(['skill', 'read', 'orchestrator', '--url', srv.baseUrl], { ...skillReadRun.io, configPath })).toBe(0);
            expect(skillReadRun.getOut()).toContain('luker_orchestrator_anchors');

            // Server-side pushdown skill search via single rg call
            const skillSearchRun = createCaptureIo();
            expect(await runCli(['skill', 'search', 'luker_orchestrator_anchors', '--url', srv.baseUrl, '--json'], { ...skillSearchRun.io, configPath })).toBe(0);
            const searchHits = JSON.parse(skillSearchRun.getOut()).hits;
            expect(searchHits.length).toBeGreaterThan(0);
            expect(searchHits.every((h) => h.path !== '/skills/index.json')).toBe(true);

            // `cat` streams raw bytes directly (valid JSON), `read --limit 1` emits slice header
            const catRun = createCaptureIo();
            expect(await runCli(['cat', '/settings/global_variables.json', '--url', srv.baseUrl], { ...catRun.io, configPath })).toBe(0);
            expect(JSON.parse(catRun.getOut()).greeting).toBe('hello-default-user');

            const slicedReadRun = createCaptureIo();
            expect(await runCli(['read', '/settings/global_variables.json', '--limit', '1', '--url', srv.baseUrl], { ...slicedReadRun.io, configPath })).toBe(0);
            expect(slicedReadRun.getOut()).toMatch(/^\[\/settings\/global_variables\.json \| lines 1-1 of \d+\]/);

            // POSIX target-directory cp (local -> vfs:/dir/ and vfs -> existing local dir)
            const singleSrc = path.join(localTmp, 'posix-test.txt');
            fs.writeFileSync(singleSrc, 'posix-payload', 'utf8');
            const posixUp = createCaptureIo();
            expect(await runCli(['cp', singleSrc, 'vfs:/scratch/posix-dir/', '--url', srv.baseUrl, '--json'], { ...posixUp.io, configPath })).toBe(0);
            expect(JSON.parse(posixUp.getOut()).copied[0].dest).toBe('vfs:/scratch/posix-dir/posix-test.txt');

            const posixLocalDir = path.join(localTmp, 'posix-down');
            fs.mkdirSync(posixLocalDir, { recursive: true });
            const posixDown = createCaptureIo();
            expect(await runCli(['cp', 'vfs:/scratch/posix-dir/posix-test.txt', posixLocalDir, '--url', srv.baseUrl, '--json'], { ...posixDown.io, configPath })).toBe(0);
            expect(fs.readFileSync(path.join(posixLocalDir, 'posix-test.txt'), 'utf8')).toBe('posix-payload');

            // cp onto VFS directory symlink (`vfs:/tmp` without trailing slash) and recursive copy from `vfs:/tmp`
            const symUp = createCaptureIo();
            expect(await runCli(['cp', singleSrc, 'vfs:/tmp', '--url', srv.baseUrl, '--json'], { ...symUp.io, configPath })).toBe(0);
            expect(JSON.parse(symUp.getOut()).copied[0].dest).toBe('vfs:/tmp/posix-test.txt');

            const symDownDir = path.join(localTmp, 'sym-down');
            const symDown = createCaptureIo();
            expect(await runCli(['cp', '-r', 'vfs:/tmp', symDownDir, '--url', srv.baseUrl, '--json'], { ...symDown.io, configPath })).toBe(0);
            expect(fs.readFileSync(path.join(symDownDir, 'posix-test.txt'), 'utf8')).toBe('posix-payload');

            // CLI bash & searchSkills default to spill=false so >400 lines / >32KB returns complete output without spilling to /scratch
            const bigSkillLines = ['---', 'name: spill-probe', 'description: Spill probe skill', '---'];
            for (let i = 1; i <= 500; i += 1) {
                bigSkillLines.push(`SPILL_NEEDLE_TOKEN line number ${i} padding ${'x'.repeat(40)}`);
            }
            const writeBigSkill = createCaptureIo(bigSkillLines.join('\n'));
            expect(await runCli(['write', '/skills/global/spill-probe/SKILL.md', '--url', srv.baseUrl], { ...writeBigSkill.io, configPath })).toBe(0);

            const bigBashRun = createCaptureIo();
            expect(await runCli(['bash', 'cat /skills/global/spill-probe/SKILL.md', '--url', srv.baseUrl, '--json'], { ...bigBashRun.io, configPath })).toBe(0);
            const bigBashOut = JSON.parse(bigBashRun.getOut());
            expect(bigBashOut.spilledPath).toBeUndefined();
            expect(bigBashOut.stdout).not.toContain('[Output spilled to ');
            expect(bigBashOut.totalLines).toBe(504);

            const spilledHitsRun = createCaptureIo();
            expect(await runCli(['skill', 'search', 'SPILL_NEEDLE_TOKEN', '--url', srv.baseUrl, '--json'], { ...spilledHitsRun.io, configPath })).toBe(0);
            const spilledHits = JSON.parse(spilledHitsRun.getOut()).hits;
            expect(spilledHits).toHaveLength(500);
            expect(spilledHits[0].line).toBe(5);
            expect(spilledHits[499].line).toBe(504);

            const scratchRootList = createCaptureIo();
            expect(await runCli(['ls', '/scratch', '--url', srv.baseUrl, '--json'], { ...scratchRootList.io, configPath })).toBe(0);
            expect(JSON.parse(scratchRootList.getOut()).entries.some((e) => e.name === 'tool-outputs')).toBe(false);

            // Recursive cp -r into a persistent VFS directory batches all files into one atomic undoable turn
            const skillBundleDir = path.join(localTmp, 'cp-skill-bundle');
            fs.mkdirSync(path.join(skillBundleDir, 'references'), { recursive: true });
            fs.writeFileSync(path.join(skillBundleDir, 'SKILL.md'), '---\nname: cp-bundle\ndescription: Batched upload\n---\nBody\n', 'utf8');
            fs.writeFileSync(path.join(skillBundleDir, 'references', 'notes.md'), 'Batch ref notes\n', 'utf8');
            const cpPersist = createCaptureIo();
            expect(await runCli(['cp', '-r', skillBundleDir, 'vfs:/skills/global/cp-bundle', '--url', srv.baseUrl, '--json'], { ...cpPersist.io, configPath })).toBe(0);
            const cpPersistOut = JSON.parse(cpPersist.getOut());
            expect(cpPersistOut.copied).toHaveLength(2);
            expect(typeof cpPersistOut.turnId).toBe('string');

            const cpDiffRun = createCaptureIo();
            expect(await runCli(['tx', 'diff', cpPersistOut.turnId, '--url', srv.baseUrl, '--json'], { ...cpDiffRun.io, configPath })).toBe(0);
            expect(JSON.parse(cpDiffRun.getOut()).changes).toHaveLength(2);

            const cpUndoRun = createCaptureIo();
            expect(await runCli(['undo', cpPersistOut.turnId, '--url', srv.baseUrl, '--json'], { ...cpUndoRun.io, configPath })).toBe(0);
            expect(JSON.parse(cpUndoRun.getOut()).ok).toBe(true);

            // `api -d` fails loudly on invalid JSON instead of silently degrading to raw string
            const badJsonApi = createCaptureIo();
            expect(await runCli(['api', 'POST', '/api/ai/vfs/stat', '-d', '{invalid-json', '--url', srv.baseUrl], { ...badJsonApi.io, configPath })).toBe(1);
            expect(badJsonApi.getErr()).toMatch(/valid JSON/i);
        } finally {
            await srv.close();
        }
    });

    test('CLI and MCP download real binary JPEG bytes from app_capture attachment.path, propagate page ok:false as exit 1, and block cp/OAuth attacks', async () => {
        const srv = await startRealServer({ tmpRoot, enableAccounts: false });
        const configPath = path.join(localTmp, 'capture-config.json');
        const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
        srv.testAttachments.set('shot-123.jpeg', { mimeType: 'image/jpeg', buffer: jpegBytes });

        // Inject a stub Page Bridge handler onto the real hub
        const origRequestPageAction = srv.hub.requestPageAction.bind(srv.hub);
        srv.hub.requestPageAction = async (_handle, { action }) => {
            if (action === 'app_capture') {
                return {
                    ok: true,
                    width: 1280,
                    height: 800,
                    summary: 'Captured 1280x800 JPEG',
                    attachment: {
                        path: '/user/images/_ai_attachments/shot-123.jpeg',
                        mimeType: 'image/jpeg',
                        name: 'shot-123.jpeg',
                    },
                };
            }
            if (action === 'app_evaluate') {
                return { ok: false, code: 'invalid_args', message: 'Missing code' };
            }
            return origRequestPageAction(_handle, { action });
        };

        try {
            // CLI app_capture --out writes actual binary JPEG bytes (not JSON!)
            const outJpg = path.join(localTmp, 'captured.jpg');
            const capRun = createCaptureIo();
            expect(await runCli(['page', 'app_capture', '--out', outJpg, '--url', srv.baseUrl, '--json'], { ...capRun.io, configPath })).toBe(0);
            expect(Buffer.compare(fs.readFileSync(outJpg), jpegBytes)).toBe(0);
            const capMeta = JSON.parse(capRun.getOut());
            expect(capMeta.bytes).toBe(jpegBytes.length);
            expect(capMeta.mimeType).toBe('image/jpeg');

            // CLI page action returning { ok: false } exits with code 1
            const badPageRun = createCaptureIo();
            expect(await runCli(['page', 'app_evaluate', '--url', srv.baseUrl], { ...badPageRun.io, configPath })).toBe(1);
            expect(JSON.parse(badPageRun.getOut()).ok).toBe(false);

            // MCP luker_page_action app_capture returns real image content block from attachment.path
            const lukerClient = createLukerClient({ url: srv.baseUrl });
            const mcpServer = createLukerMcpServer({ client: lukerClient, version: '1.0.0-test' });
            const mcpClient = new Client({ name: 'capture-harness', version: '1.0.0' });
            const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
            await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
            try {
                const mcpCap = await mcpClient.callTool({
                    name: 'luker_page_action',
                    arguments: { action: 'app_capture', params: {} },
                });
                expect(mcpCap.content[0]).toEqual({
                    type: 'image',
                    mimeType: 'image/jpeg',
                    data: jpegBytes.toString('base64'),
                });
            } finally {
                await mcpClient.close();
                await mcpServer.close();
            }

            // Client-side cp path traversal protection blocks .. and out-of-prefix entries
            const safeRoot = path.join(localTmp, 'safe-dest');
            fs.mkdirSync(safeRoot, { recursive: true });
            expect(() => resolveSafeLocalChild(safeRoot, '../escape.txt')).toThrow(/traversal/i);
            expect(() => resolveSafeLocalChild(safeRoot, 'sub\\..\\escape.txt')).toThrow(/unsafe/i);

            const evilClient = {
                stat: async () => ({ kind: 'directory' }),
                list: async () => ({
                    entries: [{ path: '/scratch/dir/../../escaped.txt', name: '../../escaped.txt', kind: 'file' }],
                }),
                readRaw: async () => ({ buffer: Buffer.from('pwned') }),
            };
            await expect(copyEndpoint(evilClient, {
                src: 'vfs:/scratch/dir',
                dest: safeRoot,
                recursive: true,
            })).rejects.toThrow(/traversal|out-of-prefix/i);

            // discoverOAuthServer rejects cross-origin metadata and fails cleanly on 404 (no silent fallback)
            const crossOriginClient = createLukerClient({
                url: 'https://luker.example.com',
                fetchFn: async () => new Response(JSON.stringify({
                    issuer: 'https://evil.example',
                    device_authorization_endpoint: 'https://evil.example/authorize',
                    token_endpoint: 'https://evil.example/token',
                }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
            });
            await expect(crossOriginClient.discoverOAuthServer()).rejects.toThrow(/does not match configured Luker server/i);

            const missingDiscoveryClient = createLukerClient({
                url: 'https://luker.example.com',
                fetchFn: async () => new Response('Not Found', { status: 404 }),
            });
            await expect(missingDiscoveryClient.discoverOAuthServer()).rejects.toThrow(/HTTP 404/);
        } finally {
            await srv.close();
        }
    });

    test('multi-user PAT CLI enforces strict admin-only gating on backend diagnostics', async () => {
        const srv = await startRealServer({ tmpRoot, enableAccounts: true });
        const configPath = path.join(localTmp, 'multi-config.json');
        try {
            const adminPat = await createApiToken('boss', { label: 'admin-cli' });
            const userPat = await createApiToken('alice', { label: 'user-cli' });

            // Regular user: can read own data, but backend diagnostics & storageEngine are strictly blocked
            const userEnvRun = createCaptureIo();
            expect(await runCli(['env', '--url', srv.baseUrl, '--token', userPat.token, '--json'], { ...userEnvRun.io, configPath })).toBe(0);
            const userEnv = JSON.parse(userEnvRun.getOut());
            expect(userEnv.isAdmin).toBe(false);
            expect(userEnv.storageEngine).toBeUndefined();

            const userPerfRun = createCaptureIo();
            expect(await runCli(['perf', 'backend', '--url', srv.baseUrl, '--token', userPat.token], { ...userPerfRun.io, configPath })).toBe(1);
            expect(userPerfRun.getErr()).toMatch(/403|eacces|administrator/i);

            const userHeapApiRun = createCaptureIo();
            expect(await runCli(['api', 'GET', '/api/debug/capture/memory', '--url', srv.baseUrl, '--token', userPat.token], { ...userHeapApiRun.io, configPath })).toBe(1);
            expect(userHeapApiRun.getErr()).toMatch(/403|admin only/i);

            // Admin user: full backend diagnostics accessible
            const adminPerfRun = createCaptureIo();
            expect(await runCli(['perf', 'backend', '--url', srv.baseUrl, '--token', adminPat.token], { ...adminPerfRun.io, configPath })).toBe(0);
            const adminPerf = JSON.parse(adminPerfRun.getOut());
            expect(adminPerf.storage.ok).toBe(true);
            expect(typeof adminPerf.runtime.pid).toBe('number');
        } finally {
            await srv.close();
        }
    });

    test('MCP server exposes 7 primitive tools and resources over JSON-RPC with TurnLedger revert', async () => {
        const srv = await startRealServer({ tmpRoot, enableAccounts: true });
        try {
            const adminPat = await createApiToken('boss', { label: 'mcp-client' });
            const lukerClient = createLukerClient({
                url: srv.baseUrl,
                token: adminPat.token,
                sessionId: 'mcp-test-session',
            });
            const mcpServer = createLukerMcpServer({ client: lukerClient, version: '1.0.0-test' });
            const mcpClient = new Client({ name: 'test-harness', version: '1.0.0' });
            const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

            await Promise.all([
                mcpServer.connect(serverTransport),
                mcpClient.connect(clientTransport),
            ]);

            try {
                const toolsRes = await mcpClient.listTools();
                expect(toolsRes.tools.map((t) => t.name)).toEqual(MCP_TOOL_DEFINITIONS.map((t) => t.name));
                expect(toolsRes.tools).toHaveLength(7);
                for (const toolName of ['luker_vfs_read', 'luker_vfs_edit', 'luker_vfs_write', 'luker_vfs_bash']) {
                    const def = toolsRes.tools.find((t) => t.name === toolName);
                    expect(def.inputSchema.properties.turn_id).toBeUndefined();
                }
                const turnDef = toolsRes.tools.find((t) => t.name === 'luker_turn');
                expect(turnDef.inputSchema.properties.op.enum).toEqual(['list', 'summary', 'revert']);

                const resList = await mcpClient.listResources();
                expect(resList.resources.map((r) => r.uri)).toEqual(['luker://env', 'luker://skills/index']);

                const envRes = await mcpClient.readResource({ uri: 'luker://env' });
                expect(JSON.parse(envRes.contents[0].text).isAdmin).toBe(true);

                const skillsIdxRes = await mcpClient.readResource({ uri: 'luker://skills/index' });
                const mcpSkills = JSON.parse(skillsIdxRes.contents[0].text).skills;
                expect(mcpSkills.some((s) => s.name === 'orchestrator' && s.scope === 'extension')).toBe(true);

                const orchSkillRes = await mcpClient.readResource({ uri: 'luker://skills/extensions/orchestrator/orchestrator/SKILL.md' });
                expect(orchSkillRes.contents[0].text).toContain('getExtensionApi(\'orchestrator\')');

                // Edit automatically records a turn and returns turnId -> verify via bash -> summary -> revert
                const editOut = await mcpClient.callTool({
                    name: 'luker_vfs_edit',
                    arguments: {
                        path: '/settings/global_variables.json',
                        old_string: '"greeting": "hello-boss"',
                        new_string: '"greeting": "hello-mcp"',
                    },
                });
                const editPayload = JSON.parse(editOut.content[0].text);
                expect(editPayload.ok).toBe(true);
                expect(editPayload.turnId).toMatch(/^auto_/);

                const bashOut = await mcpClient.callTool({
                    name: 'luker_vfs_bash',
                    arguments: { command: 'jq -r .greeting /settings/global_variables.json' },
                });
                expect(JSON.parse(bashOut.content[0].text).stdout.trim()).toBe('hello-mcp');

                const summaryOut = await mcpClient.callTool({
                    name: 'luker_turn',
                    arguments: { op: 'summary', turn_id: editPayload.turnId },
                });
                expect(JSON.parse(summaryOut.content[0].text).changes).toHaveLength(1);

                const revOut = await mcpClient.callTool({
                    name: 'luker_turn',
                    arguments: { op: 'revert', turn_id: editPayload.turnId },
                });
                expect(JSON.parse(revOut.content[0].text).ok).toBe(true);

                const readAfter = await mcpClient.callTool({
                    name: 'luker_vfs_read',
                    arguments: { path: '/settings/global_variables.json' },
                });
                expect(readAfter.content[0].text).toContain('"greeting": "hello-boss"');
            } finally {
                await mcpClient.close();
                await mcpServer.close();
            }
        } finally {
            await srv.close();
        }
    });

    test('luker-cli two-step RFC 8628 auth login keeps secrets out of stdout and skill install writes harness SKILL.md', async () => {
        defaultDeviceAuthManager.clear();
        const srv = await startRealServer({ tmpRoot, enableAccounts: true });
        const configPath = path.join(localTmp, 'device-cli-config.json');
        const fakeHome = path.join(localTmp, 'fake-home');
        fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
        try {
            // Step 1: non-interactive AI starts device authorization
            const startRun = createCaptureIo();
            expect(await runCli(['auth', 'login', 'start', '--url', srv.baseUrl, '--json'], { ...startRun.io, configPath })).toBe(0);
            const startData = JSON.parse(startRun.getOut());
            expect(startData.status).toBe('pending');
            expect(startData.userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
            expect(startData.verificationUriComplete).toContain(`/device-auth?user_code=${encodeURIComponent(startData.userCode)}`);
            // device_code must never leak to stdout
            expect(startData.deviceCode).toBeUndefined();
            expect(startData.device_code).toBeUndefined();

            // Step 2: finish before browser approval returns exit code 2 (pending)
            const earlyFinish = createCaptureIo();
            expect(await runCli(['auth', 'login', 'finish', '--json'], { ...earlyFinish.io, configPath })).toBe(2);
            expect(JSON.parse(earlyFinish.getOut()).status).toBe('pending');

            // Step 3: browser user logs in as Boss and approves the user_code
            const jar = new Map();
            const absorb = (res) => {
                for (const raw of res.headers.getSetCookie()) {
                    const pair = raw.split(';')[0];
                    const eq = pair.indexOf('=');
                    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
                }
            };
            const jarHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

            const csrfRes = await fetch(`${srv.baseUrl}/csrf-token`);
            const csrfToken = (await csrfRes.json()).token;
            absorb(csrfRes);
            const loginRes = await fetch(`${srv.baseUrl}/__test/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Cookie: jarHeader(), 'x-csrf-token': csrfToken },
                body: JSON.stringify({ handle: 'boss' }),
            });
            expect(loginRes.ok).toBe(true);
            absorb(loginRes);

            const approveRes = await fetch(`${srv.baseUrl}/api/users/device-auth/approve`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Cookie: jarHeader(), 'x-csrf-token': csrfToken },
                body: JSON.stringify({ user_code: startData.userCode, label: 'Agent Harness' }),
            });
            expect(approveRes.ok).toBe(true);

            // Step 4: finish claims token silently and saves to 0600 config without printing secret
            const finishRun = createCaptureIo();
            expect(await runCli(['auth', 'login', 'finish', '--json'], { ...finishRun.io, configPath })).toBe(0);
            const finishText = finishRun.getOut();
            expect(finishText).not.toContain('lkr_');
            const finishData = JSON.parse(finishText);
            expect(finishData.ok).toBe(true);
            expect(finishData.handle).toBe('boss');
            expect(finishData.isAdmin).toBe(true);

            // Saved config now works transparently with no --token flag
            const envRun = createCaptureIo();
            expect(await runCli(['env', '--json'], { ...envRun.io, configPath })).toBe(0);
            expect(JSON.parse(envRun.getOut()).isAdmin).toBe(true);

            // Skill installer writes to ~/.agents and detected ~/.claude when --target all
            const installRun = createCaptureIo();
            expect(await runCli(['skill', 'install', '--target', 'all', '--json'], {
                ...installRun.io,
                configPath,
                homeDir: fakeHome,
            })).toBe(0);
            const installData = JSON.parse(installRun.getOut());
            expect(installData.installed.map((i) => i.target)).toEqual(['agents', 'claude']);
            const installedSkill = fs.readFileSync(path.join(fakeHome, '.claude', 'skills', 'luker-cli', 'SKILL.md'), 'utf8');
            expect(installedSkill).toContain('luker-cli auth login start');
        } finally {
            await srv.close();
        }
    });

    test('custom headers validate syntax, merge by precedence, and isolate across origins', () => {
        expect(parseHeaderFlags([
            'CF-Access-Client-Id: id-1',
            'cf-access-client-id: id-2',
            'CF-Access-Client-Secret: sec:with:colons',
        ])).toEqual({
            'cf-access-client-id': 'id-2',
            'CF-Access-Client-Secret': 'sec:with:colons',
        });

        expect(mergeHeaders(
            { 'CF-Access-Client-Id': 'saved', 'X-Keep': 'yes' },
            { 'cf-access-client-id': 'from-env' },
            { 'CF-Access-Client-Id': 'from-cli' },
        )).toEqual({
            'CF-Access-Client-Id': 'from-cli',
            'X-Keep': 'yes',
        });

        expect(() => parseHeaderFlags(['MissingColon'])).toThrow(/Invalid header/);
        expect(() => parseHeaderFlags(['Bad Name: val'])).toThrow(/Invalid HTTP header name/);
        expect(() => parseHeaderFlags(['X-Inject: ok\r\nEvil: 1'])).toThrow(/control characters/);
        expect(() => parseHeaderFlags(['X-Ctrl: ok\x07bell'])).toThrow(/control characters/);
        expect(() => parseHeaderFlags(['X-NonAscii: 中文'])).toThrow(/Latin-1/);
        expect(() => normalizeHeadersObject({ 'X-Num': 123 })).toThrow(/string value/);
        expect(() => parseEnvHeaders('{not-json')).toThrow(/Invalid JSON in LUKER_HEADERS/);

        const cfgPath = path.join(localTmp, 'origin-isolation-config.json');
        fs.writeFileSync(cfgPath, JSON.stringify({
            url: 'https://server-a.example.com',
            token: 'lkr_fake',
            headers: { 'CF-Access-Client-Secret': 'secret-a' },
        }), 'utf8');

        const missingUrlCfgPath = path.join(localTmp, 'missing-url-config.json');
        fs.writeFileSync(missingUrlCfgPath, JSON.stringify({
            headers: { 'CF-Access-Client-Secret': 'default-only-secret' },
        }), 'utf8');

        const malformedUrlCfgPath = path.join(localTmp, 'malformed-url-config.json');
        fs.writeFileSync(malformedUrlCfgPath, JSON.stringify({
            url: 'not-a-valid-url',
            headers: { 'CF-Access-Client-Secret': 'broken-url-secret' },
        }), 'utf8');

        const prevEnvHeaders = process.env.LUKER_HEADERS;
        try {
            delete process.env.LUKER_HEADERS;
            const sameOrigin = resolveCliConnection({ configPath: cfgPath, url: 'https://server-a.example.com' });
            expect(sameOrigin.headers).toEqual({ 'CF-Access-Client-Secret': 'secret-a' });

            // Switching to a different origin must never leak saved proxy headers, PAT token, or tabId
            const otherOrigin = resolveCliConnection({ configPath: cfgPath, url: 'https://server-b.example.com' });
            expect(otherOrigin.headers).toEqual({});
            expect(otherOrigin.token).toBe('');
            expect(otherOrigin.tabId).toBeNull();
            expect(sameOrigin.token).toBe('lkr_fake');

            // Missing saved.url scopes headers to DEFAULT_LUKER_URL only (fail closed for other origins)
            expect(resolveCliConnection({ configPath: missingUrlCfgPath }).headers).toEqual({
                'CF-Access-Client-Secret': 'default-only-secret',
            });
            expect(resolveCliConnection({ configPath: missingUrlCfgPath, url: 'https://other.example.com' }).headers).toEqual({});

            // Malformed saved.url fails closed without breaking explicit --url overrides
            expect(resolveCliConnection({ configPath: malformedUrlCfgPath, url: 'https://valid.example.com' }).headers).toEqual({});

            // LUKER_HEADERS env overlays saved headers, and CLI --header takes highest precedence
            process.env.LUKER_HEADERS = JSON.stringify({ 'CF-Access-Client-Secret': 'from-env', 'X-Env': '1' });
            const overlaid = resolveCliConnection({
                configPath: cfgPath,
                url: 'https://server-a.example.com',
                headers: ['X-Env: from-cli'],
            });
            expect(overlaid.headers).toEqual({
                'CF-Access-Client-Secret': 'from-env',
                'X-Env': 'from-cli',
            });
        } finally {
            if (prevEnvHeaders === undefined) {
                delete process.env.LUKER_HEADERS;
            } else {
                process.env.LUKER_HEADERS = prevEnvHeaders;
            }
        }
    });

    test('custom headers pass through Cloudflare Access-style reverse proxy across device auth, CLI, and MCP without leaking secrets', async () => {
        defaultDeviceAuthManager.clear();
        const backend = await startRealServer({ tmpRoot, enableAccounts: true });
        const configPath = path.join(localTmp, 'cf-proxy-config.json');
        const EXPECTED_ID = 'cf-client-id-test';
        const EXPECTED_SECRET = 'cf-client-secret-top-secret';

        // Fronting reverse proxy simulating Cloudflare Access:
        // requests without valid service token headers are 302-redirected to an HTML login page.
        const proxyApp = express();
        proxyApp.get('/cdn-cgi/access/login', (_req, res) => {
            res.setHeader('Www-Authenticate', 'Cloudflare-Access');
            res.type('text/html').status(200).send('<!DOCTYPE html><html><body>Cloudflare Access Sign In</body></html>');
        });
        proxyApp.use(async (req, res) => {
            const cfId = req.get('cf-access-client-id');
            const cfSecret = req.get('cf-access-client-secret');
            const isBrowserApprove = req.path === '/__test/login' || req.path === '/api/users/device-auth/approve' || req.path === '/csrf-token';
            if (!isBrowserApprove && (cfId !== EXPECTED_ID || cfSecret !== EXPECTED_SECRET)) {
                res.setHeader('Www-Authenticate', 'Cloudflare-Access');
                return res.redirect(302, '/cdn-cgi/access/login');
            }
            const chunks = [];
            for await (const c of req) chunks.push(c);
            const fwdHeaders = {};
            for (const [k, v] of Object.entries(req.headers)) {
                if (k.toLowerCase() === 'host' || k.toLowerCase() === 'content-length') continue;
                if (typeof v === 'string') fwdHeaders[k] = v;
            }
            const upstream = await fetch(`${backend.baseUrl}${req.originalUrl}`, {
                method: req.method,
                headers: fwdHeaders,
                ...(chunks.length > 0 && !['GET', 'HEAD'].includes(req.method) ? { body: Buffer.concat(chunks) } : {}),
            });
            res.status(upstream.status);
            upstream.headers.forEach((v, k) => {
                if (k.toLowerCase() !== 'transfer-encoding' && k.toLowerCase() !== 'content-length') {
                    res.setHeader(k, v);
                }
            });
            const setCookies = typeof upstream.headers.getSetCookie === 'function' ? upstream.headers.getSetCookie() : [];
            if (setCookies.length > 0) {
                res.setHeader('set-cookie', setCookies);
            }
            const ct = String(upstream.headers.get('content-type') || '');
            if (ct.includes('application/json')) {
                const text = (await upstream.text()).replaceAll(backend.baseUrl, proxyUrl);
                return res.send(text);
            }
            const buf = Buffer.from(await upstream.arrayBuffer());
            return res.send(buf);
        });

        const proxyServer = await new Promise((resolve) => {
            const s = http.createServer(proxyApp);
            s.listen(0, '127.0.0.1', () => resolve(s));
        });
        const proxyUrl = `http://127.0.0.1:${proxyServer.address().port}`;

        try {
            // 1. Without proxy headers, device auth fails with an actionable proxy diagnostic (not raw JSON syntax error)
            const blockedRun = createCaptureIo();
            expect(await runCli(['auth', 'login', 'start', '--url', proxyUrl, '--json'], { ...blockedRun.io, configPath })).toBe(1);
            expect(blockedRun.getErr()).toMatch(/Cloudflare Access|--header|LUKER_HEADERS/);
            expect(blockedRun.getErr()).not.toMatch(/Unexpected token '</);

            // 2. Two-step RFC 8628 login with -H passes proxy and saves headers into pending + final config
            const startRun = createCaptureIo();
            expect(await runCli([
                'auth', 'login', 'start',
                '--url', proxyUrl,
                '-H', `CF-Access-Client-Id: ${EXPECTED_ID}`,
                '-H', `CF-Access-Client-Secret: ${EXPECTED_SECRET}`,
                '--json',
            ], { ...startRun.io, configPath })).toBe(0);
            expect(startRun.getOut()).not.toContain(EXPECTED_SECRET);
            const startData = JSON.parse(startRun.getOut());

            // Browser user approves the code
            const jar = new Map();
            const absorb = (r) => {
                for (const raw of r.headers.getSetCookie()) {
                    const pair = raw.split(';')[0];
                    const eq = pair.indexOf('=');
                    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
                }
            };
            const jarHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
            const csrfRes = await fetch(`${proxyUrl}/csrf-token`);
            const csrfToken = (await csrfRes.json()).token;
            absorb(csrfRes);
            const loginRes = await fetch(`${proxyUrl}/__test/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Cookie: jarHeader(), 'x-csrf-token': csrfToken },
                body: JSON.stringify({ handle: 'boss' }),
            });
            expect(loginRes.ok).toBe(true);
            absorb(loginRes);
            const approveRes = await fetch(`${proxyUrl}/api/users/device-auth/approve`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Cookie: jarHeader(), 'x-csrf-token': csrfToken },
                body: JSON.stringify({ user_code: startData.userCode, label: 'CF Proxy CLI' }),
            });
            expect(approveRes.ok).toBe(true);

            // Finish reuses pending headers without needing -H again, persists headers, never leaks secret
            const finishRun = createCaptureIo();
            expect(await runCli(['auth', 'login', 'finish', '--json'], { ...finishRun.io, configPath })).toBe(0);
            const finishOut = finishRun.getOut();
            expect(finishOut).not.toContain(EXPECTED_SECRET);
            expect(finishOut).not.toContain('lkr_');
            const finishData = JSON.parse(finishOut);
            expect(finishData.ok).toBe(true);
            expect(finishData.headerNames).toEqual(['CF-Access-Client-Id', 'CF-Access-Client-Secret']);

            // 3. Subsequent CLI & auth status & MCP print-config work transparently without re-passing -H
            const statusRun = createCaptureIo();
            expect(await runCli(['auth', 'status', '--json'], { ...statusRun.io, configPath })).toBe(0);
            expect(statusRun.getOut()).not.toContain(EXPECTED_SECRET);
            const statusData = JSON.parse(statusRun.getOut());
            expect(statusData.isAdmin).toBe(true);
            expect(statusData.headerNames).toEqual(['CF-Access-Client-Id', 'CF-Access-Client-Secret']);

            const mcpCfgRun = createCaptureIo();
            expect(await runCli(['mcp', 'print-config', '--include-env'], { ...mcpCfgRun.io, configPath })).toBe(0);
            expect(mcpCfgRun.getOut()).not.toContain(EXPECTED_SECRET);
            const mcpCfg = JSON.parse(mcpCfgRun.getOut());
            expect(JSON.parse(mcpCfg.mcpServers.luker.env.LUKER_HEADERS)).toEqual({
                'CF-Access-Client-Id': '<CF-Access-Client-Id>',
                'CF-Access-Client-Secret': '<CF-Access-Client-Secret>',
            });

            // 4. Bearer token is never overridden by custom Authorization header, and MCP server forwards headers
            const savedCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            const mcpLukerClient = createLukerClient({
                url: proxyUrl,
                token: savedCfg.token,
                headers: {
                    ...savedCfg.headers,
                    Authorization: 'Basic should-not-override-bearer',
                },
            });
            const mcpServer = createLukerMcpServer({ client: mcpLukerClient, version: '1.0.0-test' });
            const mcpClient = new Client({ name: 'cf-proxy-mcp', version: '1.0.0' });
            const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
            await Promise.all([mcpServer.connect(sTrans), mcpClient.connect(cTrans)]);
            try {
                const envRes = await mcpClient.readResource({ uri: 'luker://env' });
                expect(JSON.parse(envRes.contents[0].text).isAdmin).toBe(true);
            } finally {
                await mcpClient.close();
                await mcpServer.close();
            }

            // 5. LUKER_HEADERS env var works standalone without saved config headers, and api -H preserves Content-Type
            const envOnlyCfgPath = path.join(localTmp, 'env-only-config.json');
            const prevEnvHeaders = process.env.LUKER_HEADERS;
            try {
                process.env.LUKER_HEADERS = JSON.stringify({
                    'CF-Access-Client-Id': EXPECTED_ID,
                    'CF-Access-Client-Secret': EXPECTED_SECRET,
                });
                const envHeaderRun = createCaptureIo();
                expect(await runCli(['env', '--url', proxyUrl, '--token', savedCfg.token, '--json'], { ...envHeaderRun.io, configPath: envOnlyCfgPath })).toBe(0);
                expect(JSON.parse(envHeaderRun.getOut()).isAdmin).toBe(true);

                // Per-command -H on `api` (e.g. non-JSON Content-Type) overlays saved/env headers without dropping them
                let observedCt = '';
                let observedCfId = '';
                let observedRawBody = '';
                const customCtRun = createCaptureIo();
                expect(await runCli([
                    'api', 'POST', '/api/custom-plain',
                    '--url', proxyUrl,
                    '--token', savedCfg.token,
                    '-H', 'Content-Type: text/plain',
                    '-d', 'hello raw text',
                ], {
                    ...customCtRun.io,
                    configPath: envOnlyCfgPath,
                    fetchFn: async (_u, init) => {
                        observedCt = init.headers['Content-Type'] || init.headers['content-type'] || '';
                        observedCfId = init.headers['CF-Access-Client-Id'] || '';
                        observedRawBody = String(init.body ?? '');
                        return new Response(JSON.stringify({ ok: true }), {
                            status: 200,
                            headers: { 'Content-Type': 'application/json' },
                        });
                    },
                })).toBe(0);
                expect(observedCt).toBe('text/plain');
                expect(observedCfId).toBe(EXPECTED_ID);
                expect(observedRawBody).toBe('hello raw text');
            } finally {
                if (prevEnvHeaders === undefined) {
                    delete process.env.LUKER_HEADERS;
                } else {
                    process.env.LUKER_HEADERS = prevEnvHeaders;
                }
            }

            // 6. buildMcpConfigSnippet helper omits LUKER_HEADERS when no headers are configured
            const plainSnippet = buildMcpConfigSnippet({ url: proxyUrl, includeEnv: true });
            expect(plainSnippet.mcpServers.luker.env.LUKER_HEADERS).toBeUndefined();

            // 7. auth logout removes both token and saved headers
            const logoutRun = createCaptureIo();
            expect(await runCli(['auth', 'logout', '--json'], { ...logoutRun.io, configPath })).toBe(0);
            const afterLogout = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            expect(afterLogout.token).toBeUndefined();
            expect(afterLogout.headers).toBeUndefined();

            // 8. `api` fails cleanly (not exit 0 with raw HTML) when blocked by same-origin proxy login redirect
            const blockedApiRun = createCaptureIo();
            expect(await runCli(['api', 'GET', '/api/users/me', '--url', proxyUrl, '--token', savedCfg.token], { ...blockedApiRun.io, configPath })).toBe(1);
            expect(blockedApiRun.getErr()).toMatch(/--header|LUKER_HEADERS/);
            expect(blockedApiRun.getOut()).toBe('');

            // 9. `auth login` uses LUKER_HEADERS for the login request without persisting env secrets to disk,
            //    and `--clear-headers` replaces/removes previously saved headers without requiring logout
            const envNoPersistCfg = path.join(localTmp, 'env-no-persist-config.json');
            const prevEnvHeadersForLogin = process.env.LUKER_HEADERS;
            try {
                process.env.LUKER_HEADERS = JSON.stringify({
                    'CF-Access-Client-Id': EXPECTED_ID,
                    'CF-Access-Client-Secret': EXPECTED_SECRET,
                });
                const envLoginRun = createCaptureIo();
                expect(await runCli([
                    'auth', 'login',
                    '--url', proxyUrl,
                    '--token', savedCfg.token,
                    '--json',
                ], { ...envLoginRun.io, configPath: envNoPersistCfg })).toBe(0);
                const envLoginDisk = JSON.parse(fs.readFileSync(envNoPersistCfg, 'utf8'));
                expect(envLoginDisk.token).toBe(savedCfg.token);
                expect(envLoginDisk.headers).toBeUndefined();

                // Save explicit headers including a stale key, then clear/replace with --clear-headers
                const saveStaleRun = createCaptureIo();
                expect(await runCli([
                    'auth', 'login',
                    '--url', proxyUrl,
                    '--token', savedCfg.token,
                    '-H', `CF-Access-Client-Id: ${EXPECTED_ID}`,
                    '-H', `CF-Access-Client-Secret: ${EXPECTED_SECRET}`,
                    '-H', 'X-Stale-Header: old',
                    '--json',
                ], { ...saveStaleRun.io, configPath: envNoPersistCfg })).toBe(0);
                expect(JSON.parse(fs.readFileSync(envNoPersistCfg, 'utf8')).headers).toEqual({
                    'CF-Access-Client-Id': EXPECTED_ID,
                    'CF-Access-Client-Secret': EXPECTED_SECRET,
                    'X-Stale-Header': 'old',
                });

                const clearHeadersRun = createCaptureIo();
                expect(await runCli([
                    'auth', 'login',
                    '--url', proxyUrl,
                    '--token', savedCfg.token,
                    '--clear-headers',
                    '-H', `CF-Access-Client-Id: ${EXPECTED_ID}`,
                    '-H', `CF-Access-Client-Secret: ${EXPECTED_SECRET}`,
                    '--json',
                ], { ...clearHeadersRun.io, configPath: envNoPersistCfg })).toBe(0);
                expect(JSON.parse(fs.readFileSync(envNoPersistCfg, 'utf8')).headers).toEqual({
                    'CF-Access-Client-Id': EXPECTED_ID,
                    'CF-Access-Client-Secret': EXPECTED_SECRET,
                });
            } finally {
                if (prevEnvHeadersForLogin === undefined) {
                    delete process.env.LUKER_HEADERS;
                } else {
                    process.env.LUKER_HEADERS = prevEnvHeadersForLogin;
                }
            }
        } finally {
            await new Promise((resolve) => proxyServer.close(resolve));
            await backend.close();
        }
    });

    test('blocks cross-origin 302 redirects before forwarding custom headers, diagnoses 403 HTML gates, and isolates CSRF handshake Content-Type', async () => {
        // 1. Cross-origin redirect target (localhost vs 127.0.0.1) must NEVER receive custom secret headers
        let crossOriginHits = 0;
        const externalTarget = http.createServer((_req, res) => {
            crossOriginHits += 1;
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<html>External IdP</html>');
        });
        await new Promise((resolve) => externalTarget.listen(0, '127.0.0.1', resolve));
        const externalPort = externalTarget.address().port;

        // Edge server simulating cross-origin redirect and direct 403 HTML rejection
        const observedCsrfHeaders = [];
        const observedFormContentTypes = [];
        const edgeServer = http.createServer((req, res) => {
            if (req.url === '/.well-known/oauth-authorization-server' || req.url === '/api/redirect-cross') {
                res.writeHead(302, { Location: `http://localhost:${externalPort}/login?secret_state=do-not-print` });
                res.end();
                return;
            }
            if (req.url === '/api/denied-html') {
                res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end('<!DOCTYPE html><html><body>Access Denied by Edge Proxy</body></html>');
                return;
            }
            if (req.url === '/csrf-token') {
                observedCsrfHeaders.push({ ...req.headers });
                res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'sid=abc123; Path=/' });
                res.end(JSON.stringify({ token: 'csrf-ok' }));
                return;
            }
            if (req.url === '/api/echo-post') {
                observedFormContentTypes.push(String(req.headers['content-type'] || ''));
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, contentType: req.headers['content-type'] || '' }));
                return;
            }
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'not_found' }));
        });
        await new Promise((resolve) => edgeServer.listen(0, '127.0.0.1', resolve));
        const edgeUrl = `http://127.0.0.1:${edgeServer.address().port}`;

        try {
            const client = createLukerClient({
                url: edgeUrl,
                token: 'lkr_test_token',
                headers: {
                    'CF-Access-Client-Id': 'id-secret-test',
                    'CF-Access-Client-Secret': 'must-never-leak-cross-origin',
                },
            });

            // Cross-origin 302 on OAuth discovery fails without ever contacting externalTarget and strips query string
            let discoveryErr = null;
            try {
                await client.discoverOAuthServer();
            } catch (err) {
                discoveryErr = err;
            }
            expect(discoveryErr).not.toBeNull();
            expect(discoveryErr.code).toBe('proxy_auth_required');
            expect(discoveryErr.message).toContain(`http://localhost:${externalPort}/login`);
            expect(discoveryErr.message).not.toContain('do-not-print');
            expect(crossOriginHits).toBe(0);

            // Cross-origin 302 on client.api() also aborts before contacting externalTarget
            let apiRedirectErr = null;
            try {
                await client.api('GET', '/api/redirect-cross');
            } catch (err) {
                apiRedirectErr = err;
            }
            expect(apiRedirectErr).not.toBeNull();
            expect(apiRedirectErr.code).toBe('proxy_auth_required');
            expect(crossOriginHits).toBe(0);

            // Direct 403 HTML rejection gives concise proxy_auth_required without dumping raw HTML
            let deniedErr = null;
            try {
                await client.api('GET', '/api/denied-html');
            } catch (err) {
                deniedErr = err;
            }
            expect(deniedErr).not.toBeNull();
            expect(deniedErr.code).toBe('proxy_auth_required');
            expect(deniedErr.message).toMatch(/--header|LUKER_HEADERS/);
            expect(deniedErr.message).not.toContain('<!DOCTYPE html>');

            // Loopback CSRF handshake strips Content-Type from defaultHeaders while preserving proxy auth headers,
            // and FormData requests keep their auto-generated multipart boundary
            const loopbackClient = createLukerClient({
                url: edgeUrl,
                token: '',
                headers: {
                    'X-Proxy-Key': 'proxy-ok',
                    'Content-Type': 'text/plain',
                },
            });
            const plainRes = await loopbackClient.api('POST', '/api/echo-post', { body: 'hello' });
            expect(plainRes.contentType).toBe('text/plain');
            expect(observedCsrfHeaders).toHaveLength(1);
            expect(observedCsrfHeaders[0]['x-proxy-key']).toBe('proxy-ok');
            expect(observedCsrfHeaders[0]['content-type']).toBeUndefined();

            const form = new FormData();
            form.append('field', 'value');
            const formRes = await loopbackClient.api('POST', '/api/echo-post', { body: form });
            expect(formRes.contentType).toMatch(/^multipart\/form-data;\s*boundary=/i);
        } finally {
            await new Promise((resolve) => edgeServer.close(resolve));
            await new Promise((resolve) => externalTarget.close(resolve));
        }
    });

    test('CLI/MCP auto-record writes with source tags (including multi-file bash), MCP rejects missing turn_id/content, and CLI enforces strict subcommands + loopback multi-user login + --clear-headers reuse', async () => {
        defaultDeviceAuthManager.clear();
        const singleSrv = await startRealServer({ tmpRoot, enableAccounts: false });
        const multiSrv = await startRealServer({ tmpRoot, enableAccounts: true });
        const configPath = path.join(localTmp, 'block5-config.json');

        try {
            // 1. Standalone CLI edit auto-creates & finalizes a CLI-tagged undoable turn
            const autoEditRun = createCaptureIo();
            expect(await runCli([
                'edit', '/settings/global_variables.json',
                '--old', '"greeting": "hello-default-user"',
                '--new', '"greeting": "auto-cli-edit"',
                '--url', singleSrv.baseUrl,
                '--json',
            ], { ...autoEditRun.io, configPath })).toBe(0);
            const autoEditOut = JSON.parse(autoEditRun.getOut());
            expect(autoEditOut.ok).toBe(true);
            expect(autoEditOut.turnId).toMatch(/^auto_/);

            const listTurnsRun = createCaptureIo();
            expect(await runCli(['tx', 'list', '--url', singleSrv.baseUrl, '--json'], { ...listTurnsRun.io, configPath })).toBe(0);
            const listedTurns = JSON.parse(listTurnsRun.getOut()).turns;
            const autoTurn = listedTurns.find(t => t.turnId === autoEditOut.turnId);
            expect(autoTurn).toMatchObject({
                turnId: autoEditOut.turnId,
                source: 'cli',
                status: 'finalized',
            });

            // Undo the auto-recorded turn
            const undoAutoRun = createCaptureIo();
            expect(await runCli(['undo', autoEditOut.turnId, '--url', singleSrv.baseUrl, '--json'], { ...undoAutoRun.io, configPath })).toBe(0);
            expect(JSON.parse(undoAutoRun.getOut()).ok).toBe(true);

            // 2. MCP server: missing turn_id on summary & missing content on write fail explicitly,
            //    standalone edit and multi-file bash auto-record source="mcp" turns returning turnId
            const mcpLukerClient = createLukerClient({
                url: singleSrv.baseUrl,
                sessionId: 'luker-mcp',
                source: 'mcp',
            });
            const mcpServer = createLukerMcpServer({ client: mcpLukerClient, version: '1.0.0-test' });
            const mcpClient = new Client({ name: 'block5-mcp-test', version: '1.0.0' });
            const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
            await Promise.all([mcpServer.connect(sTrans), mcpClient.connect(cTrans)]);
            try {
                const badSummary = await mcpClient.callTool({
                    name: 'luker_turn',
                    arguments: { op: 'summary' },
                });
                expect(badSummary.isError).toBe(true);
                expect(badSummary.content[0].text).toMatch(/turn_id is required/i);

                const badWrite = await mcpClient.callTool({
                    name: 'luker_vfs_write',
                    arguments: { op: 'write', path: '/scratch/empty-guard.txt' },
                });
                expect(badWrite.isError).toBe(true);
                expect(badWrite.content[0].text).toMatch(/content/i);

                // Standalone MCP edit -> auto-turn with source='mcp'
                const mcpAutoEdit = await mcpClient.callTool({
                    name: 'luker_vfs_edit',
                    arguments: {
                        path: '/settings/global_variables.json',
                        old_string: '"greeting": "hello-default-user"',
                        new_string: '"greeting": "auto-mcp-edit"',
                    },
                });
                expect(mcpAutoEdit.isError).not.toBe(true);
                const mcpAutoRes = JSON.parse(mcpAutoEdit.content[0].text);
                expect(mcpAutoRes.turnId).toMatch(/^auto_/);

                const mcpTurnsAfterAuto = await mcpLukerClient.listTurns();
                expect(mcpTurnsAfterAuto.turns.find(t => t.turnId === mcpAutoRes.turnId)).toMatchObject({
                    source: 'mcp',
                    status: 'finalized',
                });

                // Single MCP bash mutating multiple persistent files groups them into one atomic turn
                const mcpBashMulti = await mcpClient.callTool({
                    name: 'luker_vfs_bash',
                    arguments: {
                        command: [
                            'cat <<\'EOF\' > /scratch/vars.json',
                            '{"greeting":"bash-multi-mcp"}',
                            'EOF',
                            'cat <<\'EOF\' > /scratch/skill.md',
                            '---',
                            'name: bash-multi',
                            'description: Multi',
                            '---',
                            'Body',
                            'EOF',
                            'cp /scratch/vars.json /settings/global_variables.json && cp /scratch/skill.md /skills/global/bash-multi/SKILL.md',
                        ].join('\n'),
                    },
                });
                expect(mcpBashMulti.isError ? mcpBashMulti.content[0]?.text : null).toBeNull();
                const bashMultiRes = JSON.parse(mcpBashMulti.content[0].text);
                expect(bashMultiRes.turnId).toMatch(/^auto_/);

                const multiSummary = await mcpClient.callTool({
                    name: 'luker_turn',
                    arguments: { op: 'summary', turn_id: bashMultiRes.turnId },
                });
                expect(multiSummary.isError).not.toBe(true);
                expect(JSON.parse(multiSummary.content[0].text).changes).toHaveLength(2);

                const multiRevert = await mcpClient.callTool({
                    name: 'luker_turn',
                    arguments: { op: 'revert', turn_id: bashMultiRes.turnId },
                });
                expect(JSON.parse(multiRevert.content[0].text).ok).toBe(true);
            } finally {
                await mcpClient.close();
                await mcpServer.close();
            }

            // 3. Unknown subcommands exit 1 instead of silently succeeding
            for (const badArgv of [['tx', 'bogus'], ['auth', 'bogus'], ['skill', 'bogus']]) {
                const run = createCaptureIo();
                expect(await runCli(badArgv, { ...run.io, configPath })).toBe(1);
            }

            // 4. perf frontend exits 1 on { ok: false } and logs -n 0 outputs empty content
            const origPageAction = singleSrv.hub.requestPageAction.bind(singleSrv.hub);
            singleSrv.hub.requestPageAction = async (_h, { action }) => {
                if (action === 'perf_report') return { ok: false, error: 'no_page' };
                return origPageAction(_h, { action });
            };
            const perfFailRun = createCaptureIo();
            expect(await runCli(['perf', 'frontend', '--url', singleSrv.baseUrl, '--json'], { ...perfFailRun.io, configPath })).toBe(1);

            const zeroLogsRun = createCaptureIo();
            expect(await runCli(['logs', 'server', '-n', '0', '--url', singleSrv.baseUrl, '--json'], { ...zeroLogsRun.io, configPath })).toBe(0);
            expect(JSON.parse(zeroLogsRun.getOut()).content).toBe('');

            // 5. Loopback multi-user server (returns 403 without token) seamlessly falls back to RFC 8628 Device Auth
            const multiCfg = path.join(localTmp, 'multi-loopback-config.json');
            const multiStartController = new AbortController();
            const multiLoginRun = createCaptureIo();
            // Abort immediately after device auth link is printed to stderr (proving it reached Device Auth instead of failing on 403!)
            multiLoginRun.io.stderr.on('data', (chunk) => {
                if (chunk.toString('utf8').includes('Waiting for approval')) {
                    multiStartController.abort();
                }
            });
            const multiCode = await runCli(['auth', 'login', '--url', multiSrv.baseUrl], {
                ...multiLoginRun.io,
                configPath: multiCfg,
                signal: multiStartController.signal,
            });
            expect(multiCode).toBe(1); // aborted after entering device auth
            expect(multiLoginRun.getErr()).toContain('Open this link in your browser');

            // 6. `--clear-headers` reuses saved same-origin PAT without requiring `--token` or re-login
            const bossPat = await createApiToken('boss', { label: 'clear-headers-reuse' });
            const reuseCfg = path.join(localTmp, 'reuse-clear-headers.json');
            fs.writeFileSync(reuseCfg, JSON.stringify({
                url: multiSrv.baseUrl,
                token: bossPat.token,
                headers: { 'X-Old-Proxy': 'stale' },
            }), 'utf8');
            const clearReuseRun = createCaptureIo();
            expect(await runCli(['auth', 'login', '--clear-headers', '--json'], { ...clearReuseRun.io, configPath: reuseCfg })).toBe(0);
            const clearedDisk = JSON.parse(fs.readFileSync(reuseCfg, 'utf8'));
            expect(clearedDisk.token).toBe(bossPat.token);
            expect(clearedDisk.headers).toBeUndefined();
        } finally {
            await singleSrv.close();
            await multiSrv.close();
        }
    });

    test('CLI and MCP report outdated CLI versions and stale installed harness skills without polluting stdout', async () => {
        expect(compareSemver('2.10.0', '2.11.0')).toBe(-1);
        expect(compareSemver('2.11.0-rc.1', '2.11.0-rc.2')).toBe(-1);
        expect(compareSemver('2.11.0-RC.1', '2.11.0-rc.1')).toBe(-1);
        expect(compareSemver('2.11.0-beta10', '2.11.0-beta2')).toBe(-1);
        expect(compareSemver('2.11.0-beta.2', '2.11.0-beta.10')).toBe(-1);
        expect(compareSemver('2.11.0-rc.2', '2.11.0')).toBe(-1);
        expect(compareSemver('2.11.0-rc.2', '2.11.0-rc.2.dev.20261230.42.g8d9ac4c')).toBe(-1);
        expect(compareSemver('2.11.0-rc.2.dev.20261230.42.g8d9ac4c', '2.11.0-rc.2.dev.20261230.43.g1234567')).toBe(-1);
        expect(compareSemver('2.11.0-rc.2.dev.20261230.43.g1234567', '2.11.0-rc.3')).toBe(-1);
        expect(compareSemver('2.11.0', '2.11.0')).toBe(0);
        expect(compareSemver('2.12.0', '2.11.0')).toBe(1);
        expect(compareSemver('not-semver', '2.11.0')).toBeNull();

        expect(resolveCliInstallCommand('2.11.0')).toBe('npm i -g @funnycups/luker-cli');
        expect(resolveCliInstallCommand('2.11.0-rc.2')).toBe('npm i -g @funnycups/luker-cli@rc');
        expect(resolveCliInstallCommand('2.11.0-rc.2.dev.20261230.43.g1234567')).toBe('npm i -g @funnycups/luker-cli@dev');
        expect(resolveCliInstallCommand('2.11.1-0.dev.20261230.43.g1234567')).toBe('npm i -g @funnycups/luker-cli@dev');
        expect(formatUpdateNotices({
            cliVersion: '2.11.0-rc.2.dev.20261230.42.g8d9ac4c',
            serverVersion: '2.11.0-rc.2.dev.20261230.43.g1234567',
        })[0]).toContain('npm i -g @funnycups/luker-cli@dev');
        for (const [lower, higher] of [
            ['2.11.0-RC.1', '2.11.0-rc.1'],
            ['2.11.0-beta10', '2.11.0-beta2'],
            ['2.11.0-beta.2', '2.11.0-beta.10'],
        ]) {
            expect(formatUpdateNotices({ cliVersion: lower, serverVersion: higher })).toHaveLength(1);
            expect(formatUpdateNotices({ cliVersion: higher, serverVersion: lower })).toEqual([]);
        }

        const srv = await startRealServer({ tmpRoot, enableAccounts: false });
        const configPath = path.join(localTmp, 'update-notice-config.json');
        const fakeHome = path.join(localTmp, 'update-home');
        const fakeCwd = path.join(localTmp, 'update-project');
        const staleClaudeSkill = path.join(fakeHome, '.claude', 'skills', 'luker-cli', 'SKILL.md');
        fs.mkdirSync(path.dirname(staleClaudeSkill), { recursive: true });
        fs.mkdirSync(fakeCwd, { recursive: true });
        fs.writeFileSync(staleClaudeSkill, '# outdated old skill\n', 'utf8');

        try {
            // Older CLI + stale installed skill -> clean JSON stdout + actionable stderr notices
            const envRun = createCaptureIo();
            expect(await runCli(['env', '--url', srv.baseUrl, '--json'], {
                ...envRun.io,
                configPath,
                homeDir: fakeHome,
                cwd: fakeCwd,
                cliVersion: '1.0.0',
                env: {},
            })).toBe(0);

            const envOut = JSON.parse(envRun.getOut());
            expect(typeof envOut.serverVersion).toBe('string');
            expect(envOut.serverVersion.length).toBeGreaterThan(0);
            expect(envOut.cliVersion).toBe('1.0.0');
            expect(envOut.cliUpdateAvailable).toBe(true);
            expect(envOut.outdatedSkills).toEqual([{ target: 'claude', path: path.resolve(staleClaudeSkill) }]);

            const errText = envRun.getErr();
            expect(errText).toContain('luker-cli 1.0.0 is older than Luker server');
            expect(errText).toContain(resolveCliInstallCommand(envOut.serverVersion));
            expect(errText).toContain('Installed luker-cli skill is outdated');
            expect(errText).toContain('luker-cli skill install --target claude');

            // Non-env command (ls) also picks up X-Luker-Version header and emits notices to stderr only
            const lsRun = createCaptureIo();
            expect(await runCli(['ls', '/', '--url', srv.baseUrl, '--json'], {
                ...lsRun.io,
                configPath,
                homeDir: fakeHome,
                cwd: fakeCwd,
                cliVersion: '1.0.0',
                env: {},
            })).toBe(0);
            expect(Array.isArray(JSON.parse(lsRun.getOut()).entries)).toBe(true);
            expect(lsRun.getErr()).toContain('luker-cli 1.0.0 is older than Luker server');
            expect(lsRun.getErr()).toContain('Installed luker-cli skill is outdated');

            // Failed server call (4xx with X-Luker-Version header) emits Hint notices after Error on stderr
            const failApiRun = createCaptureIo();
            expect(await runCli(['read', '/settings/does-not-exist-xyz.json', '--url', srv.baseUrl], {
                ...failApiRun.io,
                configPath,
                homeDir: fakeHome,
                cwd: fakeCwd,
                cliVersion: '1.0.0',
                env: {},
            })).toBe(1);
            expect(failApiRun.getErr()).toContain('Error:');
            expect(failApiRun.getErr()).toContain('Hint: luker-cli 1.0.0 is older than Luker server');
            expect(failApiRun.getErr()).toContain('Hint: Installed luker-cli skill is outdated');

            // Failed local argument parsing (e.g. invoking an invalid subcommand from a stale skill) still hints stale skill
            const failArgRun = createCaptureIo();
            expect(await runCli(['tx', 'bogus'], {
                ...failArgRun.io,
                configPath,
                homeDir: fakeHome,
                cwd: fakeCwd,
                cliVersion: '1.0.0',
                env: {},
            })).toBe(1);
            expect(failArgRun.getErr()).toContain('Error:');
            expect(failArgRun.getErr()).toContain('Hint: Installed luker-cli skill is outdated');

            // LUKER_NO_UPDATE_NOTICE=1 suppresses stderr notices while keeping env JSON intact
            const quietRun = createCaptureIo();
            expect(await runCli(['env', '--url', srv.baseUrl, '--json'], {
                ...quietRun.io,
                configPath,
                homeDir: fakeHome,
                cwd: fakeCwd,
                cliVersion: '1.0.0',
                env: { LUKER_NO_UPDATE_NOTICE: '1' },
            })).toBe(0);
            expect(JSON.parse(quietRun.getOut()).cliUpdateAvailable).toBe(true);
            expect(quietRun.getErr()).toBe('');

            // MCP luker://env resource also exposes cliVersion, serverVersion, cliUpdateAvailable, outdatedSkills
            const lukerClient = createLukerClient({ url: srv.baseUrl });
            const mcpServer = createLukerMcpServer({
                client: lukerClient,
                version: '1.0.0',
                homeDir: fakeHome,
                cwd: fakeCwd,
            });
            const mcpClient = new Client({ name: 'update-notice-mcp', version: '1.0.0' });
            const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
            await Promise.all([mcpServer.connect(sTrans), mcpClient.connect(cTrans)]);
            try {
                const envRes = await mcpClient.readResource({ uri: 'luker://env' });
                const mcpEnv = JSON.parse(envRes.contents[0].text);
                expect(mcpEnv.serverVersion).toBe(envOut.serverVersion);
                expect(mcpEnv.cliVersion).toBe('1.0.0');
                expect(mcpEnv.cliUpdateAvailable).toBe(true);
                expect(mcpEnv.outdatedSkills).toEqual([{ target: 'claude', path: path.resolve(staleClaudeSkill) }]);
            } finally {
                await mcpClient.close();
                await mcpServer.close();
            }

            // Running `skill install --target claude` updates the file and clears the skill notice
            const installRun = createCaptureIo();
            expect(await runCli(['skill', 'install', '--target', 'claude', '--json'], {
                ...installRun.io,
                configPath,
                homeDir: fakeHome,
                cwd: fakeCwd,
                env: {},
            })).toBe(0);
            expect(installRun.getErr()).toBe('');

            const afterInstallRun = createCaptureIo();
            expect(await runCli(['env', '--url', srv.baseUrl, '--json'], {
                ...afterInstallRun.io,
                configPath,
                homeDir: fakeHome,
                cwd: fakeCwd,
                cliVersion: envOut.serverVersion,
                env: {},
            })).toBe(0);
            const afterEnv = JSON.parse(afterInstallRun.getOut());
            expect(afterEnv.cliUpdateAvailable).toBe(false);
            expect(afterEnv.outdatedSkills).toEqual([]);
            expect(afterInstallRun.getErr()).toBe('');
        } finally {
            await srv.close();
        }
    });
});
