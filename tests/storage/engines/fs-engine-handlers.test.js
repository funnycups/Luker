import fs from 'node:fs';
import path from 'node:path';
import { makeTempFsEngine } from '../harness/fs-harness.js';

describe('FsEngine — chat resource & listResources', () => {
    let h;
    beforeEach(async () => { h = await makeTempFsEngine(); });
    afterEach(() => h.cleanup());

    async function makeChat(charDir, name, integrity, updatedAt = 1_700_000_000_000) {
        await h.engine.withTransaction(h.handle, async (tx) => {
            await tx.putResource(
                { kind: 'chat', handle: h.handle, charDir, name },
                { header: {}, body: [], integrity, updatedAt, createdAt: updatedAt },
            );
        });
    }

    test('getResource returns null when chat file does not exist', async () => {
        await h.engine.withTransaction(h.handle, async (tx) => {
            const result = await tx.getResource({
                kind: 'chat', handle: h.handle, charDir: 'Alice', name: 'nope',
            });
            expect(result).toBeNull();
        });
    });

    test('putResource writes JSONL chat that getResource reads back identically', async () => {
        const header = { user_name: 'U', chat_metadata: { variables: {} } };
        const messages = [
            { name: 'U', is_user: true, mes: 'hi' },
            { name: 'C', is_user: false, mes: 'hello' },
        ];

        await h.engine.withTransaction(h.handle, async (tx) => {
            await tx.putResource(
                { kind: 'chat', handle: h.handle, charDir: 'Alice', name: 'chat1' },
                { header, body: messages, integrity: 'INT1', updatedAt: 100, createdAt: 100 },
            );
        });

        const written = fs.readFileSync(path.join(h.chatsDir, 'Alice', 'chat1.jsonl'), 'utf-8');
        const lines = written.trim().split('\n').map((l) => JSON.parse(l));
        expect(lines).toHaveLength(3);
        expect(lines[0].user_name).toBe('U');
        expect(lines[0].chat_metadata.integrity).toBe('INT1');
        expect(lines[1]).toEqual(messages[0]);
        expect(lines[2]).toEqual(messages[1]);

        await h.engine.withTransaction(h.handle, async (tx) => {
            const read = await tx.getResource({
                kind: 'chat', handle: h.handle, charDir: 'Alice', name: 'chat1',
            });
            expect(read.header.user_name).toBe('U');
            expect(read.body).toEqual(messages);
            expect(read.integrity).toBe('INT1');
        });
    });

    test('putResourceIfMatch handles create-only (null), mismatch, and matching integrity', async () => {
        const key = { kind: 'chat', handle: h.handle, charDir: 'A', name: 'cas' };
        await h.engine.withTransaction(h.handle, async (tx) => {
            const created = await tx.putResourceIfMatch(key, null, {
                header: {}, body: [], integrity: 'V1', updatedAt: 1, createdAt: 1,
            });
            expect(created.updated).toBe(true);
        });
        await h.engine.withTransaction(h.handle, async (tx) => {
            const dupCreate = await tx.putResourceIfMatch(key, null, {
                header: {}, body: [], integrity: 'V1b', updatedAt: 2, createdAt: 1,
            });
            expect(dupCreate.updated).toBe(false);
            const mismatch = await tx.putResourceIfMatch(key, 'WRONG', {
                header: {}, body: [], integrity: 'V2', updatedAt: 2, createdAt: 1,
            });
            expect(mismatch.updated).toBe(false);
        });
        await h.engine.withTransaction(h.handle, async (tx) => {
            expect((await tx.getResource(key)).integrity).toBe('V1');
            const matched = await tx.putResourceIfMatch(key, 'V1', {
                header: {}, body: [{ mes: 'hi' }], integrity: 'V2', updatedAt: 3, createdAt: 1,
            });
            expect(matched.updated).toBe(true);
        });
        await h.engine.withTransaction(h.handle, async (tx) => {
            const read = await tx.getResource(key);
            expect(read.integrity).toBe('V2');
            expect(read.body).toEqual([{ mes: 'hi' }]);
        });
    });

    test('deleteResource removes the chat file and returns boolean', async () => {
        const key = { kind: 'chat', handle: h.handle, charDir: 'A', name: 'doomed' };
        expect(await h.engine.withTransaction(h.handle, (tx) => tx.deleteResource(key))).toBe(false);
        await makeChat('A', 'doomed', 'X');
        const fp = path.join(h.chatsDir, 'A', 'doomed.jsonl');
        expect(fs.existsSync(fp)).toBe(true);
        expect(await h.engine.withTransaction(h.handle, (tx) => tx.deleteResource(key))).toBe(true);
        expect(fs.existsSync(fp)).toBe(false);
    });

    test('listResources enumerates chats across charDirs, respects limit, and orders by updatedAt', async () => {
        await h.engine.withTransaction(h.handle, async (tx) => {
            expect(await tx.listResources({ kind: 'chat', handle: h.handle })).toEqual([]);
        });

        await makeChat('A', 'old', 'I1', 1_700_000_001_000);
        await makeChat('A', 'mid', 'I2', 1_700_000_002_000);
        await makeChat('B', 'new', 'I3', 1_700_000_003_000);

        await h.engine.withTransaction(h.handle, async (tx) => {
            const all = await tx.listResources({ kind: 'chat', handle: h.handle });
            expect(all.map((r) => `${r.key.charDir}/${r.key.name}`).sort()).toEqual(['A/mid', 'A/old', 'B/new']);

            const limited = await tx.listResources({ kind: 'chat', handle: h.handle, limit: 2 });
            expect(limited).toHaveLength(2);

            const ordered = await tx.listResources({
                kind: 'chat', handle: h.handle, orderBy: 'updatedAt',
            });
            expect(ordered.map((r) => r.key.name)).toEqual(['new', 'mid', 'old']);
        });
    });
});

