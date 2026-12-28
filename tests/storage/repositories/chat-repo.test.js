import fs from 'node:fs';
import path from 'node:path';
import { ChatRepo } from '../../../src/storage/repositories/chat-repo.js';
import { ConflictError, NotFoundError } from '../../../src/storage/errors.js';
import { CONTRACT_HARNESSES, makeTempSqliteEngineHarness } from '../harness/contract-harness.js';

const HEADER_BARE = { chat_metadata: {} };

function makeChat(headerExtras = {}, messages = []) {
    return { header: { ...HEADER_BARE, ...headerExtras }, messages };
}

describe.each(CONTRACT_HARNESSES)('ChatRepo on $name — basic CRUD', ({ make }) => {
    let h, repo;
    beforeEach(async () => {
        h = await make();
        repo = new ChatRepo({ engine: h.engine });
    });
    afterEach(async () => { if (h) await h.cleanup(); });

    test('get returns null when chat missing', async () => {
        expect(await repo.get(h.handle, 'Alice', 'nope')).toBeNull();
    });

    test('save then get returns same chat with new integrity', async () => {
        const header = { user_name: 'U', chat_metadata: { variables: {} } };
        const messages = [{ name: 'U', mes: 'hi' }];
        const { integrity: int1 } = await repo.save(h.handle, 'Alice', 'c1', header, messages, null);
        expect(typeof int1).toBe('string');
        expect(int1.length).toBeGreaterThan(0);

        const fetched = await repo.get(h.handle, 'Alice', 'c1');
        expect(fetched.header.user_name).toBe('U');
        expect(fetched.body).toEqual(messages);
        expect(fetched.integrity).toBe(int1);
    });

    test('save with wrong expectedIntegrity throws ConflictError', async () => {
        await repo.save(h.handle, 'Alice', 'c1', { x: 1 }, [], null);
        await expect(repo.save(h.handle, 'Alice', 'c1', { x: 2 }, [], 'WRONG-INT')).rejects.toThrow(ConflictError);
    });

    test('save with correct expectedIntegrity preserves stable integrity', async () => {
        const { integrity: int1 } = await repo.save(h.handle, 'Alice', 'c1', {}, [], null);
        const { integrity: int2 } = await repo.save(h.handle, 'Alice', 'c1', {}, [{ mes: 'x' }], int1);
        expect(int2).toBe(int1);
        expect((await repo.get(h.handle, 'Alice', 'c1')).integrity).toBe(int1);
    });

    test('save with expectedIntegrity on a non-existent chat throws NotFoundError', async () => {
        await expect(repo.save(h.handle, 'Alice', 'ghost', {}, [], 'SOME-INT')).rejects.toThrow(NotFoundError);
    });

    test('delete removes the chat and is a no-op when missing', async () => {
        await repo.save(h.handle, 'Alice', 'c1', {}, [], null);
        await repo.delete(h.handle, 'Alice', 'c1');
        expect(await repo.get(h.handle, 'Alice', 'c1')).toBeNull();
        await expect(repo.delete(h.handle, 'Alice', 'ghost')).resolves.toBeUndefined();
    });

    test('save preserves unknown header and message fields verbatim', async () => {
        const header = {
            user_name: 'U',
            chat_metadata: { variables: {} },
            future_field_xyz: { nested: [1, 2, 3] },
            _third_party_extension: 'hello',
        };
        const messages = [{ name: 'C', mes: 'hi', extra: { future_tool_block: { id: 'x' } } }];
        await repo.save(h.handle, 'Alice', 'c1', header, messages, null);
        const read = await repo.get(h.handle, 'Alice', 'c1');
        expect(read.header.future_field_xyz).toEqual({ nested: [1, 2, 3] });
        expect(read.header._third_party_extension).toBe('hello');
        expect(read.body[0].extra.future_tool_block).toEqual({ id: 'x' });
    });

    test('group chat tx key back-fills name/groupId so lookup by name alone matches stored row', async () => {
        await h.engine.withTransaction(h.handle, async (tx) => {
            await tx.putResource({
                kind: 'chat', handle: h.handle, charDir: '',
                name: undefined, isGroup: true, groupId: 'group-chat-id',
            }, {
                header: { chat_metadata: {} }, body: [], integrity: 'gc',
                updatedAt: 1, createdAt: 1,
            });
        });
        const byNameOnly = await h.engine.withTransaction(h.handle, async (tx) =>
            tx.getResource({
                kind: 'chat', handle: h.handle, charDir: '',
                name: 'group-chat-id', isGroup: true, groupId: undefined,
            }));
        expect(byNameOnly).not.toBeNull();
        expect(byNameOnly.integrity).toBe('gc');
    });
});

