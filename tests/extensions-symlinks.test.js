import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import cookieSession from 'cookie-session';
import express from 'express';
import storage from 'node-persist';
import { ensureRun, trackScope } from './harness/jest-run.js';

process.env.SILLYTAVERN_GIT_BACKEND = 'auto';
process.env.SILLYTAVERN_EXTENSIONS_ENABLED = 'true';

const originalCwd = process.cwd();
beforeAll(() => process.chdir(path.resolve(originalCwd, '..')));
afterAll(() => process.chdir(originalCwd));

function probeSymlinkSupport() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-symlink-probe-'));
    try {
        fs.writeFileSync(path.join(dir, 'target'), 'ok');
        fs.symlinkSync(path.join(dir, 'target'), path.join(dir, 'link'));
        return true;
    } catch {
        return false;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function probeGitHttpTools() {
    if (process.platform === 'win32') {
        return false;
    }
    try {
        execFileSync('python3', ['--version'], { stdio: 'ignore' });
        execFileSync('git', ['--version'], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
}

async function waitForUrl(url) {
    for (let i = 0; i < 50; i++) {
        try {
            const probe = await fetch(url);
            if (probe.ok) {
                return;
            }
        } catch {
            // retry until server is ready
        }
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out waiting for ${url}`);
}

const describeWithSymlinks = probeSymlinkSupport() ? describe : describe.skip;
const describeWithGitHttp = (probeSymlinkSupport() && probeGitHttpTools()) ? describe : describe.skip;

describe('resolveExtensionFile and noSymlinkFs', () => {
    let tmpDir;
    /** @type {typeof import('../src/util.js').resolveExtensionFile} */
    let resolveExtensionFile;
    /** @type {typeof import('../src/git/client.js').noSymlinkFs} */
    let noSymlinkFs;

    beforeAll(async () => {
        ({ resolveExtensionFile } = await import('../src/util.js'));
        ({ noSymlinkFs } = await import('../src/git/client.js'));
    });

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-ext-resolve-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('resolves regular files and distinguishes missing from forbidden paths', () => {
        const extRoot = path.join(tmpDir, 'extensions');
        fs.mkdirSync(path.join(extRoot, 'demo', 'dist'), { recursive: true });
        fs.writeFileSync(path.join(extRoot, 'demo', 'dist', 'index.js'), 'export {};');
        fs.writeFileSync(path.join(extRoot, 'stray.js'), '');

        const ok = resolveExtensionFile(extRoot, 'demo/dist/index.js');
        expect(ok.status).toBe('ok');
        expect(ok.path).toBe(fs.realpathSync(path.join(extRoot, 'demo', 'dist', 'index.js')));

        expect(resolveExtensionFile(extRoot, 'unknown-ext/index.js')).toEqual({ status: 'missing' });
        expect(resolveExtensionFile(extRoot, 'demo/missing.js')).toEqual({ status: 'missing' });
        expect(resolveExtensionFile(extRoot, 'nonexistent')).toEqual({ status: 'missing' });
        expect(resolveExtensionFile(extRoot, 'stray.js')).toEqual({ status: 'forbidden' });
        expect(resolveExtensionFile(extRoot, 'demo/dist')).toEqual({ status: 'forbidden' });
        expect(resolveExtensionFile(extRoot, '../outside.js')).toEqual({ status: 'forbidden' });
        expect(resolveExtensionFile(extRoot, 'demo/../../outside.js')).toEqual({ status: 'forbidden' });

        fs.mkdirSync(path.join(extRoot, 'demo', '.git'), { recursive: true });
        fs.writeFileSync(path.join(extRoot, 'demo', '.git', 'config'), '[remote "origin"]\n\turl = https://user:secret@example.com/repo.git\n');
        fs.writeFileSync(path.join(extRoot, 'demo', '.env'), 'SECRET=1');
        fs.writeFileSync(path.join(extRoot, 'demo', 'dist', '.hidden.js'), 'export {};');
        fs.mkdirSync(path.join(extRoot, '.hidden-ext'), { recursive: true });
        fs.writeFileSync(path.join(extRoot, '.hidden-ext', 'index.js'), 'export {};');

        expect(resolveExtensionFile(extRoot, 'demo/.git/config')).toEqual({ status: 'forbidden' });
        expect(resolveExtensionFile(extRoot, 'demo/.env')).toEqual({ status: 'forbidden' });
        expect(resolveExtensionFile(extRoot, 'demo/dist/.hidden.js')).toEqual({ status: 'forbidden' });
        expect(resolveExtensionFile(extRoot, '.hidden-ext/index.js')).toEqual({ status: 'forbidden' });

        // Host directories above the extensions root may legitimately start with a dot (e.g. ~/.config/luker).
        const dotAncestorRoot = path.join(tmpDir, '.config', 'luker', 'extensions');
        fs.mkdirSync(path.join(dotAncestorRoot, 'demo'), { recursive: true });
        fs.writeFileSync(path.join(dotAncestorRoot, 'demo', 'index.js'), 'export const ok = true;');
        expect(resolveExtensionFile(dotAncestorRoot, 'demo/index.js')).toEqual({
            status: 'ok',
            path: fs.realpathSync(path.join(dotAncestorRoot, 'demo', 'index.js')),
        });
    });

    test('noSymlinkFs creates missing parent directories before writing link target text', async () => {
        const asyncFile = path.join(tmpDir, 'a', 'b', 'c', 'async-link.txt');
        await noSymlinkFs.promises.symlink('../../secrets.json', asyncFile);
        expect(fs.lstatSync(asyncFile).isSymbolicLink()).toBe(false);
        expect(fs.readFileSync(asyncFile, 'utf8')).toBe('../../secrets.json');

        const cbFile = path.join(tmpDir, 'd', 'e', 'cb-link.txt');
        await new Promise((resolve, reject) => {
            noSymlinkFs.symlink('../target.txt', cbFile, err => (err ? reject(err) : resolve()));
        });
        expect(fs.lstatSync(cbFile).isSymbolicLink()).toBe(false);
        expect(fs.readFileSync(cbFile, 'utf8')).toBe('../target.txt');
    });
});

describeWithSymlinks('symlink containment in resolveExtensionFile and extensions routes', () => {
    /** @type {import('node:http').Server} */
    let server;
    let baseUrl;
    let tmpDir;
    let userRootDir;
    let userExtensionsDir;
    let globalExtensionsDir;
    let originalGlobalExtensionsDir;
    /** @type {typeof import('../src/util.js').resolveExtensionFile} */
    let resolveExtensionFile;
    /** @type {typeof import('../src/util.js').hasSymbolicLinks} */
    let hasSymbolicLinks;

    beforeAll(async () => {
        ({ resolveExtensionFile, hasSymbolicLinks } = await import('../src/util.js'));
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-ext-symlinks-'));
        userRootDir = path.join(tmpDir, 'user-root');
        userExtensionsDir = path.join(userRootDir, 'extensions');
        globalExtensionsDir = path.join(tmpDir, 'global-extensions');
        fs.mkdirSync(userExtensionsDir, { recursive: true });
        fs.mkdirSync(globalExtensionsDir, { recursive: true });

        const constants = await import('../src/constants.js');
        originalGlobalExtensionsDir = constants.PUBLIC_DIRECTORIES.globalExtensions;
        constants.setGlobalExtensionsDirectory(globalExtensionsDir);

        const { router } = await import('../src/endpoints/extensions.js');
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: 'test-user', admin: true },
                directories: { root: userRootDir, extensions: userExtensionsDir },
            };
            next();
        });
        app.use(router);
        server = app.listen(0, '127.0.0.1');
        await new Promise(resolve => server.once('listening', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    afterAll(async () => {
        if (server) {
            await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        }
        if (originalGlobalExtensionsDir !== undefined) {
            const constants = await import('../src/constants.js');
            constants.setGlobalExtensionsDirectory(originalGlobalExtensionsDir);
        }
        if (tmpDir) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('permits operator-linked roots and rejects symlinks inside extensions without existence leaks', () => {
        const volumeDir = path.join(tmpDir, 'volume-extensions');
        const extLink = path.join(tmpDir, 'extensions-link');
        const devCheckout = path.join(tmpDir, 'dev-checkout');
        const outsideSecret = path.join(tmpDir, 'secret.json');
        const outsideDir = path.join(tmpDir, 'outside');

        fs.mkdirSync(volumeDir, { recursive: true });
        fs.mkdirSync(path.join(devCheckout, 'lib'), { recursive: true });
        fs.mkdirSync(outsideDir, { recursive: true });
        fs.writeFileSync(outsideSecret, '{"key":"secret"}');
        fs.writeFileSync(path.join(outsideDir, 'present.txt'), 'secret');
        fs.writeFileSync(path.join(devCheckout, 'lib', 'app.js'), 'console.log(1);');

        fs.symlinkSync(volumeDir, extLink, 'dir');
        fs.symlinkSync(devCheckout, path.join(volumeDir, 'dev-ext'), 'dir');
        fs.symlinkSync(path.join(tmpDir, 'missing-dir'), path.join(volumeDir, 'broken-dev-ext'), 'dir');

        fs.mkdirSync(path.join(volumeDir, 'bad-ext'));
        fs.symlinkSync(outsideSecret, path.join(volumeDir, 'bad-ext', 'leak.json'));
        fs.symlinkSync(outsideDir, path.join(volumeDir, 'bad-ext', 'dir-link'), 'dir');
        fs.symlinkSync(path.join(tmpDir, 'gone.txt'), path.join(volumeDir, 'bad-ext', 'dangling.txt'));

        expect(resolveExtensionFile(extLink, 'dev-ext/lib/app.js')).toEqual({
            status: 'ok',
            path: fs.realpathSync(path.join(devCheckout, 'lib', 'app.js')),
        });
        expect(hasSymbolicLinks(devCheckout)).toBe(false);

        expect(resolveExtensionFile(extLink, 'bad-ext/leak.json')).toEqual({ status: 'forbidden' });
        expect(resolveExtensionFile(extLink, 'bad-ext/dir-link/present.txt')).toEqual({ status: 'forbidden' });
        expect(resolveExtensionFile(extLink, 'bad-ext/dir-link/absent.txt')).toEqual({ status: 'forbidden' });
        expect(resolveExtensionFile(extLink, 'bad-ext/dangling.txt')).toEqual({ status: 'forbidden' });
        expect(resolveExtensionFile(extLink, 'broken-dev-ext/index.js')).toEqual({ status: 'forbidden' });
        expect(hasSymbolicLinks(path.join(volumeDir, 'bad-ext'))).toBe(true);
    });

    test('discover tolerates dangling symlinks, skips symlinked manifests, and lists operator-linked extensions', async () => {
        const devTarget = path.join(tmpDir, 'linked-dev-ext');
        fs.mkdirSync(devTarget);
        fs.writeFileSync(path.join(devTarget, 'manifest.json'), JSON.stringify({ display_name: 'Linked Dev' }));
        fs.symlinkSync(devTarget, path.join(userExtensionsDir, 'Linked-Dev'), 'dir');

        fs.symlinkSync(path.join(tmpDir, 'no-such-target'), path.join(userExtensionsDir, 'Dangling-Link'));

        const outsideManifest = path.join(tmpDir, 'outside-manifest.json');
        fs.writeFileSync(outsideManifest, JSON.stringify({ display_name: 'Outside' }));
        fs.mkdirSync(path.join(userExtensionsDir, 'Symlink-Manifest'));
        fs.symlinkSync(outsideManifest, path.join(userExtensionsDir, 'Symlink-Manifest', 'manifest.json'));

        const response = await fetch(`${baseUrl}/discover`);
        expect(response.status).toBe(200);
        const names = (await response.json()).map(x => x.name);
        expect(names).toContain('third-party/Linked-Dev');
        expect(names).not.toContain('third-party/Dangling-Link');
        expect(names).not.toContain('third-party/Symlink-Manifest');
    });

    test('move, update, and switch reject extensions containing symbolic links', async () => {
        const badExt = path.join(userExtensionsDir, 'Tainted-Ext');
        fs.mkdirSync(badExt);
        fs.writeFileSync(path.join(badExt, 'manifest.json'), JSON.stringify({ display_name: 'Tainted' }));
        fs.symlinkSync(path.join(tmpDir, 'outside-target'), path.join(badExt, 'escape.txt'));

        const moveRes = await fetch(`${baseUrl}/move`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ extensionName: 'Tainted-Ext', source: 'local', destination: 'global' }),
        });
        expect(moveRes.status).toBe(400);

        const updateRes = await fetch(`${baseUrl}/update`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ extensionName: 'Tainted-Ext', global: false }),
        });
        expect(updateRes.status).toBe(400);

        const switchRes = await fetch(`${baseUrl}/switch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ extensionName: 'Tainted-Ext', branch: 'main', global: false }),
        });
        expect(switchRes.status).toBe(400);
    });
});

