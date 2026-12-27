import fs from 'node:fs';
import path from 'node:path';

import { CONTRACT_HARNESSES, makeTempFsEngineHarness, makeTempSqliteEngineHarness } from '../harness/contract-harness.js';
import { WorldInfoRepo } from '../../../src/storage/repositories/world-info-repo.js';
import { ConflictError, PatchTestFailedError, UnreadableResourceError } from '../../../src/storage/errors.js';
import { normalizeWorldInfoFile } from '../../../src/endpoints/worldinfo.js';

describe.each(CONTRACT_HARNESSES)('WorldInfoRepo on $name — basic CRUD', ({ make }) => {
    let h, repo;
    beforeEach(async () => {
        h = await make();
        fs.mkdirSync(h.dirs.worlds, { recursive: true });
        repo = new WorldInfoRepo({ engine: h.engine });
    });
    afterEach(() => h.cleanup());

    test('get returns null when no world exists', async () => {
        expect(await repo.get(h.handle, 'Nope')).toBeNull();
    });

    test('save then get round-trips', async () => {
        await repo.save(h.handle, 'MyWorld', { entries: { '0': { content: 'hi' } }, name: 'MyWorld' });
        const got = await repo.get(h.handle, 'MyWorld');
        expect(got.entries['0'].content).toBe('hi');
        expect(got.name).toBe('MyWorld');
    });

    test('save overwrites an existing world', async () => {
        await repo.save(h.handle, 'W', { entries: { '0': { content: 'a' } } });
        await repo.save(h.handle, 'W', { entries: { '0': { content: 'b' } } });
        expect((await repo.get(h.handle, 'W')).entries['0'].content).toBe('b');
    });

    test('save rejects doc without entries object', async () => {
        await expect(repo.save(h.handle, 'X', {})).rejects.toThrow();
        await expect(repo.save(h.handle, 'X', { entries: [] })).rejects.toThrow();
        await expect(repo.save(h.handle, 'X', { entries: null })).rejects.toThrow();
        await expect(repo.save(h.handle, 'X', null)).rejects.toThrow();
        await expect(repo.save(h.handle, 'X', [1, 2])).rejects.toThrow();
    });

    test('delete removes the world and returns true', async () => {
        await repo.save(h.handle, 'X', { entries: {} });
        expect(await repo.delete(h.handle, 'X')).toBe(true);
        expect(await repo.get(h.handle, 'X')).toBeNull();
    });

    test('delete returns false when missing', async () => {
        expect(await repo.delete(h.handle, 'Missing')).toBe(false);
    });

    test('the original save version permits conditional deletion', async () => {
        const version = await repo.save(h.handle, 'Owned', { entries: {} });
        expect(typeof version).toBe('string');
        expect(await repo.getVersion(h.handle, 'Owned')).toBe(version);
        expect(await repo.delete(h.handle, 'Owned', { expectedVersion: version })).toBe(true);
        expect(await repo.get(h.handle, 'Owned')).toBeNull();
    });

    test.each(['save', 'patch', 'recreate'])('%s expires the original deletion ownership', async change => {
        const original = { entries: { '7': { content: 'Original' } }, extensions: { retained: ['sibling'] } };
        const version = await repo.save(h.handle, 'Owned', original);
        const expected = structuredClone(original);
        if (change === 'patch') {
            expected.entries['7'].content = 'External edit';
            await repo.patch(h.handle, 'Owned', [{ op: 'replace', path: '/entries/7/content', value: 'External edit' }]);
        } else {
            if (change === 'recreate') await repo.delete(h.handle, 'Owned');
            await repo.save(h.handle, 'Owned', original);
        }
        await expect(repo.delete(h.handle, 'Owned', { expectedVersion: version })).rejects.toBeInstanceOf(ConflictError);
        expect(await repo.get(h.handle, 'Owned')).toEqual(expected);
        expect(await repo.getVersion(h.handle, 'Owned')).not.toBe(version);
    });

    test('conditional deletion checks adoption at the storage boundary', async () => {
        const original = { entries: {}, extensions: { retained: true } };
        const version = await repo.save(h.handle, 'Owned', original);
        await expect(repo.delete(h.handle, 'Owned', {
            expectedVersion: version,
            beforeDelete: () => { throw new ConflictError('world_in_use'); },
        })).rejects.toMatchObject({ code: 'world_in_use' });
        expect(await repo.get(h.handle, 'Owned')).toEqual(original);
        expect(await repo.delete(h.handle, 'Owned', { expectedVersion: version })).toBe(true);
    });

    test('exists is true after save and false otherwise', async () => {
        expect(await repo.exists(h.handle, 'Nope')).toBe(false);
        await repo.save(h.handle, 'My World', { entries: {} });
        expect(await repo.exists(h.handle, 'My World')).toBe(true);
    });
});

