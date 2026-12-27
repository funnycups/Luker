import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { SqliteEngine } from '../../../src/storage/engines/sqlite-engine.js';
import { initSchema } from '../../../src/storage/engines/sqlite-schema.js';

describe('SqliteEngine scaffolding', () => {
    let tmpDir, dbPath, engine;
    const handle = 'u';
    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sqlite-'));
        const userDir = path.join(tmpDir, handle);
        fs.mkdirSync(userDir, { recursive: true });
        dbPath = path.join(userDir, 'luker-storage.sqlite');
        engine = new SqliteEngine({
            directoriesByHandle: (h) => ({ root: userDir }),
        });
    });
    afterEach(() => {
        engine.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('ping opens the per-user db lazily and creates the file', async () => {
        await engine.ping(handle);
        expect(fs.existsSync(dbPath)).toBe(true);
    });

    test('withTransaction returns the closure result', async () => {
        const result = await engine.withTransaction(handle, async () => 42);
        expect(result).toBe(42);
    });

    test('withTransaction rolls back on throw and remains usable after', async () => {
        await expect(engine.withTransaction(handle, async () => { throw new Error('boom'); }))
            .rejects.toThrow('boom');
        const result = await engine.withTransaction(handle, async () => 'ok');
        expect(result).toBe('ok');
    });

    test('close releases db handle; reopen via new engine works', () => {
        engine._dbFor(handle);  // force open
        expect(() => engine.close()).not.toThrow();
        const engine2 = new SqliteEngine({
            directoriesByHandle: (h) => ({ root: path.join(tmpDir, handle) }),
        });
        expect(() => engine2._dbFor(handle)).not.toThrow();
        engine2.close();
    });

    test('closed engine rejects all operations instead of silently reopening the sqlite file', async () => {
        const { Readable } = await import('node:stream');
        engine._dbFor(handle);
        engine.close();
        expect(() => engine.close()).not.toThrow();
        fs.rmSync(dbPath, { force: true });

        expect(() => engine._dbFor(handle)).toThrow(/SqliteEngine is closed/);
        await expect(engine.ping()).rejects.toThrow(/SqliteEngine is closed/);
        await expect(engine.ping(handle)).rejects.toThrow(/SqliteEngine is closed/);
        await expect(engine.withTransaction(handle, async () => 'nope')).rejects.toThrow(/SqliteEngine is closed/);
        await expect(engine.getUserStorageUsage(handle)).rejects.toThrow(/SqliteEngine is closed/);
        await expect(engine.dumpUser(handle)).rejects.toThrow(/SqliteEngine is closed/);
        await expect(engine.restoreUser(handle, Readable.from([]))).rejects.toThrow(/SqliteEngine is closed/);
        await expect(engine.deleteUser(handle)).rejects.toThrow(/SqliteEngine is closed/);
        expect(fs.existsSync(dbPath)).toBe(false);
    });

    test('schema is initialized on first open', () => {
        engine._dbFor(handle);
        expect(engine._dbs.get(handle).pragma('user_version', { simple: true })).toBe(3);
    });

    test('schema is idempotent — reopen on existing db does not error', () => {
        engine._dbFor(handle);
        engine.close();
        const engine2 = new SqliteEngine({
            directoriesByHandle: (h) => ({ root: path.join(tmpDir, handle) }),
        });
        expect(() => engine2._dbFor(handle)).not.toThrow();
        engine2.close();
    });

    test('all expected tables exist', () => {
        engine._dbFor(handle);
        const tables = engine._dbs.get(handle).prepare(
            'SELECT name FROM sqlite_master WHERE type=\'table\' ORDER BY name',
        ).all().map(r => r.name);
        expect(tables).toEqual(expect.arrayContaining([
            'chats', 'chat_messages', 'chat_states', 'settings', 'settings_entries',
            'presets', 'preset_states', 'worlds', 'world_entries',
            'named_docs', 'groups_table', 'stats',
        ]));
    });

    test('chats integrity GENERATED column is populated from header_doc.chat_metadata.integrity', () => {
        engine._dbFor(handle);
        const db = engine._dbs.get(handle);
        const headerDoc = JSON.stringify({ chat_metadata: { integrity: 'abc-123' } });
        db.prepare(`INSERT INTO chats (handle, char_dir, name, is_group, group_id, header_doc, message_count, body_bytes, updated_at, created_at)
                    VALUES (?, ?, ?, 0, '', ?, 0, 0, ?, ?)`).run(handle, 'TestChar', 'chat1', headerDoc, 100, 100);
        const row = db.prepare('SELECT integrity FROM chats WHERE handle=? AND char_dir=? AND name=?').get(handle, 'TestChar', 'chat1');
        expect(row.integrity).toBe('abc-123');
    });

    test('restoreUser serializes with in-flight and queued transactions via _txTail', async () => {
        // Prepare a second valid sqlite dump with distinct settings.
        const dumpRoot = path.join(tmpDir, 'src-dump');
        const dumpEngine = new SqliteEngine({ directoriesByHandle: () => ({ root: dumpRoot }) });
        let dumpStream;
        try {
            await dumpEngine.withTransaction('src', async (tx) => {
                await tx.putResource({ kind: 'settings', handle: 'src' }, { doc: { marker: 'restored-value' } });
            });
            dumpStream = await dumpEngine.dumpUser('src');
        } finally {
            dumpEngine.close();
        }

        await engine.withTransaction(handle, async (tx) => {
            await tx.putResource({ kind: 'settings', handle }, { doc: { marker: 'initial-value' } });
        });

        let releaseInFlight;
        let inFlightEntered;
        const entered = new Promise(resolve => { inFlightEntered = resolve; });
        const hold = new Promise(resolve => { releaseInFlight = resolve; });
        const order = [];

        const inFlightTx = engine.withTransaction(handle, async (tx) => {
            order.push('tx1-start');
            inFlightEntered();
            await hold;
            await tx.putResource({ kind: 'settings', handle }, { doc: { marker: 'tx1-committed' } });
            order.push('tx1-end');
        });

        const existingDb = engine._dbs.get(handle);
        const origClose = existingDb.close.bind(existingDb);
        existingDb.close = () => {
            order.push('restore-swap');
            return origClose();
        };

        await entered;
        const restorePromise = engine.restoreUser(handle, dumpStream);
        const queuedRead = engine.withTransaction(handle, async (tx) => {
            order.push('tx2-start');
            return await tx.getResource({ kind: 'settings', handle });
        });

        releaseInFlight();
        await Promise.all([inFlightTx, restorePromise]);
        const readAfterRestore = await queuedRead;

        expect(order).toEqual(['tx1-start', 'tx1-end', 'restore-swap', 'tx2-start']);
        expect(readAfterRestore).toEqual({ marker: 'restored-value' });
    });

    test('restoreUser surfaces existing.close() failures instead of swallowing them', async () => {
        const dumpRoot = path.join(tmpDir, 'src-close-err');
        const dumpEngine = new SqliteEngine({ directoriesByHandle: () => ({ root: dumpRoot }) });
        let dumpStream;
        try {
            await dumpEngine.withTransaction('src', async (tx) => {
                await tx.putResource({ kind: 'settings', handle: 'src' }, { doc: { marker: 'incoming' } });
            });
            dumpStream = await dumpEngine.dumpUser('src');
        } finally {
            dumpEngine.close();
        }

        await engine.withTransaction(handle, async (tx) => {
            await tx.putResource({ kind: 'settings', handle }, { doc: { marker: 'original' } });
        });

        const existingDb = engine._dbs.get(handle);
        const origClose = existingDb.close.bind(existingDb);
        existingDb.close = () => { throw new Error('SQLITE_BUSY: database handle busy'); };
        try {
            await expect(engine.restoreUser(handle, dumpStream)).rejects.toThrow(/Failed to close existing SQLite database.*SQLITE_BUSY/);
            // Original database remains intact and no temp restore files linger.
            const leftoverTemps = fs.readdirSync(path.join(tmpDir, handle)).filter(name => name.startsWith('luker-restore-'));
            expect(leftoverTemps).toEqual([]);
        } finally {
            existingDb.close = origClose;
        }
        const current = await engine.withTransaction(handle, async (tx) => tx.getResource({ kind: 'settings', handle }));
        expect(current).toEqual({ marker: 'original' });
    });

    test('withTransaction evicts and closes a wedged handle when ROLLBACK fails so subsequent transactions succeed', async () => {
        const { TransactionOutcomeUnknownError } = await import('../../../src/storage/transaction-outcome.js');
        await engine.withTransaction(handle, async (tx) => {
            await tx.putResource({ kind: 'settings', handle }, { doc: { marker: 'before-wedge' } });
        });

        const wedgedDb = engine._dbs.get(handle);
        const origExec = wedgedDb.exec.bind(wedgedDb);
        wedgedDb.exec = (sql) => {
            if (sql === 'ROLLBACK') throw new Error('synthetic rollback failure');
            return origExec(sql);
        };

        await expect(engine.withTransaction(handle, async () => {
            throw new Error('tx body boom');
        })).rejects.toBeInstanceOf(TransactionOutcomeUnknownError);

        // Wedged handle was evicted and closed.
        expect(engine._dbs.has(handle)).toBe(false);
        expect(wedgedDb.open).toBe(false);

        // Subsequent transaction opens a fresh handle cleanly instead of hitting nested BEGIN error.
        const recovered = await engine.withTransaction(handle, async (tx) => tx.getResource({ kind: 'settings', handle }));
        expect(recovered).toEqual({ marker: 'before-wedge' });
    });

    test('getUserStorageUsage evicts and closes a wedged handle when ROLLBACK fails with inTransaction true', async () => {
        const { TransactionOutcomeUnknownError } = await import('../../../src/storage/transaction-outcome.js');
        await engine.withTransaction(handle, async (tx) => {
            await tx.putResource({ kind: 'settings', handle }, { doc: { marker: 'usage-before-wedge' } });
        });

        const wedgedDb = engine._dbs.get(handle);
        const origPrepare = wedgedDb.prepare.bind(wedgedDb);
        const origExec = wedgedDb.exec.bind(wedgedDb);
        let failedOnce = false;
        wedgedDb.prepare = (...args) => {
            if (!failedOnce && wedgedDb.inTransaction) {
                failedOnce = true;
                throw new Error('synthetic usage query failure');
            }
            return origPrepare(...args);
        };
        wedgedDb.exec = (sql) => {
            if (sql === 'ROLLBACK') {
                throw new Error('synthetic rollback failure');
            }
            return origExec(sql);
        };

        await expect(engine.getUserStorageUsage(handle))
            .rejects.toBeInstanceOf(TransactionOutcomeUnknownError);

        expect(engine._dbs.has(handle)).toBe(false);
        expect(wedgedDb.open).toBe(false);

        const usage = await engine.getUserStorageUsage(handle);
        expect(usage.totalBytes).toBeGreaterThan(0);
    });
});