describe.each(CONTRACT_HARNESSES)('ChatRepo on $name — append', ({ make }) => {
    let h, repo;
    beforeEach(async () => {
        h = await make();
        repo = new ChatRepo({ engine: h.engine });
    });
    afterEach(async () => { if (h) await h.cleanup(); });

    test('append on missing chat throws NotFoundError', async () => {
        await expect(repo.append(h.handle, 'Alice', 'ghost', [{ mes: 'x' }], 'INT')).rejects.toThrow();
    });

    test('append adds messages and preserves stable integrity', async () => {
        const { integrity: int1 } = await repo.save(h.handle, 'A', 'c', {}, [{ mes: 'm0' }], null);
        const { integrity: int2, accepted } = await repo.append(h.handle, 'A', 'c', [{ mes: 'm1' }, { mes: 'm2' }], int1);
        expect(accepted).toBe(2);
        expect(int2).toBe(int1);

        const read = await repo.get(h.handle, 'A', 'c');
        expect(read.body.map((m) => m.mes)).toEqual(['m0', 'm1', 'm2']);
        expect(read.integrity).toBe(int1);
    });

    test('append with wrong integrity throws ConflictError', async () => {
        await repo.save(h.handle, 'A', 'c', {}, [], null);
        await expect(repo.append(h.handle, 'A', 'c', [{ mes: 'x' }], 'WRONG')).rejects.toThrow(ConflictError);
    });

    test('append skips a duplicate generation id (idempotent retry)', async () => {
        const { integrity: int1 } = await repo.save(h.handle, 'A', 'c', {}, [], null);
        const msg = { mes: 'reply', extra: { gen_id: 'g_abc' } };
        const { integrity: int2 } = await repo.append(h.handle, 'A', 'c', [msg], int1);
        const r2 = await repo.append(h.handle, 'A', 'c', [msg], int2);
        expect(r2.accepted).toBe(0);
        expect(r2.dedupedGenIds).toEqual(['g_abc']);
        expect((await repo.get(h.handle, 'A', 'c')).body).toHaveLength(1);
    });

    test('append accepts new messages alongside one already-seen gen_id', async () => {
        const msg1 = { mes: 'a', extra: { gen_id: 'g1' } };
        const msg2 = { mes: 'b', extra: { gen_id: 'g2' } };
        const { integrity: int1 } = await repo.save(h.handle, 'A', 'c', {}, [msg1], null);
        const r = await repo.append(h.handle, 'A', 'c', [msg1, msg2], int1);
        expect(r.accepted).toBe(1);
        expect(r.dedupedGenIds).toEqual(['g1']);
        expect((await repo.get(h.handle, 'A', 'c')).body.map((m) => m.mes)).toEqual(['a', 'b']);
    });
});