describe.each(CONTRACT_HARNESSES)('WorldInfoRepo on $name — patch', ({ make }) => {
    let h, repo;
    beforeEach(async () => {
        h = await make();
        fs.mkdirSync(h.dirs.worlds, { recursive: true });
        repo = new WorldInfoRepo({ engine: h.engine });
    });
    afterEach(() => h.cleanup());

    test('patch on missing world seeds {entries:{}} and applies', async () => {
        const next = await repo.patch(h.handle, 'New', [
            { op: 'add', path: '/entries/0', value: { content: 'a' } },
        ]);
        expect(next.entries['0'].content).toBe('a');
        const stored = await repo.get(h.handle, 'New');
        expect(stored.entries['0'].content).toBe('a');
    });

    test('patch on existing world applies json-patch ops', async () => {
        await repo.save(h.handle, 'X', { entries: { '0': { content: 'a' } } });
        const next = await repo.patch(h.handle, 'X', [
            { op: 'replace', path: '/entries/0/content', value: 'b' },
            { op: 'add', path: '/entries/1', value: { content: 'c' } },
        ]);
        expect(next.entries['0'].content).toBe('b');
        expect(next.entries['1'].content).toBe('c');
    });

    test('patch throws if result loses entries via remove', async () => {
        await repo.save(h.handle, 'X', { entries: {} });
        await expect(repo.patch(h.handle, 'X', [
            { op: 'remove', path: '/entries' },
        ])).rejects.toThrow(/entries/);
    });

    test('patch throws PatchTestFailedError on test op failure', async () => {
        await repo.save(h.handle, 'X', { entries: { '0': { content: 'a' } } });
        await expect(repo.patch(h.handle, 'X', [
            { op: 'test', path: '/entries/0/content', value: 'WRONG' },
        ])).rejects.toBeInstanceOf(PatchTestFailedError);
    });

    test('patch refuses to overwrite an existing corrupt world document with an empty seed', async () => {
        const rawCorrupt = '{not valid json, preserve me';
        const nonObjectJson = '["corrupt","preserve me"]';
        if (h.engine.kind === 'fs') {
            fs.writeFileSync(path.join(h.dirs.worlds, 'Broken.json'), rawCorrupt, 'utf8');
        } else if (h.engine.kind === 'sqlite') {
            h.engine._dbFor(h.handle);
            const db = h.engine._dbs.get(h.handle);
            db.prepare('INSERT INTO worlds (handle, name, meta_doc, updated_at, revision) VALUES (?, ?, ?, ?, ?)')
                .run(h.handle, 'Broken', rawCorrupt, Date.now(), 'rev-1');
        } else if (h.engine.kind === 'mysql') {
            await h.engine.withTransaction(h.handle, (tx) => tx._conn.execute(
                'INSERT INTO worlds (handle, name, meta_doc, updated_at, revision) VALUES (?, ?, ?, ?, ?)',
                [h.handle, 'Broken', nonObjectJson, Date.now(), 'rev-1'],
            ));
        } else if (h.engine.kind === 'postgres') {
            await h.engine.withTransaction(h.handle, (tx) => tx._client.query(
                'INSERT INTO worlds (handle, name, meta_doc, updated_at, revision) VALUES ($1, $2, $3::jsonb, $4, $5)',
                [h.handle, 'Broken', nonObjectJson, Date.now(), 'rev-1'],
            ));
        }
        await expect(repo.patch(h.handle, 'Broken', [
            { op: 'add', path: '/entries/0', value: { content: 'clobber' } },
        ])).rejects.toBeInstanceOf(UnreadableResourceError);
        let persisted;
        if (h.engine.kind === 'fs') {
            persisted = fs.readFileSync(path.join(h.dirs.worlds, 'Broken.json'), 'utf8');
        } else if (h.engine.kind === 'sqlite') {
            persisted = h.engine._dbs.get(h.handle)
                .prepare('SELECT meta_doc FROM worlds WHERE handle=? AND name=?')
                .get(h.handle, 'Broken').meta_doc;
        } else if (h.engine.kind === 'mysql') {
            const [rows] = await h.engine.withTransaction(h.handle, (tx) => tx._conn.execute(
                'SELECT CAST(meta_doc AS CHAR) AS meta_doc FROM worlds WHERE handle=? AND name=?',
                [h.handle, 'Broken'],
            ));
            persisted = JSON.stringify(JSON.parse(rows[0].meta_doc));
        } else if (h.engine.kind === 'postgres') {
            const { rows } = await h.engine.withTransaction(h.handle, (tx) => tx._client.query(
                'SELECT meta_doc::text AS meta_doc FROM worlds WHERE handle=$1 AND name=$2',
                [h.handle, 'Broken'],
            ));
            persisted = JSON.stringify(JSON.parse(rows[0].meta_doc));
        }
        expect(persisted).toBe(h.engine.kind === 'fs' || h.engine.kind === 'sqlite' ? rawCorrupt : nonObjectJson);
    });
});

