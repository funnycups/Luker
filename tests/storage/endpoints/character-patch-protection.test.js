import { expect, test } from '@jest/globals';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

// User-account enablement is captured when users.js is imported. A single fresh
// child process loads the fixture config before the real authentication and
// quota middleware, then executes all protection scenarios with isolated
// accounts without paying 5x cold-boot cost.
async function exerciseAllProtections({ repoRoot, dataRoot, configPath, scenarios }) {
    const { default: assert } = await import('node:assert/strict');
    const { default: fs } = await import('node:fs');
    const { default: http } = await import('node:http');
    const { createRequire } = await import('node:module');
    const { default: path } = await import('node:path');
    const { pathToFileURL } = await import('node:url');
    const load = relative => import(pathToFileURL(path.join(repoRoot, relative)).href);
    const { setConfigFilePath } = await load('src/util.js');
    setConfigFilePath(configPath);
    globalThis.DATA_ROOT = dataRoot;
    await load('src/fetch-patch.js');

    const { default: express } = await import('express');
    const { default: cookieSession } = await import('cookie-session');
    const request = createRequire(path.join(repoRoot, 'tests/package.json'))('supertest');
    const { default: accounts } = await import('node-persist');
    const {
        ENABLE_ACCOUNTS, initUserStorage, toKey, getUserDirectories,
        getCookieSecret, getCookieSessionName, getSessionCookieAge,
        getPasswordSalt, getPasswordHash, setUserDataMiddleware,
        requireLoginMiddleware, enforceUserQuotaMiddleware,
    } = await load('src/users.js');
    const { router: usersPublicRouter } = await load('src/endpoints/users-public.js');
    const { diskCache } = await load('src/characters/cache.js');
    const { router: charactersRouter } = await load('src/endpoints/characters.js');
    const { initStorage, getStorageEngine } = await load('src/storage/index.js');
    const { read, write } = await load('src/character-card-parser.js');
    const {
        acquireWriter, getGateState, setDirtyListener, syncWriteGateMiddleware,
    } = await load('src/sync/in-progress-gate.js');

    assert.equal(ENABLE_ACCOUNTS, true);
    await initUserStorage(dataRoot);
    await initStorage({ mode: 'fs', directoriesByHandle: getUserDirectories });

    const seedPng = fs.readFileSync(path.join(repoRoot, 'default/content/default_Seraphina.png'));
    const card = {
        spec: 'chara_card_v3',
        spec_version: '3.0',
        data: {
            name: 'Patch Protection',
            description: 'Before the edit.',
            tags: [],
            extensions: { protection_fixture: { keep: true } },
        },
    };
    const original = write(seedPng, JSON.stringify(card));
    const avatar = 'Patch Protection.png';
    const password = 'fixture-password';

    const dirty = [];
    setDirtyListener(info => dirty.push(info));
    const app = express();
    const cookieSecret = getCookieSecret(dataRoot);
    app.use(cookieSession({
        name: getCookieSessionName(cookieSecret),
        sameSite: 'lax',
        httpOnly: true,
        maxAge: getSessionCookieAge(),
        secret: cookieSecret,
    }));
    app.use(setUserDataMiddleware);
    app.use('/api/users', usersPublicRouter);
    app.use(requireLoginMiddleware);
    app.use(enforceUserQuotaMiddleware);
    app.use(express.json());
    app.use(syncWriteGateMiddleware());
    app.use('/api/characters', charactersRouter);
    const server = http.createServer(app);

    try {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });

        // Unauthenticated requests are rejected with 403.
        await request(server).post('/api/characters/patch').send({
            avatar_url: avatar,
            operations: [{ op: 'add', path: '/data/description', value: 'After the edit.' }],
        }).expect(403);

        const results = [];
        for (let i = 0; i < scenarios.length; i++) {
            const { name, scenario } = scenarios[i];
            dirty.length = 0;
            const handle = `patch-owner-${i}`;
            const directories = getUserDirectories(handle);
            const avatarPath = path.join(directories.characters, avatar);
            fs.mkdirSync(directories.characters, { recursive: true });
            fs.writeFileSync(avatarPath, original);

            const payload = {
                avatar_url: avatar,
                operations: [{ op: 'add', path: scenario.rejected ? '/outside' : '/data/description', value: 'After the edit.' }],
            };
            const quotaBytes = scenario.overQuota ? 0 : original.length + Buffer.byteLength(JSON.stringify(payload));
            const salt = getPasswordSalt();
            await accounts.setItem(toKey(handle), {
                handle,
                name: 'Patch Owner',
                created: 0,
                enabled: true,
                admin: scenario.admin === true,
                salt,
                password: getPasswordHash(password, salt),
                storageQuotaBytes: quotaBytes,
            });

            const agent = request.agent(server);
            const login = await agent.post('/api/users/login').send({ handle, password }).expect(200);
            assert.equal(login.body.handle, handle);

            let release;
            let pending;
            try {
                if (scenario.holdWriter) {
                    release = await acquireWriter(directories.root);
                }
                let settled = false;
                pending = agent.post('/api/characters/patch').send(payload).then(response => {
                    settled = true;
                    return response;
                });
                if (scenario.holdWriter) {
                    while (getGateState(directories.root).waitingReaders === 0 && !settled) {
                        await new Promise(resolve => setImmediate(resolve));
                    }
                    assert.equal(settled, false, 'the character patch must wait behind the sync writer');
                    assert.equal(getGateState(directories.root).waitingReaders, 1);
                    assert.deepEqual(fs.readFileSync(avatarPath), original, 'a waiting patch must not mutate the PNG');
                    assert.deepEqual(dirty, []);
                    release();
                    release = null;
                }

                const response = await pending;
                pending = null;
                assert.equal(response.status, scenario.status, `${name}: ${response.text}`);
                const saved = fs.readFileSync(avatarPath);
                if (scenario.status === 200) {
                    assert.deepEqual(response.body, { ok: true });
                    assert.notDeepEqual(saved, original);
                    const parsed = JSON.parse(read(saved));
                    assert.equal(parsed.data.description, 'After the edit.');
                    assert.deepEqual(parsed.data.extensions, card.data.extensions);
                    assert.deepEqual(dirty, [{ handle, userRoot: directories.root }]);
                } else {
                    assert.deepEqual(saved, original, 'a refused patch must leave the PNG byte-identical');
                    assert.deepEqual(dirty, []);
                    if (scenario.status === 413) {
                        assert.equal(response.body.quotaBytes, 0);
                        assert.ok(response.body.usedBytes >= original.length);
                    }
                }
                assert.deepEqual(getGateState(directories.root), {
                    readers: 0, writerHeld: false, waitingReaders: 0, waitingWriters: 0,
                });
                results.push({
                    name,
                    status: response.status,
                    description: JSON.parse(read(saved)).data.description,
                    dirty: dirty.length,
                });
            } finally {
                release?.();
                if (pending) await pending;
            }
        }
        return results;
    } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        diskCache.dispose();
        setDirtyListener(null);
        await getStorageEngine().close();
    }
}