describe('FsEngine — chat state (sidecar) operations', () => {
    let h;
    beforeEach(async () => { h = await makeTempFsEngine(); });
    afterEach(() => h.cleanup());

    const chatKey = (overrides = {}) => ({
        kind: 'chat', handle: h.handle, charDir: 'Alice', name: 'c1', ...overrides,
    });

    async function makeChat(integrity = 'INT0') {
        await h.engine.withTransaction(h.handle, async (tx) => {
            await tx.putResource(chatKey(), {
                header: {}, body: [], integrity, updatedAt: 1, createdAt: 1,
            });
        });
    }

    test('sidecar get/put/list/delete and deleteResource cascade', async () => {
        await makeChat();
        await h.engine.withTransaction(h.handle, async (tx) => {
            expect(await tx.getChatState(chatKey(), 'memory_graph__meta')).toBeNull();
        });

        const doc = { anchors: [1, 2, 3], integrity: 'S1' };
        await h.engine.withTransaction(h.handle, async (tx) => {
            await tx.putChatState(chatKey(), 'memory_graph__meta', doc);
            await tx.putChatState(chatKey(), 'keep', { v: 1 });
            await tx.putChatState(chatKey(), 'drop', { v: 2 });
        });

        await h.engine.withTransaction(h.handle, async (tx) => {
            expect(await tx.getChatState(chatKey(), 'memory_graph__meta')).toEqual(doc);
            expect((await tx.listChatStateNamespaces(chatKey())).sort()).toEqual(['drop', 'keep', 'memory_graph__meta']);
            await tx.deleteChatState(chatKey(), 'drop');
            expect(await tx.getChatState(chatKey(), 'drop')).toBeNull();
            expect(await tx.getChatState(chatKey(), 'keep')).toEqual({ v: 1 });
        });

        const sidecarKeep = path.join(h.chatsDir, 'Alice', 'c1.luker-state.keep.json');
        const sidecarMeta = path.join(h.chatsDir, 'Alice', 'c1.luker-state.memory_graph__meta.json');
        expect(fs.existsSync(sidecarKeep)).toBe(true);
        expect(fs.existsSync(sidecarMeta)).toBe(true);

        await h.engine.withTransaction(h.handle, async (tx) => {
            await tx.deleteResource(chatKey());
        });
        expect(fs.existsSync(sidecarKeep)).toBe(false);
        expect(fs.existsSync(sidecarMeta)).toBe(false);
    });
});

