import { CONTRACT_HARNESSES, makeTempFsEngineHarness } from '../harness/contract-harness.js';
import { NamedDocRepo } from '../../../src/storage/repositories/named-doc-repo.js';
import { NotFoundError, InvalidArgumentError, UnreadableResourceError } from '../../../src/storage/errors.js';
import fs from 'node:fs';
import path from 'node:path';

describe.each(CONTRACT_HARNESSES)('NamedDocRepo on $name', ({ make }) => {
    let h, repo;
    beforeEach(async () => {
        h = await make();
        for (const dir of [h.dirs.themes, h.dirs.movingUI, h.dirs.quickreplies]) {
            fs.mkdirSync(dir, { recursive: true });
        }
        repo = new NamedDocRepo({ engine: h.engine });
    });
    afterEach(() => h.cleanup());

    test('delete returns true when present', async () => {
        await repo.save(h.handle, 'themes', 'X', {});
        expect(await repo.delete(h.handle, 'themes', 'X')).toBe(true);
    });

    test('delete returns false when missing (default permissive)', async () => {
        expect(await repo.delete(h.handle, 'themes', 'Missing')).toBe(false);
    });

    test('delete with strict throws NotFoundError when missing', async () => {
        await expect(repo.delete(h.handle, 'themes', 'Missing', { strict: true }))
            .rejects.toBeInstanceOf(NotFoundError);
    });

    test('invalid bucket throws', () => {
        expect(() => repo._key(h.handle, 'invalid', 'x')).toThrow(/invalid bucket/);
    });

    test('get returns the doc after save, null when missing', async () => {
        await repo.save(h.handle, 'themes', 'Dark', { bg: '#000' });
        expect(await repo.get(h.handle, 'themes', 'Dark')).toEqual({ bg: '#000' });
        expect(await repo.get(h.handle, 'themes', 'Nope')).toBeNull();
    });

    test('list returns saved names sorted, scoped to bucket', async () => {
        await repo.save(h.handle, 'themes', 'Charlie', {});
        await repo.save(h.handle, 'themes', 'Alpha', {});
        await repo.save(h.handle, 'themes', 'Bravo', {});
        await repo.save(h.handle, 'movingUI', 'Other', {});
        const themes = await repo.list(h.handle, 'themes');
        expect(themes.map((e) => e.key.name)).toEqual(['Alpha', 'Bravo', 'Charlie']);
        const moving = await repo.list(h.handle, 'movingUI');
        expect(moving.map((e) => e.key.name)).toEqual(['Other']);
    });

    test('list returns empty when no docs saved', async () => {
        expect(await repo.list(h.handle, 'themes')).toEqual([]);
    });

    test('list throws on invalid bucket', async () => {
        await expect(repo.list(h.handle, 'invalid')).rejects.toThrow(/invalid bucket/);
    });

    test('listWithDocs returns empty array when nothing saved', async () => {
        expect(await repo.listWithDocs(h.handle, 'themes')).toEqual([]);
    });

    test('listWithDocs returns name + doc sorted ASC and scoped to bucket', async () => {
        await repo.save(h.handle, 'themes', 'Dark', { bg: '#000' });
        await repo.save(h.handle, 'themes', 'Aqua', { bg: '#0ff' });
        await repo.save(h.handle, 'themes', 'Sand', { bg: '#fc0' });
        await repo.save(h.handle, 'movingUI', 'Dark', { bg: '#fff' });

        const themes = await repo.listWithDocs(h.handle, 'themes');
        expect(themes.map((e) => e.name)).toEqual(['Aqua', 'Dark', 'Sand']);
        expect(themes[0].doc.bg).toBe('#0ff');
        expect(themes[1].doc.bg).toBe('#000');

        const moving = await repo.listWithDocs(h.handle, 'movingUI');
        expect(moving).toHaveLength(1);
        expect(moving[0].doc.bg).toBe('#fff');
    });

    test('listWithDocs throws on invalid bucket', async () => {
        await expect(repo.listWithDocs(h.handle, 'bogus')).rejects.toThrow(/invalid bucket/);
    });

    test.each(['', '.', '..', 'foo/bar', 'foo\\bar', 'foo\0bar'])('rejects unsafe name %j on get/delete consistently across engines', async (badName) => {
        await repo.save(h.handle, 'themes', 'foobar', { bg: '#111' });
        await expect(repo.get(h.handle, 'themes', badName)).rejects.toBeInstanceOf(InvalidArgumentError);
        await expect(repo.delete(h.handle, 'themes', badName)).rejects.toBeInstanceOf(InvalidArgumentError);
        expect(await repo.get(h.handle, 'themes', 'foobar')).toEqual({ bg: '#111' });
    });

    test('patch refuses to overwrite an existing corrupt named document with an empty seed', async () => {
        const rawCorrupt = '{not valid json, preserve me';
        const nonObjectJson = '["corrupt","preserve me"]';
        if (h.engine.kind === 'fs') {
            fs.writeFileSync(path.join(h.dirs.themes, 'BrokenTheme.json'), rawCorrupt, 'utf8');
        } else if (h.engine.kind === 'sqlite') {
            h.engine._dbFor(h.handle);
            const db = h.engine._dbs.get(h.handle);
            db.prepare('INSERT INTO named_docs (handle, bucket, name, doc, updated_at) VALUES (?, ?, ?, ?, ?)')
                .run(h.handle, 'themes', 'BrokenTheme', rawCorrupt, Date.now());
        } else if (h.engine.kind === 'mysql') {
            await h.engine.withTransaction(h.handle, (tx) => tx._conn.execute(
                'INSERT INTO named_docs (handle, bucket, name, doc, updated_at) VALUES (?, ?, ?, ?, ?)',
                [h.handle, 'themes', 'BrokenTheme', nonObjectJson, Date.now()],
            ));
        } else if (h.engine.kind === 'postgres') {
            await h.engine.withTransaction(h.handle, (tx) => tx._client.query(
                'INSERT INTO named_docs (handle, bucket, name, doc, updated_at) VALUES ($1, $2, $3, $4::jsonb, $5)',
                [h.handle, 'themes', 'BrokenTheme', nonObjectJson, Date.now()],
            ));
        }
        await expect(repo.patch(h.handle, 'themes', 'BrokenTheme', [
            { op: 'add', path: '/bg', value: '#000' },
        ])).rejects.toBeInstanceOf(UnreadableResourceError);
        let persisted;
        if (h.engine.kind === 'fs') {
            persisted = fs.readFileSync(path.join(h.dirs.themes, 'BrokenTheme.json'), 'utf8');
        } else if (h.engine.kind === 'sqlite') {
            persisted = h.engine._dbs.get(h.handle)
                .prepare('SELECT doc FROM named_docs WHERE handle=? AND bucket=? AND name=?')
                .get(h.handle, 'themes', 'BrokenTheme').doc;
        } else if (h.engine.kind === 'mysql') {
            const [rows] = await h.engine.withTransaction(h.handle, (tx) => tx._conn.execute(
                'SELECT CAST(doc AS CHAR) AS doc FROM named_docs WHERE handle=? AND bucket=? AND name=?',
                [h.handle, 'themes', 'BrokenTheme'],
            ));
            persisted = JSON.stringify(JSON.parse(rows[0].doc));
        } else if (h.engine.kind === 'postgres') {
            const { rows } = await h.engine.withTransaction(h.handle, (tx) => tx._client.query(
                'SELECT doc::text AS doc FROM named_docs WHERE handle=$1 AND bucket=$2 AND name=$3',
                [h.handle, 'themes', 'BrokenTheme'],
            ));
            persisted = JSON.stringify(JSON.parse(rows[0].doc));
        }
        expect(persisted).toBe(h.engine.kind === 'fs' || h.engine.kind === 'sqlite' ? rawCorrupt : nonObjectJson);
    });
});

