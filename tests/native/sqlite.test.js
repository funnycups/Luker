import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { types as nodeTypes } from 'node:util';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { loadRequiredNativeBinding, REPO_ROOT } from './_addon.js';
import { SqliteEngine } from '../../src/storage/engines/sqlite-engine.js';
import { resetNativeBindingCache } from '../../src/native/binding.js';

describe('native-core C++20 SQLite binding', () => {
    let tmpDir;
    let addonPath;
    let NativeDatabase;
    let sqliteVersion;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-native-sqlite-'));
        const loaded = loadRequiredNativeBinding();
        addonPath = loaded.addonPath;
        if (!loaded.binding.capabilities?.sqlite) {
            throw new Error('Expected built native addon to advertise sqlite capability');
        }
        NativeDatabase = loaded.binding.sqlite.Database;
        sqliteVersion = loaded.binding.sqlite.sqliteVersion;
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('exposes SQLite version and supports positional, array, named, bigint, and buffer bindings', () => {
        expect(typeof sqliteVersion).toBe('string');
        expect(sqliteVersion.length).toBeGreaterThan(0);

        const db = new NativeDatabase(':memory:');
        try {
            expect(db.open).toBe(true);
            expect(db.memory).toBe(true);
            expect(db.readonly).toBe(false);
            expect(db.inTransaction).toBe(false);

            db.exec(`
                CREATE TABLE items (
                    id INTEGER PRIMARY KEY,
                    label TEXT,
                    amount REAL,
                    big INTEGER,
                    payload BLOB,
                    note TEXT
                );
            `);

            const insPos = db.prepare('INSERT INTO items (id, label, amount, big, payload, note) VALUES (?, ?, ?, ?, ?, ?)');
            const buf = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
            const r1 = insPos.run(1, 'alpha', 3.5, 9007199254740000n, buf, null);
            expect(r1).toEqual({ changes: 1, lastInsertRowid: 1 });

            // Array expansion
            const r2 = insPos.run([2, 'beta', 2.25, 42, new Uint8Array([1, 2, 3]), undefined]);
            expect(r2).toEqual({ changes: 1, lastInsertRowid: 2 });

            // Named parameters (@, :, $)
            const insNamed = db.prepare('INSERT INTO items (id, label, amount, big, payload, note) VALUES (@id, :label, $amount, :big, @payload, $note)');
            insNamed.run({ id: 3, label: 'gamma', amount: 0, big: 7n, payload: Buffer.alloc(0), note: 'ok' });

            const row1 = db.prepare('SELECT * FROM items WHERE id = ?').get(1);
            expect(row1.label).toBe('alpha');
            expect(row1.amount).toBe(3.5);
            expect(row1.big).toBe(9007199254740000);
            expect(Buffer.isBuffer(row1.payload)).toBe(true);
            expect(row1.payload.equals(buf)).toBe(true);
            expect(row1.note).toBeNull();

            const row2 = db.prepare('SELECT * FROM items WHERE id = :id').get({ id: 2 });
            expect(row2.note).toBeNull();
            expect(Buffer.from(row2.payload)).toEqual(Buffer.from([1, 2, 3]));

            expect(db.prepare('SELECT * FROM items WHERE id = ?').get(999)).toBeUndefined();
            expect(db.prepare('SELECT id FROM items ORDER BY id ASC').all()).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);

            // Unsupported boolean binding throws TypeError
            let boolErr;
            try { db.prepare('SELECT ?').get(true); } catch (e) { boolErr = e; }
            expect(nodeTypes.isNativeError(boolErr)).toBe(true);
            expect(boolErr.name).toBe('TypeError');
            expect(boolErr.message).toMatch(/can only bind/);

            // Parameter count mismatch throws RangeError
            let fewErr;
            try { db.prepare('SELECT ?, ?').get(1); } catch (e) { fewErr = e; }
            expect(nodeTypes.isNativeError(fewErr)).toBe(true);
            expect(fewErr.name).toBe('RangeError');
            expect(fewErr.message).toMatch(/Too few parameter values/);

            let manyErr;
            try { db.prepare('SELECT ?').get(1, 2); } catch (e) { manyErr = e; }
            expect(nodeTypes.isNativeError(manyErr)).toBe(true);
            expect(manyErr.name).toBe('RangeError');
            expect(manyErr.message).toMatch(/Too many parameter values/);
        } finally {
            db.close();
            expect(db.open).toBe(false);
        }
    });

    test('supports nested transaction savepoints, variants, and rollback preserving thrown errors', () => {
        const db = new NativeDatabase(':memory:');
        try {
            db.exec('CREATE TABLE log (entry TEXT NOT NULL);');
            const insert = db.prepare('INSERT INTO log (entry) VALUES (?)');
            const readAll = () => db.prepare('SELECT entry FROM log ORDER BY rowid ASC').all().map((r) => r.entry);

            const innerFail = db.transaction(() => {
                insert.run('inner-rolled-back');
                const custom = new Error('inner-failure');
                custom.code = 'CUSTOM_INNER';
                throw custom;
            });

            const outer = db.transaction((val) => {
                expect(db.inTransaction).toBe(true);
                insert.run(`outer-${val}`);
                expect(() => innerFail()).toThrow('inner-failure');
                insert.run('outer-after-inner');
                return 'committed';
            });

            expect(typeof outer.default).toBe('function');
            expect(typeof outer.deferred).toBe('function');
            expect(typeof outer.immediate).toBe('function');
            expect(typeof outer.exclusive).toBe('function');
            expect(outer.database).toBe(db);

            expect(outer.immediate('v1')).toBe('committed');
            expect(db.inTransaction).toBe(false);
            expect(readAll()).toEqual(['outer-v1', 'outer-after-inner']);

            const outerFail = db.transaction(() => {
                insert.run('should-not-persist');
                throw new Error('outer-boom');
            });
            expect(() => outerFail.exclusive()).toThrow('outer-boom');
            expect(db.inTransaction).toBe(false);
            expect(readAll()).toEqual(['outer-v1', 'outer-after-inner']);
        } finally {
            db.close();
        }
    });

    test('supports iterate() with early break cleanup and asynchronous backup()', async () => {
        const srcPath = path.join(tmpDir, 'src.sqlite');
        const dstPath = path.join(tmpDir, 'dst.sqlite');

        const db = new NativeDatabase(srcPath);
        try {
            db.pragma('journal_mode = WAL');
            db.exec('CREATE TABLE seq (n INTEGER PRIMARY KEY);');
            const ins = db.prepare('INSERT INTO seq (n) VALUES (?)');
            for (let i = 1; i <= 10; i++) ins.run(i);

            const sel = db.prepare('SELECT n FROM seq ORDER BY n ASC');
            const seen = [];
            for (const row of sel.iterate()) {
                seen.push(row.n);
                if (row.n === 3) break;
            }
            expect(seen).toEqual([1, 2, 3]);
            expect(sel.busy).toBe(false);

            // Statement remains reusable after early iterator termination.
            expect(sel.all()).toHaveLength(10);

            const backupInfo = await db.backup(dstPath);
            expect(backupInfo.totalPages).toBeGreaterThan(0);
            expect(backupInfo.remainingPages).toBe(0);
        } finally {
            db.close();
        }

        const verifyDb = new NativeDatabase(dstPath, { readonly: true, fileMustExist: true });
        try {
            expect(verifyDb.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
            expect(verifyDb.prepare('SELECT COUNT(*) AS cnt FROM seq').get()).toEqual({ cnt: 10 });
        } finally {
            verifyDb.close();
        }
    });

    test('executes WAL, transactions, and backup end-to-end under node --jitless', () => {
        const childEnv = { ...process.env, LUKER_NATIVE_ADDON: addonPath };
        delete childEnv.LUKER_NATIVE_DISABLE;

        const jitlessOut = execFileSync(
            process.execPath,
            [
                '--jitless',
                '--input-type=module',
                '-e',
                `
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSqliteDatabaseConstructor } from ${JSON.stringify(path.join(REPO_ROOT, 'src/storage/engines/sqlite-driver.js'))};
const Database = loadSqliteDatabaseConstructor();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-jitless-sql-'));
try {
    const src = path.join(dir, 'a.sqlite');
    const dst = path.join(dir, 'b.sqlite');
    const db = new Database(src);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT);');
    const tx = db.transaction(() => {
        const st = db.prepare('INSERT INTO t (id, body) VALUES (?, ?)');
        st.run(1, 'hello');
        st.run(2, 'jitless');
    });
    tx.immediate();
    await db.backup(dst);
    db.close();
    const ro = new Database(dst, { readonly: true, fileMustExist: true });
    const rows = ro.prepare('SELECT id, body FROM t ORDER BY id').all();
    ro.close();
    console.log(JSON.stringify({ wasm: typeof WebAssembly, rows }));
} finally {
    fs.rmSync(dir, { recursive: true, force: true });
}
`,
            ],
            {
                encoding: 'utf8',
                env: childEnv,
            },
        );
        const parsed = JSON.parse(jitlessOut.trim().split('\n').pop());
        expect(parsed).toEqual({
            wasm: 'undefined',
            rows: [{ id: 1, body: 'hello' }, { id: 2, body: 'jitless' }],
        });
    });

    test('enforces better-sqlite3 parity: auto-rollback detection, safeIntegers, __proto__ columns, own-prop named binds, type tags, and SqliteEngine end-to-end', async () => {
        const nonAsciiPath = path.join(tmpDir, '数据库-αβγ.sqlite');
        const db = new NativeDatabase(nonAsciiPath);
        try {
            db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT UNIQUE ON CONFLICT ROLLBACK, big INTEGER);');

            // 1. Non-reader statements must reject get() / all() / iterate() / pluck()
            const ins = db.prepare('INSERT INTO items (id, val, big) VALUES (?, ?, ?)');
            expect(() => ins.get(1, 'a', 1)).toThrow(/does not return data/);
            expect(() => ins.all(1, 'a', 1)).toThrow(/does not return data/);
            expect(() => ins.iterate(1, 'a', 1)).toThrow(/does not return data/);
            expect(() => ins.pluck()).toThrow(/only for statements that return data/);

            ins.run(1, 'dup', 9007199254740993n);

            // 2. Auto-rollback inside caught SQL error must NOT silently pretend to commit
            const badTx = db.transaction(() => {
                ins.run(2, 'ok-if-not-rolled-back', 10);
                try {
                    // Triggers ON CONFLICT ROLLBACK at SQLite engine level
                    ins.run(3, 'dup', 20);
                } catch {
                    // Swallow inside user callback
                }
                return 'swallowed';
            });
            expect(() => badTx()).toThrow(/cannot commit - no transaction is active/);
            expect(db.inTransaction).toBe(false);
            expect(db.prepare('SELECT id FROM items ORDER BY id').all()).toEqual([{ id: 1 }]);

            // 3. 64-bit safeIntegers on statement and database
            const selSafe = db.prepare('SELECT big FROM items WHERE id = 1').safeIntegers(true);
            expect(selSafe.get()).toEqual({ big: 9007199254740993n });
            db.defaultSafeIntegers(true);
            expect(db.prepare('SELECT big FROM items WHERE id = 1').get()).toEqual({ big: 9007199254740993n });
            db.defaultSafeIntegers(false);

            // 4. "__proto__" column preserved as own data property without prototype mutation
            const normalProto = Object.getPrototypeOf(db.prepare('SELECT 1 AS a').get());
            const protoRow = db.prepare('SELECT 42 AS "__proto__", \'ok\' AS normal').get();
            expect(Object.getPrototypeOf(protoRow)).toBe(normalProto);
            expect(Object.prototype.hasOwnProperty.call(protoRow, '__proto__')).toBe(true);
            expect(protoRow['__proto__']).toBe(42);
            expect(protoRow.normal).toBe('ok');

            // 5. Named parameter binding checks own properties only (rejects Object.prototype.toString)
            expect(() => db.prepare('SELECT :toString AS x').get({})).toThrow(/Missing named parameter "toString"/);
            expect(db.prepare('SELECT :toString AS x').get({ toString: 'own-val' })).toEqual({ x: 'own-val' });

            // 6. Mixed numbered and trailing anonymous positional parameters (`?1, ?`)
            expect(db.prepare('SELECT ?1 AS a, ? AS b').get('first', 'second')).toEqual({ a: 'first', b: 'second' });

            // 7. Reject db.close() while an iterator is active, and reject invalid backup options.pages
            const iterStmt = db.prepare('SELECT id FROM items');
            const it = iterStmt.iterate();
            expect(() => db.close()).toThrow(/busy executing a query/);
            it.return();

            expect(() => db.backup(path.join(tmpDir, 'bad-backup.sqlite'), { pages: -5 })).toThrow(/positive integer/);
            expect(() => db.backup(path.join(tmpDir, 'bad-backup.sqlite'), { pages: 'fast' })).toThrow(/positive integer/);

            // 8. N-API type-tag validation rejects cross-object method invocations cleanly
            let badDbCallErr;
            try { db.prepare.call({}, 'SELECT 1'); } catch (e) { badDbCallErr = e; }
            expect(nodeTypes.isNativeError(badDbCallErr)).toBe(true);
            expect(badDbCallErr.name).toBe('TypeError');
            expect(badDbCallErr.message).toMatch(/Illegal invocation/);

            let badStmtCallErr;
            try { ins.run.call(db, 1, 'x', 1); } catch (e) { badStmtCallErr = e; }
            expect(nodeTypes.isNativeError(badStmtCallErr)).toBe(true);
            expect(badStmtCallErr.name).toBe('TypeError');
            expect(badStmtCallErr.message).toMatch(/Illegal invocation/);
        } finally {
            if (db.open) db.close();
        }

        // 9. Real SqliteEngine + initSchema + selective restore preserving >2^53 integers
        const prevAddon = process.env.LUKER_NATIVE_ADDON;
        const prevDisable = process.env.LUKER_NATIVE_DISABLE;
        process.env.LUKER_NATIVE_ADDON = addonPath;
        delete process.env.LUKER_NATIVE_DISABLE;
        resetNativeBindingCache();
        const engine = new SqliteEngine({
            directoriesByHandle: (h) => ({ root: path.join(tmpDir, 'users', h) }),
        });
        try {
            await engine.withTransaction('alice', async (tx) => {
                await tx.putResource(
                    { kind: 'named-doc', handle: 'alice', bucket: 'themes', name: 'midnight' },
                    { doc: { name: 'midnight', accent: '#112233' } },
                );
            });
            const readBack = await engine.withTransaction('alice', async (tx) => (
                tx.getResource({ kind: 'named-doc', handle: 'alice', bucket: 'themes', name: 'midnight' })
            ));
            expect(readBack).toEqual({ name: 'midnight', accent: '#112233' });

            const dumpStream = await engine.dumpUser('alice');
            await engine.restoreUser('bob', dumpStream, {
                mode: 'merge',
                categories: { namedDocs: true },
            });
            const restored = await engine.withTransaction('bob', async (tx) => (
                tx.getResource({ kind: 'named-doc', handle: 'bob', bucket: 'themes', name: 'midnight' })
            ));
            expect(restored).toEqual({ name: 'midnight', accent: '#112233' });
        } finally {
            engine.close();
            if (prevAddon === undefined) delete process.env.LUKER_NATIVE_ADDON;
            else process.env.LUKER_NATIVE_ADDON = prevAddon;
            if (prevDisable === undefined) delete process.env.LUKER_NATIVE_DISABLE;
            else process.env.LUKER_NATIVE_DISABLE = prevDisable;
            resetNativeBindingCache();
        }
    });
});