describe('FsEngine — group handler', () => {
    let h;
    beforeEach(async () => {
        h = await makeTempFsEngine();
        fs.mkdirSync(h.dirs.groups, { recursive: true });
        fs.mkdirSync(h.dirs.groupChats, { recursive: true });
    });
    afterEach(() => h.cleanup());

    const groupKey = (id = 'grp-1') => ({ kind: 'group', handle: h.handle, id });

    test('put writes 4-space pretty-printed JSON and delete returns boolean', async () => {
        expect(await h.engine.withTransaction(h.handle, (tx) => tx.deleteResource(groupKey('nope')))).toBe(false);

        await h.engine.withTransaction(h.handle, (tx) =>
            tx.putResource(groupKey('grp-1'), { doc: { id: 'grp-1', name: 'Crew', members: ['a'] } }));
        const fp = path.join(h.dirs.groups, 'grp-1.json');
        const raw = fs.readFileSync(fp, 'utf-8');
        expect(raw).toContain('\n    "name"');
        expect(JSON.parse(raw)).toEqual({ id: 'grp-1', name: 'Crew', members: ['a'] });

        expect(await h.engine.withTransaction(h.handle, (tx) => tx.deleteResource(groupKey('grp-1')))).toBe(true);
        expect(fs.existsSync(fp)).toBe(false);
    });

    test('get returns null for missing, unparsable, or non-object JSON files', async () => {
        expect(await h.engine.withTransaction(h.handle, (tx) => tx.getResource(groupKey('nope')))).toBeNull();
        fs.writeFileSync(path.join(h.dirs.groups, 'broken.json'), '{not valid json');
        fs.writeFileSync(path.join(h.dirs.groups, 'arr.json'), '[1,2,3]');
        expect(await h.engine.withTransaction(h.handle, (tx) => tx.getResource(groupKey('broken')))).toBeNull();
        expect(await h.engine.withTransaction(h.handle, (tx) => tx.getResource(groupKey('arr')))).toBeNull();
    });

    test('list excludes non-json files and sorts by id', async () => {
        fs.writeFileSync(path.join(h.dirs.groups, 'readme.txt'), 'ignore');
        await h.engine.withTransaction(h.handle, async (tx) => {
            await tx.putResource(groupKey('zeta'), { doc: { id: 'zeta' } });
            await tx.putResource(groupKey('alpha'), { doc: { id: 'alpha' } });
            await tx.putResource(groupKey('mid'), { doc: { id: 'mid' } });
        });
        const listed = await h.engine.withTransaction(h.handle, (tx) =>
            tx.listResources({ kind: 'group', handle: h.handle }));
        expect(listed.map((e) => e.key.id)).toEqual(['alpha', 'mid', 'zeta']);
    });

    test('listGroupsWithChatStats joins member chat sizes and handles empty/missing dirs', async () => {
        await h.engine.withTransaction(h.handle, async (tx) => {
            await tx.putResource(groupKey('grp-1'), {
                doc: { id: 'grp-1', name: 'Crew', chats: ['chat-a', 'chat-missing'] },
            });
            await tx.putResource(groupKey('grp-empty'), { doc: { id: 'grp-empty' } });
        });
        const chatAContents = '{"header":1}\n{"msg":"hi"}\n';
        fs.writeFileSync(path.join(h.dirs.groupChats, 'chat-a.jsonl'), chatAContents);
        fs.writeFileSync(path.join(h.dirs.groupChats, 'unrelated.jsonl'), '{"x":1}\n');

        const groups = await h.engine.withTransaction(h.handle, (tx) =>
            tx.listGroupsWithChatStats({ kind: 'group', handle: h.handle }));
        const g1 = groups.find((g) => g.id === 'grp-1');
        const gEmpty = groups.find((g) => g.id === 'grp-empty');
        expect(g1.chat_size).toBe(Buffer.byteLength(chatAContents));
        expect(g1.date_last_chat).toBeGreaterThan(0);
        expect(typeof g1.date_added).toBe('number');
        expect(typeof g1.create_date).toBe('string');
        expect(gEmpty.chat_size).toBe(0);
        expect(gEmpty.date_last_chat).toBe(0);

        fs.rmSync(h.dirs.groupChats, { recursive: true, force: true });
        const withoutChatsDir = await h.engine.withTransaction(h.handle, (tx) =>
            tx.listGroupsWithChatStats({ kind: 'group', handle: h.handle }));
        expect(withoutChatsDir.find((g) => g.id === 'grp-1').chat_size).toBe(0);

        fs.rmSync(h.dirs.groups, { recursive: true, force: true });
        const withoutGroupsDir = await h.engine.withTransaction(h.handle, (tx) =>
            tx.listGroupsWithChatStats({ kind: 'group', handle: h.handle }));
        expect(withoutGroupsDir).toEqual([]);
        expect(fs.existsSync(h.dirs.groups)).toBe(false);
    });

    test('put validates group id against empty, unsafe characters, and .json suffix', async () => {
        await expect(h.engine.withTransaction(h.handle, (tx) =>
            tx.putResource(groupKey(''), { doc: { id: '' } }))).rejects.toThrow(/group\.id is required/);
        await expect(h.engine.withTransaction(h.handle, (tx) =>
            tx.putResource(groupKey('foo/bar'), { doc: {} }))).rejects.toThrow(/cannot appear in a stored name/);
        await expect(h.engine.withTransaction(h.handle, (tx) =>
            tx.putResource(groupKey('foo.json'), { doc: {} }))).rejects.toThrow(/must not end with ".json"/);
    });
});