describe.each(CONTRACT_HARNESSES)('ChatRepo on $name — patch', ({ make }) => {
    let h, repo;
    beforeEach(async () => {
        h = await make();
        repo = new ChatRepo({ engine: h.engine });
    });
    afterEach(async () => { if (h) await h.cleanup(); });

    async function setup(initialBody = []) {
        const { integrity } = await repo.save(h.handle, 'A', 'c', { chat_metadata: {} }, initialBody, null);
        return integrity;
    }

    test('patch replaces a message field and preserves stable integrity', async () => {
        const int1 = await setup([{ name: 'C', mes: 'old' }]);
        const { integrity: int2 } = await repo.patch(h.handle, 'A', 'c', [
            { op: 'replace', path: '/body/0/mes', value: 'new' },
        ], int1);
        expect(int2).toBe(int1);
        expect((await repo.get(h.handle, 'A', 'c')).body[0].mes).toBe('new');
    });

    test('patch with wrong integrity throws ConflictError without applying', async () => {
        await setup([{ mes: 'old' }]);
        await expect(
            repo.patch(h.handle, 'A', 'c', [{ op: 'replace', path: '/body/0/mes', value: 'new' }], 'WRONG'),
        ).rejects.toThrow(ConflictError);
        expect((await repo.get(h.handle, 'A', 'c')).body[0].mes).toBe('old');
    });

    test('add op targeting an existing index with equal value is rewritten to test (idempotent)', async () => {
        const int1 = await setup([{ name: 'U', mes: 'hi' }]);
        const { integrity: int2 } = await repo.patch(h.handle, 'A', 'c', [
            { op: 'add', path: '/body/0', value: { name: 'U', mes: 'hi' } },
        ], int1);
        const read = await repo.get(h.handle, 'A', 'c');
        expect(read.body).toHaveLength(1);
        expect(read.body[0].mes).toBe('hi');
        expect(int2).toBe(int1);
    });

    test('add op targeting a fresh index appends', async () => {
        const int1 = await setup([{ mes: 'a' }]);
        await repo.patch(h.handle, 'A', 'c', [{ op: 'add', path: '/body/1', value: { mes: 'b' } }], int1);
        expect((await repo.get(h.handle, 'A', 'c')).body.map((m) => m.mes)).toEqual(['a', 'b']);
    });

    test('patch on header works (e.g. /header/chat_metadata/variables/foo)', async () => {
        const int1 = await setup([]);
        await repo.patch(h.handle, 'A', 'c', [
            { op: 'add', path: '/header/chat_metadata/variables/foo', value: 'bar' },
        ], int1);
        expect((await repo.get(h.handle, 'A', 'c')).header.chat_metadata.variables.foo).toBe('bar');
    });
});

describe.each(CONTRACT_HARNESSES)('ChatRepo on $name — state (sidecar) operations', ({ make }) => {
    let h, repo;
    beforeEach(async () => {
        h = await make();
        repo = new ChatRepo({ engine: h.engine });
        await repo.save(h.handle, 'A', 'c', {}, [], null);
    });
    afterEach(async () => { if (h) await h.cleanup(); });

    test('getState returns null when absent and round-trips via setState / getStateBatch / deleteState', async () => {
        expect(await repo.getState(h.handle, 'A', 'c', 'memory_graph__meta')).toBeNull();
        await repo.setState(h.handle, 'A', 'c', 'a', { v: 1 });
        await repo.setState(h.handle, 'A', 'c', 'b', { v: 2 });
        expect(await repo.getStateBatch(h.handle, 'A', 'c', ['a', 'b', 'missing'])).toEqual({
            a: { v: 1 }, b: { v: 2 }, missing: null,
        });
        await repo.deleteState(h.handle, 'A', 'c', 'a');
        expect(await repo.getState(h.handle, 'A', 'c', 'a')).toBeNull();
    });

    test('deleting the chat removes all state namespaces', async () => {
        await repo.setState(h.handle, 'A', 'c', 'x', { v: 1 });
        await repo.setState(h.handle, 'A', 'c', 'y', { v: 2 });
        await repo.delete(h.handle, 'A', 'c');
        await repo.save(h.handle, 'A', 'c', {}, [], null);
        expect(await repo.getState(h.handle, 'A', 'c', 'x')).toBeNull();
        expect(await repo.getState(h.handle, 'A', 'c', 'y')).toBeNull();
    });

    test('setState and patchState on a non-existent chat throw NotFoundError consistently across engines', async () => {
        await expect(repo.setState(h.handle, 'A', 'ghost', 'ns', { v: 1 })).rejects.toThrow(NotFoundError);
        let patchFnCalled = false;
        await expect(
            repo.patchState(h.handle, 'A', 'ghost', 'ns', (seed) => {
                patchFnCalled = true;
                return { state: { ...seed, v: 1 } };
            }),
        ).rejects.toThrow(NotFoundError);
        expect(patchFnCalled).toBe(false);
    });
});

