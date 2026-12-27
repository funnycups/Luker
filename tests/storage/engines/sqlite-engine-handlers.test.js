import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteEngine } from '../../../src/storage/engines/sqlite-engine.js';
import { NotFoundError } from '../../../src/storage/errors.js';

describe('SqliteEngine — chat handler', () => {
    let tmpDir, engine;
    const handle = 'u';
    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sqlite-chat-'));
        engine = new SqliteEngine({
            directoriesByHandle: () => ({ root: path.join(tmpDir, handle) }),
        });
    });
    afterEach(() => {
        engine.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const chatKey = (overrides = {}) => ({
        kind: 'chat', handle, charDir: 'TestChar', name: 'chat1',
        isGroup: false, groupId: undefined, ...overrides,
    });

    test('put/get round-trip, overwrite preserves created_at, group chat uses groupId, delete returns boolean', async () => {
        expect(await engine.withTransaction(handle, (tx) => tx.getResource(chatKey()))).toBeNull();
        expect(await engine.withTransaction(handle, (tx) => tx.deleteResource(chatKey()))).toBe(false);

        await engine.withTransaction(handle, (tx) => {
            tx.putResource(chatKey(), {
                header: { chat_metadata: { foo: 'bar' } },
                body: [{ name: 'User', mes: 'hi' }],
                integrity: 'v1', updatedAt: 100, createdAt: 50,
            });
        });
        const got1 = await engine.withTransaction(handle, (tx) => tx.getResource(chatKey()));
        expect(got1.header.chat_metadata.foo).toBe('bar');
        expect(got1.header.chat_metadata.integrity).toBe('v1');
        expect(got1.body).toEqual([{ name: 'User', mes: 'hi' }]);
        expect(got1.createdAt).toBe(50);

        await engine.withTransaction(handle, (tx) => {
            tx.putResource(chatKey(), {
                header: { chat_metadata: {} }, body: [{ mes: 'x' }],
                integrity: 'v2', updatedAt: 200, createdAt: 50,
            });
        });
        const got2 = await engine.withTransaction(handle, (tx) => tx.getResource(chatKey()));
        expect(got2.integrity).toBe('v2');
        expect(got2.createdAt).toBe(50);

        const groupKey = chatKey({ isGroup: true, groupId: 'group-42', charDir: undefined, name: 'whatever' });
        await engine.withTransaction(handle, (tx) => tx.putResource(groupKey, {
            header: { chat_metadata: {} }, body: [], integrity: 'g', updatedAt: 1, createdAt: 1,
        }));
        expect((await engine.withTransaction(handle, (tx) => tx.getResource(groupKey))).integrity).toBe('g');

        expect(await engine.withTransaction(handle, (tx) => tx.deleteResource(chatKey()))).toBe(true);
    });

    test('chat_states FK cascade, missing parent NotFoundError, and putResourceIfMatch CAS', async () => {
        await expect(engine.withTransaction(handle, (tx) =>
            tx.putChatState(chatKey(), 'memory-graph', { x: 1 }),
        )).rejects.toBeInstanceOf(NotFoundError);

        await engine.withTransaction(handle, (tx) => {
            tx.putResource(chatKey(), {
                header: { chat_metadata: {} }, body: [], integrity: 'v1', updatedAt: 1, createdAt: 1,
            });
            tx.putChatState(chatKey(), 'memory-graph', { items: [1, 2, 3] });
            tx.putChatState(chatKey(), 'floor-state', { current: 2 });
        });

        expect(await engine.withTransaction(handle, (tx) => tx.getChatState(chatKey(), 'memory-graph')))
            .toEqual({ items: [1, 2, 3] });
        expect((await engine.withTransaction(handle, (tx) => tx.listChatStateNamespaces(chatKey()))).sort())
            .toEqual(['floor-state', 'memory-graph']);
        expect(await engine.withTransaction(handle, (tx) => tx.deleteChatState(chatKey(), 'absent'))).toBe(false);
        expect(await engine.withTransaction(handle, (tx) => tx.deleteChatState(chatKey(), 'floor-state'))).toBe(true);

        const mismatch = await engine.withTransaction(handle, (tx) =>
            tx.putResourceIfMatch(chatKey(), 'WRONG', {
                header: { chat_metadata: {} }, body: [], integrity: 'v2', updatedAt: 2, createdAt: 1,
            }));
        expect(mismatch.updated).toBe(false);
        const match = await engine.withTransaction(handle, (tx) =>
            tx.putResourceIfMatch(chatKey(), 'v1', {
                header: { chat_metadata: {} }, body: [], integrity: 'v2', updatedAt: 2, createdAt: 1,
            }));
        expect(match.updated).toBe(true);
        expect((await engine.withTransaction(handle, (tx) => tx.getResource(chatKey()))).integrity).toBe('v2');

        await engine.withTransaction(handle, (tx) => tx.deleteResource(chatKey()));
        expect(await engine.withTransaction(handle, (tx) => tx.listChatStateNamespaces(chatKey()))).toEqual([]);
    });

    test('list returns sorted by updatedAt desc and respects limit', async () => {
        await engine.withTransaction(handle, (tx) => {
            tx.putResource(chatKey({ name: 'a' }), {
                header: { chat_metadata: {} }, body: [], integrity: '1', updatedAt: 100, createdAt: 100,
            });
            tx.putResource(chatKey({ name: 'b' }), {
                header: { chat_metadata: {} }, body: [], integrity: '2', updatedAt: 200, createdAt: 100,
            });
            tx.putResource(chatKey({ name: 'c' }), {
                header: { chat_metadata: {} }, body: [], integrity: '3', updatedAt: 150, createdAt: 100,
            });
        });
        const list = await engine.withTransaction(handle, (tx) =>
            tx.listResources({ kind: 'chat', handle, orderBy: 'updatedAt' }));
        expect(list.map((r) => r.key.name)).toEqual(['b', 'c', 'a']);
        expect(list[0].header).toBeUndefined();

        const limited = await engine.withTransaction(handle, (tx) =>
            tx.listResources({ kind: 'chat', handle, orderBy: 'updatedAt', limit: 1 }));
        expect(limited).toHaveLength(1);
        expect(limited[0].key.name).toBe('b');
    });

    test('get rejects non-conformant occupied documents and schema rejects malformed JSON inserts', async () => {
        const insertRaw = (name, headerDoc) => engine.withTransaction(handle, (tx) => {
            tx._db.prepare(`INSERT INTO chats (handle, char_dir, name, is_group, group_id, header_doc, message_count, body_bytes, updated_at, created_at)
                            VALUES (?, ?, ?, 0, '', ?, 0, 0, ?, ?)`)
                .run(handle, 'TestChar', name, headerDoc, Date.now(), Date.now());
        });

        await insertRaw('not-object', '"a string"');
        await insertRaw('array-root', '[1, 2, 3]');
        await insertRaw('null-header', 'null');
        await insertRaw('valid-header-corrupt-msg', JSON.stringify({ chat_metadata: {} }));
        await engine.withTransaction(handle, (tx) => {
            tx._db.prepare(`INSERT INTO chat_messages (handle, char_dir, name, is_group, group_id, seq, doc, gen_id, luker_gen_id, byte_len)
                            VALUES (?, ?, ?, 0, '', 0, ?, '', '', 10)`)
                .run(handle, 'TestChar', 'valid-header-corrupt-msg', '{corrupt');
        });

        for (const name of ['not-object', 'array-root', 'null-header', 'valid-header-corrupt-msg']) {
            expect(await engine.withTransaction(handle, (tx) => tx.hasChatResource(chatKey({ name })))).toBe(true);
            await expect(engine.withTransaction(handle, (tx) => tx.getResource(chatKey({ name })))).rejects.toThrow(name);
        }

        const error = await insertRaw('corrupt-json', '{not json').then(() => null, (err) => err);
        expect(error).not.toBeNull();
        expect(error.message).toMatch(/malformed JSON/);
    });
});