describe('FsEngine — named-doc handler', () => {
    let h;
    beforeEach(async () => {
        h = await makeTempFsEngine();
        for (const dir of [h.dirs.themes, h.dirs.movingUI, h.dirs.quickreplies]) {
            fs.mkdirSync(dir, { recursive: true });
        }
    });
    afterEach(() => h.cleanup());

    test('put writes pretty-printed JSON to the bucket-correct folder and round-trips', async () => {
        await h.engine.withTransaction(h.handle, async (tx) => {
            await tx.putResource({ kind: 'named-doc', handle: h.handle, bucket: 'themes', name: 'Dark' }, { doc: { bg: '#000' } });
            await tx.putResource({ kind: 'named-doc', handle: h.handle, bucket: 'quickReplies', name: 'Greet' }, { doc: { a: 1 } });
        });
        expect(fs.readFileSync(path.join(h.dirs.themes, 'Dark.json'), 'utf-8')).toContain('\n    "bg"');
        expect(fs.existsSync(path.join(h.dirs.quickreplies, 'Greet.json'))).toBe(true);
        expect(fs.existsSync(path.join(h.dirs.themes, 'Greet.json'))).toBe(false);

        const got = await h.engine.withTransaction(h.handle, (tx) =>
            tx.getResource({ kind: 'named-doc', handle: h.handle, bucket: 'themes', name: 'Dark' }));
        expect(got).toEqual({ bg: '#000' });
        expect(await h.engine.withTransaction(h.handle, (tx) =>
            tx.getResource({ kind: 'named-doc', handle: h.handle, bucket: 'themes', name: 'Nope' }))).toBeNull();

        expect(await h.engine.withTransaction(h.handle, (tx) =>
            tx.deleteResource({ kind: 'named-doc', handle: h.handle, bucket: 'themes', name: 'Nope' }))).toBe(false);
        expect(await h.engine.withTransaction(h.handle, (tx) =>
            tx.deleteResource({ kind: 'named-doc', handle: h.handle, bucket: 'themes', name: 'Dark' }))).toBe(true);
    });

    test.each(['themes', 'movingUI', 'quickReplies'])('reads exact legacy names listed in %s without trim collisions', async (bucket) => {
        const dir = h.dirs[bucket === 'quickReplies' ? 'quickreplies' : bucket];
        const names = [' Sample', 'Sample', 'Sample ', ' Sample ', '   '];
        for (const name of names) {
            fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ name }));
        }
        const listed = await h.engine.withTransaction(h.handle, (tx) =>
            tx.listResources({ kind: 'named-doc', handle: h.handle, bucket }));
        expect(listed.map((entry) => entry.key.name)).toEqual(expect.arrayContaining(names));
        expect(listed).toHaveLength(names.length);
        for (const name of names) {
            const doc = await h.engine.withTransaction(h.handle, (tx) =>
                tx.getResource({ kind: 'named-doc', handle: h.handle, bucket, name }));
            expect(doc).toEqual({ name });
        }
    });

    test.each([' Sample', 'Sample ', ' Sample '])('deletes legacy name "%s" without removing its trimmed sibling', async (name) => {
        fs.writeFileSync(path.join(h.dirs.themes, 'Sample.json'), '{"canonical":true}');
        const legacyPath = path.join(h.dirs.themes, `${name}.json`);
        fs.writeFileSync(legacyPath, '{}');
        const removed = await h.engine.withTransaction(h.handle, (tx) =>
            tx.deleteResource({ kind: 'named-doc', handle: h.handle, bucket: 'themes', name }));
        expect(removed).toBe(true);
        expect(fs.existsSync(legacyPath)).toBe(false);
        expect(JSON.parse(fs.readFileSync(path.join(h.dirs.themes, 'Sample.json'), 'utf8'))).toEqual({ canonical: true });
    });

    test.each(['../Sample', '/Sample', 'nested/Sample', 'nested\\Sample', 'Sample\0'])('rejects unsafe read/delete name %j without aliasing a stored document', async (name) => {
        fs.writeFileSync(path.join(h.dirs.themes, 'Sample.json'), '{}');
        fs.writeFileSync(path.join(h.dirs.root, 'Sample.json'), '{}');
        const key = { kind: 'named-doc', handle: h.handle, bucket: 'themes', name };
        await expect(h.engine.withTransaction(h.handle, (tx) => tx.getResource(key))).rejects.toThrow();
        await expect(h.engine.withTransaction(h.handle, (tx) => tx.deleteResource(key))).rejects.toThrow();
        expect(fs.existsSync(path.join(h.dirs.themes, 'Sample.json'))).toBe(true);
        expect(fs.existsSync(path.join(h.dirs.root, 'Sample.json'))).toBe(true);
    });

    test('put normalizes surrounding whitespace and list scopes/sorts by bucket', async () => {
        await h.engine.withTransaction(h.handle, async (tx) => {
            await tx.putResource({ kind: 'named-doc', handle: h.handle, bucket: 'themes', name: ' Sample ' }, { doc: { saved: true } });
            await tx.putResource({ kind: 'named-doc', handle: h.handle, bucket: 'themes', name: 'Alpha' }, { doc: {} });
            await tx.putResource({ kind: 'named-doc', handle: h.handle, bucket: 'movingUI', name: 'X' }, { doc: {} });
        });
        expect(JSON.parse(fs.readFileSync(path.join(h.dirs.themes, 'Sample.json'), 'utf8'))).toEqual({ saved: true });
        expect(fs.existsSync(path.join(h.dirs.themes, ' Sample .json'))).toBe(false);

        const themes = await h.engine.withTransaction(h.handle, (tx) =>
            tx.listResources({ kind: 'named-doc', handle: h.handle, bucket: 'themes' }));
        expect(themes.map((e) => e.key.name)).toEqual(['Alpha', 'Sample']);
        expect(await h.engine.withTransaction(h.handle, (tx) =>
            tx.listResources({ kind: 'named-doc', handle: h.handle, bucket: 'quickReplies' }))).toEqual([]);
    });
});

