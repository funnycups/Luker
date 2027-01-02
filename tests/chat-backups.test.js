import { beforeAll, afterAll, beforeEach, afterEach, describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { createHook } from 'node:async_hooks';
import { ensureRun, trackScope } from './harness/jest-run.js';
import { currentScopeForResources } from './harness/storage-scope.js';
import { initStorage, getStorageEngine } from '../src/storage/index.js';
import { getConfigEnvKeys } from '../src/util.js';
import { ChatIntegrityConflictError } from '../src/chats/errors.js';
import { getBackupKey, flushChatBackups, scheduleChatBackup, snapshotChatBeforeOverwrite } from '../src/chats/backups.js';
import { invalidateRecentChatIndex } from '../src/chats/recent-index.js';
import { saveChat } from '../src/chats/service.js';

const BACKUP_CONFIG_KEYS = [
    'backups.chat.enabled',
    'backups.chat.checkIntegrity',
    'backups.chat.maxTotalBackups',
    'backups.chat.throttleInterval',
    'backups.common.numberOfBackups',
];

function collectAllEnvKeys() {
    const keys = [];
    for (const configKey of BACKUP_CONFIG_KEYS) {
        keys.push(...getConfigEnvKeys(configKey));
    }
    return [...new Set(keys)];
}

function saveAndClearBackupEnv() {
    const allKeys = collectAllEnvKeys();
    const saved = Object.fromEntries(allKeys.map(k => [k, process.env[k]]));
    for (const k of allKeys) {
        delete process.env[k];
    }
    return saved;
}

function restoreBackupEnv(saved) {
    for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
}

function makeChat(message, slug = null) {
    const metadata = slug ? { integrity: slug } : {};
    return [
        { user_name: 'User', character_name: 'Char', chat_metadata: metadata },
        { name: 'Char', is_user: false, mes: message },
    ];
}

async function captureError(fn) {
    try {
        await fn();
        return null;
    } catch (err) {
        return err;
    }
}

describe('getBackupKey', () => {
    test('keeps plain ASCII names unchanged', () => {
        expect(getBackupKey('Seraphina')).toBe('seraphina');
        expect(getBackupKey('Some Test')).toBe('some_test');
    });

    test('produces distinct stable keys for names that sanitize identically', () => {
        const keyA = getBackupKey('雷电将军');
        const keyB = getBackupKey('测试角色');

        expect(keyA).not.toBe(keyB);
        expect(getBackupKey('雷电将军')).toBe(keyA);
    });
});

describe('chat backups via saveChat + FsEngine', () => {
    let savedEnv;
    let workDir;
    const dirsByHandle = new Map();

    function createOwner(handle, caseSubdir, backupsSubdir = 'backups') {
        const userRoot = path.join(workDir, caseSubdir, handle);
        const directories = {
            root: userRoot,
            chats: path.join(userRoot, 'chats'),
            groupChats: path.join(userRoot, 'group chats'),
            backups: path.join(workDir, caseSubdir, backupsSubdir),
        };
        fs.mkdirSync(directories.chats, { recursive: true });
        fs.mkdirSync(directories.groupChats, { recursive: true });
        fs.mkdirSync(directories.backups, { recursive: true });
        dirsByHandle.set(handle, directories);
        return { handle, directories };
    }

    beforeAll(async () => {
        savedEnv = saveAndClearBackupEnv();
        const run = await ensureRun();
        const scope = trackScope(await run.scope({ kind: 'scenario', label: 'chat-backups' }));
        workDir = (await scope.directory('st-backups')).path;
        await initStorage({
            mode: 'fs',
            directoriesByHandle: (h) => {
                const dirs = dirsByHandle.get(h);
                if (!dirs) throw new Error(`Unknown handle: ${h}`);
                return dirs;
            },
        });
    });

    beforeEach(() => {
        for (const k of collectAllEnvKeys()) {
            delete process.env[k];
        }
        process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'true';
        process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
        process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '200';
        process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'false';
        process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '1';
    });

    afterEach(async () => {
        for (const [handle, dirs] of dirsByHandle.entries()) {
            flushChatBackups(dirs.backups);
            await invalidateRecentChatIndex({ handle, directories: dirs });
        }
        dirsByHandle.clear();
    });

    afterAll(async () => {
        const engine = getStorageEngine();
        if (engine && typeof engine.close === 'function') {
            await engine.close();
        }
        restoreBackupEnv(savedEnv);
    });

    test('directory drain destroys its native throttle timer', async () => {
        const owner = createOwner('timer-user', 'timer-case', 'timer-backups');
        const directory = owner.directories.backups;
        const timers = [];
        const hook = createHook({
            init(_id, type, _trigger, resource) {
                if (type === 'Timeout' && resource._idleTimeout === 200) timers.push(resource);
            },
        });
        hook.enable();
        try {
            await saveChat(owner, { charDir: 'Timer Chat', name: 'timer' }, {
                chatData: makeChat('timer ownership'),
                force: true,
            });
            expect(timers).toHaveLength(1);
            expect(timers[0]._destroyed).toBe(false);
            flushChatBackups(directory);
            expect(timers[0]._destroyed).toBe(true);
        } finally {
            hook.disable();
            for (const timer of timers) clearTimeout(timer);
        }
    });

    test('equal user and chat names retain independent backup directories', async () => {
        const firstOwner = createOwner('same-user', 'dir-first', 'first-backups');
        await saveChat(firstOwner, { charDir: 'Same Chat', name: 'first' }, {
            chatData: makeChat('first directory'),
            force: true,
        });

        const secondOwner = createOwner('same-user', 'dir-second', 'second-backups');
        await saveChat(secondOwner, { charDir: 'Same Chat', name: 'second' }, {
            chatData: makeChat('second directory'),
            force: true,
        });

        expect(fs.readdirSync(firstOwner.directories.backups)).toHaveLength(1);
        expect(fs.readdirSync(secondOwner.directories.backups)).toHaveLength(1);
        const secondFile = fs.readdirSync(secondOwner.directories.backups)[0];
        expect(fs.readFileSync(path.join(secondOwner.directories.backups, secondFile), 'utf8')).toContain('second directory');

        flushChatBackups(firstOwner.directories.backups);
        flushChatBackups(secondOwner.directories.backups);
    });

    test('chats with colliding or prefix-sharing names get independent backups and quotas', async () => {
        const owner = createOwner('test-user', 'cjk-case', 'backups');
        const backupsDir = owner.directories.backups;

        await saveChat(owner, { charDir: '雷电将军', name: 'a' }, {
            chatData: makeChat('first'),
            force: true,
        });
        await saveChat(owner, { charDir: '测试角色', name: 'b' }, {
            chatData: makeChat('second'),
            force: true,
        });

        const backupFiles = fs.readdirSync(backupsDir);
        expect(backupFiles).toHaveLength(2);

        const keyA = getBackupKey('雷电将军');
        const keyB = getBackupKey('测试角色');
        expect(backupFiles.some(f => f.startsWith(`chat_${keyA}_`))).toBe(true);
        expect(backupFiles.some(f => f.startsWith(`chat_${keyB}_`))).toBe(true);

        // The limit of one backup per chat applies to Alice only, not to Alice Smith.
        const ownBackup = 'chat_alice_20000101-000000.jsonl';
        const siblingBackup = 'chat_alice_smith_20000101-000000.jsonl';
        fs.writeFileSync(path.join(backupsDir, ownBackup), 'old');
        fs.writeFileSync(path.join(backupsDir, siblingBackup), 'sibling');
        await saveChat(owner, { charDir: 'Alice', name: 'c' }, {
            chatData: makeChat('third'),
            force: true,
        });

        const aliceFiles = fs.readdirSync(backupsDir).filter(f => f.startsWith('chat_alice_')).sort();
        expect(aliceFiles).toEqual([expect.stringMatching(/^chat_alice_\d{8}-\d{6}\.jsonl$/), siblingBackup]);
        expect(aliceFiles).not.toContain(ownBackup);
    });
});

describe('live backup config via env + saveChat', () => {
    let savedEnv;
    let caseDir;
    let backupsDir;
    let owner;
    const handle = 'live-user';

    function setBackupConfig({
        numberOfBackups = 50,
        enabled = true,
        checkIntegrity = false,
        maxTotalBackups = -1,
        throttleInterval = 0,
    } = {}) {
        process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = String(numberOfBackups);
        process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = String(enabled);
        process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = String(checkIntegrity);
        process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = String(maxTotalBackups);
        process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = String(throttleInterval);
    }

    beforeAll(() => {
        savedEnv = saveAndClearBackupEnv();
    });

    beforeEach(async () => {
        for (const k of collectAllEnvKeys()) {
            delete process.env[k];
        }
        caseDir = (await currentScopeForResources().directory('case')).path;
        const userRoot = path.join(caseDir, handle);
        backupsDir = path.join(caseDir, 'backups');
        const directories = {
            root: userRoot,
            chats: path.join(userRoot, 'chats'),
            groupChats: path.join(userRoot, 'group chats'),
            backups: backupsDir,
        };
        fs.mkdirSync(directories.chats, { recursive: true });
        fs.mkdirSync(directories.groupChats, { recursive: true });
        fs.mkdirSync(backupsDir, { recursive: true });

        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => directories,
        });
        owner = { handle, directories };
    });

    afterEach(async () => {
        if (backupsDir) {
            flushChatBackups(backupsDir);
        }
        if (owner) {
            await invalidateRecentChatIndex(owner);
        }
    });

    afterAll(async () => {
        const engine = getStorageEngine();
        if (engine && typeof engine.close === 'function') {
            await engine.close();
        }
        restoreBackupEnv(savedEnv);
    });

    test('toggling backups.chat.enabled off and back on takes effect immediately', async () => {
        const regularBackups = () => fs.readdirSync(backupsDir).filter(f => !f.startsWith('chat_pre_overwrite_'));

        setBackupConfig({ enabled: false, throttleInterval: 0 });
        await saveChat(owner, { charDir: 'Alpha', name: 'a' }, {
            chatData: makeChat('disabled'),
            force: true,
        });
        expect(regularBackups()).toHaveLength(0);

        setBackupConfig({ enabled: true, throttleInterval: 0 });
        await saveChat(owner, { charDir: 'Alpha', name: 'a' }, {
            chatData: makeChat('enabled'),
            force: true,
        });
        expect(regularBackups()).toHaveLength(1);
    });

    test('saves while backups.chat.enabled is false do not arm throttle cooldown after re-enabling', async () => {
        const regularBackups = () => fs.readdirSync(backupsDir).filter(f => !f.startsWith('chat_pre_overwrite_'));

        setBackupConfig({ enabled: false, throttleInterval: 60000 });
        await saveChat(owner, { charDir: 'CooldownChar', name: 'cd' }, {
            chatData: makeChat('while-disabled'),
            force: true,
        });
        expect(regularBackups()).toHaveLength(0);

        setBackupConfig({ enabled: true, throttleInterval: 60000 });
        await saveChat(owner, { charDir: 'CooldownChar', name: 'cd' }, {
            chatData: makeChat('after-reenable'),
            force: true,
        });

        const files = regularBackups();
        expect(files).toHaveLength(1);
        expect(fs.readFileSync(path.join(backupsDir, files[0]), 'utf8')).toContain('"after-reenable"');
    });

    test('lowering backups.chat.maxTotalBackups trims total chat backups on next save', async () => {
        setBackupConfig({ enabled: true, maxTotalBackups: -1, numberOfBackups: 50, throttleInterval: 0 });
        await saveChat(owner, { charDir: 'CharOne', name: 'one' }, {
            chatData: makeChat('one'),
            force: true,
        });
        await saveChat(owner, { charDir: 'CharTwo', name: 'two' }, {
            chatData: makeChat('two'),
            force: true,
        });
        const initialFiles = fs.readdirSync(backupsDir).sort();
        expect(initialFiles).toHaveLength(2);
        for (const [idx, f] of initialFiles.entries()) {
            const agedName = f.replace(/\d{8}-\d{6}(?=\.jsonl$)/, `20200101-00000${idx}`);
            fs.renameSync(path.join(backupsDir, f), path.join(backupsDir, agedName));
        }

        setBackupConfig({ enabled: true, maxTotalBackups: 1, numberOfBackups: 50, throttleInterval: 0 });
        await saveChat(owner, { charDir: 'CharThree', name: 'three' }, {
            chatData: makeChat('three'),
            force: true,
        });
        const remaining = fs.readdirSync(backupsDir);
        expect(remaining).toHaveLength(1);
        expect(remaining[0]).toMatch(/^chat_charthree_/);

        // Snapshots taken before an overwrite share the same total; other files are not backups and stay.
        const otherFiles = ['chat_keep-20000101-000000.jsonl', 'chat_notes_20000101-000000.json'];
        for (const f of otherFiles) fs.writeFileSync(path.join(backupsDir, f), f);
        fs.renameSync(path.join(backupsDir, remaining[0]), path.join(backupsDir, 'chat_charthree_20200101-000000.jsonl'));
        snapshotChatBeforeOverwrite({ backupName: 'CharFour', backupDirectory: backupsDir, header: {}, body: [] });
        expect(fs.readdirSync(backupsDir).sort()).toEqual([
            ...otherFiles,
            expect.stringMatching(/^chat_pre_overwrite_charfour_\d{8}-\d{6}\.jsonl$/),
        ]);
    });

    test('changing backups.chat.throttleInterval rebuilds the throttled wrapper without stale cooldown', async () => {
        const regularBackups = () => fs.readdirSync(backupsDir).filter(f => !f.startsWith('chat_pre_overwrite_'));

        setBackupConfig({ enabled: true, throttleInterval: 60000 });
        await saveChat(owner, { charDir: 'ThrottleChar', name: 't' }, {
            chatData: makeChat('first'),
            force: true,
        });
        await saveChat(owner, { charDir: 'ThrottleChar', name: 't' }, {
            chatData: makeChat('second'),
            force: true,
        });

        const filesAfterThrottle = regularBackups();
        expect(filesAfterThrottle).toHaveLength(1);
        const contentBeforeReload = fs.readFileSync(path.join(backupsDir, filesAfterThrottle[0]), 'utf8');
        expect(contentBeforeReload).toContain('"first"');
        expect(contentBeforeReload).not.toContain('"second"');

        setBackupConfig({ enabled: true, throttleInterval: 0 });
        await saveChat(owner, { charDir: 'ThrottleChar', name: 't' }, {
            chatData: makeChat('third'),
            force: true,
        });

        const filesAfterReload = regularBackups();
        const latestContent = filesAfterReload
            .map(f => fs.readFileSync(path.join(backupsDir, f), 'utf8'))
            .join('\n');
        expect(latestContent).toContain('"third"');
    });

    test('toggling backups.chat.checkIntegrity on rejects stale integrity immediately without writing a backup', async () => {
        setBackupConfig({ enabled: true, checkIntegrity: false, throttleInterval: 0 });
        const saved = await saveChat(owner, { charDir: 'IntegrityChar', name: 'integrity' }, {
            chatData: makeChat('v1'),
            force: false,
        });
        expect(fs.readdirSync(backupsDir)).toHaveLength(1);

        setBackupConfig({ enabled: true, checkIntegrity: true, throttleInterval: 0 });
        const err = await captureError(() => saveChat(owner, { charDir: 'IntegrityChar', name: 'integrity' }, {
            chatData: makeChat('v2', 'stale-integrity-slug'),
            force: false,
        }));
        expect(err).toBeInstanceOf(ChatIntegrityConflictError);
        expect(err.currentIntegrity).toBe(saved.integrity);
        expect(err.expectedIntegrity).toBe('stale-integrity-slug');

        const backupFilesAfterConflict = fs.readdirSync(backupsDir);
        expect(backupFilesAfterConflict).toHaveLength(1);
        expect(fs.readFileSync(path.join(backupsDir, backupFilesAfterConflict[0]), 'utf8')).not.toContain('"v2"');
    });

    test('scheduleChatBackup defers loadChat during cooldown and deduplicates byte-identical backup payloads', async () => {
        setBackupConfig({ enabled: true, throttleInterval: 60000, numberOfBackups: 50 });
        let loadCalls = 0;
        let currentBody = [{ mes: 'first-turn' }];
        const ownBackups = () => fs.readdirSync(backupsDir).filter(f => /^chat_lazychar_\d{8}-\d{6}\.jsonl$/.test(f)).sort();

        // Another character whose backup has the same bytes and a name that sorts after every LazyChar backup.
        await scheduleChatBackup({
            handle,
            backupName: 'LazyChar Smith',
            backupDirectory: backupsDir,
            header: { user_name: 'U', chat_metadata: {} },
            body: currentBody,
            integrity: 'int-1',
        });
        expect(fs.readdirSync(backupsDir)).toEqual([expect.stringMatching(/^chat_lazychar_smith_/)]);

        await scheduleChatBackup({
            handle,
            backupName: 'LazyChar',
            backupDirectory: backupsDir,
            loadChat: async () => {
                loadCalls += 1;
                return { header: { user_name: 'U', chat_metadata: {} }, body: currentBody, integrity: 'int-1' };
            },
            contextLabel: 'lazy-test',
        });
        expect(loadCalls).toBe(1);
        expect(ownBackups()).toHaveLength(1);

        // Multiple writes during cooldown must NOT invoke loadChat.
        for (let i = 0; i < 5; i++) {
            currentBody = [{ mes: `cooldown-turn-${i}` }];
            await scheduleChatBackup({
                handle,
                backupName: 'LazyChar',
                backupDirectory: backupsDir,
                loadChat: async () => {
                    loadCalls += 1;
                    return { header: { user_name: 'U', chat_metadata: {} }, body: currentBody, integrity: `int-cd-${i}` };
                },
                contextLabel: 'lazy-test',
            });
        }
        expect(loadCalls).toBe(1);

        // Flushing drains once using the latest lazy loader.
        await flushChatBackups(backupsDir);
        expect(loadCalls).toBe(2);
        const contentAfterFlush = ownBackups()
            .map(f => fs.readFileSync(path.join(backupsDir, f), 'utf8'))
            .join('\n');
        expect(contentAfterFlush).toContain('cooldown-turn-4');

        // Re-scheduling with identical payload (throttleInterval=0) skips writing a duplicate file.
        setBackupConfig({ enabled: true, throttleInterval: 0, numberOfBackups: 50 });
        // Age the files so that a duplicate could not reuse the name of a backup from the same second.
        for (const [idx, f] of ownBackups().entries()) {
            fs.renameSync(path.join(backupsDir, f), path.join(backupsDir, `chat_lazychar_20200101-00000${idx}.jsonl`));
        }
        const backupsBeforeDedup = ownBackups();
        await scheduleChatBackup({
            handle,
            backupName: 'LazyChar',
            backupDirectory: backupsDir,
            loadChat: async () => {
                loadCalls += 1;
                return { header: { user_name: 'U', chat_metadata: {} }, body: [{ mes: 'cooldown-turn-4' }], integrity: 'int-cd-4' };
            },
            contextLabel: 'dedup-test',
        });
        expect(loadCalls).toBe(3);
        expect(ownBackups()).toEqual(backupsBeforeDedup);
    });
});