test('character patch enforces auth, sync write gate, quota, admin exemption, and invalid-patch rejection', async () => {
    const scenarios = [
        { name: 'waits for sync writer', scenario: { holdWriter: true, status: 200 } },
        { name: 'rejects over-quota non-admin', scenario: { overQuota: true, status: 413 } },
        { name: 'persists under-quota non-admin', scenario: { status: 200 } },
        { name: 'preserves admin quota exemption', scenario: { admin: true, overQuota: true, status: 200 } },
        { name: 'rejects invalid patch cleanly', scenario: { rejected: true, status: 400 } },
    ];
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-character-patch-protection-'));
    const configPath = path.join(dataRoot, 'config.yaml');
    fs.writeFileSync(configPath, 'enableUserAccounts: true\n');
    try {
        const { stdout } = await execFileAsync(process.execPath, [
            '--input-type=module',
            '--eval', `console.log(JSON.stringify(await (${exerciseAllProtections.toString()})(${JSON.stringify({ repoRoot, dataRoot, configPath, scenarios })})));`,
        ], { cwd: repoRoot }).catch(error => {
            throw new Error(`Character patch protection process failed (${error.code}).\n${error.stdout}${error.stderr}`);
        });
        expect(JSON.parse(stdout.trim().split('\n').pop())).toEqual(scenarios.map(({ name, scenario }) => ({
            name,
            status: scenario.status,
            description: scenario.status === 200 ? 'After the edit.' : 'Before the edit.',
            dirty: scenario.status === 200 ? 1 : 0,
        })));
    } finally {
        fs.rmSync(dataRoot, { recursive: true, force: true });
    }
});
