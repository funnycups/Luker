import { beforeEach, afterEach, describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { initStorage, getStorageEngine } from '../src/storage/index.js';
import { getConfigEnvKeys } from '../src/util.js';
import { ChatIntegrityConflictError } from '../src/chats/errors.js';
import { flushChatBackups } from '../src/chats/backups.js';
import { invalidateRecentChatIndex } from '../src/chats/recent-index.js';
import { getChat, saveChat } from '../src/chats/service.js';

const BOM = String.fromCharCode(0xFEFF);
const SLUG = '1e6905db-bab6-4901-913b-06d18cab5a8f';
const OTHER_SLUG = 'f1c1d103-464a-418a-a643-f9dab81589b9';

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

function makeChat(slug, mes = 'Hello') {
    const metadata = slug ? { integrity: slug } : {};
    return [
        { user_name: 'User', character_name: 'Char', chat_metadata: metadata },
        { name: 'Char', is_user: false, mes },
    ];
}

function toJsonl(chatData) {
    return `${chatData.map(m => JSON.stringify(m)).join('\n')}\n`;
}

async function captureError(fn) {
    try {
        await fn();
        return null;
    } catch (err) {
        return err;
    }
}

describe('saveChat integrity check (FsEngine + ChatRepo)', () => {
    const handle = 'default-user';
    const charDir = 'Char';
    const chatName = 'chat';
    let savedEnv;
    let tmpDir;
    let directories;
    let owner;
    let chatFile;

    beforeEach(async () => {
        const allKeys = collectAllEnvKeys();
        savedEnv = Object.fromEntries(allKeys.map(k => [k, process.env[k]]));
        for (const k of allKeys) {
            delete process.env[k];
        }
        process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
        process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
        process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
        process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'true';

        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-chat-integrity-'));
        const userRoot = path.join(tmpDir, handle);
        directories = {
            root: userRoot,
            chats: path.join(userRoot, 'chats'),
            groupChats: path.join(userRoot, 'group chats'),
            backups: path.join(userRoot, 'backups'),
        };
        fs.mkdirSync(path.join(directories.chats, charDir), { recursive: true });
        fs.mkdirSync(directories.groupChats, { recursive: true });
        fs.mkdirSync(directories.backups, { recursive: true });

        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => directories,
        });

        owner = { handle, directories };
        chatFile = path.join(directories.chats, charDir, `${chatName}.jsonl`);
    });

    afterEach(async () => {
        flushChatBackups(directories.backups);
        await invalidateRecentChatIndex(owner);
        const engine = getStorageEngine();
        if (engine && typeof engine.close === 'function') {
            await engine.close();
        }
        for (const [k, v] of Object.entries(savedEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function save(chatData, { force = false, isNewChat = false } = {}) {
        return saveChat(owner, { charDir, name: chatName }, { chatData, force, isNewChat });
    }

    test('writes a new file when none exists', async () => {
        const { integrity } = await save(makeChat(SLUG));
        expect(typeof integrity).toBe('string');
        expect(integrity.length).toBeGreaterThan(0);

        const loaded = await getChat(owner, { charDir, name: chatName });
        expect(loaded.integrity).toBe(integrity);
        expect(loaded.body).toEqual([{ name: 'Char', is_user: false, mes: 'Hello' }]);
    });

    test('overwrites when the integrity slug matches and rotates integrity', async () => {
        fs.writeFileSync(chatFile, toJsonl(makeChat(SLUG)));
        const { integrity } = await save(makeChat(SLUG, 'Updated'));
        expect(integrity).not.toBe(SLUG);

        const loaded = await getChat(owner, { charDir, name: chatName });
        expect(loaded.integrity).toBe(integrity);
        expect(loaded.body[0].mes).toBe('Updated');
    });

    test('refuses to overwrite when the integrity slug mismatches with real currentIntegrity and keeps original bytes', async () => {
        const originalBytes = toJsonl(makeChat(SLUG));
        fs.writeFileSync(chatFile, originalBytes);

        const err = await captureError(() => save(makeChat(OTHER_SLUG, 'Overwrite Attempt')));
        expect(err).toBeInstanceOf(ChatIntegrityConflictError);
        expect(err.status).toBe(409);
        expect(err.code).toBe('integrity');
        expect(err.currentIntegrity).toBe(SLUG);
        expect(err.expectedIntegrity).toBe(OTHER_SLUG);
        expect(fs.readFileSync(chatFile, 'utf8')).toBe(originalBytes);
    });

    test('refuses non-forced save with slug over a legacy chat lacking integrity, then overwrites when force=true', async () => {
        const legacyHeader = JSON.stringify({ user_name: 'User', character_name: 'Char', create_date: '2023-01-01' });
        const originalBytes = `${legacyHeader}\n${JSON.stringify({ name: 'Char', mes: 'Old' })}\n`;
        fs.writeFileSync(chatFile, originalBytes);

        const err = await captureError(() => save(makeChat(SLUG, 'Blocked')));
        expect(err).toBeInstanceOf(ChatIntegrityConflictError);
        expect(err.currentIntegrity).toBe('');
        expect(err.expectedIntegrity).toBe(SLUG);
        expect(fs.readFileSync(chatFile, 'utf8')).toBe(originalBytes);

        const { integrity } = await save(makeChat(SLUG, 'Upgraded'), { force: true });
        expect(typeof integrity).toBe('string');
        expect(integrity.length).toBeGreaterThan(0);

        const loaded = await getChat(owner, { charDir, name: chatName });
        expect(loaded.integrity).toBe(integrity);
        expect(loaded.body[0].mes).toBe('Upgraded');
    });

    test.each([
        ['empty file', ''],
        ['corrupted first line', 'this is not json{{{'],
        ['truncated first line', toJsonl(makeChat(SLUG)).slice(0, 25)],
        ['non-object first line', `42\n${JSON.stringify({ name: 'Char', mes: 'Orphan' })}`],
    ])('refuses %s in non-forced mode keeping original bytes, and recovers when force=true', async (_label, originalBytes) => {
        fs.writeFileSync(chatFile, originalBytes);

        const err = await captureError(() => save(makeChat(SLUG, 'Blocked')));
        expect(err).toBeInstanceOf(ChatIntegrityConflictError);
        expect(err.status).toBe(409);
        expect(err.currentIntegrity).toBe('');
        expect(err.expectedIntegrity).toBe(SLUG);
        expect(fs.readFileSync(chatFile, 'utf8')).toBe(originalBytes);

        const { integrity } = await save(makeChat(SLUG, 'Recovered'), { force: true });
        expect(typeof integrity).toBe('string');
        expect(integrity.length).toBeGreaterThan(0);

        const loaded = await getChat(owner, { charDir, name: chatName });
        expect(loaded.integrity).toBe(integrity);
        expect(loaded.body[0].mes).toBe('Recovered');
    });

    test('handles leading UTF-8 BOM on matching overwrite and mismatching refusal', async () => {
        fs.writeFileSync(chatFile, BOM + toJsonl(makeChat(SLUG)));
        const { integrity } = await save(makeChat(SLUG, 'Updated behind BOM'));
        expect(integrity).not.toBe(SLUG);
        expect((await getChat(owner, { charDir, name: chatName })).body[0].mes).toBe('Updated behind BOM');

        const originalWithBom = BOM + toJsonl(makeChat(SLUG));
        fs.writeFileSync(chatFile, originalWithBom);
        const err = await captureError(() => save(makeChat(OTHER_SLUG, 'Rejected behind BOM')));
        expect(err).toBeInstanceOf(ChatIntegrityConflictError);
        expect(err.currentIntegrity).toBe(SLUG);
        expect(err.expectedIntegrity).toBe(OTHER_SLUG);
        expect(fs.readFileSync(chatFile, 'utf8')).toBe(originalWithBom);
    });

    test('refuses to overwrite an existing chat with an integrity slug when the incoming chat has no slug', async () => {
        const originalBytes = toJsonl(makeChat(SLUG));
        fs.writeFileSync(chatFile, originalBytes);

        const err = await captureError(() => save(makeChat(null, 'No slug incoming')));
        expect(err).toBeInstanceOf(ChatIntegrityConflictError);
        expect(err.status).toBe(409);
        expect(err.code).toBe('integrity');
        expect(err.currentIntegrity).toBe(SLUG);
        expect(fs.readFileSync(chatFile, 'utf8')).toBe(originalBytes);
    });

    test('still allows saving without an integrity slug to a new or legacy file', async () => {
        const { integrity } = await save(makeChat(null, 'Brand new without slug'));
        expect(typeof integrity).toBe('string');
        expect(integrity.length).toBeGreaterThan(0);

        const loaded = await getChat(owner, { charDir, name: chatName });
        expect(loaded.body[0].mes).toBe('Brand new without slug');
    });

    test('refuses a new chat over a file that already has messages, with or without a slug', async () => {
        for (const slug of [SLUG, null]) {
            const originalBytes = toJsonl(makeChat(slug));
            fs.writeFileSync(chatFile, originalBytes);

            const err = await captureError(() => save(makeChat(slug ?? OTHER_SLUG, 'New chat'), { isNewChat: true }));
            expect(err).toBeInstanceOf(ChatIntegrityConflictError);
            expect(fs.readFileSync(chatFile, 'utf8')).toBe(originalBytes);
        }
    });

    test('allows a new chat over a missing file or a file with only a header', async () => {
        const created = await save(makeChat(SLUG, 'Fresh'), { isNewChat: true });
        expect(typeof created.integrity).toBe('string');

        fs.writeFileSync(chatFile, toJsonl([makeChat(SLUG)[0]]));
        const overHeaderOnly = await save(makeChat(SLUG, 'Over header only'), { isNewChat: true });
        expect(typeof overHeaderOnly.integrity).toBe('string');
        expect((await getChat(owner, { charDir, name: chatName })).body[0].mes).toBe('Over header only');
    });
});