describe('NamedDocRepo — FS-only observation', () => {
    // NamedDocRepo exposes only save + delete (no get/list). On FsEngine, the on-disk file
    // is the only observable side-effect; SqliteEngine stores rows in named_docs but does
    // not expose a query path through the Repo, so these checks are necessarily FS-only.
    let h, repo;
    beforeEach(async () => {
        h = await makeTempFsEngineHarness();
        for (const dir of [h.dirs.themes, h.dirs.movingUI, h.dirs.quickreplies]) {
            fs.mkdirSync(dir, { recursive: true });
        }
        repo = new NamedDocRepo({ engine: h.engine });
    });
    afterEach(() => h.cleanup());

    test('delete actually removes the on-disk file', async () => {
        await repo.save(h.handle, 'themes', 'X', {});
        await repo.delete(h.handle, 'themes', 'X');
        expect(fs.existsSync(path.join(h.dirs.themes, 'X.json'))).toBe(false);
    });

    test('save rejects unsafe name outright (path traversal blocked at the validator)', async () => {
        // Contract change (fail-fast, not sanitize): the validator now
        // throws InvalidArgumentError instead of silently rewriting the
        // name. This is stronger — the caller learns the input was
        // rejected instead of getting back a `save()` that succeeded
        // against a mangled key they can't reconstruct.
        //
        // Concrete guarantees:
        //   * save() throws InvalidArgumentError,
        //   * the error message identifies the invalid character class,
        //   * nothing lands on disk under the target bucket.
        await expect(repo.save(h.handle, 'themes', '../../escaped', { v: 1 }))
            .rejects.toBeInstanceOf(InvalidArgumentError);
        // Rethrow-then-inspect: also verify the message includes the
        // sanitized-form hint so callers can debug the rejection.
        await expect(repo.save(h.handle, 'themes', '../../escaped', { v: 1 }))
            .rejects.toThrow(/sanitize-filename would rewrite/);
        const entries = fs.existsSync(h.dirs.themes) ? fs.readdirSync(h.dirs.themes) : [];
        expect(entries).toEqual([]);
    });
});
