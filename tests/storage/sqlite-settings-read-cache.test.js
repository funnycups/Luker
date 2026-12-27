import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { jest } from '@jest/globals';
import Database from 'better-sqlite3';

import { SqliteEngine } from '../../src/storage/engines/sqlite-engine.js';

describe('SqliteEngine settings read cache', () => {
    let tmpDir;
    let engine;
    const handle = 'cache-user';

    function dbPathFor(h = handle) {
        return path.join(tmpDir, h, 'luker-storage.sqlite');
    }

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sqlite-settings-cache-'));
        engine = new SqliteEngine({
            directoriesByHandle: (h) => ({ root: path.join(tmpDir, h) }),
        });
    });

    afterEach(() => {
        engine.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('reuses the same cacheEntry and derived map across separate read transactions', async () => {
        await engine.withTransaction(handle, (tx) => tx.putResource(
            { kind: 'settings', handle },
            { doc: { username: 'Alice', power_user: { fast_ui: true } } },
        ));

        const first = await engine.withTransaction(handle, (tx) => tx.readResource({ kind: 'settings', handle }));
        expect(first.exists).toBe(true);
        expect(first.valid).toBe(true);
        expect(first.value).toEqual({ username: 'Alice', power_user: { fast_ui: true } });
        expect(first.cacheEntry?.derived).toBeInstanceOf(Map);
        first.cacheEntry.derived.set('etag:test', 'W/"abc"');

        const parseSpy = jest.spyOn(JSON, 'parse');
        try {
            const second = await engine.withTransaction(handle, (tx) => tx.readResource({ kind: 'settings', handle }));
            const field = await engine.withTransaction(handle, (tx) => tx.getResourceField({ kind: 'settings', handle }, ['power_user', 'fast_ui']));
            const fieldType = await engine.withTransaction(handle, (tx) => tx.getResourceFieldType({ kind: 'settings', handle }, ['power_user']));

            expect(second.cacheEntry).toBe(first.cacheEntry);
            expect(second.cacheEntry.derived.get('etag:test')).toBe('W/"abc"');
            expect(field).toMatchObject({ exists: true, value: true, type: 'boolean', cacheEntry: first.cacheEntry });
            expect(fieldType).toEqual({ exists: true, type: 'object' });
            expect(parseSpy).not.toHaveBeenCalled();
        } finally {
            parseSpy.mockRestore();
        }
    });

    test('invalidates cache immediately on committed put and delete', async () => {
        await engine.withTransaction(handle, (tx) => tx.putResource(
            { kind: 'settings', handle },
            { doc: { username: 'Alice' } },
        ));
        const first = await engine.withTransaction(handle, (tx) => tx.readResource({ kind: 'settings', handle }));
        first.cacheEntry.derived.set('marker', 'v1');

        await engine.withTransaction(handle, (tx) => tx.putResource(
            { kind: 'settings', handle },
            { doc: { username: 'Bob' } },
        ));
        const afterPut = await engine.withTransaction(handle, (tx) => tx.readResource({ kind: 'settings', handle }));
        expect(afterPut.value).toEqual({ username: 'Bob' });
        expect(afterPut.cacheEntry).not.toBe(first.cacheEntry);
        expect(afterPut.cacheEntry.derived.has('marker')).toBe(false);

        await engine.withTransaction(handle, (tx) => tx.deleteResource({ kind: 'settings', handle }));
        const afterDelete = await engine.withTransaction(handle, (tx) => tx.readResource({ kind: 'settings', handle }));
        expect(afterDelete).toEqual({ exists: false });
    });

    test('does not poison cache with uncommitted data on rolled-back transaction', async () => {
        await engine.withTransaction(handle, (tx) => tx.putResource(
            { kind: 'settings', handle },
            { doc: { username: 'Committed' } },
        ));
        const initial = await engine.withTransaction(handle, (tx) => tx.readResource({ kind: 'settings', handle }));
        expect(initial.value).toEqual({ username: 'Committed' });

        await expect(engine.withTransaction(handle, async (tx) => {
            await tx.putResource({ kind: 'settings', handle }, { doc: { username: 'Uncommitted' } });
            const insideTx = await tx.readResource({ kind: 'settings', handle });
            expect(insideTx.value).toEqual({ username: 'Uncommitted' });
            expect(insideTx.cacheEntry).toBeNull();
            throw new Error('force rollback');
        })).rejects.toThrow('force rollback');

        const afterRollback = await engine.withTransaction(handle, (tx) => tx.readResource({ kind: 'settings', handle }));
        expect(afterRollback.value).toEqual({ username: 'Committed' });
        expect(afterRollback.cacheEntry).not.toBe(initial.cacheEntry);
    });

    test('invalidates cache when an external SQLite connection writes and advances PRAGMA data_version', async () => {
        await engine.withTransaction(handle, (tx) => tx.putResource(
            { kind: 'settings', handle },
            { doc: { username: 'BeforeExternal' } },
        ));
        const first = await engine.withTransaction(handle, (tx) => tx.readResource({ kind: 'settings', handle }));
        first.cacheEntry.derived.set('marker', 'old');

        const externalDb = new Database(dbPathFor());
        try {
            externalDb.prepare('INSERT OR REPLACE INTO settings_entries (handle, section, entry_key, doc) VALUES (?, ?, ?, ?)')
                .run(handle, '', 'username', JSON.stringify('AfterExternal'));
            externalDb.prepare('UPDATE settings SET updated_at = ? WHERE handle = ?')
                .run(Date.now(), handle);
        } finally {
            externalDb.close();
        }

        const second = await engine.withTransaction(handle, (tx) => tx.readResource({ kind: 'settings', handle }));
        expect(second.value).toEqual({ username: 'AfterExternal' });
        expect(second.cacheEntry).not.toBe(first.cacheEntry);
        expect(second.cacheEntry.derived.has('marker')).toBe(false);
    });

    test('invalidates cache on deleteUser, closeHandle, and restoreUser', async () => {
        await engine.withTransaction(handle, (tx) => tx.putResource(
            { kind: 'settings', handle },
            { doc: { username: 'Original' } },
        ));
        const first = await engine.withTransaction(handle, (tx) => tx.readResource({ kind: 'settings', handle }));
        first.cacheEntry.derived.set('marker', 'original');

        const backupChunks = [];
        const dumpStream = await engine.dumpUser(handle);
        for await (const chunk of dumpStream) {
            backupChunks.push(chunk);
        }
        const backupBytes = Buffer.concat(backupChunks);

        await engine.withTransaction(handle, (tx) => tx.putResource(
            { kind: 'settings', handle },
            { doc: { username: 'Modified' } },
        ));
        const modified = await engine.withTransaction(handle, (tx) => tx.readResource({ kind: 'settings', handle }));
        expect(modified.value).toEqual({ username: 'Modified' });
        modified.cacheEntry.derived.set('marker', 'modified');

        await engine.restoreUser(handle, Readable.from([backupBytes]));
        const restored = await engine.withTransaction(handle, (tx) => tx.readResource({ kind: 'settings', handle }));
        expect(restored.value).toEqual({ username: 'Original' });
        expect(restored.cacheEntry).not.toBe(modified.cacheEntry);
        expect(restored.cacheEntry.derived.has('marker')).toBe(false);

        restored.cacheEntry.derived.set('marker', 'restored');
        engine.closeHandle(handle);
        const afterCloseHandle = await engine.withTransaction(handle, (tx) => tx.readResource({ kind: 'settings', handle }));
        expect(afterCloseHandle.cacheEntry).not.toBe(restored.cacheEntry);

        afterCloseHandle.cacheEntry.derived.set('marker', 'before-delete');
        await engine.deleteUser(handle);
        const afterDeleteUser = await engine.withTransaction(handle, (tx) => tx.readResource({ kind: 'settings', handle }));
        expect(afterDeleteUser.cacheEntry).not.toBe(afterCloseHandle.cacheEntry);
    });

    test('enforces byte-budget LRU eviction across handles and retains one oversized entry', async () => {
        const smallDoc = (tag) => ({ username: tag, payload: 'a'.repeat(40) });
        const oversizedDoc = (tag) => ({ username: tag, payload: 'x'.repeat(2000) });

        // Tight budget that holds two small docs (~400 B each) but not three, and rejects oversized docs (~4.2 KB).
        const boundedEngine = new SqliteEngine({
            directoriesByHandle: (h) => ({ root: path.join(tmpDir, h) }),
            settingsCacheBudgetBytes: 1000,
        });
        try {
            for (const h of ['u1', 'u2', 'u3']) {
                await boundedEngine.withTransaction(h, (tx) => tx.putResource(
                    { kind: 'settings', handle: h },
                    { doc: smallDoc(h) },
                ));
            }
            for (const h of ['big1', 'big2']) {
                await boundedEngine.withTransaction(h, (tx) => tx.putResource(
                    { kind: 'settings', handle: h },
                    { doc: oversizedDoc(h) },
                ));
            }

            const r1 = await boundedEngine.withTransaction('u1', (tx) => tx.readResource({ kind: 'settings', handle: 'u1' }));
            const r2 = await boundedEngine.withTransaction('u2', (tx) => tx.readResource({ kind: 'settings', handle: 'u2' }));
            // Touch u1 so u2 becomes LRU.
            const r1Hit = await boundedEngine.withTransaction('u1', (tx) => tx.readResource({ kind: 'settings', handle: 'u1' }));
            expect(r1Hit.cacheEntry).toBe(r1.cacheEntry);

            // Inserting u3 must evict u2 while keeping u1.
            await boundedEngine.withTransaction('u3', (tx) => tx.readResource({ kind: 'settings', handle: 'u3' }));
            expect(boundedEngine._settingsReadCache.size).toBe(2);
            expect(boundedEngine._settingsReadCache.totalBytes).toBeLessThanOrEqual(1000);
            const r1Still = await boundedEngine.withTransaction('u1', (tx) => tx.readResource({ kind: 'settings', handle: 'u1' }));
            const r2Reload = await boundedEngine.withTransaction('u2', (tx) => tx.readResource({ kind: 'settings', handle: 'u2' }));
            expect(r1Still.cacheEntry).toBe(r1.cacheEntry);
            expect(r2Reload.cacheEntry).not.toBe(r2.cacheEntry);

            // Oversized doc stays pinned across follow-up reads without evicting smaller LRU entries.
            const rBig1First = await boundedEngine.withTransaction('big1', (tx) => tx.readResource({ kind: 'settings', handle: 'big1' }));
            const rBig1Second = await boundedEngine.withTransaction('big1', (tx) => tx.readResource({ kind: 'settings', handle: 'big1' }));
            expect(rBig1Second.cacheEntry).toBe(rBig1First.cacheEntry);
            expect(boundedEngine._settingsReadCache.totalBytes).toBeLessThanOrEqual(1000);

            // A second oversized doc replaces the first pinned slot instead of accumulating.
            const rBig2 = await boundedEngine.withTransaction('big2', (tx) => tx.readResource({ kind: 'settings', handle: 'big2' }));
            const rBig1After = await boundedEngine.withTransaction('big1', (tx) => tx.readResource({ kind: 'settings', handle: 'big1' }));
            expect(rBig1After.cacheEntry).not.toBe(rBig1First.cacheEntry);
            const rBig2After = await boundedEngine.withTransaction('big2', (tx) => tx.readResource({ kind: 'settings', handle: 'big2' }));
            expect(rBig2After.cacheEntry).not.toBe(rBig2.cacheEntry);

            // Attaching large derived data rebalances byte accounting and moves the entry out of the LRU map.
            const r1ForDerived = await boundedEngine.withTransaction('u1', (tx) => tx.readResource({ kind: 'settings', handle: 'u1' }));
            r1ForDerived.cacheEntry.derived.set('big-derived', 'z'.repeat(800));
            expect(boundedEngine._settingsReadCache.totalBytes).toBeLessThanOrEqual(1000);
            const r1PinnedCheck = await boundedEngine.withTransaction('u1', (tx) => tx.readResource({ kind: 'settings', handle: 'u1' }));
            expect(r1PinnedCheck.cacheEntry).toBe(r1ForDerived.cacheEntry);
        } finally {
            boundedEngine.close();
        }
    });
});