describe('FsEngine — preset handler', () => {
    let h;
    beforeEach(async () => { h = await makeTempFsEngine(); });
    afterEach(() => h.cleanup());

    const presetKey = (overrides = {}) => ({
        kind: 'preset', handle: h.handle, dirKey: 'openAI_Settings', name: 'mypreset', ...overrides,
    });

    test('put writes 4-space pretty JSON to dirKey folders and kobold/koboldhorde share folder', async () => {
        await h.engine.withTransaction(h.handle, async (tx) => {
            await tx.putResource(presetKey(), { doc: { a: 1, b: { c: 2 } } });
            await tx.putResource(presetKey({ dirKey: 'novelAI_Settings', name: 'n1' }), { doc: { x: 1 } });
            await tx.putResource(presetKey({ dirKey: 'instruct', name: 'i1' }), { doc: { y: 2 } });
            await tx.putResource(presetKey({ dirKey: 'reasoning', name: 'r1' }), { doc: { z: 3 } });
            await tx.putResource(presetKey({ dirKey: 'koboldAI_Settings', name: 'shared' }), { doc: { k: 1 } });
        });

        const raw = fs.readFileSync(path.join(h.dirs.openAI_Settings, 'mypreset.json'), 'utf-8');
        expect(raw).toContain('\n    "a"');
        expect(raw).toContain('\n        "c"');
        expect(fs.existsSync(path.join(h.dirs.novelAI_Settings, 'n1.json'))).toBe(true);
        expect(fs.existsSync(path.join(h.dirs.instruct, 'i1.json'))).toBe(true);
        expect(fs.existsSync(path.join(h.dirs.reasoning, 'r1.json'))).toBe(true);

        const listedKobold = await h.engine.withTransaction(h.handle, (tx) =>
            tx.listResources({ kind: 'preset', handle: h.handle, apiId: 'kobold' }));
        const listedHorde = await h.engine.withTransaction(h.handle, (tx) =>
            tx.listResources({ kind: 'preset', handle: h.handle, apiId: 'koboldhorde' }));
        expect(listedKobold.map((r) => r.key.name)).toEqual(['shared']);
        expect(listedHorde.map((r) => r.key.name)).toEqual(['shared']);
    });

    test('get handles missing file and rejects non-object JSON without altering bytes', async () => {
        expect(await h.engine.withTransaction(h.handle, (tx) => tx.getResource(presetKey()))).toBeNull();
        fs.mkdirSync(h.dirs.openAI_Settings, { recursive: true });
        fs.writeFileSync(path.join(h.dirs.openAI_Settings, 'mypreset.json'), '[1,2,3]');
        await expect(h.engine.withTransaction(h.handle, (tx) => tx.getResource(presetKey())))
            .rejects.toMatchObject({ code: 'PRESET_DOCUMENT_INVALID' });
        expect(fs.readFileSync(path.join(h.dirs.openAI_Settings, 'mypreset.json'), 'utf8')).toBe('[1,2,3]');
    });

    test('sidecar lifecycle, permissive orphan sidecar, list exclusion, and delete cascade', async () => {
        // Permissive orphan putPresetState works without preset file
        expect(await h.engine.withTransaction(h.handle, (tx) => tx.getPresetState(presetKey(), 'orphan'))).toBeNull();
        await h.engine.withTransaction(h.handle, (tx) => tx.putPresetState(presetKey(), 'orphan', { v: 1 }));
        expect(fs.existsSync(path.join(h.dirs.openAI_Settings, 'mypreset.json'))).toBe(false);
        const orphanFp = path.join(h.dirs.openAI_Settings, 'mypreset.luker-state.orphan.json');
        expect(fs.readFileSync(orphanFp, 'utf-8')).toContain('\n    "v"');
        expect(await h.engine.withTransaction(h.handle, (tx) => tx.deletePresetState(presetKey(), 'orphan'))).toBe(true);
        expect(await h.engine.withTransaction(h.handle, (tx) => tx.deletePresetState(presetKey(), 'orphan'))).toBe(false);

        await h.engine.withTransaction(h.handle, async (tx) => {
            await tx.putResource(presetKey({ name: 'p1' }), { doc: { t: 1 } });
            await tx.putResource(presetKey({ name: 'p2' }), { doc: { t: 2 } });
            await tx.putPresetState(presetKey({ name: 'p1' }), 'ns_a', { v: 1 });
            await tx.putPresetState(presetKey({ name: 'p1' }), 'ns_b', { v: 2 });
            await tx.putPresetState(presetKey({ name: 'p2' }), 'ns_c', { v: 3 });
        });

        const listed = await h.engine.withTransaction(h.handle, (tx) =>
            tx.listResources({ kind: 'preset', handle: h.handle, apiId: 'openai' }));
        expect(listed.map((r) => r.key.name).sort()).toEqual(['p1', 'p2']);
        expect(await h.engine.withTransaction(h.handle, (tx) =>
            tx.listResources({ kind: 'preset', handle: h.handle, apiId: 'reasoning' }))).toEqual([]);
        await expect(h.engine.withTransaction(h.handle, (tx) =>
            tx.listResources({ kind: 'preset', handle: h.handle, apiId: 'mystery' }))).rejects.toThrow(/invalid apiId/);

        const nsP1 = await h.engine.withTransaction(h.handle, (tx) =>
            tx.listPresetStateNamespaces(presetKey({ name: 'p1' })));
        expect(nsP1.sort()).toEqual(['ns_a', 'ns_b']);

        expect(await h.engine.withTransaction(h.handle, (tx) => tx.deleteResource(presetKey({ name: 'absent' })))).toBe(false);
        expect(await h.engine.withTransaction(h.handle, (tx) => tx.deleteResource(presetKey({ name: 'p1' })))).toBe(true);
        expect(fs.existsSync(path.join(h.dirs.openAI_Settings, 'p1.json'))).toBe(false);
        expect(fs.existsSync(path.join(h.dirs.openAI_Settings, 'p1.luker-state.ns_a.json'))).toBe(false);
        expect(fs.existsSync(path.join(h.dirs.openAI_Settings, 'p1.luker-state.ns_b.json'))).toBe(false);
        expect(fs.existsSync(path.join(h.dirs.openAI_Settings, 'p2.luker-state.ns_c.json'))).toBe(true);
    });
});