describe.each(CONTRACT_HARNESSES)('ChatRepo on $name — rename, listRecent & extensions', ({ make }) => {
    let h, repo;
    beforeEach(async () => {
        h = await make();
        repo = new ChatRepo({ engine: h.engine });
    });
    afterEach(async () => { if (h) await h.cleanup(); });

    test('rename moves the chat including state sidecars and refuses to overwrite existing target', async () => {
        await repo.save(h.handle, 'A', 'old', {}, [{ mes: 'x' }], null);
        await repo.setState(h.handle, 'A', 'old', 'ns', { v: 1 });
        const original = await repo.get(h.handle, 'A', 'old');

        await repo.rename(h.handle, 'A', 'old', 'new');
        expect(await repo.get(h.handle, 'A', 'old')).toBeNull();
        const moved = await repo.get(h.handle, 'A', 'new');
        expect(moved.header).toEqual(original.header);
        expect(moved.body).toEqual(original.body);
        expect(moved.integrity).toBe(original.integrity);
        expect(moved.updatedAt).toBe(original.updatedAt);
        expect(await repo.getState(h.handle, 'A', 'new', 'ns')).toEqual({ v: 1 });

        await repo.save(h.handle, 'A', 'src', {}, [{ mes: 'src-msg' }], null);
        await expect(repo.rename(h.handle, 'A', 'src', 'new')).rejects.toThrow(ConflictError);
        expect((await repo.get(h.handle, 'A', 'src')).body[0].mes).toBe('src-msg');
        expect((await repo.get(h.handle, 'A', 'new')).body[0].mes).toBe('x');
    });

    test('listRecent returns chats ordered by updatedAt desc and respects limit', async () => {
        let tick = 1_700_000_000_000;
        const clockedRepo = new ChatRepo({ engine: h.engine, now: () => ++tick });
        await clockedRepo.save(h.handle, 'A', 'first', {}, [], null);
        await new Promise((r) => setTimeout(r, 5));
        await clockedRepo.save(h.handle, 'B', 'second', {}, [], null);
        await new Promise((r) => setTimeout(r, 5));
        await clockedRepo.save(h.handle, 'C', 'third', {}, [], null);

        const list = await clockedRepo.listRecent(h.handle, { limit: 2 });
        expect(list.map((e) => e.key.name)).toEqual(['third', 'second']);
    });

    test('listForCharacter filters by charDir, excludes group chats, and honors orderBy=name', async () => {
        expect(await repo.listForCharacter(h.handle, 'Alice')).toEqual([]);
        const c = makeChat();
        await repo.save(h.handle, 'Alice', 'zeta', c.header, c.messages, null);
        await repo.save(h.handle, 'Alice', 'alpha', c.header, c.messages, null);
        await repo.save(h.handle, 'Bob', 'chat-1', c.header, c.messages, null);
        await repo.save(h.handle, '', 'grp1', c.header, c.messages, null, { isGroup: true, groupId: 'grp1' });

        const alice = await repo.listForCharacter(h.handle, 'Alice', { orderBy: 'name' });
        expect(alice.map((e) => e.key.name)).toEqual(['alpha', 'zeta']);
        expect(alice.every((e) => e.key.isGroup === false)).toBe(true);
        expect((await repo.listForCharacter(h.handle, 'Bob')).map((e) => e.key.name)).toEqual(['chat-1']);
    });

    test('listForGroup, listAllGroupChats, and listAll partition character vs group chats', async () => {
        const c = makeChat();
        await repo.save(h.handle, '', 'grp1', c.header, c.messages, null, { isGroup: true, groupId: 'grp1' });
        await repo.save(h.handle, '', 'grp2', c.header, c.messages, null, { isGroup: true, groupId: 'grp2' });
        await repo.save(h.handle, 'Alice', 'solo', c.header, c.messages, null);

        expect((await repo.listForGroup(h.handle, 'grp1')).map((e) => e.key.name)).toEqual(['grp1']);
        expect((await repo.listAllGroupChats(h.handle)).map((e) => e.key.name).sort()).toEqual(['grp1', 'grp2']);
        expect((await repo.listAll(h.handle)).map((e) => e.key.name).sort()).toEqual(['grp1', 'grp2', 'solo']);
    });

    test('getInfo projects messageCount, lastMessage, chatMetadata and returns null when missing', async () => {
        expect(await repo.getInfo(h.handle, 'Alice', 'absent')).toBeNull();
        const header = { chat_metadata: { lorebook: 'ALore', custom_flag: true }, user_name: 'tester' };
        const messages = [
            { name: 'User', mes: 'hi' },
            { name: 'Alice', mes: 'hello back' },
            { name: 'User', mes: 'how are you?' },
        ];
        await repo.save(h.handle, 'Alice', 'main', header, messages, null);

        const info = await repo.getInfo(h.handle, 'Alice', 'main');
        expect(info.messageCount).toBe(3);
        expect(info.lastMessage.mes).toBe('how are you?');
        expect(info.chatMetadata).toMatchObject({ lorebook: 'ALore', custom_flag: true });
        expect(typeof info.integrity).toBe('string');
        expect(info.updatedAt).toBeGreaterThan(0);
    });

    test('updateChatMetadata merges patch, guards integrity, and throws NotFoundError when absent', async () => {
        await expect(repo.updateChatMetadata(h.handle, 'Alice', 'absent', { x: 1 }, null)).rejects.toThrow(NotFoundError);
        const header = { chat_metadata: { lorebook: 'A', stale: 1 }, user_name: 'tester' };
        const messages = [{ name: 'User', mes: 'msg' }];
        const saved = await repo.save(h.handle, 'Alice', 'main', header, messages, null);

        await expect(repo.updateChatMetadata(h.handle, 'Alice', 'main', { x: 1 }, 'wrong-integrity')).rejects.toThrow(ConflictError);
        const result = await repo.updateChatMetadata(h.handle, 'Alice', 'main', { lorebook: 'B', new_field: 'x' }, saved.integrity);
        expect(result.integrity).toBe(saved.integrity);

        const chat = await repo.get(h.handle, 'Alice', 'main');
        expect(chat.header.chat_metadata).toMatchObject({ lorebook: 'B', stale: 1, new_field: 'x' });
        expect(chat.header.user_name).toBe('tester');
        expect(chat.body).toEqual(messages);
    });

    test('renameCharDir moves character chats and sidecars without touching group chats', async () => {
        expect(await repo.renameCharDir(h.handle, 'Empty', 'EmptyRenamed')).toBe(0);
        const c = makeChat();
        await repo.save(h.handle, 'Alice', 'c1', c.header, c.messages, null);
        await repo.save(h.handle, 'Alice', 'c2', c.header, c.messages, null);
        await repo.setState(h.handle, 'Alice', 'c1', 'tunes', { v: 1, marker: 'before-rename' });
        await repo.save(h.handle, '', 'grp', c.header, c.messages, null, { isGroup: true, groupId: 'grp' });

        expect(await repo.renameCharDir(h.handle, 'Alice', 'AliceRenamed')).toBe(2);
        expect(await repo.listForCharacter(h.handle, 'Alice')).toEqual([]);
        expect((await repo.listForCharacter(h.handle, 'AliceRenamed')).map((e) => e.key.name).sort()).toEqual(['c1', 'c2']);
        expect((await repo.getState(h.handle, 'AliceRenamed', 'c1', 'tunes')).marker).toBe('before-rename');
        expect((await repo.listAllGroupChats(h.handle)).map((e) => e.key.name)).toEqual(['grp']);
    });

    test('deleteAllForCharacter cascades sidecars without touching siblings or group chats', async () => {
        const c = makeChat();
        await repo.save(h.handle, 'Alice', 'c1', c.header, c.messages, null);
        await repo.save(h.handle, 'Alice', 'c2', c.header, c.messages, null);
        await repo.setState(h.handle, 'Alice', 'c1', 'ns', { x: 1 });
        await repo.save(h.handle, 'Bob', 'c1', c.header, c.messages, null);
        await repo.save(h.handle, '', 'grp', c.header, c.messages, null, { isGroup: true, groupId: 'grp' });

        expect(await repo.deleteAllForCharacter(h.handle, 'Alice')).toBe(2);
        expect(await repo.listForCharacter(h.handle, 'Alice')).toEqual([]);
        expect(await repo.getState(h.handle, 'Alice', 'c1', 'ns')).toBeNull();
        expect(await repo.listForCharacter(h.handle, 'Bob')).toHaveLength(1);
        expect(await repo.listAllGroupChats(h.handle)).toHaveLength(1);
    });

    test('searchByContent matches case-insensitively and honors charDir/groupId filters', async () => {
        expect(await repo.searchByContent(h.handle, '')).toEqual([]);
        await repo.save(h.handle, 'Alice', 'chat-1', HEADER_BARE, [
            { name: 'User', mes: 'do you like elephants?' },
            { name: 'Alice', mes: 'they are wonderful' },
        ], null);
        await repo.save(h.handle, 'Alice', 'chat-2', HEADER_BARE, [{ name: 'User', mes: 'no elephants here' }], null);
        await repo.save(h.handle, 'Bob', 'chat-1', HEADER_BARE, [{ name: 'User', mes: 'tigers are cool' }], null);
        await repo.save(h.handle, '', 'g1', HEADER_BARE, [{ mes: 'unique-token-XYZ' }], null, { isGroup: true, groupId: 'g1' });
        await repo.save(h.handle, '', 'g2', HEADER_BARE, [{ mes: 'unique-token-XYZ' }], null, { isGroup: true, groupId: 'g2' });
        await repo.save(h.handle, 'Alice', 'solo', HEADER_BARE, [{ mes: 'unique-token-XYZ' }], null);

        const out = await repo.searchByContent(h.handle, 'ELEphants');
        expect(out.map((e) => `${e.charDir}:${e.name}`).sort()).toEqual(['Alice:chat-1', 'Alice:chat-2']);
        expect(out.find((e) => e.name === 'chat-1').snippets[0]).toMatchObject({ messageIndex: 0 });

        const bobOnly = await repo.searchByContent(h.handle, 'tigers', { charDir: 'Bob' });
        expect(bobOnly).toHaveLength(1);
        expect(bobOnly[0].charDir).toBe('Bob');

        const g1 = await repo.searchByContent(h.handle, 'unique-token-XYZ', { groupId: 'g1' });
        expect(g1).toHaveLength(1);
        expect(g1[0]).toMatchObject({ groupId: 'g1', isGroup: true });
    });

    test('incremental patch handles header-only, in-place, tail-append, mid-insert, mid-delete, and tail-truncate across engines', async () => {
        const saved = await repo.save(
            h.handle,
            'Alice',
            'inc-patch',
            { user_name: 'U', chat_metadata: { note: 'v0' } },
            [
                { name: 'U', is_user: true, mes: 'm0' },
                { name: 'Alice', is_user: false, mes: 'm1', swipes: ['m1', 'm1-alt'], swipe_id: 0 },
                { name: 'U', is_user: true, mes: 'm2' },
                { name: 'Alice', is_user: false, mes: 'm3' },
            ],
            null,
        );

        // 1) header_only patch
        const r1 = await repo.patch(h.handle, 'Alice', 'inc-patch', [
            { op: 'replace', path: '/header/chat_metadata/note', value: 'v1' },
        ], saved.integrity);
        expect(r1.totalMessages).toBe(4);
        let current = await repo.get(h.handle, 'Alice', 'inc-patch');
        expect(current.header.chat_metadata.note).toBe('v1');
        expect(current.body.map(m => m.mes)).toEqual(['m0', 'm1', 'm2', 'm3']);

        // 2) in_place multi-index patch (swipe switch + edit)
        const r2 = await repo.patch(h.handle, 'Alice', 'inc-patch', [
            { op: 'replace', path: '/body/1/swipe_id', value: 1 },
            { op: 'replace', path: '/body/1/mes', value: 'm1-alt' },
            { op: 'replace', path: '/body/3/mes', value: 'm3-edited' },
        ], r1.integrity);
        expect(r2.totalMessages).toBe(4);
        current = await repo.get(h.handle, 'Alice', 'inc-patch');
        expect(current.body[1]).toMatchObject({ mes: 'm1-alt', swipe_id: 1 });
        expect(current.body[3].mes).toBe('m3-edited');

        // 3) append_tail with test guard
        const r3 = await repo.patch(h.handle, 'Alice', 'inc-patch', [
            { op: 'test', path: '/body/3/mes', value: 'm3-edited' },
            { op: 'add', path: '/body/-', value: { name: 'U', is_user: true, mes: 'm4' } },
        ], r2.integrity);
        expect(r3.totalMessages).toBe(5);

        // 4) suffix_from mid-array insert
        const r4 = await repo.patch(h.handle, 'Alice', 'inc-patch', [
            { op: 'add', path: '/body/2', value: { name: 'Sys', is_user: false, mes: 'inserted' } },
        ], r3.integrity);
        expect(r4.totalMessages).toBe(6);
        current = await repo.get(h.handle, 'Alice', 'inc-patch');
        expect(current.body.map(m => m.mes)).toEqual(['m0', 'm1-alt', 'inserted', 'm2', 'm3-edited', 'm4']);

        // 5) suffix_from mid-array delete + tail truncate
        const r5 = await repo.patch(h.handle, 'Alice', 'inc-patch', [
            { op: 'remove', path: '/body/1' },
            { op: 'remove', path: '/body/4' },
            { op: 'remove', path: '/body/3' },
        ], r4.integrity);
        expect(r5.totalMessages).toBe(3);
        current = await repo.get(h.handle, 'Alice', 'inc-patch');
        expect(current.body.map(m => m.mes)).toEqual(['m0', 'inserted', 'm2']);

        const info = await repo.getInfo(h.handle, 'Alice', 'inc-patch');
        expect(info.messageCount).toBe(3);
        expect(info.lastMessage.mes).toBe('m2');
    });
});

