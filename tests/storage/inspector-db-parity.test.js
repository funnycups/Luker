import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import Database from 'better-sqlite3';
import express from 'express';
import storage from 'node-persist';
import request from 'supertest';
import yaml from 'yaml';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { getDirectorySizeBytes, getUserTotalStorageBytes } from '../../src/admin-settings.js';
import { router as usersAdminRouter } from '../../src/endpoints/users-admin.js';
import { PgEngine } from '../../src/storage/engines/postgres-engine.js';
import {
    getChatRepo,
    getGroupRepo,
    getNamedDocRepo,
    getPresetRepo,
    getSettingsRepo,
    getStatsRepo,
    getStorageEngine,
    getWorldInfoRepo,
    initStorage,
} from '../../src/storage/index.js';
import {
    enumerateAggregateCategory,
    enumerateAggregateRoot,
    resolvePath,
} from '../../src/storage/inspector.js';
import { getUserDirectories, toKey } from '../../src/users.js';
import { getConfigFilePath, reloadConfigCache, setConfigFilePath } from '../../src/util.js';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const UNLIMITED_ADMIN = { storage: { defaultUserQuotaBytes: -1 } };

let handleSeq = 0;
function uniqueHandle(prefix) {
    handleSeq += 1;
    return `${prefix}_${process.pid}_${handleSeq}`;
}

function makeAdminApp(handle = 'admin') {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = {
            profile: {
                handle,
                admin: true,
                enabled: true,
                name: handle,
                created: 0,
                password: '',
                salt: '',
            },
        };
        next();
    });
    app.use(usersAdminRouter);
    return app;
}