describe('FsEngine — settings & stats singleton handlers', () => {
    let h;
    beforeEach(async () => { h = await makeTempFsEngine(); });
    afterEach(() => h.cleanup());

    test('settings writes 4-space pretty JSON without .tmp stragglers, deletes with boolean, rejects list', async () => {
        const key = { kind: 'settings', handle: h.handle };
        expect(await h.engine.withTransaction(h.handle, (tx) => tx.getResource(key))).toBeNull();
        expect(await h.engine.withTransaction(h.handle, (tx) => tx.deleteResource(key))).toBe(false);

        await h.engine.withTransaction(h.handle, (tx) => tx.putResource(key, { doc: { x: 1, y: 'hi' } }));
        const fp = path.join(h.dataRoot, h.handle, 'settings.json');
        const raw = fs.readFileSync(fp, 'utf-8');
        expect(raw).toContain('\n    "x"');
        expect(JSON.parse(raw)).toEqual({ x: 1, y: 'hi' });
        expect(fs.readdirSync(path.join(h.dataRoot, h.handle)).filter((e) => e.endsWith('.tmp'))).toEqual([]);

        expect(await h.engine.withTransaction(h.handle, (tx) => tx.deleteResource(key))).toBe(true);
        expect(fs.existsSync(fp)).toBe(false);
        await expect(h.engine.withTransaction(h.handle, (tx) => tx.listResources(key))).rejects.toThrow(/list/);
    });

    test('stats writes compact JSON, tolerates corrupt file as null, deletes with boolean, rejects list', async () => {
        const key = { kind: 'stats', handle: h.handle };
        expect(await h.engine.withTransaction(h.handle, (tx) => tx.getResource(key))).toBeNull();
        expect(await h.engine.withTransaction(h.handle, (tx) => tx.deleteResource(key))).toBe(false);

        await h.engine.withTransaction(h.handle, (tx) => tx.putResource(key, { doc: { a: 1, b: { c: 2 } } }));
        const fp = path.join(h.dataRoot, h.handle, 'stats.json');
        expect(fs.readFileSync(fp, 'utf-8')).toBe('{"a":1,"b":{"c":2}}');

        expect(await h.engine.withTransaction(h.handle, (tx) => tx.deleteResource(key))).toBe(true);

        fs.writeFileSync(fp, 'not json');
        expect(await h.engine.withTransaction(h.handle, (tx) => tx.getResource(key))).toBeNull();

        await expect(h.engine.withTransaction(h.handle, (tx) => tx.listResources(key))).rejects.toThrow(/list/);
    });
});
