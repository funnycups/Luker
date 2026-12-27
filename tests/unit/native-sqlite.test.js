import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { types as nodeTypes } from 'node:util';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { resolveNativeBinding } from '../../src/native/binding.js';
import { resolveSqliteDriver } from '../../src/storage/engines/sqlite-driver.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BUILT_ADDON_PATH = path.join(REPO_ROOT, 'native-core', 'build', 'luker_native.node');
const HAS_BUILT_ADDON = fs.existsSync(BUILT_ADDON_PATH);

describe('src/storage/engines/sqlite-driver.js', () => {
    test('prefers native sqlite Database when native binding advertises sqlite capability', () => {
        class FakeNativeDb {}
        let requireCalled = false;
        const resolved = resolveSqliteDriver({
            getBinding: () => ({
                capabilities: { sqlite: true },
                sqlite: { Database: FakeNativeDb },
            }),
            requireFn: () => {
                requireCalled = true;
                throw new Error('should not load desktop addon');
            },
        });
        expect(resolved).toEqual({ Database: FakeNativeDb, driver: 'native' });
        expect(requireCalled).toBe(false);
    });

    test('throws loudly if native binding claims sqlite capability without a Database constructor', () => {
        expect(() => resolveSqliteDriver({
            getBinding: () => ({
                capabilities: { sqlite: true },
                sqlite: {},
            }),
        })).toThrow(/sqlite\.Database constructor is missing/);
    });

    test('loads desktop addon when native sqlite is absent and throws loudly if unavailable', () => {
        class FakeAddonDb {}
        const resolved = resolveSqliteDriver({
            getBinding: () => null,
            requireFn: () => FakeAddonDb,
        });
        expect(resolved).toEqual({ Database: FakeAddonDb, driver: 'addon' });

        expect(() => resolveSqliteDriver({
            getBinding: () => null,
            requireFn: () => {
                throw new Error('Cannot find module');
            },
        })).toThrow(/SQLite storage driver is unavailable/);
    });
});

const describeNative = HAS_BUILT_ADDON ? describe : describe.skip;

describeNative('native-core C++20 SQLite binding', () => {
    let tmpDir;
    let NativeDatabase;
    let sqliteVersion;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-native-sqlite-'));
        const binding = resolveNativeBinding({ env: { LUKER_NATIVE_ADDON: BUILT_ADDON_PATH } });
        if (!binding?.capabilities?.sqlite) {
            throw new Error('Expected built native addon to advertise sqlite capability');
        }
        NativeDatabase = binding.sqlite.Database;
        sqliteVersion = binding.sqlite.sqliteVersion;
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

    test('maps SQLite extended error codes cleanly and executes under --jitless', () => {
        const db = new NativeDatabase(':memory:');
        try {
            db.exec('CREATE TABLE u (id INTEGER PRIMARY KEY, k TEXT UNIQUE); INSERT INTO u VALUES (1, \'a\');');
            let caught;
            try {
                db.prepare('INSERT INTO u VALUES (2, \'a\')').run();
            } catch (err) {
                caught = err;
            }
            expect(nodeTypes.isNativeError(caught)).toBe(true);
            expect(caught.name).toBe('SqliteError');
            expect(caught.code).toBe('SQLITE_CONSTRAINT_UNIQUE');
        } finally {
            db.close();
        }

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
                env: { ...process.env, LUKER_NATIVE_ADDON: BUILT_ADDON_PATH },
            },
        );
        const parsed = JSON.parse(jitlessOut.trim().split('\n').pop());
        expect(parsed).toEqual({
            wasm: 'undefined',
            rows: [{ id: 1, body: 'hello' }, { id: 2, body: 'jitless' }],
        });
    });
});
