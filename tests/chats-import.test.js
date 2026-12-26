import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, jest, test } from '@jest/globals';
import { getStorageEngine, initStorage } from '../src/storage/index.js';

process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'true';

/** @type {import('../src/endpoints/chats.js')} */
let chats;

beforeAll(async () => {
    chats = await import('../src/endpoints/chats.js');
});

describe('CAI Tools chat import', () => {
    test('CAI Tools histories imported in the same millisecond get distinct files', async () => {
        const handle = chats.router.stack.find(layer => layer.route?.path === '/import').route.stack.at(-1).handle;
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-cai-'));
        const chatsDir = path.join(root, 'chats');
        fs.mkdirSync(chatsDir, { recursive: true });
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => ({ root, chats: chatsDir }),
        });
        try {
            jest.spyOn(Date, 'now').mockReturnValue(1700000000000);
            const folder = path.join(chatsDir, 'Bob');
            fs.mkdirSync(folder);
            const texts = ['one', 'two', 'three'];
            const histories = texts.map(text => ({ msgs: [{ text, src: { is_human: false } }] }));
            fs.writeFileSync(path.join(root, 'input.json'), JSON.stringify({ histories: { histories } }));
            const body = { file_type: 'json', avatar_url: 'Bob.png', character_name: 'Bob', user_name: 'User' };
            const file = { destination: root, filename: 'input.json' };
            const send = jest.fn();
            const res = { send, status: jest.fn(() => res), sendStatus: jest.fn() };
            await handle({ user: { profile: { handle: 'test-user' }, directories: { root, chats: chatsDir } }, body, file }, res);
            const result = send.mock.calls[0][0];
            expect(result.res).toBe(true);
            expect(new Set(result.fileNames).size).toBe(3);
            const messages = result.fileNames.map(name => JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8').split('\n')[1]));
            expect(messages.map(message => message.mes)).toEqual(texts);
        } finally {
            jest.restoreAllMocks();
            const engine = getStorageEngine();
            if (engine && typeof engine.close === 'function') {
                await engine.close();
            }
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('removeInjectFilters', () => {
    const message = JSON.stringify({ name: 'Char', is_user: false, mes: 'Hello', send_date: '2026-01-01T00:00:00.000Z' });

    test('removes stored filters and keeps the injections', () => {
        const header = {
            user_name: 'User',
            character_name: 'Char',
            chat_metadata: {
                integrity: 'abc',
                script_injects: {
                    first: { value: 'First', position: 1, depth: 4, scan: false, role: 0, filter: '{: /pass true :}' },
                    second: { value: 'Second', position: 1, depth: 2, scan: true, role: 1, filter: null },
                    third: { value: 'Third', position: 0, depth: 4, scan: false, role: 0 },
                },
            },
        };
        const data = [JSON.stringify(header), message].join('\n');

        const [headerLine, ...rest] = chats.removeInjectFilters(data).split('\n');
        const result = JSON.parse(headerLine);

        expect(rest).toEqual([message]);
        expect(result.chat_metadata.integrity).toBe('abc');
        expect(result.chat_metadata.script_injects).toEqual({
            first: { value: 'First', position: 1, depth: 4, scan: false, role: 0 },
            second: { value: 'Second', position: 1, depth: 2, scan: true, role: 1 },
            third: { value: 'Third', position: 0, depth: 4, scan: false, role: 0 },
        });
    });

    test('keeps chats without stored filters byte-identical', () => {
        const withoutFilters = [
            JSON.stringify({ chat_metadata: { script_injects: { a: { value: 'A', position: 1, depth: 4 } } } }),
            message,
        ].join('\r\n');
        const withoutInjects = [JSON.stringify({ user_name: 'User', chat_metadata: {} }), message].join('\n');

        expect(chats.removeInjectFilters(withoutFilters)).toBe(withoutFilters);
        expect(chats.removeInjectFilters(withoutInjects)).toBe(withoutInjects);
    });

    test('handles single-line, empty and unparseable input', () => {
        const singleLine = JSON.stringify({ chat_metadata: { script_injects: { a: { value: 'A', filter: '{: :}' } } } });

        expect(JSON.parse(chats.removeInjectFilters(singleLine))).toEqual({ chat_metadata: { script_injects: { a: { value: 'A' } } } });
        expect(chats.removeInjectFilters('')).toBe('');
        expect(chats.removeInjectFilters('not json\nmore')).toBe('not json\nmore');
    });
});