describeWithGitHttp('git clients and isomorphic-git nested symlink suppression', () => {
    /** @type {import('node:child_process').ChildProcess} */
    let gitHttpServer;
    let repoUrl;
    let tmpDir;

    beforeAll(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-ext-git-'));
        const gitRoot = path.join(tmpDir, 'git-http');
        const workRepo = path.join(gitRoot, 'work');
        const bareRepo = path.join(gitRoot, 'ext-repo.git');
        fs.mkdirSync(path.join(gitRoot, 'cgi-bin'), { recursive: true });
        fs.mkdirSync(path.join(workRepo, 'sub', 'nested'), { recursive: true });

        const runGit = (...args) => execFileSync('git', args, { cwd: workRepo, stdio: 'pipe' });
        runGit('init', '-q', '-b', 'main');
        runGit('config', 'user.email', 'test@example.com');
        runGit('config', 'user.name', 'Test');
        fs.writeFileSync(path.join(workRepo, 'manifest.json'), JSON.stringify({ display_name: 'Repo', version: '1.0.0' }));
        fs.symlinkSync('../../secrets.json', path.join(workRepo, 'leak.json'));
        fs.symlinkSync('../../../../secrets.json', path.join(workRepo, 'sub', 'nested', 'deep-link.json'));
        runGit('add', '.');
        runGit('commit', '-q', '-m', 'initial');
        execFileSync('git', ['clone', '-q', '--bare', workRepo, bareRepo]);
        fs.writeFileSync(path.join(bareRepo, 'git-daemon-export-ok'), '');

        const cgiScript = path.join(gitRoot, 'cgi-bin', 'git');
        fs.writeFileSync(cgiScript, `#!/bin/sh\nexport GIT_PROJECT_ROOT="${gitRoot}"\nexport GIT_HTTP_EXPORT_ALL=1\nexec git http-backend\n`);
        fs.chmodSync(cgiScript, 0o755);

        const gitPort = 19000 + Math.floor(Math.random() * 5000);
        gitHttpServer = spawn('python3', ['-m', 'http.server', String(gitPort), '--cgi', '--bind', '127.0.0.1', '--directory', gitRoot], {
            stdio: 'ignore',
        });
        repoUrl = `http://127.0.0.1:${gitPort}/cgi-bin/git/ext-repo.git`;
        await waitForUrl(`${repoUrl}/info/refs?service=git-upload-pack`);
    });

    afterAll(() => {
        if (gitHttpServer) {
            gitHttpServer.kill();
        }
        if (tmpDir) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('system and builtin git clients write root and nested mode 120000 entries as plain files', async () => {
        const { createGitClient } = await import('../src/git/client.js');

        const sysTarget = path.join(tmpDir, 'cloned-system');
        await createGitClient({ backend: 'system' }).clone(repoUrl, sysTarget, { depth: 1 });
        expect(fs.lstatSync(path.join(sysTarget, 'leak.json')).isSymbolicLink()).toBe(false);
        expect(fs.lstatSync(path.join(sysTarget, 'sub', 'nested', 'deep-link.json')).isSymbolicLink()).toBe(false);

        const builtinTarget = path.join(tmpDir, 'cloned-builtin');
        await createGitClient({ backend: 'builtin' }).clone(repoUrl, builtinTarget, { depth: 1 });
        expect(fs.lstatSync(path.join(builtinTarget, 'leak.json')).isSymbolicLink()).toBe(false);
        const deepStat = fs.lstatSync(path.join(builtinTarget, 'sub', 'nested', 'deep-link.json'));
        expect(deepStat.isSymbolicLink()).toBe(false);
        expect(fs.readFileSync(path.join(builtinTarget, 'sub', 'nested', 'deep-link.json'), 'utf8')).toBe('../../../../secrets.json');
    });
});

describe('session version enforcement for password-protected accounts', () => {
    let testDataRoot;
    const prevDataRoot = globalThis.DATA_ROOT;
    const prevAccountsEnv = process.env.SILLYTAVERN_ENABLEUSERACCOUNTS;

    beforeAll(async () => {
        process.env.SILLYTAVERN_ENABLEUSERACCOUNTS = 'true';
        const run = await ensureRun();
        const scope = trackScope(await run.scope({ kind: 'scenario', label: 'users-session-version' }));
        testDataRoot = (await scope.directory('luker-session-version')).path;
        globalThis.DATA_ROOT = testDataRoot;
    });

    afterAll(async () => {
        try {
            await storage.clear();
        } catch {
            // storage may not have been initialized if beforeAll failed early
        }
        globalThis.DATA_ROOT = prevDataRoot;
        if (prevAccountsEnv === undefined) {
            delete process.env.SILLYTAVERN_ENABLEUSERACCOUNTS;
        } else {
            process.env.SILLYTAVERN_ENABLEUSERACCOUNTS = prevAccountsEnv;
        }
    });

    test('rejects versionless cookies on password-protected accounts while migrating passwordless ones', async () => {
        const { setConfigFilePath } = await import('../src/util.js');
        const cfgPath = path.join(testDataRoot, 'config.yaml');
        fs.writeFileSync(cfgPath, 'enableUserAccounts: true\n');
        setConfigFilePath(cfgPath);

        const {
            getAccountVersion,
            getCookieSecret,
            getCookieSessionName,
            getPasswordHash,
            getPasswordSalt,
            initUserStorage,
            requireLoginMiddleware,
            setUserDataMiddleware,
            toKey,
        } = await import('../src/users.js');

        await initUserStorage(testDataRoot);
        const salt = getPasswordSalt();
        const protectedUser = {
            handle: 'protected-user',
            name: 'Protected',
            created: Date.now(),
            password: getPasswordHash('StrongPass!123', salt),
            salt,
            enabled: true,
            admin: true,
        };
        const openUser = {
            handle: 'open-user',
            name: 'Open',
            created: Date.now(),
            password: '',
            salt: getPasswordSalt(),
            enabled: true,
            admin: false,
        };
        await storage.setItem(toKey('protected-user'), protectedUser);
        await storage.setItem(toKey('open-user'), openUser);

        const secret = getCookieSecret(testDataRoot);
        const sessionOpts = {
            name: getCookieSessionName(secret),
            secret,
            httpOnly: true,
            sameSite: 'lax',
        };

        const app = express();
        app.use(cookieSession(sessionOpts));
        app.post('/mint-versionless/:handle', (req, res) => {
            req.session = { handle: req.params.handle };
            res.sendStatus(200);
        });
        app.post('/mint-versioned/:handle', (req, res) => {
            req.session = { handle: req.params.handle, version: getAccountVersion(protectedUser) };
            res.sendStatus(200);
        });
        app.use(setUserDataMiddleware);
        app.use(requireLoginMiddleware);
        app.get('/whoami', (req, res) => res.json({ handle: req.user.profile.handle }));

        const srv = http.createServer(app);
        await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
        const url = `http://127.0.0.1:${srv.address().port}`;

        try {
            const mintProtected = await fetch(`${url}/mint-versionless/protected-user`, { method: 'POST' });
            const protectedCookie = mintProtected.headers.getSetCookie().map(c => c.split(';', 1)[0]).join('; ');
            const rejectedRes = await fetch(`${url}/whoami`, { headers: { cookie: protectedCookie } });
            expect(rejectedRes.status).toBe(403);

            const mintValid = await fetch(`${url}/mint-versioned/protected-user`, { method: 'POST' });
            const validCookie = mintValid.headers.getSetCookie().map(c => c.split(';', 1)[0]).join('; ');
            const acceptedRes = await fetch(`${url}/whoami`, { headers: { cookie: validCookie } });
            expect(acceptedRes.status).toBe(200);

            const mintOpen = await fetch(`${url}/mint-versionless/open-user`, { method: 'POST' });
            const openCookie = mintOpen.headers.getSetCookie().map(c => c.split(';', 1)[0]).join('; ');
            const migratedRes = await fetch(`${url}/whoami`, { headers: { cookie: openCookie } });
            expect(migratedRes.status).toBe(200);
        } finally {
            await new Promise(resolve => srv.close(resolve));
        }
    });

    test('createServerApp gates app assets, bundles, and global extensions behind login while serving login assets and blocking dotfiles', async () => {
        const { setConfigFilePath, reloadConfigCache } = await import('../src/util.js');
        const { PUBLIC_DIRECTORIES, setGlobalExtensionsDirectory } = await import('../src/constants.js');
        const { createServerApp } = await import('../src/server/create-app.js');
        const {
            getPasswordHash,
            getPasswordSalt,
            getUserDirectories,
            initUserStorage,
            toKey,
        } = await import('../src/users.js');

        const cfgPath = path.join(testDataRoot, 'preauth-config.yaml');
        fs.writeFileSync(cfgPath, 'enableUserAccounts: true\nwhitelistMode: false\n');
        setConfigFilePath(cfgPath);
        reloadConfigCache();
        await initUserStorage(testDataRoot);

        const salt = getPasswordSalt();
        const regularUser = {
            handle: 'regular-user',
            name: 'Regular',
            created: Date.now(),
            password: getPasswordHash('RegularPass!123', salt),
            salt,
            enabled: true,
            admin: false,
        };
        await storage.setItem(toKey('regular-user'), regularUser);

        // Place extensions under a dot-prefixed ancestor inside testDataRoot to verify
        // dotfiles:'deny' does not break hosts using ~/.config or ~/.local storage roots.
        const syntheticPublic = path.join(testDataRoot, '.config', 'public');
        const publicGlobalExtRoot = path.join(syntheticPublic, 'scripts', 'extensions', 'third-party');
        const userExtRoot = getUserDirectories('regular-user').extensions;

        fs.mkdirSync(path.join(syntheticPublic, 'css'), { recursive: true });
        fs.mkdirSync(path.join(syntheticPublic, 'img'), { recursive: true });
        fs.mkdirSync(path.join(syntheticPublic, 'lib'), { recursive: true });
        fs.mkdirSync(path.join(syntheticPublic, 'scripts', 'extensions', 'memory-graph'), { recursive: true });
        fs.mkdirSync(path.join(syntheticPublic, 'webfonts', 'NotoSans'), { recursive: true });
        fs.mkdirSync(path.join(publicGlobalExtRoot, 'SharedExt', '.git'), { recursive: true });
        fs.mkdirSync(path.join(userExtRoot, 'SharedExt', '.git'), { recursive: true });
        fs.mkdirSync(path.join(userExtRoot, 'UserOnlyExt'), { recursive: true });

        fs.writeFileSync(path.join(syntheticPublic, 'index.html'), '<html>app-shell</html>');
        fs.writeFileSync(path.join(syntheticPublic, 'script.js'), 'console.log("app");');
        fs.writeFileSync(path.join(syntheticPublic, 'style.css'), 'body {}');
        fs.writeFileSync(path.join(syntheticPublic, 'manifest.json'), '{"name":"Luker"}');
        fs.writeFileSync(path.join(syntheticPublic, 'robots.txt'), 'User-agent: *');
        fs.writeFileSync(path.join(syntheticPublic, 'css', 'login.css'), 'body.login {}');
        fs.writeFileSync(path.join(syntheticPublic, 'css', '!USER-CSS-README.md'), 'readme');
        fs.writeFileSync(path.join(syntheticPublic, 'img', 'logo.png'), 'png');
        fs.writeFileSync(path.join(syntheticPublic, 'img', 'user-default.png'), 'png');
        fs.writeFileSync(path.join(syntheticPublic, 'img', 'openai.svg'), '<svg/>');
        fs.writeFileSync(path.join(syntheticPublic, 'lib', 'jquery-3.5.1.min.js'), 'window.$=1;');
        fs.writeFileSync(path.join(syntheticPublic, 'lib', 'dialog-polyfill.css'), 'dialog{}');
        fs.writeFileSync(path.join(syntheticPublic, 'scripts', 'login.js'), 'export {};');
        fs.writeFileSync(path.join(syntheticPublic, 'scripts', 'a11y.js'), 'export {};');
        fs.writeFileSync(path.join(syntheticPublic, 'scripts', 'favicon-theme.js'), 'export {};');
        fs.writeFileSync(path.join(syntheticPublic, 'webfonts', 'NotoSans', 'stylesheet.css'), '@font-face{}');
        fs.writeFileSync(path.join(syntheticPublic, 'scripts', 'extensions', 'memory-graph', 'index.js'), 'export const builtin = true;');

        fs.writeFileSync(path.join(publicGlobalExtRoot, 'SharedExt', 'index.js'), 'export const source = "global";');
        fs.writeFileSync(path.join(publicGlobalExtRoot, 'SharedExt', 'global-only.js'), 'export const globalOnly = true;');
        fs.writeFileSync(path.join(publicGlobalExtRoot, 'SharedExt', '.git', 'config'), 'token=admin-secret');
        fs.writeFileSync(path.join(userExtRoot, 'SharedExt', 'index.js'), 'export const source = "user-override";');
        fs.writeFileSync(path.join(userExtRoot, 'SharedExt', '.git', 'config'), 'token=user-secret');
        fs.writeFileSync(path.join(userExtRoot, 'UserOnlyExt', 'index.js'), 'export const userOnly = true;');

        const prevGlobalExtensions = PUBLIC_DIRECTORIES.globalExtensions;
        const prevExtensionsEnabledEnv = process.env.SILLYTAVERN_EXTENSIONS_ENABLED;
        setGlobalExtensionsDirectory(publicGlobalExtRoot);
        process.env.SILLYTAVERN_EXTENSIONS_ENABLED = 'true';

        const stubWebpackMiddleware = Object.assign((req, res, next) => {
            if (req.path === '/_assets/app.core.test.js') {
                return res.status(200).type('text/javascript').send('export const bundled = true;');
            }
            if (req.path === '/_v/deadbeef/style.css') {
                return res.status(200).type('text/css').send('body{}');
            }
            return next();
        }, {
            renderIndexHtml: (_req, res) => res.status(200).send('<html>rendered-app</html>'),
            dispose: () => {},
        });

        const factory = await createServerApp({
            cliArgs: {
                listen: false,
                basicAuthMode: false,
                whitelistMode: false,
                disableCsrf: true,
                enableCorsProxy: false,
                dataRoot: testDataRoot,
            },
            dataRoot: testDataRoot,
            publicRoot: syntheticPublic,
            configureLanListener: false,
            webpackMiddleware: stubWebpackMiddleware,
        });
        factory.apply404Middleware();

        const srv = http.createServer(factory.app);
        await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
        const base = `http://127.0.0.1:${srv.address().port}`;

        try {
            // Unauthenticated: login page and its allowlisted assets remain reachable.
            expect((await fetch(`${base}/`, { redirect: 'manual' })).status).toBe(302);
            expect((await fetch(`${base}/login`)).status).toBe(200);
            for (const allowedPath of [
                '/style.css',
                '/css/login.css',
                '/lib/dialog-polyfill.css',
                '/lib/jquery-3.5.1.min.js',
                '/scripts/login.js',
                '/scripts/a11y.js',
                '/scripts/favicon-theme.js',
                '/img/logo.png',
                '/img/user-default.png',
                '/manifest.json',
                '/robots.txt',
                '/webfonts/NotoSans/stylesheet.css',
            ]) {
                const res = await fetch(`${base}${allowedPath}`);
                expect([allowedPath, res.status]).toEqual([allowedPath, 200]);
            }

            // Unauthenticated: app shell, bundles, tokenizers, non-login static files, and all extensions are rejected.
            for (const blockedPath of [
                '/index.html',
                '/script.js',
                '/_assets/app.core.test.js',
                '/_v/deadbeef/style.css',
                '/lib/tokenizers/sentencepiece-js-bundle.js',
                '/css/!USER-CSS-README.md',
                '/img/openai.svg',
                '/scripts/extensions/memory-graph/index.js',
                '/scripts/extensions/third-party/SharedExt/index.js',
                '/SCRIPTS/EXTENSIONS/THIRD-PARTY/SharedExt/index.js',
                '/scripts/extensions/third-party/SharedExt/global-only.js',
                '/scripts/extensions/third-party/SharedExt/.git/config',
                '/scripts/extensions/third-party/UserOnlyExt/index.js',
                '/css/%2e%2e/scripts/extensions/third-party/SharedExt/index.js',
            ]) {
                const res = await fetch(`${base}${blockedPath}`);
                expect([blockedPath, res.status]).toEqual([blockedPath, 403]);
            }

            // Authenticate as regular non-admin user via real login endpoint.
            const loginRes = await fetch(`${base}/api/users/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ handle: 'regular-user', password: 'RegularPass!123' }),
            });
            expect(loginRes.status).toBe(200);
            const cookie = loginRes.headers.getSetCookie().map(c => c.split(';', 1)[0]).join('; ');
            expect(cookie).toContain('=');

            // Authenticated: app shell, bundles, built-in extensions, and tokenizers succeed.
            expect((await fetch(`${base}/index.html`, { headers: { cookie } })).status).toBe(200);
            expect((await fetch(`${base}/_assets/app.core.test.js`, { headers: { cookie } })).status).toBe(200);
            expect((await fetch(`${base}/lib/tokenizers/sentencepiece-js-bundle.js`, { headers: { cookie } })).status).toBe(200);
            expect((await fetch(`${base}/scripts/extensions/memory-graph/index.js`, { headers: { cookie } })).status).toBe(200);

            // Authenticated: user extension takes precedence over identically named global extension in public/scripts/extensions/third-party.
            const overrideRes = await fetch(`${base}/scripts/extensions/third-party/SharedExt/index.js`, { headers: { cookie } });
            expect(overrideRes.status).toBe(200);
            expect(await overrideRes.text()).toBe('export const source = "user-override";');

            // Authenticated: global extension still serves files absent from the user directory (even under dot-prefixed host ancestor).
            const globalOnlyRes = await fetch(`${base}/scripts/extensions/third-party/SharedExt/global-only.js`, { headers: { cookie } });
            expect(globalOnlyRes.status).toBe(200);
            expect(await globalOnlyRes.text()).toBe('export const globalOnly = true;');

            // Authenticated: dotfile credentials inside global and local extensions are forbidden (including mixed-case route).
            expect((await fetch(`${base}/scripts/extensions/third-party/SharedExt/.git/config`, { headers: { cookie } })).status).toBe(403);
            expect((await fetch(`${base}/SCRIPTS/EXTENSIONS/THIRD-PARTY/SharedExt/.git/config`, { headers: { cookie } })).status).toBe(403);
            expect((await fetch(`${base}/scripts/extensions/third-party/UserOnlyExt/.env`, { headers: { cookie } })).status).toBe(403);

            // Authenticated: mixed-case third-party route still routes through static-router (user override wins over public/ global copy).
            const mixedCaseOverrideRes = await fetch(`${base}/SCRIPTS/EXTENSIONS/THIRD-PARTY/SharedExt/index.js`, { headers: { cookie } });
            expect(mixedCaseOverrideRes.status).toBe(200);
            expect(await mixedCaseOverrideRes.text()).toBe('export const source = "user-override";');

            // Disabling extensions feature flag blocks global extensions served from public/scripts/extensions/third-party.
            process.env.SILLYTAVERN_EXTENSIONS_ENABLED = 'false';
            expect((await fetch(`${base}/scripts/extensions/third-party/SharedExt/global-only.js`, { headers: { cookie } })).status).toBe(404);
        } finally {
            setGlobalExtensionsDirectory(prevGlobalExtensions);
            if (prevExtensionsEnabledEnv === undefined) {
                delete process.env.SILLYTAVERN_EXTENSIONS_ENABLED;
            } else {
                process.env.SILLYTAVERN_EXTENSIONS_ENABLED = prevExtensionsEnabledEnv;
            }
            factory.dispose();
            await new Promise(resolve => srv.close(resolve));
        }
    });
});