describe.each(CONTRACT_HARNESSES)('WorldInfoRepo on $name — list and resolveName', ({ make }) => {
    let h, repo;
    beforeEach(async () => {
        h = await make();
        fs.mkdirSync(h.dirs.worlds, { recursive: true });
        repo = new WorldInfoRepo({ engine: h.engine });
    });
    afterEach(() => h.cleanup());

    test('list returns sorted entries with name + extensions', async () => {
        await repo.save(h.handle, 'zeta', { entries: {} });
        await repo.save(h.handle, 'Beta', { entries: {}, name: 'Bee', extensions: { tag: 'x' } });
        await repo.save(h.handle, 'amber', { entries: {} });
        await repo.save(h.handle, 'Apex', { entries: {} });
        const list = await repo.list(h.handle);
        expect(list.map((e) => e.key.name)).toEqual(['Apex', 'Beta', 'amber', 'zeta']);
        expect(list[1].name).toBe('Bee');
        expect(list[1].extensions).toEqual({ tag: 'x' });
        // fallback name when parsed.name is absent
        expect(list[0].name).toBe('Apex');
        expect(list[0].extensions).toEqual({});
    });

    test('list returns empty array when no worlds exist', async () => {
        const list = await repo.list(h.handle);
        expect(list).toEqual([]);
    });

    test('resolveName returns canonical name for exact match', async () => {
        await repo.save(h.handle, 'MyWorld', { entries: {} });
        expect(await repo.resolveName(h.handle, 'MyWorld')).toBe('MyWorld');
    });

    test('resolveName returns null for missing world', async () => {
        expect(await repo.resolveName(h.handle, 'Nonexistent')).toBeNull();
    });

    test('resolveName returns null when file absent, canonical name when present', async () => {
        expect(await repo.resolveName(h.handle, 'Missing')).toBeNull();
        await repo.save(h.handle, 'Present', { entries: {} });
        expect(await repo.resolveName(h.handle, 'Present')).toBe('Present');
    });

    test('get accepts the value returned by resolveName', async () => {
        await repo.save(h.handle, 'MyWorld', { entries: { '0': { uid: 0, content: 'x' } } });
        const canonical = await repo.resolveName(h.handle, 'MyWorld');
        const file = await repo.get(h.handle, canonical);
        expect(file).not.toBeNull();
        expect(file.entries['0'].content).toBe('x');
    });

    test('listNames returns empty, sorted names, and reflects deletes', async () => {
        expect(await repo.listNames(h.handle)).toEqual([]);
        await repo.save(h.handle, 'Zeta', { entries: {} });
        await repo.save(h.handle, 'Alpha', { entries: {} });
        await repo.save(h.handle, 'Mid', { entries: {} });
        expect(await repo.listNames(h.handle)).toEqual(['Alpha', 'Mid', 'Zeta']);

        await repo.delete(h.handle, 'Alpha');
        expect(await repo.listNames(h.handle)).toEqual(['Mid', 'Zeta']);
    });
});