async function registerUser(handle, { storageQuotaBytes = -1 } = {}) {
    const dirs = getUserDirectories(handle);
    for (const dirPath of Object.values(dirs)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
    await storage.setItem(toKey(handle), {
        handle,
        name: handle,
        created: Date.now(),
        password: '',
        salt: '',
        admin: false,
        enabled: true,
        storageQuotaBytes,
    });
    return dirs;
}

function querySqliteTableBytes(dbPath) {
    const db = new Database(dbPath, { readonly: true });
    try {
        const len = (table, where = '', col = 'doc') => Number(
            db.prepare(`SELECT COALESCE(SUM(octet_length(${col})), 0) AS bytes FROM ${table}${where}`).get().bytes,
        );
        const charLen = (table, where = '', col = 'doc') => Number(
            db.prepare(`SELECT COALESCE(SUM(length(${col})), 0) AS chars FROM ${table}${where}`).get().chars,
        );
        const chatBytes = (where) => Number(
            db.prepare(`SELECT COALESCE(SUM(octet_length(header_doc) + body_bytes), 0) AS bytes FROM chats${where}`).get().bytes,
        );
        const chatChars = (where) => (
            charLen('chats', where, 'header_doc') + charLen('chat_messages', where, 'doc')
        );
        return {
            chatsSolo: chatBytes(' WHERE is_group = 0'),
            chatsSoloChars: chatChars(' WHERE is_group = 0'),
            chatsGroup: chatBytes(' WHERE is_group = 1'),
            chatStatesSolo: len('chat_states', ' WHERE is_group = 0'),
            chatStatesGroup: len('chat_states', ' WHERE is_group = 1'),
            worlds: len('worlds', '', 'meta_doc') + len('world_entries'),
            presetsApi: len('presets', ' WHERE dir_key IN (\'openAI_Settings\',\'novelAI_Settings\',\'koboldAI_Settings\',\'textGen_Settings\')'),
            presetsInstruct: len('presets', ' WHERE dir_key IN (\'instruct\',\'context\',\'sysprompt\',\'reasoning\')'),
            presetStatesApi: len('preset_states', ' WHERE dir_key IN (\'openAI_Settings\',\'novelAI_Settings\',\'koboldAI_Settings\',\'textGen_Settings\')'),
            presetStatesInstruct: len('preset_states', ' WHERE dir_key IN (\'instruct\',\'context\',\'sysprompt\',\'reasoning\')'),
            uiElements: len('named_docs', ' WHERE bucket <> \'globalStates\''),
            globalStates: len('named_docs', ' WHERE bucket = \'globalStates\''),
            settings: len('settings_entries'),
            groups: len('groups_table'),
            stats: len('stats'),
        };
    } finally {
        db.close();
    }
}

async function seedRichSqliteUser(handle, dirs) {
    // Non-ASCII UTF-8 content: each CJK char is 3 bytes in UTF-8.
    const soloChatName = 'solo-chat';
    const groupChatName = 'group-chat';
    await getChatRepo().save(
        handle,
        'Alice',
        soloChatName,
        { user_name: 'Tester', character_name: 'Alice', chat_metadata: { note: '你好世界' } },
        [{ name: 'Alice', mes: '你好世界，欢迎来到测试！', is_user: false }],
        null,
        { isGroup: false },
    );
    await getChatRepo().setState(
        handle,
        'Alice',
        soloChatName,
        'memory',
        { summary: '你好世界状态' },
        { isGroup: false },
    );
    await getChatRepo().save(
        handle,
        '',
        groupChatName,
        { user_name: 'Tester', chat_metadata: { group_note: '群聊你好' } },
        [{ name: 'Bob', mes: '大家好世界', is_user: false }],
        null,
        { isGroup: true, groupId: groupChatName },
    );
    await getWorldInfoRepo().save(handle, 'LoreMain', {
        entries: {
            0: { uid: 0, key: ['你好'], content: '世界设定内容你好世界' },
        },
    });
    await getPresetRepo().save(handle, 'openai', 'DefaultAPI', { temperature: 0.7, note: '预设你好' });
    await getPresetRepo().setState(handle, 'openai', 'DefaultAPI', 'tuning', { memo: '接口预设状态' });
    // Orphan preset state with no matching parent preset row.
    await getPresetRepo().setState(handle, 'openai', 'GhostAPI', 'orphan', { memo: '孤立预设状态' });
    await getPresetRepo().save(handle, 'instruct', 'DefaultInstruct', { system_prefix: '指令你好' });
    await getPresetRepo().setState(handle, 'instruct', 'DefaultInstruct', 'meta', { memo: '指令状态' });
    await getNamedDocRepo().save(handle, 'themes', 'Night', { main_text_color: '#fff', name: '夜色' });
    await getNamedDocRepo().save(handle, 'movingUI', 'Compact', { layout: 'compact' });
    await getNamedDocRepo().save(handle, 'quickReplies', 'Greetings', { list: ['你好'] });
    await getNamedDocRepo().save(handle, 'globalStates', 'app', { flag: '全局你好' });
    await getSettingsRepo().save(handle, { user_name: '测试用户', theme: 'Night' });
    await getGroupRepo().save(handle, 'grp-1', { id: 'grp-1', name: '测试群', chats: [groupChatName], members: ['Alice.png'] });
    await getStatsRepo().save(handle, { Alice: { user_word_count: 12, note: '统计你好' }, timestamp: 1234 });

    // Pure-FS files & sensitive secrets.json. Never clobber live SQLite -wal/-shm/-journal files.
    fs.writeFileSync(path.join(dirs.characters, 'Alice.png'), Buffer.alloc(128, 0x41));
    fs.writeFileSync(path.join(dirs.root, 'secrets.json'), JSON.stringify({ api_key_test: 'secret-value' }));
    fs.writeFileSync(path.join(dirs.root, 'content.log'), 'seeded-log-entry\n');
    fs.writeFileSync(path.join(dirs.root, 'settings.json.backup-001'), '{"backup":true}');
    // Nested file with the same name must still be counted as ordinary disk data.
    fs.mkdirSync(path.join(dirs.root, 'user', 'files', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(dirs.root, 'user', 'files', 'nested', 'luker-storage.sqlite'), Buffer.alloc(256, 0x22));

    return { soloChatName, groupChatName };
}

async function exerciseQuotaInChild({ repoRoot, dataRoot, configPath, scenario }) {
    const { default: assert } = await import('node:assert/strict');
    const { default: fs } = await import('node:fs');
    const { createRequire } = await import('node:module');
    const { default: path } = await import('node:path');
    const { pathToFileURL } = await import('node:url');
    const load = relative => import(pathToFileURL(path.join(repoRoot, relative)).href);

    const { setConfigFilePath } = await load('src/util.js');
    setConfigFilePath(configPath);
    globalThis.DATA_ROOT = dataRoot;

    const { default: express } = await import('express');
    const request = createRequire(path.join(repoRoot, 'tests/package.json'))('supertest');
    const { default: accounts } = await import('node-persist');
    const { initUserStorage, toKey, getUserDirectories, enforceUserQuotaMiddleware } = await load('src/users.js');
    const { initStorage, getChatRepo, getStorageEngine } = await load('src/storage/index.js');
    const { getUserTotalStorageBytes } = await load('src/admin-settings.js');

    await initUserStorage(dataRoot);
    const handle = scenario.handle;
    const dirs = getUserDirectories(handle);
    for (const dirPath of Object.values(dirs)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
    await accounts.setItem(toKey(handle), {
        handle,
        name: handle,
        created: Date.now(),
        password: '',
        salt: '',
        admin: false,
        enabled: true,
        storageQuotaBytes: scenario.quotaBytes,
    });

    let totalBytes;
    let engine;
    if (scenario.mode === 'sqlite') {
        await initStorage({ mode: 'sqlite', directoriesByHandle: getUserDirectories });
        engine = getStorageEngine();
        await getChatRepo().save(
            handle,
            'Alice',
            'quota',
            { user_name: 'T', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', mes: '你好世界'.repeat(scenario.repeat ?? 1), is_user: false }],
            null,
            { isGroup: false },
        );
        // Synthetic inflated WAL file must not push quota over when DB + real disk bytes fit.
        // Checkpoint to DELETE? Keep DB clean: close engine before writing synthetic WAL bytes so live WAL is never corrupted.
        const walSize = scenario.walBytes ?? 0;
        if (walSize > 0) {
            const { default: SqliteDb } = await import('better-sqlite3');
            await engine.close();
            const db = new SqliteDb(path.join(dirs.root, 'luker-storage.sqlite'));
            db.pragma('wal_checkpoint(TRUNCATE)');
            db.pragma('journal_mode = DELETE');
            db.close();
            fs.writeFileSync(path.join(dirs.root, 'luker-storage.sqlite-wal'), Buffer.alloc(walSize, 0x57));
            await initStorage({ mode: 'sqlite', directoriesByHandle: getUserDirectories });
            engine = getStorageEngine();
        }
        totalBytes = await getUserTotalStorageBytes(handle, dirs.root);
        // Swap quota relative to exact measured totalBytes when requested.
        if (scenario.quotaOffset !== undefined) {
            scenario.quotaBytes = totalBytes + scenario.quotaOffset;
        }
    } else {
        // MySQL/Postgres-style DB-only engine stub with 0B on disk.
        await initStorage({ mode: 'fs', directoriesByHandle: getUserDirectories });
        const stubEngine = {
            kind: 'mysql',
            async getUserStorageUsage() {
                return Object.freeze({
                    totalBytes: scenario.dbBytes,
                    chats: { totalBytes: scenario.dbBytes, soloByCharDir: [], groupChats: { chatCount: 0, sizeBytes: 0, mtimeMs: null } },
                    worlds: { count: 0, sizeBytes: 0, mtimeMs: null },
                    presets: {
                        apiPresets: { count: 0, sizeBytes: 0, mtimeMs: null, byDirKey: {} },
                        instructTemplates: { count: 0, sizeBytes: 0, mtimeMs: null, byDirKey: {} },
                        uiElements: { count: 0, sizeBytes: 0, mtimeMs: null, byBucket: {} },
                        mainSettings: { exists: false, sizeBytes: 0, mtimeMs: null },
                    },
                    other: {
                        groups: { count: 0, sizeBytes: 0, mtimeMs: null },
                        globalStates: { count: 0, sizeBytes: 0, mtimeMs: null },
                        stats: { exists: false, sizeBytes: 0, mtimeMs: null },
                    },
                });
            },
        };
        // Temporarily test middleware against active DB engine by injecting via initStorage substitute.
        const origGet = (await load('src/storage/index.js'));
        assert.ok(origGet);
        // Use a real minimal proxy around getStorageEngine by replacing mode through sqlite/stub?
        // Instead exercise enforceUserQuotaMiddleware via a real non-fs engine wired into initStorage.
        const mysqlModule = await load('src/storage/engines/mysql-engine.js');
        const origProto = mysqlModule.MysqlEngine.prototype.getUserStorageUsage;
        mysqlModule.MysqlEngine.prototype.getUserStorageUsage = stubEngine.getUserStorageUsage;
        try {
            await initStorage({
                mode: 'mysql',
                directoriesByHandle: getUserDirectories,
                mysql: { url: 'mysql://unused:unused@127.0.0.1:1/unused' },
            });
            engine = getStorageEngine();
            totalBytes = await getUserTotalStorageBytes(handle, dirs.root);
            const app = express();
            app.use((req, _res, next) => {
                req.user = {
                    profile: { handle, admin: false, enabled: true, storageQuotaBytes: scenario.quotaBytes },
                    directories: dirs,
                };
                next();
            });
            app.use(enforceUserQuotaMiddleware);
            app.post('/api/chats/save', (_req, res) => res.status(200).json({ ok: true }));
            const res = await request(app).post('/api/chats/save').set('content-length', '0');
            return { status: res.status, usedBytes: res.body?.usedBytes ?? null, totalBytes };
        } finally {
            mysqlModule.MysqlEngine.prototype.getUserStorageUsage = origProto;
            await engine?.close?.();
        }
    }

    const app = express();
    app.use((req, _res, next) => {
        req.user = {
            profile: { handle, admin: false, enabled: true, storageQuotaBytes: scenario.quotaBytes },
            directories: dirs,
        };
        next();
    });
    app.use(enforceUserQuotaMiddleware);
    app.post('/api/chats/save', (_req, res) => res.status(200).json({ ok: true }));
    const res = await request(app).post('/api/chats/save').set('content-length', String(scenario.contentLength ?? 0));
    await engine?.close?.();
    return { status: res.status, usedBytes: res.body?.usedBytes ?? null, totalBytes };
}

describe('DB-aware storage usage, inspector parity, overview, and quota', () => {
    let tempRoot = null;
    let prevDataRoot;
    let prevConfigPath;

    beforeEach(async () => {
        prevDataRoot = globalThis.DATA_ROOT;
        prevConfigPath = getConfigFilePath();
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-inspector-db-'));
        const dataRoot = path.join(tempRoot, 'data');
        fs.mkdirSync(dataRoot, { recursive: true });
        const configPath = path.join(tempRoot, 'config.yaml');
        fs.writeFileSync(configPath, yaml.stringify({
            dataRoot,
            enableUserAccounts: true,
            storage: { mode: 'sqlite' },
        }), 'utf8');
        setConfigFilePath(configPath);
        reloadConfigCache();
        globalThis.DATA_ROOT = dataRoot;
        await storage.init({ dir: path.join(dataRoot, '_storage'), ttl: false, expiredInterval: 0 });
    });

    afterEach(async () => {
        try {
            const engine = getStorageEngine();
            await engine?.close?.();
        } catch {
            // Storage may not have been initialized in a failing test.
        }
        globalThis.DATA_ROOT = prevDataRoot;
        setConfigFilePath(prevConfigPath);
        reloadConfigCache();
        if (tempRoot) {
            fs.rmSync(tempRoot, { recursive: true, force: true });
            tempRoot = null;
        }
    });

    test('SQLite getUserStorageUsage measures UTF-8 bytes and splits all 9 tables accurately', async () => {
        await initStorage({ mode: 'sqlite', directoriesByHandle: getUserDirectories });
        const handle = uniqueHandle('usage');
        const dirs = await registerUser(handle);
        await seedRichSqliteUser(handle, dirs);

        const usage = await getStorageEngine().getUserStorageUsage(handle);
        const expected = querySqliteTableBytes(path.join(dirs.root, 'luker-storage.sqlite'));

        expect(usage).not.toBeNull();
        expect(Object.isFrozen(usage)).toBe(true);
        expect(Object.isFrozen(usage.chats)).toBe(true);
        expect(Object.isFrozen(usage.chats.soloByCharDir)).toBe(true);
        expect(Object.isFrozen(usage.presets.apiPresets.byDirKey)).toBe(true);

        // UTF-8 byte count must strictly exceed character length for non-ASCII content.
        expect(expected.chatsSolo).toBeGreaterThan(expected.chatsSoloChars);
        expect(usage.chats.soloByCharDir).toHaveLength(1);
        expect(usage.chats.soloByCharDir[0].charDir).toBe('Alice');
        expect(usage.chats.soloByCharDir[0].chatCount).toBe(1);
        expect(usage.chats.soloByCharDir[0].sizeBytes).toBe(expected.chatsSolo + expected.chatStatesSolo);
        expect(usage.chats.groupChats.chatCount).toBe(1);
        expect(usage.chats.groupChats.sizeBytes).toBe(expected.chatsGroup + expected.chatStatesGroup);
        expect(usage.chats.totalBytes).toBe(expected.chatsSolo + expected.chatStatesSolo + expected.chatsGroup + expected.chatStatesGroup);

        expect(usage.worlds.count).toBe(1);
        expect(usage.worlds.sizeBytes).toBe(expected.worlds);

        expect(usage.presets.apiPresets.count).toBe(1);
        expect(usage.presets.apiPresets.sizeBytes).toBe(expected.presetsApi + expected.presetStatesApi);
        expect(usage.presets.apiPresets.byDirKey.openAI_Settings.sizeBytes).toBe(expected.presetsApi + expected.presetStatesApi);

        expect(usage.presets.instructTemplates.count).toBe(1);
        expect(usage.presets.instructTemplates.sizeBytes).toBe(expected.presetsInstruct + expected.presetStatesInstruct);
        expect(usage.presets.instructTemplates.byDirKey.instruct.sizeBytes).toBe(expected.presetsInstruct + expected.presetStatesInstruct);

        expect(usage.presets.uiElements.count).toBe(3);
        expect(usage.presets.uiElements.sizeBytes).toBe(expected.uiElements);
        expect(usage.presets.uiElements.byBucket.themes.count).toBe(1);
        expect(usage.presets.uiElements.byBucket.movingUI.count).toBe(1);
        expect(usage.presets.uiElements.byBucket.quickReplies.count).toBe(1);

        expect(usage.presets.mainSettings.exists).toBe(true);
        expect(usage.presets.mainSettings.sizeBytes).toBe(expected.settings);

        expect(usage.other.groups.count).toBe(1);
        expect(usage.other.groups.sizeBytes).toBe(expected.groups);
        expect(usage.other.globalStates.count).toBe(1);
        expect(usage.other.globalStates.sizeBytes).toBe(expected.globalStates);
        expect(usage.other.stats.exists).toBe(true);
        expect(usage.other.stats.sizeBytes).toBe(expected.stats);

        const sumTables = expected.chatsSolo + expected.chatStatesSolo + expected.chatsGroup + expected.chatStatesGroup
            + expected.worlds + expected.presetsApi + expected.presetStatesApi
            + expected.presetsInstruct + expected.presetStatesInstruct
            + expected.uiElements + expected.settings + expected.groups + expected.globalStates + expected.stats;
        expect(usage.totalBytes).toBe(sumTables);
    });

    test('SQLite inspector L0-L4, aggregate views, total bytes, and admin overview match without double-counting .sqlite*', async () => {
        await initStorage({ mode: 'sqlite', directoriesByHandle: getUserDirectories });
        const handle = uniqueHandle('inspect');
        const dirs = await registerUser(handle);
        const { soloChatName, groupChatName } = await seedRichSqliteUser(handle, dirs);

        const dbUsage = await getStorageEngine().getUserStorageUsage(handle);
        const diskExcluded = await getDirectorySizeBytes(dirs.root, { excludeSqliteDbFiles: true });
        const diskIncluded = await getDirectorySizeBytes(dirs.root);
        // Real root-level luker-storage.sqlite (+ -wal/-shm) are excluded while nested copy (256B) remains counted.
        const realSqliteSize = fs.statSync(path.join(dirs.root, 'luker-storage.sqlite')).size;
        expect(diskIncluded).toBeGreaterThanOrEqual(diskExcluded + realSqliteSize);
        expect(diskExcluded).toBeGreaterThanOrEqual(128 + 256);

        // Synthetic root-level WAL/SHM/journal files must all be excluded without touching the live DB.
        const syntheticRoot = path.join(tempRoot, 'synthetic-sqlite-dir');
        fs.mkdirSync(path.join(syntheticRoot, 'sub'), { recursive: true });
        fs.writeFileSync(path.join(syntheticRoot, 'luker-storage.sqlite'), Buffer.alloc(1000, 1));
        fs.writeFileSync(path.join(syntheticRoot, 'luker-storage.sqlite-wal'), Buffer.alloc(2000, 2));
        fs.writeFileSync(path.join(syntheticRoot, 'luker-storage.sqlite-shm'), Buffer.alloc(3000, 3));
        fs.writeFileSync(path.join(syntheticRoot, 'luker-storage.sqlite-journal'), Buffer.alloc(4000, 4));
        fs.writeFileSync(path.join(syntheticRoot, 'sub', 'luker-storage.sqlite'), Buffer.alloc(500, 5));
        expect(await getDirectorySizeBytes(syntheticRoot, { excludeSqliteDbFiles: true })).toBe(500);
        expect(await getDirectorySizeBytes(syntheticRoot)).toBe(10_500);

        const totalBytes = await getUserTotalStorageBytes(handle, dirs.root);
        expect(totalBytes).toBe(diskExcluded + dbUsage.totalBytes);

        // L0 root
        const l0 = await resolvePath(dirs.root, [], {
            target: { type: 'self', handle },
            user: { handle, storageQuotaBytes: -1 },
            adminSettings: UNLIMITED_ADMIN,
        });
        expect(l0.entries).toHaveLength(10);
        const byKey = Object.fromEntries(l0.entries.map(e => [e.key, e]));
        expect(byKey.chats.sizeBytes).toBe(dbUsage.chats.totalBytes);
        expect(byKey.worlds.sizeBytes).toBe(dbUsage.worlds.sizeBytes);
        expect(byKey.presets.sizeBytes).toBe(
            dbUsage.presets.apiPresets.sizeBytes
            + dbUsage.presets.instructTemplates.sizeBytes
            + dbUsage.presets.uiElements.sizeBytes
            + dbUsage.presets.mainSettings.sizeBytes
            + Buffer.byteLength('{"backup":true}'),
        );
        expect(byKey.other.sizeBytes).toBeGreaterThan(0);
        expect(byKey.other.sizeBytes).toBe(
            dbUsage.other.groups.sizeBytes
            + dbUsage.other.globalStates.sizeBytes
            + dbUsage.other.stats.sizeBytes
            + fs.statSync(path.join(dirs.root, 'secrets.json')).size
            + fs.statSync(path.join(dirs.root, 'content.log')).size,
        );
        expect(l0.quota.usedBytes).toBe(totalBytes);

        // L1 chats
        const chatsL1 = await resolvePath(dirs.root, ['chats'], {
            target: { type: 'self', handle },
            user: { handle },
            adminSettings: UNLIMITED_ADMIN,
        });
        expect(chatsL1.entries.map(e => e.key)).toEqual(expect.arrayContaining(['Alice', '__group_chats__']));
        expect(chatsL1.entries.find(e => e.key === 'Alice').kind).toBe('character-chat-group');
        expect(chatsL1.entries.find(e => e.key === '__group_chats__').kind).toBe('group-chats-virtual');

        // L2 solo chats + group chats
        const aliceChats = await resolvePath(dirs.root, ['chats', 'Alice'], {
            target: { type: 'self', handle },
            user: { handle },
            adminSettings: UNLIMITED_ADMIN,
        });
        expect(aliceChats.entries).toHaveLength(1);
        expect(aliceChats.entries[0].key).toBe(soloChatName);
        expect(aliceChats.entries[0].kind).toBe('chat-file');
        expect(aliceChats.entries[0].canDrill).toBe(true);
        expect(aliceChats.entries[0].sizeBytes).toBe(dbUsage.chats.soloByCharDir[0].sizeBytes);

        const groupChats = await resolvePath(dirs.root, ['chats', '__group_chats__'], {
            target: { type: 'self', handle },
            user: { handle },
            adminSettings: UNLIMITED_ADMIN,
        });
        expect(groupChats.entries).toHaveLength(1);
        expect(groupChats.entries[0].key).toBe(groupChatName);
        expect(groupChats.entries[0].kind).toBe('chat-file');

        // L3/L4 single chat breakdown
        const chatDetail = await resolvePath(dirs.root, ['chats', 'Alice', soloChatName], {
            target: { type: 'self', handle },
            user: { handle },
            adminSettings: UNLIMITED_ADMIN,
        });
        expect(chatDetail.isLeaf).toBe(true);
        expect(chatDetail.entries.find(e => e.kind === 'chat-metadata')?.sizeBytes).toBeGreaterThan(0);
        expect(chatDetail.entries.find(e => e.kind === 'chat-messages')?.sizeBytes).toBeGreaterThan(0);
        const sidecar = chatDetail.entries.find(e => e.kind === 'chat-sidecar');
        expect(sidecar).toBeTruthy();
        expect(sidecar.label).toBe('memory');
        expect(sidecar.sizeBytes).toBe(Buffer.byteLength(JSON.stringify({ summary: '你好世界状态' }), 'utf8'));

        // Worlds
        const worlds = await resolvePath(dirs.root, ['worlds'], {
            target: { type: 'self', handle },
            user: { handle },
            adminSettings: UNLIMITED_ADMIN,
        });
        expect(worlds.isLeaf).toBe(true);
        expect(worlds.entries).toHaveLength(1);
        expect(worlds.entries[0].key).toBe('LoreMain');
        expect(worlds.entries[0].sizeBytes).toBe(dbUsage.worlds.sizeBytes);

        // Presets + sub-categories
        const presets = await resolvePath(dirs.root, ['presets'], {
            target: { type: 'self', handle },
            user: { handle },
            adminSettings: UNLIMITED_ADMIN,
        });
        expect(presets.entries.map(e => e.key)).toEqual(['api-presets', 'ui-elements', 'instruct-templates', 'main-settings']);

        const apiPresets = await resolvePath(dirs.root, ['presets', 'api-presets'], {
            target: { type: 'self', handle },
            user: { handle },
            adminSettings: UNLIMITED_ADMIN,
        });
        expect(apiPresets.entries.map(e => e.label)).toEqual(expect.arrayContaining([
            'openAI_Settings/DefaultAPI',
            'openAI_Settings/DefaultAPI.luker-state.tuning.json',
            'openAI_Settings/GhostAPI.luker-state.orphan.json',
        ]));

        const instructPresets = await resolvePath(dirs.root, ['presets', 'instruct-templates'], {
            target: { type: 'self', handle },
            user: { handle },
            adminSettings: UNLIMITED_ADMIN,
        });
        expect(instructPresets.entries.map(e => e.label)).toEqual(expect.arrayContaining([
            'instruct/DefaultInstruct',
            'instruct/DefaultInstruct.luker-state.meta.json',
        ]));

        const uiElements = await resolvePath(dirs.root, ['presets', 'ui-elements'], {
            target: { type: 'self', handle },
            user: { handle },
            adminSettings: UNLIMITED_ADMIN,
        });
        expect(uiElements.entries.map(e => e.label)).toEqual(expect.arrayContaining([
            'themes/Night',
            'movingUI/Compact',
            'quickReplies/Greetings',
        ]));

        const mainSettings = await resolvePath(dirs.root, ['presets', 'main-settings'], {
            target: { type: 'self', handle },
            user: { handle },
            adminSettings: UNLIMITED_ADMIN,
        });
        expect(mainSettings.entries.map(e => e.key)).toEqual(expect.arrayContaining([
            'settings.json',
            'settings.json.backup-001',
        ]));

        // Other
        const other = await resolvePath(dirs.root, ['other'], {
            target: { type: 'self', handle },
            user: { handle },
            adminSettings: UNLIMITED_ADMIN,
        });
        const otherKeys = other.entries.map(e => e.key);
        expect(otherKeys).toEqual(expect.arrayContaining(['groups', 'states', 'stats.json', 'secrets.json', 'content.log']));
        expect(otherKeys.some(k => k.startsWith('luker-storage.sqlite'))).toBe(false);
        const secretsEntry = other.entries.find(e => e.key === 'secrets.json');
        expect(secretsEntry.kind).toBe('sensitive-blob');
        expect(secretsEntry.canDrill).toBe(false);

        // Aggregate admin views
        const aggRoot = await enumerateAggregateRoot([{ handle, root: dirs.root }], UNLIMITED_ADMIN);
        const aggByKey = Object.fromEntries(aggRoot.entries.map(e => [e.key, e]));
        expect(aggRoot.quota.usedBytes).toBe(totalBytes);
        expect(aggByKey.chats.sizeBytes).toBe(dbUsage.chats.totalBytes);
        expect(aggByKey.other.sizeBytes).toBe(byKey.other.sizeBytes);

        const aggOther = await enumerateAggregateCategory([{ handle, root: dirs.root }], 'other');
        expect(aggOther.entries[0].sizeBytes).toBe(byKey.other.sizeBytes);

        // POST /overview
        const overviewRes = await request(makeAdminApp()).post('/overview').send({});
        expect(overviewRes.status).toBe(200);
        const userRow = overviewRes.body.users.find(u => u.handle === handle);
        expect(userRow.storageBytes).toBe(totalBytes);
        expect(overviewRes.body.totals.storageBytes).toBe(totalBytes);
    });

    test('enforceUserQuotaMiddleware counts SQLite bytes without double-counting WAL and rejects DB-only over-quota with 413', async () => {
        const sqliteDataRoot = path.join(tempRoot, 'quota-sqlite');
        fs.mkdirSync(sqliteDataRoot, { recursive: true });
        const sqliteConfig = path.join(sqliteDataRoot, 'config.yaml');
        fs.writeFileSync(sqliteConfig, 'enableUserAccounts: true\nstorage:\n  mode: sqlite\n', 'utf8');

        const overRes = await execFileAsync(process.execPath, [
            '--input-type=module',
            '--eval',
            `console.log(JSON.stringify(await (${exerciseQuotaInChild.toString()})(${JSON.stringify({
                repoRoot,
                dataRoot: sqliteDataRoot,
                configPath: sqliteConfig,
                scenario: { mode: 'sqlite', handle: 'q_over', repeat: 5, walBytes: 100_000, quotaOffset: -1 },
            })})));`,
        ], { cwd: repoRoot });
        const overParsed = JSON.parse(overRes.stdout.trim().split('\n').pop());
        expect(overParsed.status).toBe(413);
        expect(overParsed.usedBytes).toBe(overParsed.totalBytes);

        const underRes = await execFileAsync(process.execPath, [
            '--input-type=module',
            '--eval',
            `console.log(JSON.stringify(await (${exerciseQuotaInChild.toString()})(${JSON.stringify({
                repoRoot,
                dataRoot: sqliteDataRoot,
                configPath: sqliteConfig,
                scenario: { mode: 'sqlite', handle: 'q_under', repeat: 2, walBytes: 200_000, quotaOffset: 500 },
            })})));`,
        ], { cwd: repoRoot });
        const underParsed = JSON.parse(underRes.stdout.trim().split('\n').pop());
        expect(underParsed.status).toBe(200);

        const dbOnlyDataRoot = path.join(tempRoot, 'quota-dbonly');
        fs.mkdirSync(dbOnlyDataRoot, { recursive: true });
        const dbOnlyConfig = path.join(dbOnlyDataRoot, 'config.yaml');
        fs.writeFileSync(dbOnlyConfig, 'enableUserAccounts: true\n', 'utf8');

        const dbOnlyRes = await execFileAsync(process.execPath, [
            '--input-type=module',
            '--eval',
            `console.log(JSON.stringify(await (${exerciseQuotaInChild.toString()})(${JSON.stringify({
                repoRoot,
                dataRoot: dbOnlyDataRoot,
                configPath: dbOnlyConfig,
                scenario: { mode: 'mysql-stub', handle: 'q_mysql', dbBytes: 10_000, quotaBytes: 5_000 },
            })})));`,
        ], { cwd: repoRoot });
        const dbOnlyParsed = JSON.parse(dbOnlyRes.stdout.trim().split('\n').pop());
        expect(dbOnlyParsed.status).toBe(413);
        expect(dbOnlyParsed.usedBytes).toBe(10_000);
        expect(dbOnlyParsed.totalBytes).toBe(10_000);
    });

    test('FS mode returns null usage and preserves baseline resolvePath and getUserTotalStorageBytes', async () => {
        await initStorage({ mode: 'fs', directoriesByHandle: getUserDirectories });
        const handle = uniqueHandle('fs_base');
        const dirs = await registerUser(handle);
        fs.writeFileSync(path.join(dirs.worlds, 'Book.json'), JSON.stringify({ entries: {} }));
        fs.writeFileSync(path.join(dirs.root, 'secrets.json'), '{}');
        fs.writeFileSync(path.join(dirs.root, 'luker-storage.sqlite'), Buffer.alloc(1024, 0x33));

        expect(await getStorageEngine().getUserStorageUsage(handle)).toBeNull();
        const diskTotal = await getDirectorySizeBytes(dirs.root);
        expect(await getUserTotalStorageBytes(handle, dirs.root)).toBe(diskTotal);

        const l0 = await resolvePath(dirs.root, [], {
            target: { type: 'self', handle },
            user: { handle, storageQuotaBytes: -1 },
            adminSettings: UNLIMITED_ADMIN,
        });
        expect(l0.quota.usedBytes).toBe(diskTotal);
        const other = await resolvePath(dirs.root, ['other'], {
            target: { type: 'self', handle },
            user: { handle },
            adminSettings: UNLIMITED_ADMIN,
        });
        expect(other.entries.map(e => e.key)).toEqual(expect.arrayContaining(['luker-storage.sqlite', 'secrets.json']));
    });

    test('PgEngine getUserStorageUsage uses REPEATABLE READ READ ONLY snapshot and octet_length(doc::text)', async () => {
        const queries = [];
        const fakeClient = {
            on() {},
            removeListener() {},
            release() {},
            async query(sql) {
                queries.push(String(sql).trim());
                return { rows: [] };
            },
        };
        const engine = new PgEngine({ url: 'postgresql://unused:unused@127.0.0.1:1/unused' });
        engine._schemaReady = Promise.resolve();
        engine._pool.connect = async () => fakeClient;
        try {
            const usage = await engine.getUserStorageUsage('alice');
            expect(usage.totalBytes).toBe(0);
            expect(queries[0]).toBe('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
            expect(queries[queries.length - 1]).toBe('COMMIT');
            const selectQueries = queries.slice(1, -1);
            expect(selectQueries).toHaveLength(9);
            for (const sql of selectQueries) {
                expect(sql).toMatch(/octet_length\((?:header_doc|meta_doc|doc)::text\)/);
                expect(sql).not.toMatch(/\bLENGTH\s*\(/i);
            }
        } finally {
            await engine.close();
        }
    });

    test('getUserTotalStorageBytes throws when a non-FS engine returns null or invalid totalBytes', async () => {
        await initStorage({ mode: 'sqlite', directoriesByHandle: getUserDirectories });
        const handle = uniqueHandle('invalid_usage');
        const dirs = await registerUser(handle);
        const engine = getStorageEngine();
        const spy = jest.spyOn(engine, 'getUserStorageUsage');
        try {
            spy.mockResolvedValueOnce(null);
            await expect(getUserTotalStorageBytes(handle, dirs.root))
                .rejects.toThrow(/getUserTotalStorageBytes: invalid storage usage returned by sqlite engine/);

            spy.mockResolvedValueOnce({ totalBytes: Number.NaN });
            await expect(getUserTotalStorageBytes(handle, dirs.root))
                .rejects.toThrow(/getUserTotalStorageBytes: invalid storage usage returned by sqlite engine/);
        } finally {
            spy.mockRestore();
            await engine.close();
        }
    });
});