if (process.env.LUKER_SKIP_LOCAL_HARNESSES !== '1') {
    describe('ChatRepo SQLite WAL write amplification', () => {
        let h, repo;
        beforeEach(async () => {
            h = await makeTempSqliteEngineHarness();
            repo = new ChatRepo({ engine: h.engine });
        });
        afterEach(async () => { if (h) await h.cleanup(); });

        function resetWal(db, walPath) {
            db.pragma('wal_checkpoint(TRUNCATE)');
            return fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
        }

        test('append, in-place swipe edit, and metadata patch write O(1) WAL bytes on a 1000-message chat', async () => {
            const payload = 'x'.repeat(1024);
            const messages = Array.from({ length: 1000 }, (_, i) => ({
                name: i % 2 === 0 ? 'User' : 'Alice',
                is_user: i % 2 === 0,
                mes: `msg-${i}-${payload}`,
                swipes: [`msg-${i}-${payload}`, `alt-${i}`],
                swipe_id: 0,
            }));
            const saved = await repo.save(
                h.handle,
                'Alice',
                'long-chat',
                { user_name: 'User', character_name: 'Alice', chat_metadata: { note: 'initial' } },
                messages,
                null,
            );
            const db = h.engine._dbFor(h.handle);
            const walPath = path.join(h.dirs.root, 'luker-storage.sqlite-wal');
            const totalChatBytes = (await repo.getInfo(h.handle, 'Alice', 'long-chat')).byteSize;
            expect(totalChatBytes).toBeGreaterThan(1_000_000);

            // 1) Append one ~1KB message
            const beforeAppend = resetWal(db, walPath);
            const afterAppend = await repo.append(
                h.handle,
                'Alice',
                'long-chat',
                [{ name: 'Alice', is_user: false, mes: `tail-${payload}` }],
                saved.integrity,
            );
            const appendWalGrowth = fs.statSync(walPath).size - beforeAppend;
            expect(appendWalGrowth).toBeLessThan(64 * 1024);

            // 2) In-place swipe switch on message #999
            const beforeSwipe = resetWal(db, walPath);
            const afterSwipe = await repo.patch(
                h.handle,
                'Alice',
                'long-chat',
                [
                    { op: 'replace', path: '/body/999/swipe_id', value: 1 },
                    { op: 'replace', path: '/body/999/mes', value: 'alt-999' },
                ],
                afterAppend.integrity,
            );
            const swipeWalGrowth = fs.statSync(walPath).size - beforeSwipe;
            expect(swipeWalGrowth).toBeLessThan(64 * 1024);

            // 3) Header-only metadata patch
            const beforeMeta = resetWal(db, walPath);
            await repo.updateChatMetadata(
                h.handle,
                'Alice',
                'long-chat',
                { note: 'updated-meta' },
                afterSwipe.integrity,
            );
            const metaWalGrowth = fs.statSync(walPath).size - beforeMeta;
            expect(metaWalGrowth).toBeLessThan(64 * 1024);

            const final = await repo.get(h.handle, 'Alice', 'long-chat');
            expect(final.body).toHaveLength(1001);
            expect(final.body[999]).toMatchObject({ swipe_id: 1, mes: 'alt-999' });
            expect(final.header.chat_metadata.note).toBe('updated-meta');
        });
    });
}