// Exercise the read-path normalization: legacy disk state where `entries` was
// persisted as a sparse array (`[null, null, ..., {uid:66,...}]`) used to leak
// into `getGlobalLore`/`getCharacterLore` and crash the WI scan with a null
// destructure. The /get and /get-batch endpoints now repair the shape and
// persist the fix, so the next read sees the canonical uid-keyed object.
describe('WorldInfoRepo + normalizeWorldInfoFile — read-time repair (FS only)', () => {
    let h, repo;
    beforeEach(async () => {
        h = await makeTempFsEngineHarness();
        fs.mkdirSync(h.dirs.worlds, { recursive: true });
        repo = new WorldInfoRepo({ engine: h.engine });
    });
    afterEach(() => h.cleanup());

    test('reduces a poisoned array-form entries object and lets the repair be saved back', async () => {
        const sparse = new Array(67);
        sparse[66] = { uid: 66, content: 'survivor' };
        // Bypass `repo.save` (it rejects array `entries`) to mimic legacy disk
        // state. Writing through the raw FS keeps the test honest about what
        // an upgrade from an older Luker/SillyTavern build could leave behind.
        fs.writeFileSync(
            path.join(h.dirs.worlds, 'Poisoned.json'),
            JSON.stringify({ entries: sparse, name: 'Poisoned' }),
        );

        const raw = await repo.get(h.handle, 'Poisoned');
        expect(Array.isArray(raw.entries)).toBe(true);

        const { file: normalized, changed } = normalizeWorldInfoFile(raw);
        expect(changed).toBe(true);
        await repo.save(h.handle, 'Poisoned', normalized);

        const reread = await repo.get(h.handle, 'Poisoned');
        expect(Array.isArray(reread.entries)).toBe(false);
        expect(reread.entries).toEqual({ '66': { uid: 66, content: 'survivor' } });
    });
});

if (process.env.LUKER_SKIP_LOCAL_HARNESSES !== '1') {
    describe('WorldInfoRepo SQLite WAL write amplification', () => {
        let h, repo;
        beforeEach(async () => {
            h = await makeTempSqliteEngineHarness();
            repo = new WorldInfoRepo({ engine: h.engine });
        });
        afterEach(async () => { if (h) await h.cleanup(); });

        test('patching a single world entry or top-level metadata writes O(1) WAL bytes on a 600KB+ worldbook', async () => {
            const entries = {};
            const chunk = 'w'.repeat(3000);
            for (let i = 0; i < 200; i++) {
                entries[String(i)] = { uid: i, key: [`k${i}`], content: `${i}-${chunk}` };
            }
            await repo.save(h.handle, 'LargeLore', { name: 'LargeLore', entries });

            const db = h.engine._dbFor(h.handle);
            const walPath = path.join(h.dirs.root, 'luker-storage.sqlite-wal');

            db.pragma('wal_checkpoint(TRUNCATE)');
            const beforeEntry = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
            await repo.patch(
                h.handle,
                'LargeLore',
                [{ op: 'replace', path: '/entries/42/content', value: 'updated-entry-42' }],
                { returnDoc: false },
            );
            const entryWalGrowth = fs.statSync(walPath).size - beforeEntry;
            expect(entryWalGrowth).toBeLessThan(64 * 1024);

            db.pragma('wal_checkpoint(TRUNCATE)');
            const beforeMeta = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
            await repo.patch(
                h.handle,
                'LargeLore',
                [{ op: 'replace', path: '/name', value: 'LargeLoreRenamed' }],
                { returnDoc: false },
            );
            const metaWalGrowth = fs.statSync(walPath).size - beforeMeta;
            expect(metaWalGrowth).toBeLessThan(64 * 1024);

            const reloaded = await repo.get(h.handle, 'LargeLore');
            expect(reloaded.name).toBe('LargeLoreRenamed');
            expect(reloaded.entries['42'].content).toBe('updated-entry-42');
            expect(reloaded.entries['199'].content).toBe(`199-${chunk}`);
        });
    });
}