describe('SqliteEngine — group handler', () => {
    let tmpDir, engine;
    const handle = 'u';

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sqlite-group-'));
        engine = new SqliteEngine({
            directoriesByHandle: () => ({ root: path.join(tmpDir, handle) }),
        });
    });

    afterEach(() => {
        engine.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const groupKey = (id) => ({ kind: 'group', handle, id });

    test('CRUD, numeric id coercion, empty id rejection, and created_at preservation', async () => {
        expect(await engine.withTransaction(handle, (tx) => tx.getResource(groupKey('nope')))).toBeNull();
        expect(await engine.withTransaction(handle, (tx) => tx.deleteResource(groupKey('nope')))).toBe(false);

        await expect(engine.withTransaction(handle, (tx) =>
            tx.putResource({ kind: 'group', handle, id: '' }, { doc: {} })))
            .rejects.toThrow(/invalid id|(^|\W)id\W.*required/i);

        await engine.withTransaction(handle, (tx) => {
            tx.putResource({ kind: 'group', handle, id: 42 }, { doc: { id: 42 } });
            tx.putResource(groupKey('g1'), { doc: { id: 'g1', name: 'v1' }, createdAt: 1000, updatedAt: 1000 });
            tx.putResource(groupKey('g1'), { doc: { id: 'g1', name: 'v2' }, updatedAt: 2000 });
            tx.putResource(groupKey('alpha'), { doc: { id: 'alpha' } });
        });

        const db = engine._dbs.get(handle);
        expect(db.prepare('SELECT id FROM groups_table WHERE handle=? AND id=?').get(handle, '42').id).toBe('42');
        const tsRow = db.prepare('SELECT created_at, updated_at FROM groups_table WHERE id=?').get('g1');
        expect(tsRow.created_at).toBe(1000);
        expect(tsRow.updated_at).toBe(2000);

        const list = await engine.withTransaction(handle, (tx) => tx.listResources({ kind: 'group', handle }));
        expect(list.map((r) => r.key.id)).toEqual(['42', 'alpha', 'g1']);
        expect(await engine.withTransaction(handle, (tx) => tx.deleteResource(groupKey('g1')))).toBe(true);
    });

    test('get returns null for unparseable or array stored docs', async () => {
        engine._dbFor(handle);
        const db = engine._dbs.get(handle);
        const now = Date.now();
        db.prepare('INSERT INTO groups_table (handle, id, doc, updated_at, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(handle, 'broken', 'not json', now, now);
        db.prepare('INSERT INTO groups_table (handle, id, doc, updated_at, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(handle, 'arr', '[1,2,3]', now, now);
        expect(await engine.withTransaction(handle, (tx) => tx.getResource(groupKey('broken')))).toBeNull();
        expect(await engine.withTransaction(handle, (tx) => tx.getResource(groupKey('arr')))).toBeNull();
    });

    test('listGroupsWithChatStats aggregates member chat lengths, skips unparseable docs, handles empty chats', async () => {
        engine._dbFor(handle);
        const db = engine._dbs.get(handle);
        const now = Date.now();
        db.prepare('INSERT INTO groups_table (handle, id, doc, updated_at, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(handle, 'bad', 'not json', now, now);

        await engine.withTransaction(handle, (tx) => {
            tx.putResource(groupKey('g1'), { doc: { id: 'g1', name: 'Crew', chats: ['c1', 'c2', 'c-missing'] } });
            tx.putResource(groupKey('empty'), { doc: { id: 'empty' } });
            tx.putResource(groupKey('zilch'), { doc: { id: 'zilch', chats: [] } });
            tx.putResource(
                { kind: 'chat', handle, charDir: '', name: 'c1', isGroup: true, groupId: 'c1' },
                { header: { chat_metadata: {} }, body: [{ mes: 'hi' }], integrity: 'x', updatedAt: 1000, createdAt: 1000 },
            );
            tx.putResource(
                { kind: 'chat', handle, charDir: '', name: 'c2', isGroup: true, groupId: 'c2' },
                { header: { chat_metadata: {} }, body: [{ mes: 'much longer body content here' }], integrity: 'y', updatedAt: 2000, createdAt: 1500 },
            );
            tx.putResource(
                { kind: 'chat', handle, charDir: '', name: 'other', isGroup: true, groupId: 'other' },
                { header: { chat_metadata: {} }, body: [{ mes: 'unrelated' }], integrity: 'z', updatedAt: 9000, createdAt: 9000 },
            );
        });

        const list = await engine.withTransaction(handle, (tx) =>
            tx.listGroupsWithChatStats({ kind: 'group', handle }));
        expect(list.map((g) => g.id).sort()).toEqual(['empty', 'g1', 'zilch']);
        const g1 = list.find((g) => g.id === 'g1');
        expect(g1.chat_size).toBeGreaterThan(0);
        expect(g1.date_last_chat).toBe(2000);
        expect(typeof g1.create_date).toBe('string');
        expect(typeof g1.date_added).toBe('number');
        expect(list.find((g) => g.id === 'empty')).toMatchObject({ chat_size: 0, date_last_chat: 0 });
        expect(list.find((g) => g.id === 'zilch')).toMatchObject({ chat_size: 0, date_last_chat: 0 });
    });
});

describe('SqliteEngine — named-doc handler', () => {
    let tmpDir, engine;
    const handle = 'u';

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sqlite-nd-'));
        engine = new SqliteEngine({
            directoriesByHandle: () => ({ root: path.join(tmpDir, handle) }),
        });
    });

    afterEach(() => {
        engine.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const ndKey = (bucket, name) => ({ kind: 'named-doc', handle, bucket, name });

    test('raw table bucket isolation, overwrite, sorted list, and delete', async () => {
        expect(await engine.withTransaction(handle, (tx) => tx.getResource(ndKey('themes', 'Nope')))).toBeNull();
        expect(await engine.withTransaction(handle, (tx) => tx.deleteResource(ndKey('themes', 'Nope')))).toBe(false);
        expect(await engine.withTransaction(handle, (tx) =>
            tx.listResources({ kind: 'named-doc', handle, bucket: 'quickReplies' }))).toEqual([]);

        await engine.withTransaction(handle, (tx) => {
            tx.putResource(ndKey('themes', 'Dark'), { doc: { v: 1 } });
            tx.putResource(ndKey('themes', 'Dark'), { doc: { v: 2 } });
            tx.putResource(ndKey('themes', 'Alpha'), { doc: {} });
            tx.putResource(ndKey('quickReplies', 'Dark'), { doc: { v: 9 } });
        });

        const db = engine._dbs.get(handle);
        const themesRow = db.prepare('SELECT doc FROM named_docs WHERE handle=? AND bucket=? AND name=?')
            .get(handle, 'themes', 'Dark');
        const qrRow = db.prepare('SELECT doc FROM named_docs WHERE handle=? AND bucket=? AND name=?')
            .get(handle, 'quickReplies', 'Dark');
        expect(JSON.parse(themesRow.doc)).toEqual({ v: 2 });
        expect(JSON.parse(qrRow.doc)).toEqual({ v: 9 });

        const themes = await engine.withTransaction(handle, (tx) =>
            tx.listResources({ kind: 'named-doc', handle, bucket: 'themes' }));
        expect(themes.map((e) => e.key.name)).toEqual(['Alpha', 'Dark']);

        expect(await engine.withTransaction(handle, (tx) => tx.deleteResource(ndKey('themes', 'Dark')))).toBe(true);
        expect(db.prepare('SELECT doc FROM named_docs WHERE bucket=? AND name=?').get('themes', 'Dark')).toBeUndefined();
    });
});

describe('SqliteEngine — preset handler', () => {
    let tmpDir, engine;
    const handle = 'u';

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sqlite-preset-'));
        engine = new SqliteEngine({
            directoriesByHandle: () => ({ root: path.join(tmpDir, handle) }),
        });
    });

    afterEach(() => {
        engine.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const presetKey = (name, dirKey = 'openAI_Settings') => ({ kind: 'preset', handle, dirKey, name });

    test('CRUD, dirKey isolation, sidecar cascade, and permissive orphan sidecars', async () => {
        expect(await engine.withTransaction(handle, (tx) => tx.getResource(presetKey('X')))).toBeNull();
        expect(await engine.withTransaction(handle, (tx) => tx.deleteResource(presetKey('X')))).toBe(false);
        expect(await engine.withTransaction(handle, (tx) => tx.getPresetState(presetKey('X'), 'ns'))).toBeNull();

        // Permissive orphan sidecar without parent preset
        await expect(engine.withTransaction(handle, (tx) =>
            tx.putPresetState(presetKey('Orphan'), 'ns', { x: 1 }),
        )).resolves.not.toThrow();
        expect(await engine.withTransaction(handle, (tx) => tx.getPresetState(presetKey('Orphan'), 'ns'))).toEqual({ x: 1 });

        await engine.withTransaction(handle, (tx) => {
            tx.putResource(presetKey('beta', 'openAI_Settings'), { doc: { v: 1 } });
            tx.putResource(presetKey('alpha', 'openAI_Settings'), { doc: { v: 2 } });
            tx.putResource(presetKey('alpha', 'novelAI_Settings'), { doc: { v: 3 } });
            tx.putPresetState(presetKey('beta'), 'search-tools', { active: true });
            tx.putPresetState(presetKey('beta'), 'memory-graph', { items: [] });
        });

        const openai = await engine.withTransaction(handle, (tx) =>
            tx.listResources({ kind: 'preset', handle, dirKey: 'openAI_Settings' }));
        expect(openai.map((r) => r.key.name)).toEqual(['alpha', 'beta']);
        const novel = await engine.withTransaction(handle, (tx) =>
            tx.listResources({ kind: 'preset', handle, dirKey: 'novelAI_Settings' }));
        expect(novel).toHaveLength(1);

        expect((await engine.withTransaction(handle, (tx) => tx.listPresetStateNamespaces(presetKey('beta')))).sort())
            .toEqual(['memory-graph', 'search-tools']);
        expect(await engine.withTransaction(handle, (tx) => tx.deletePresetState(presetKey('beta'), 'absent'))).toBe(false);
        expect(await engine.withTransaction(handle, (tx) => tx.deletePresetState(presetKey('beta'), 'memory-graph'))).toBe(true);

        expect(await engine.withTransaction(handle, (tx) => tx.deleteResource(presetKey('beta')))).toBe(true);
        expect(await engine.withTransaction(handle, (tx) => tx.listPresetStateNamespaces(presetKey('beta')))).toEqual([]);
    });

    test('get and getPresetState throw PRESET_DOCUMENT_INVALID on corrupt or non-object JSON', async () => {
        await engine.withTransaction(handle, (tx) => {
            tx._db.prepare('INSERT INTO presets (handle, dir_key, name, doc, updated_at) VALUES (?, ?, ?, ?, ?)')
                .run(handle, 'openAI_Settings', 'CorruptJson', '{not-json', Date.now());
            tx._db.prepare('INSERT INTO presets (handle, dir_key, name, doc, updated_at) VALUES (?, ?, ?, ?, ?)')
                .run(handle, 'openAI_Settings', 'ArrayDoc', '[1,2,3]', Date.now());
            tx._db.prepare('INSERT INTO preset_states (handle, dir_key, name, namespace, doc) VALUES (?, ?, ?, ?, ?)')
                .run(handle, 'openAI_Settings', 'StateTest', 'bad-json', '{broken');
            tx._db.prepare('INSERT INTO preset_states (handle, dir_key, name, namespace, doc) VALUES (?, ?, ?, ?, ?)')
                .run(handle, 'openAI_Settings', 'StateTest', 'bad-shape', '["arr"]');
        });

        await expect(engine.withTransaction(handle, (tx) => tx.getResource(presetKey('CorruptJson'))))
            .rejects.toMatchObject({ code: 'PRESET_DOCUMENT_INVALID' });
        await expect(engine.withTransaction(handle, (tx) => tx.getResource(presetKey('ArrayDoc'))))
            .rejects.toMatchObject({ code: 'PRESET_DOCUMENT_INVALID' });
        await expect(engine.withTransaction(handle, (tx) => tx.getPresetState(presetKey('StateTest'), 'bad-json')))
            .rejects.toMatchObject({ code: 'PRESET_DOCUMENT_INVALID' });
        await expect(engine.withTransaction(handle, (tx) => tx.getPresetState(presetKey('StateTest'), 'bad-shape')))
            .rejects.toMatchObject({ code: 'PRESET_DOCUMENT_INVALID' });
    });
});

describe('SqliteEngine — settings & stats singleton handlers', () => {
    let tmpDir, engine;
    const handle = 'u';

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sqlite-singletons-'));
        engine = new SqliteEngine({
            directoriesByHandle: () => ({ root: path.join(tmpDir, handle) }),
        });
    });

    afterEach(() => {
        engine.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('settings CRUD, singleton list error, and SyntaxError on unparseable stored JSON', async () => {
        const key = { kind: 'settings', handle };
        expect(await engine.withTransaction(handle, (tx) => tx.getResource(key))).toBeNull();
        expect(await engine.withTransaction(handle, (tx) => tx.deleteResource(key))).toBe(false);

        await engine.withTransaction(handle, (tx) => tx.putResource(key, { doc: { a: 1 } }));
        await engine.withTransaction(handle, (tx) => tx.putResource(key, { doc: { b: 2 } }));
        expect(await engine.withTransaction(handle, (tx) => tx.getResource(key))).toEqual({ b: 2 });
        expect(await engine.withTransaction(handle, (tx) => tx.deleteResource(key))).toBe(true);
        await expect(engine.withTransaction(handle, (tx) => tx.listResources(key))).rejects.toThrow(/singleton/);

        const db = engine._dbs.get(handle);
        db.prepare('INSERT INTO settings (handle, updated_at) VALUES (?, ?)').run(handle, Date.now());
        db.prepare('INSERT INTO settings_entries (handle, section, entry_key, doc) VALUES (?, ?, ?, ?)').run(handle, '', 'broken', 'not json');
        await expect(engine.withTransaction(handle, (tx) => tx.getResource(key))).rejects.toThrow(SyntaxError);
    });

    test('stats CRUD, singleton list error, and null on unparseable stored JSON', async () => {
        const key = { kind: 'stats', handle };
        expect(await engine.withTransaction(handle, (tx) => tx.getResource(key))).toBeNull();
        expect(await engine.withTransaction(handle, (tx) => tx.deleteResource(key))).toBe(false);

        await engine.withTransaction(handle, (tx) => tx.putResource(key, { doc: { a: 1, timestamp: 1 } }));
        await engine.withTransaction(handle, (tx) => tx.putResource(key, { doc: { b: 2, timestamp: 2 } }));
        expect(await engine.withTransaction(handle, (tx) => tx.getResource(key))).toEqual({ b: 2, timestamp: 2 });
        expect(await engine.withTransaction(handle, (tx) => tx.deleteResource(key))).toBe(true);
        await expect(engine.withTransaction(handle, (tx) => tx.listResources(key))).rejects.toThrow(/singleton/);

        const db = engine._dbs.get(handle);
        db.prepare('INSERT INTO stats (handle, doc, updated_at) VALUES (?, ?, ?)').run(handle, 'not json', Date.now());
        expect(await engine.withTransaction(handle, (tx) => tx.getResource(key))).toBeNull();
    });
});

describe('SqliteEngine — world handler', () => {
    let tmpDir, engine;
    const handle = 'u';

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sqlite-world-'));
        engine = new SqliteEngine({
            directoriesByHandle: () => ({ root: path.join(tmpDir, handle) }),
        });
    });

    afterEach(() => {
        engine.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const worldKey = (name) => ({ kind: 'world', handle, name });

    test('CRUD, list sorting with name/extensions fallback, and resolveWorldName', async () => {
        expect(await engine.withTransaction(handle, (tx) => tx.getResource(worldKey('Nope')))).toBeNull();
        expect(await engine.withTransaction(handle, (tx) => tx.deleteResource(worldKey('Nope')))).toBe(false);

        await engine.withTransaction(handle, async (tx) => {
            await tx.putResource(worldKey('B'), { doc: { entries: {}, name: 'Bee', extensions: { tag: 'x' } } });
            await tx.putResource(worldKey('A'), { doc: { entries: {} } });
            await tx.putResource(worldKey('Café'), { doc: { entries: {}, version: 1 } });
            await tx.putResource(worldKey('Café'), { doc: { entries: {}, version: 2 } });
        });

        expect((await engine.withTransaction(handle, (tx) => tx.getResource(worldKey('Café')))).version).toBe(2);
        expect(await engine.withTransaction(handle, (tx) => tx.resolveWorldName(worldKey('A')))).toBe('A');
        expect(await engine.withTransaction(handle, (tx) => tx.resolveWorldName(worldKey('Missing')))).toBeNull();

        const list = await engine.withTransaction(handle, (tx) => tx.listResources({ kind: 'world', handle }));
        expect(list.map((r) => r.key.name)).toEqual(['A', 'B', 'Café']);
        expect(list[0]).toMatchObject({ name: 'A', extensions: {} });
        expect(list[1]).toMatchObject({ name: 'Bee', extensions: { tag: 'x' } });

        expect(await engine.withTransaction(handle, (tx) => tx.deleteResource(worldKey('A')))).toBe(true);
    });

    test('tolerates unparseable or array stored docs and coerces array extensions to {}', async () => {
        engine._dbFor(handle);
        const db = engine._dbs.get(handle);
        const now = Date.now();
        db.prepare('INSERT INTO worlds (handle, name, meta_doc, updated_at) VALUES (?, ?, ?, ?)')
            .run(handle, 'Broken', 'not json', now);
        db.prepare('INSERT INTO worlds (handle, name, meta_doc, updated_at) VALUES (?, ?, ?, ?)')
            .run(handle, 'BadShape', '[1,2,3]', now);
        db.prepare('INSERT INTO worlds (handle, name, meta_doc, updated_at) VALUES (?, ?, ?, ?)')
            .run(handle, 'ArrExt', JSON.stringify({ extensions: ['x', 'y'] }), now);

        expect(await engine.withTransaction(handle, (tx) => tx.getResource(worldKey('Broken')))).toBeNull();
        expect(await engine.withTransaction(handle, (tx) => tx.getResource(worldKey('BadShape')))).toBeNull();
        const list = await engine.withTransaction(handle, (tx) => tx.listResources({ kind: 'world', handle }));
        expect(list.find((r) => r.key.name === 'ArrExt').extensions).toEqual({});
    });
});