describe('SqliteEngine.closeHandle', () => {
    let tmpDir, engine, dbPath;
    const handle = 'a';

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sqlite-close-handle-'));
        engine = new SqliteEngine({
            directoriesByHandle: () => ({ root: path.join(tmpDir, handle) }),
        });
        dbPath = path.join(tmpDir, handle, 'luker-storage.sqlite');
    });

    afterEach(() => {
        try { engine.close(); } catch { /* may already be torn down */ }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('next access after closeHandle reopens against the post-rename inode', async () => {
        await engine.withTransaction(handle, async (tx) => {
            await tx.putResource({ kind: 'settings', handle }, { doc: { marker: 'OLD' } });
        });
        expect(fs.existsSync(dbPath)).toBe(true);
        expect(engine._dbs.has(handle)).toBe(true);

        const replacementPath = path.join(tmpDir, 'replacement.sqlite');
        const replacement = new Database(replacementPath);
        replacement.pragma('journal_mode = WAL');
        initSchema(replacement);
        replacement.prepare('INSERT INTO settings (handle, updated_at) VALUES (?, ?)')
            .run(handle, Date.now());
        replacement.prepare('INSERT INTO settings_entries (handle, section, entry_key, doc) VALUES (?, ?, ?, ?)')
            .run(handle, '', 'marker', JSON.stringify('NEW'));
        replacement.close();

        for (const suffix of ['-wal', '-shm']) {
            const p = dbPath + suffix;
            if (fs.existsSync(p)) fs.unlinkSync(p);
        }
        fs.renameSync(replacementPath, dbPath);

        const stale = await engine.withTransaction(handle, async (tx) =>
            tx.getResource({ kind: 'settings', handle }));
        expect(stale).toEqual({ marker: 'OLD' });

        engine.closeHandle(handle);
        expect(engine._dbs.has(handle)).toBe(false);

        const fresh = await engine.withTransaction(handle, async (tx) =>
            tx.getResource({ kind: 'settings', handle }));
        expect(fresh).toEqual({ marker: 'NEW' });
    });

    test('closeHandle on an unopened handle is a no-op', () => {
        expect(() => engine.closeHandle('never-opened')).not.toThrow();
        expect(engine._dbs.has('never-opened')).toBe(false);
    });

    test('closeHandle only drops the target handle, leaving siblings open', async () => {
        await engine.withTransaction(handle, async (tx) => {
            await tx.putResource({ kind: 'settings', handle }, { doc: { marker: 'A' } });
        });
        await engine.withTransaction('other', async (tx) => {
            await tx.putResource({ kind: 'settings', handle: 'other' }, { doc: { marker: 'B' } });
        });
        expect(engine._dbs.has(handle)).toBe(true);
        expect(engine._dbs.has('other')).toBe(true);

        engine.closeHandle(handle);

        expect(engine._dbs.has(handle)).toBe(false);
        expect(engine._dbs.has('other')).toBe(true);
        const otherStill = await engine.withTransaction('other', async (tx) =>
            tx.getResource({ kind: 'settings', handle: 'other' }));
        expect(otherStill).toEqual({ marker: 'B' });
    });
});
