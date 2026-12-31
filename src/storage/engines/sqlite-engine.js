import path from 'node:path';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { loadSqliteDatabaseConstructor } from './sqlite-driver.js';
import { pipeline } from 'node:stream/promises';
import { SqliteTransaction } from './sqlite-engine-transaction.js';
import { EPOCH_SECONDS_LOWER_BOUND, EPOCH_SECONDS_UPPER_BOUND } from './chat-record.js';
import { initSchema, CURRENT_SCHEMA_VERSION } from './sqlite-schema.js';
import { resolveDefaultJsonFileCacheBytes } from './current-json-file.js';
import { ByteBoundedLruMap, createTrackedDerivedMap, estimateHeapBytes } from '../../util/byte-budget.js';
import { RestoreDumpInvalidError } from '../errors.js';
import { TransactionOutcomeUnknownError } from '../transaction-outcome.js';

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');

const SQLITE_PAYLOAD_ERROR_PREFIXES = Object.freeze([
    'SQLITE_NOTADB',
    'SQLITE_CORRUPT',
    'SQLITE_FORMAT',
    'SQLITE_CONSTRAINT',
    'SQLITE_MISMATCH',
    'SQLITE_ERROR',
    'SQLITE_RANGE',
    'SQLITE_SCHEMA',
]);

import {
    LEGACY_V1_V2_USER_TABLES,
    USER_TABLES as SQLITE_USER_TABLES,
    isTableSelected,
    namedDocBucketCondition,
} from './user-tables.js';
import { hasAnyEngineCategory, isFullEngineCategories, normalizeEngineCategories } from '../migration/selection-mapping.js';
import { buildUserStorageUsage } from './storage-usage.js';
export { SQLITE_USER_TABLES };

function isSqlitePayloadError(err) {
    if (err instanceof RestoreDumpInvalidError) return true;
    const code = String(err?.code || '');
    return SQLITE_PAYLOAD_ERROR_PREFIXES.some(prefix => code === prefix || code.startsWith(`${prefix}_`));
}

function quoteSqliteIdent(ident) {
    return `"${String(ident).replace(/"/g, '""')}"`;
}

function validateRequiredColumns(db, expectedDb, table, { version, pendingAddedCols }) {
    const expectedCols = expectedDb.pragma(`table_xinfo(${quoteSqliteIdent(table)})`);
    const actualCols = db.pragma(`table_xinfo(${quoteSqliteIdent(table)})`);
    const actualNames = new Set(actualCols.map(c => c.name));

    const missingColumns = expectedCols.filter(c => !actualNames.has(c.name));
    if (missingColumns.length > 0) {
        throw new RestoreDumpInvalidError(`not a Luker SQLite database: missing columns in ${table}: ${missingColumns.map(c => c.name).join(', ')}`);
    }

    if (version < CURRENT_SCHEMA_VERSION) {
        const pendingCols = pendingAddedCols.get(table);
        if (pendingCols) {
            for (const col of pendingCols) {
                if (actualNames.has(col)) {
                    throw new RestoreDumpInvalidError(`SQLite schema version ${version} already contains migrated column ${table}.${col}`);
                }
            }
        }
    }
}

/**
 * Rejects a restore payload that is not a readable, schema-compatible Luker
 * SQLite database: checks the file header, opens read-only, runs
 * `PRAGMA integrity_check`, rejects unsupported schema versions, triggers,
 * views, or virtual tables, verifies required user tables/columns and
 * `PRAGMA foreign_key_check`.
 *
 * An engine dump is a `db.backup` copy and stays in WAL mode, so the
 * read-only open creates `-wal`/`-shm` files it cannot remove on close; the
 * ones this check created are removed afterwards.
 * @param {string} filePath
 */
export async function assertValidSqliteFile(filePath) {
    const header = Buffer.alloc(SQLITE_HEADER.length);
    const fh = await fsPromises.open(filePath, 'r');
    let bytesRead;
    try {
        ({ bytesRead } = await fh.read(header, 0, header.length, 0));
    } finally {
        await fh.close();
    }
    if (bytesRead !== header.length || !header.equals(SQLITE_HEADER)) {
        throw new RestoreDumpInvalidError('not a SQLite database file');
    }
    const sidecars = [`${filePath}-wal`, `${filePath}-shm`].filter((p) => !fs.existsSync(p));
    let db;
    let cleanupError = null;
    try {
        const Database = loadSqliteDatabaseConstructor();
        db = new Database(filePath, { readonly: true, fileMustExist: true });
        const rows = db.pragma('integrity_check');
        const ok = rows.length === 1 && rows[0].integrity_check === 'ok';
        if (!ok) {
            throw new RestoreDumpInvalidError(`SQLite integrity check failed: ${rows.map(r => r.integrity_check).join('; ')}`);
        }
        const version = db.pragma('user_version', { simple: true });
        if (!Number.isInteger(version) || version < 0 || version > CURRENT_SCHEMA_VERSION) {
            throw new RestoreDumpInvalidError(`unsupported SQLite schema version ${version}`);
        }
        if (db.prepare('SELECT name FROM sqlite_master WHERE type = ?').get('trigger')) {
            throw new RestoreDumpInvalidError('SQLite restore payload contains unsupported triggers');
        }
        if (db.prepare('SELECT name FROM sqlite_master WHERE type = ?').get('view')) {
            throw new RestoreDumpInvalidError('SQLite restore payload contains unsupported views');
        }
        const tableObjects = db.prepare('SELECT name, sql FROM sqlite_master WHERE type = \'table\'').all();
        for (const tbl of tableObjects) {
            if (/^CREATE\s+VIRTUAL\s+TABLE\b/i.test(String(tbl.sql || ''))) {
                throw new RestoreDumpInvalidError(`SQLite restore payload contains unsupported virtual table ${tbl.name}`);
            }
        }
        const present = new Set(tableObjects.map((r) => r.name));
        const expectedTables = version < 3 ? LEGACY_V1_V2_USER_TABLES : SQLITE_USER_TABLES;
        const missing = expectedTables.filter((t) => !present.has(t));
        if (missing.length > 0) {
            throw new RestoreDumpInvalidError(`not a Luker SQLite database: missing tables ${missing.join(', ')}`);
        }
        if (version < 3) {
            const prematureTables = SQLITE_USER_TABLES.filter((t) => !expectedTables.includes(t) && present.has(t));
            if (prematureTables.length > 0) {
                throw new RestoreDumpInvalidError(`SQLite schema version ${version} already contains migrated table(s): ${prematureTables.join(', ')}`);
            }
        }

        const expectedDb = new (loadSqliteDatabaseConstructor())(':memory:');
        let expectedLatestDb = null;
        try {
            const targetVersion = Math.max(1, version);
            initSchema(expectedDb, { targetVersion });
            const pendingAddedCols = new Map();
            if (version < CURRENT_SCHEMA_VERSION) {
                expectedLatestDb = new (loadSqliteDatabaseConstructor())(':memory:');
                initSchema(expectedLatestDb);
                for (const table of expectedTables) {
                    const baseNames = new Set(expectedDb.pragma(`table_xinfo(${quoteSqliteIdent(table)})`).map(c => c.name));
                    const added = new Set(
                        expectedLatestDb.pragma(`table_xinfo(${quoteSqliteIdent(table)})`)
                            .map(c => c.name)
                            .filter(name => !baseNames.has(name)),
                    );
                    if (added.size > 0) pendingAddedCols.set(table, added);
                }
            }
            for (const table of expectedTables) {
                validateRequiredColumns(db, expectedDb, table, { version, pendingAddedCols });
            }
            const fkViolations = db.pragma('foreign_key_check');
            if (fkViolations.length > 0) {
                throw new RestoreDumpInvalidError(`SQLite foreign key integrity check failed (${fkViolations.length} violation(s))`);
            }
        } finally {
            expectedLatestDb?.close();
            expectedDb.close();
        }
    } catch (err) {
        throw isSqlitePayloadError(err)
            ? (err instanceof RestoreDumpInvalidError ? err : new RestoreDumpInvalidError(err.message))
            : err;
    } finally {
        db?.close();
        for (const sidecar of sidecars) {
            try {
                await fsPromises.rm(sidecar, { force: true });
            } catch (err) {
                cleanupError ??= err;
            }
        }
    }
    if (cleanupError) {
        throw cleanupError;
    }
}

/**
 * Sets the `handle` column of every user-data row in a restore payload to
 * `handle`: an engine dump is a copy of the source account's database, so its
 * rows still carry the source account's handle. Switches the file to
 * rollback-journal mode first so closing it leaves no `-wal`/`-shm` files;
 * the engine turns WAL back on when it opens the file. Foreign keys are off
 * during the rewrite because `chat_states` references `chats` by handle and
 * both are rewritten together, then verified with `PRAGMA foreign_key_check`.
 * @param {string} filePath
 * @param {string} handle
 */
function normalizeLegacySqliteChatTimestamps(db) {
    db.exec(`
        UPDATE chats
        SET created_at = created_at * 1000
        WHERE created_at >= ${EPOCH_SECONDS_LOWER_BOUND} AND created_at < ${EPOCH_SECONDS_UPPER_BOUND};
        UPDATE chats
        SET updated_at = updated_at * 1000
        WHERE updated_at >= ${EPOCH_SECONDS_LOWER_BOUND} AND updated_at < ${EPOCH_SECONDS_UPPER_BOUND};
    `);
}

export function rewriteSqliteHandle(filePath, handle) {
    const Database = loadSqliteDatabaseConstructor();
    const db = new Database(filePath, { fileMustExist: true });
    try {
        db.pragma('journal_mode = DELETE');
        db.pragma('foreign_keys = OFF');
        initSchema(db);
        db.transaction(() => {
            for (const table of SQLITE_USER_TABLES) {
                db.prepare(`UPDATE ${table} SET handle = ?`).run(handle);
            }
            // Restoring data does not restore an earlier cleanup's ownership.
            db.prepare('UPDATE worlds SET revision = NULL').run();
            normalizeLegacySqliteChatTimestamps(db);
        })();
        db.pragma('foreign_keys = ON');
        const fkViolations = db.pragma('foreign_key_check');
        if (fkViolations.length > 0) {
            throw new RestoreDumpInvalidError(`SQLite foreign key check failed after handle rewrite (${fkViolations.length} violation(s))`);
        }
    } catch (err) {
        // A payload holding rows of several accounts collides on the primary
        // key once they share one handle. Operational errors propagate as-is.
        if (err instanceof RestoreDumpInvalidError) throw err;
        if (isSqlitePayloadError(err)) {
            throw new RestoreDumpInvalidError(err.message);
        }
        throw err;
    } finally {
        db.close();
    }
}

function estimateDocumentEntryBytes(entry) {
    return entry._baseBytes + entry.cacheEntry.derived.estimatedBytes;
}

/**
 * Creates a byte-bounded LRU cache for parsed SQLite JSON documents and their
 * lazily attached derived metadata, mirroring the FS JSON-file cache: entries
 * exceeding `budgetBytes` keep at most a single pinned slot without evicting
 * smaller LRU entries.
 * @param {number} [budgetBytes]
 */
function createDocumentReadCache(budgetBytes = resolveDefaultJsonFileCacheBytes()) {
    const lru = new ByteBoundedLruMap(budgetBytes, { sizeOf: estimateDocumentEntryBytes });
    /** @type {{ key: string, entry: any } | null} */
    let pinnedOversized = null;

    function clearPinnedIfMatches(key) {
        if (pinnedOversized?.key === key) {
            pinnedOversized = null;
        }
    }

    return {
        get size() { return lru.size; },
        get totalBytes() { return lru.totalBytes; },
        get budgetBytes() { return lru.budgetBytes; },
        get(key) {
            const cached = lru.get(key);
            if (cached !== undefined) {
                return cached;
            }
            if (pinnedOversized?.key === key) {
                return pinnedOversized.entry;
            }
            return undefined;
        },
        store(key, { dataVersion, writeEpoch, value }) {
            const entry = {
                dataVersion,
                writeEpoch,
                value,
                cacheEntry: {
                    derived: createTrackedDerivedMap(() => {
                        if (lru.peek(key) === entry) {
                            const retained = lru.updateSize(key);
                            if (!retained) {
                                pinnedOversized = { key, entry };
                            }
                        }
                    }),
                },
                _baseBytes: estimateHeapBytes(value) + 128,
            };
            if (lru.set(key, entry)) {
                clearPinnedIfMatches(key);
            } else {
                pinnedOversized = { key, entry };
            }
            return entry;
        },
        delete(key) {
            lru.delete(key);
            clearPinnedIfMatches(key);
        },
        deleteByPrefix(prefix) {
            for (const key of [...lru.keys()]) {
                if (typeof key === 'string' && key.startsWith(prefix)) {
                    lru.delete(key);
                }
            }
            if (pinnedOversized && typeof pinnedOversized.key === 'string' && pinnedOversized.key.startsWith(prefix)) {
                pinnedOversized = null;
            }
        },
        clear() {
            lru.clear();
            pinnedOversized = null;
        },
    };
}

export class SqliteEngine {
    constructor({
        directoriesByHandle,
        settingsCacheBudgetBytes = resolveDefaultJsonFileCacheBytes(),
        presetCacheBudgetBytes = resolveDefaultJsonFileCacheBytes(),
    }) {
        if (typeof directoriesByHandle !== 'function') {
            throw new TypeError('SqliteEngine requires { directoriesByHandle: (handle) => dirs }');
        }
        this.kind = 'sqlite';
        this._Database = loadSqliteDatabaseConstructor();
        this._directoriesByHandle = directoriesByHandle;
        this._dbs = new Map();
        // Per-handle async tail. `withTransaction` chains onto the previous
        // promise for the same handle, so two parallel HTTP requests on the
        // same user's DB don't both run `BEGIN IMMEDIATE` and trip
        // "cannot start a transaction within a transaction". better-sqlite3
        // is synchronous per-call but `withTransaction` accepts async work,
        // which the language alone can't serialize.
        this._txTail = new Map();
        // Per-handle parsed settings cache validated by (PRAGMA data_version, writeEpoch).
        // `value` is treated as read-only by `read` / `getResourceField` callers;
        // `get` still parses fresh so mutating callers cannot corrupt cached objects.
        this._settingsReadCache = createDocumentReadCache(settingsCacheBudgetBytes);
        this._settingsWriteEpoch = new Map();
        // Per-(handle, dirKey, name) parsed preset cache validated by
        // (PRAGMA data_version, presetWriteEpoch) and evicted per-key on commit.
        this._presetReadCache = createDocumentReadCache(presetCacheBudgetBytes);
        this._presetWriteEpoch = new Map();
        this._closed = false;
    }

    _assertOpen() {
        if (this._closed) {
            throw new Error('SqliteEngine is closed');
        }
    }

    _invalidateSettingsCache(handle) {
        this._settingsReadCache.delete(handle);
        this._settingsWriteEpoch.set(handle, (this._settingsWriteEpoch.get(handle) || 0) + 1);
    }

    _invalidatePresetCache(handle) {
        this._presetReadCache.deleteByPrefix(`${handle}\0`);
        this._presetWriteEpoch.set(handle, (this._presetWriteEpoch.get(handle) || 0) + 1);
    }

    _invalidatePresetKeys(keys) {
        for (const cacheKey of keys) {
            this._presetReadCache.delete(cacheKey);
        }
    }

    _invalidateHandleCaches(handle) {
        this._invalidateSettingsCache(handle);
        this._invalidatePresetCache(handle);
    }

    _dbFor(handle) {
        this._assertOpen();
        if (this._dbs.has(handle)) return this._dbs.get(handle);
        const root = this._directoriesByHandle(handle).root;
        fs.mkdirSync(root, { recursive: true });
        const dbPath = path.join(root, 'luker-storage.sqlite');
        const Database = this._Database;
        const db = new Database(dbPath);
        db.pragma('journal_mode = WAL');
        db.pragma('synchronous = NORMAL');
        db.pragma('foreign_keys = ON');
        initSchema(db);
        normalizeLegacySqliteChatTimestamps(db);
        this._dbs.set(handle, db);
        return db;
    }

    async ping(handle) {
        this._assertOpen();
        // Sqlite is per-handle: each user has their own DB file, opened lazily.
        // A transport-level ping with no handle (e.g. the public
        // /api/storage/health probe) has no global DB to query, so treat
        // it as a no-op — the SqliteEngine instance existing is itself the
        // "engine is loaded" signal. Per-handle pings still verify SELECT 1.
        if (handle === undefined || handle === null) return;
        const db = this._dbFor(handle);
        db.prepare('SELECT 1').get();
    }

    /**
     * No-op for "engine row removal" per design spec §4.1 / §5.3 — every byte
     * of a sqlite user's data lives in `dirs.root/luker-storage.sqlite`, and
     * the admin `/delete` handler's `purge=true` branch is the single,
     * explicit owner of removing the user dir (which sweeps the .sqlite file
     * with it). `deleteUser` runs unconditionally and must therefore preserve
     * the file when the admin chose `purge=false`.
     *
     * We DO still close + evict the cached `Database` handle here so a
     * subsequent `purge=true` `fs.rm(dirs.root)` doesn't race an open file
     * descriptor (Windows refuses to delete in-use files; *nix would leave a
     * dangling unlinked inode). Idempotent — missing handle is a no-op.
     * @param {string} handle
     */
    async deleteUser(handle) {
        this._assertOpen();
        this._invalidateHandleCaches(handle);
        const existing = this._dbs.get(handle);
        if (existing) {
            try { existing.close(); } catch { /* db may already be closed */ }
            this._dbs.delete(handle);
            this._txTail.delete(handle);
        }
    }

    /**
     * Deletes rows belonging to the selected engine categories for `handle`
     * inside a single serialized transaction without touching unselected
     * categories or creating a new SQLite file if none exists.
     * @param {string} handle
     * @param {Record<string, unknown>|null} [categories]
     */
    async clearUserCategories(handle, categories = null) {
        this._assertOpen();
        const cats = categories == null ? null : normalizeEngineCategories(categories);
        if (cats != null && !hasAnyEngineCategory(cats)) return;
        const prev = this._txTail.get(handle) || Promise.resolve();
        const run = prev.then(() => {
            this._assertOpen();
            if (!this._dbs.has(handle)) {
                const dbPath = path.join(this._directoriesByHandle(handle).root, 'luker-storage.sqlite');
                if (!fs.existsSync(dbPath)) {
                    return;
                }
            }
            const db = this._dbFor(handle);
            db.exec('BEGIN IMMEDIATE');
            try {
                for (const table of SQLITE_USER_TABLES) {
                    if (cats != null && !isTableSelected(table, cats)) continue;
                    const cond = table === 'named_docs' ? namedDocBucketCondition(cats) : null;
                    db.prepare(
                        cond
                            ? `DELETE FROM ${table} WHERE handle = ? AND ${cond}`
                            : `DELETE FROM ${table} WHERE handle = ?`,
                    ).run(handle);
                }
                db.exec('COMMIT');
                this._invalidateHandleCaches(handle);
            } catch (err) {
                if (db.inTransaction !== false) {
                    try {
                        db.exec('ROLLBACK');
                        this._invalidateHandleCaches(handle);
                    } catch (rollbackErr) {
                        this._evictWedgedDb(handle, db, 'after ROLLBACK failure');
                        throw new TransactionOutcomeUnknownError('ROLLBACK', err, rollbackErr);
                    }
                    if (db.inTransaction === true) {
                        this._evictWedgedDb(handle, db, 'still in transaction after ROLLBACK');
                    }
                }
                throw err;
            }
        });
        const tail = run.catch(() => {});
        this._txTail.set(handle, tail);
        tail.finally(() => {
            if (this._txTail.get(handle) === tail) {
                this._txTail.delete(handle);
            }
        });
        return run;
    }

    /**
     * sqlite returns a binary stream of the per-user .sqlite
     * file. Uses better-sqlite3's online backup API for crash-consistency
     * under concurrent writes (`db.backup(tmpPath)` is preferable to a raw
     * `fs.createReadStream` on the live file, which could capture a half-baked
     * page mid-write). The backup is written to `os.tmpdir()` first, then
     * streamed; the temp file is unlinked when the stream closes (success or
     * error).
     * @param {string} handle
     * @returns {Promise<import('node:stream').Readable>}
     */
    async dumpUser(handle, { categories = null } = {}) {
        this._assertOpen();
        const tmpPath = path.join(os.tmpdir(), `luker-dump-${randomBytes(8).toString('hex')}.sqlite`);
        const prev = this._txTail.get(handle) || Promise.resolve();
        const backupRun = prev.then(async () => {
            this._assertOpen();
            const db = this._dbFor(handle);
            await db.backup(tmpPath);
        });
        const tail = backupRun.catch(() => {});
        this._txTail.set(handle, tail);
        try {
            await backupRun;
        } finally {
            if (this._txTail.get(handle) === tail) {
                this._txTail.delete(handle);
            }
        }
        if (categories != null && !isFullEngineCategories(categories)) {
            const cats = normalizeEngineCategories(categories);
            let tmpDb;
            try {
                const Database = this._Database;
                tmpDb = new Database(tmpPath, { fileMustExist: true });
                tmpDb.pragma('foreign_keys = ON');
                tmpDb.transaction(() => {
                    for (const table of SQLITE_USER_TABLES) {
                        if (!isTableSelected(table, cats)) {
                            tmpDb.exec(`DELETE FROM ${table}`);
                            continue;
                        }
                        if (table === 'named_docs') {
                            if (!cats.globalStates) {
                                tmpDb.exec('DELETE FROM named_docs WHERE bucket = \'globalStates\'');
                            } else if (!cats.namedDocs) {
                                tmpDb.exec('DELETE FROM named_docs WHERE bucket <> \'globalStates\'');
                            }
                        }
                    }
                })();
                tmpDb.pragma('journal_mode = DELETE');
                tmpDb.exec('VACUUM');
            } catch (err) {
                try { tmpDb?.close(); } catch { /* best-effort */ }
                await Promise.all([
                    fsPromises.rm(tmpPath, { force: true }).catch(() => {}),
                    fsPromises.rm(`${tmpPath}-wal`, { force: true }).catch(() => {}),
                    fsPromises.rm(`${tmpPath}-shm`, { force: true }).catch(() => {}),
                ]);
                throw err;
            }
            tmpDb.close();
        }
        const stream = fs.createReadStream(tmpPath);
        const cleanup = () => {
            fsPromises.rm(tmpPath, { force: true }).catch(() => { /* best-effort */ });
            fsPromises.rm(`${tmpPath}-wal`, { force: true }).catch(() => { /* best-effort */ });
            fsPromises.rm(`${tmpPath}-shm`, { force: true }).catch(() => { /* best-effort */ });
        };
        stream.on('close', cleanup);
        stream.on('error', cleanup);
        return stream;
    }

    /**
     * sqlite restore writes the incoming bytes into
     * `dirs.root/luker-storage.sqlite`. Writes to a temp file first,
     * validates it with `assertValidSqliteFile`, moves its rows onto `handle`
     * with `rewriteSqliteHandle`, then `fs.rename`s it
     * atomically over the final path — a partial write, a crash mid-stream or
     * an invalid payload leaves the previous DB intact. The cached
     * `Database` handle is closed + evicted only after validation, right
     * before the rename (Windows refuses to replace open files; *nix would
     * leave readers on a dangling inode). The next `_dbFor(handle)` call
     * re-opens the new file and runs `initSchema` to bring any older dump
     * schema forward.
     * @param {string} handle
     * @param {import('node:stream').Readable} stream
     */
    async restoreUser(handle, stream, { categories = null, mode = 'overwrite' } = {}) {
        this._assertOpen();
        if (mode !== 'overwrite' && mode !== 'merge') {
            throw new Error(`Unsupported SQLite restore mode: "${mode}"`);
        }
        const fullOverwrite = mode === 'overwrite' && isFullEngineCategories(categories);
        const dirs = this._directoriesByHandle(handle);
        const finalPath = path.join(dirs.root, 'luker-storage.sqlite');
        // Rename must stay on the destination volume for atomic replacement.
        const tmpPath = path.join(dirs.root, `luker-restore-${randomBytes(8).toString('hex')}.sqlite`);
        // Serialize the restore synchronously on _txTail so in-flight transactions
        // finish before we touch the DB, and transactions queued after restoreUser()
        // cannot sneak in ahead of the swap and lose committed writes.
        const prev = this._txTail.get(handle) || Promise.resolve();
        const run = prev.then(async () => {
            this._assertOpen();
            try {
                // Ensure the parent dir exists — restore can run before any other
                // write has materialized the per-user directory.
                await fsPromises.mkdir(dirs.root, { recursive: true });
                await pipeline(stream, fs.createWriteStream(tmpPath, { flags: 'wx' }));
                await assertValidSqliteFile(tmpPath);
                rewriteSqliteHandle(tmpPath, handle);
                if (fullOverwrite) {
                    const existing = this._dbs.get(handle);
                    if (existing) {
                        try {
                            if (existing.open !== false) existing.close();
                        } catch (closeErr) {
                            throw new Error(
                                `Failed to close existing SQLite database for handle "${handle}" before restore: ${closeErr?.message || closeErr}`,
                                { cause: closeErr },
                            );
                        }
                        this._dbs.delete(handle);
                        this._invalidateHandleCaches(handle);
                    }
                    // Drop any leftover WAL/SHM sidecars from the replaced DB before
                    // swapping the main file so stale frames never replay onto the
                    // restored database.
                    await Promise.all([
                        fsPromises.rm(`${finalPath}-wal`, { force: true }),
                        fsPromises.rm(`${finalPath}-shm`, { force: true }),
                    ]);
                    await fsPromises.rename(tmpPath, finalPath);
                    this._invalidateHandleCaches(handle);
                    return;
                }

                this._applySelectiveSqliteRestore(handle, tmpPath, { categories, mode });
                await Promise.all([
                    fsPromises.rm(tmpPath, { force: true }),
                    fsPromises.rm(`${tmpPath}-wal`, { force: true }),
                    fsPromises.rm(`${tmpPath}-shm`, { force: true }),
                ]);
            } catch (err) {
                try {
                    await Promise.all([
                        fsPromises.rm(tmpPath, { force: true }),
                        fsPromises.rm(`${tmpPath}-wal`, { force: true }),
                        fsPromises.rm(`${tmpPath}-shm`, { force: true }),
                    ]);
                } catch (cleanupErr) {
                    console.error('Failed to remove temporary sqlite restore file:', tmpPath, cleanupErr);
                }
                throw err;
            }
        });
        const tail = run.catch(() => {});
        this._txTail.set(handle, tail);
        try {
            await run;
        } finally {
            if (this._txTail.get(handle) === tail) {
                this._txTail.delete(handle);
            }
        }
    }

    _applySelectiveSqliteRestore(handle, tmpPath, { categories = null, mode = 'overwrite' } = {}) {
        const cats = categories == null ? null : normalizeEngineCategories(categories);
        const liveDb = this._dbFor(handle);
        const Database = this._Database;
        const srcDb = new Database(tmpPath, { readonly: true, fileMustExist: true });
        try {
            liveDb.exec('BEGIN IMMEDIATE');
            try {
                if (mode === 'overwrite') {
                    // Child-before-parent order preserves foreign-key constraints.
                    for (const table of SQLITE_USER_TABLES) {
                        if (cats != null && !isTableSelected(table, cats)) continue;
                        const cond = table === 'named_docs' ? namedDocBucketCondition(cats) : null;
                        liveDb.prepare(
                            cond
                                ? `DELETE FROM ${table} WHERE handle = ? AND ${cond}`
                                : `DELETE FROM ${table} WHERE handle = ?`,
                        ).run(handle);
                    }
                }
                // Parent-before-child order satisfies child -> parent FKs on insert.
                const insertOrder = [...SQLITE_USER_TABLES].reverse();
                const clearMergedChatMessages = liveDb.prepare(
                    'DELETE FROM chat_messages WHERE handle = ? AND char_dir = ? AND name = ? AND is_group = ? AND group_id = ?',
                );
                const clearMergedSettingsEntries = liveDb.prepare(
                    'DELETE FROM settings_entries WHERE handle = ?',
                );
                const clearMergedWorldEntries = liveDb.prepare(
                    'DELETE FROM world_entries WHERE handle = ? AND world_name = ?',
                );
                for (const table of insertOrder) {
                    if (cats != null && !isTableSelected(table, cats)) continue;
                    // Exclude hidden/generated columns (such as chats.integrity).
                    const tableInfo = liveDb.pragma(`table_xinfo(${quoteSqliteIdent(table)})`);
                    const cols = tableInfo
                        .filter((c) => c.hidden === 0)
                        .map((c) => c.name);
                    const colsCsv = cols.map(quoteSqliteIdent).join(', ');
                    const placeholders = cols.map(() => '?').join(', ');
                    const cond = table === 'named_docs' ? namedDocBucketCondition(cats) : null;
                    const selectStmt = srcDb.prepare(
                        cond
                            ? `SELECT ${colsCsv} FROM ${table} WHERE handle = ? AND ${cond}`
                            : `SELECT ${colsCsv} FROM ${table} WHERE handle = ?`,
                    );
                    if (typeof selectStmt.safeIntegers === 'function') {
                        selectStmt.safeIntegers(true);
                    }
                    let writeSql;
                    if (mode === 'merge') {
                        // Use ON CONFLICT DO UPDATE instead of INSERT OR REPLACE so merging
                        // parent rows never deletes them and cascades into live chat_states.
                        const pkCols = tableInfo
                            .filter((c) => c.pk > 0)
                            .sort((a, b) => a.pk - b.pk)
                            .map((c) => c.name);
                        const pkSet = new Set(pkCols);
                        const updateAssignments = cols
                            .filter((col) => !pkSet.has(col))
                            .map((col) => (table === 'worlds' && col === 'revision'
                                ? `${quoteSqliteIdent(col)} = NULL`
                                : `${quoteSqliteIdent(col)} = excluded.${quoteSqliteIdent(col)}`));
                        const pkCsv = pkCols.map(quoteSqliteIdent).join(', ');
                        writeSql = `INSERT INTO ${table} (${colsCsv}) VALUES (${placeholders}) ON CONFLICT (${pkCsv}) DO UPDATE SET ${updateAssignments.join(', ')}`;
                    } else {
                        writeSql = `INSERT INTO ${table} (${colsCsv}) VALUES (${placeholders})`;
                    }
                    const writeStmt = liveDb.prepare(writeSql);
                    for (const row of selectStmt.iterate(handle)) {
                        if (mode === 'merge') {
                            // Clear stale normalized child rows belonging to an overwritten
                            // parent without cascading into unrelated sidecars (chat_states).
                            if (table === 'chats') {
                                clearMergedChatMessages.run(row.handle, row.char_dir, row.name, row.is_group, row.group_id);
                            } else if (table === 'settings') {
                                clearMergedSettingsEntries.run(row.handle);
                            } else if (table === 'worlds') {
                                clearMergedWorldEntries.run(row.handle, row.name);
                            }
                        }
                        writeStmt.run(...cols.map((col) => row[col]));
                    }
                }
                liveDb.exec('COMMIT');
                this._invalidateHandleCaches(handle);
            } catch (err) {
                if (liveDb.inTransaction !== false) {
                    try {
                        liveDb.exec('ROLLBACK');
                        this._invalidateHandleCaches(handle);
                    } catch (rollbackErr) {
                        if (this._dbs.get(handle) === liveDb) {
                            this._dbs.delete(handle);
                        }
                        this._invalidateHandleCaches(handle);
                        try {
                            if (liveDb.open !== false) liveDb.close();
                        } catch (closeErr) {
                            console.error(`Failed to close wedged SQLite database for handle "${handle}" after ROLLBACK failure:`, closeErr);
                        }
                        throw new TransactionOutcomeUnknownError('ROLLBACK', err, rollbackErr);
                    }
                    if (liveDb.inTransaction === true) {
                        if (this._dbs.get(handle) === liveDb) {
                            this._dbs.delete(handle);
                        }
                        this._invalidateHandleCaches(handle);
                        try {
                            if (liveDb.open !== false) liveDb.close();
                        } catch (closeErr) {
                            console.error(`Failed to close SQLite database still in transaction for handle "${handle}":`, closeErr);
                        }
                    }
                }
                throw err;
            }
        } finally {
            srcDb.close();
        }
    }

    /**
     * Computes UTF-8 byte lengths and counts across all 9 user-data tables
     * inside a deferred read transaction serialized on the handle tail.
     * Avoids materializing a new SQLite file for users with no DB yet.
     * @param {string} handle
     * @returns {Promise<import('./types.js').UserStorageUsage>}
     */
    async getUserStorageUsage(handle) {
        this._assertOpen();
        const prev = this._txTail.get(handle) || Promise.resolve();
        const run = prev.then(() => {
            this._assertOpen();
            if (!this._dbs.has(handle)) {
                const dbPath = path.join(this._directoriesByHandle(handle).root, 'luker-storage.sqlite');
                if (!fs.existsSync(dbPath)) {
                    return buildUserStorageUsage();
                }
            }
            const db = this._dbFor(handle);
            db.exec('BEGIN');
            try {
                const chatRows = db.prepare(
                    `SELECT char_dir, is_group, COUNT(*) AS chat_count,
                            COALESCE(SUM(octet_length(header_doc) + body_bytes), 0) AS doc_bytes,
                            MAX(updated_at) AS max_updated_at
                     FROM chats WHERE handle = ?
                     GROUP BY char_dir, is_group`,
                ).all(handle);
                const chatStateRows = db.prepare(
                    `SELECT char_dir, is_group,
                            COALESCE(SUM(octet_length(doc)), 0) AS state_bytes
                     FROM chat_states WHERE handle = ?
                     GROUP BY char_dir, is_group`,
                ).all(handle);
                const worldRow = db.prepare(
                    `SELECT COUNT(*) AS cnt,
                            COALESCE(SUM(octet_length(meta_doc)), 0)
                              + COALESCE((SELECT SUM(octet_length(doc)) FROM world_entries WHERE handle = ?), 0) AS doc_bytes,
                            MAX(updated_at) AS max_updated_at
                     FROM worlds WHERE handle = ?`,
                ).get(handle, handle);
                const presetRows = db.prepare(
                    `SELECT dir_key, COUNT(*) AS cnt,
                            COALESCE(SUM(octet_length(doc)), 0) AS doc_bytes,
                            MAX(updated_at) AS max_updated_at
                     FROM presets WHERE handle = ?
                     GROUP BY dir_key`,
                ).all(handle);
                const presetStateRows = db.prepare(
                    `SELECT dir_key,
                            COALESCE(SUM(octet_length(doc)), 0) AS state_bytes
                     FROM preset_states WHERE handle = ?
                     GROUP BY dir_key`,
                ).all(handle);
                const namedDocRows = db.prepare(
                    `SELECT bucket, COUNT(*) AS cnt,
                            COALESCE(SUM(octet_length(doc)), 0) AS doc_bytes,
                            MAX(updated_at) AS max_updated_at
                     FROM named_docs WHERE handle = ?
                     GROUP BY bucket`,
                ).all(handle);
                const groupRow = db.prepare(
                    `SELECT COUNT(*) AS cnt,
                            COALESCE(SUM(octet_length(doc)), 0) AS doc_bytes,
                            MAX(updated_at) AS max_updated_at
                     FROM groups_table WHERE handle = ?`,
                ).get(handle);
                const settingsRow = db.prepare(
                    `SELECT COALESCE((SELECT SUM(octet_length(doc)) FROM settings_entries WHERE handle = ?), 0) AS doc_bytes,
                            updated_at
                     FROM settings WHERE handle = ?`,
                ).get(handle, handle) ?? null;
                const statsRow = db.prepare(
                    'SELECT octet_length(doc) AS doc_bytes, updated_at FROM stats WHERE handle = ?',
                ).get(handle) ?? null;
                db.exec('COMMIT');
                return buildUserStorageUsage({
                    chatRows,
                    chatStateRows,
                    worldRow,
                    presetRows,
                    presetStateRows,
                    namedDocRows,
                    groupRow,
                    settingsRow,
                    statsRow,
                });
            } catch (err) {
                if (db.inTransaction !== false) {
                    try {
                        db.exec('ROLLBACK');
                    } catch (rollbackErr) {
                        this._evictWedgedDb(handle, db, 'after ROLLBACK failure');
                        throw new TransactionOutcomeUnknownError('ROLLBACK', err, rollbackErr);
                    }
                    if (db.inTransaction === true) {
                        this._evictWedgedDb(handle, db, 'still in transaction after ROLLBACK');
                        throw new TransactionOutcomeUnknownError(
                            'ROLLBACK',
                            err,
                            new Error(`SQLite database for handle "${handle}" remained in transaction after ROLLBACK`),
                        );
                    }
                }
                throw err;
            }
        });
        const tail = run.catch(() => {});
        this._txTail.set(handle, tail);
        tail.finally(() => {
            if (this._txTail.get(handle) === tail) {
                this._txTail.delete(handle);
            }
        });
        return run;
    }

    _evictWedgedDb(handle, db, reason) {
        if (this._dbs.get(handle) === db) {
            this._dbs.delete(handle);
        }
        this._invalidateHandleCaches(handle);
        try {
            if (db.open !== false) db.close();
        } catch (closeErr) {
            console.error(`Failed to close SQLite database for handle "${handle}" (${reason}):`, closeErr);
        }
    }

    async withTransaction(handle, fn) {
        this._assertOpen();
        // Serialize transactions per-handle: chain onto the previous tail
        // and replace it with our own. Open the DB handle INSIDE the chained
        // continuation so a transaction queued behind `restoreUser` or a
        // wedged-handle eviction acquires the freshly reopened database.
        const prev = this._txTail.get(handle) || Promise.resolve();
        const run = prev.then(async () => {
            const db = this._dbFor(handle);
            const tx = new SqliteTransaction({
                db,
                handle,
                directoriesByHandle: this._directoriesByHandle,
                settingsCache: this._settingsReadCache,
                getSettingsWriteEpoch: () => this._settingsWriteEpoch.get(handle) || 0,
                presetCache: this._presetReadCache,
                getPresetWriteEpoch: () => this._presetWriteEpoch.get(handle) || 0,
            });
            // better-sqlite3 `db.transaction()` only wraps sync functions; we need to
            // await an async closure, so drive BEGIN/COMMIT/ROLLBACK manually.
            db.exec('BEGIN IMMEDIATE');
            try {
                const result = await fn(tx);
                db.exec('COMMIT');
                if (tx._settingsMutated) {
                    this._invalidateSettingsCache(handle);
                }
                if (tx._mutatedPresetKeys.size > 0) {
                    this._invalidatePresetKeys(tx._mutatedPresetKeys);
                }
                return result;
            } catch (err) {
                if (db.inTransaction !== false) {
                    try {
                        db.exec('ROLLBACK');
                        this._invalidateHandleCaches(handle);
                    } catch (rollbackErr) {
                        // Connection may remain wedged in an open transaction; evict and
                        // close it so subsequent transactions open a fresh handle.
                        if (this._dbs.get(handle) === db) {
                            this._dbs.delete(handle);
                        }
                        this._invalidateHandleCaches(handle);
                        try {
                            if (db.open !== false) db.close();
                        } catch (closeErr) {
                            console.error(`Failed to close wedged SQLite database for handle "${handle}" after ROLLBACK failure:`, closeErr);
                        }
                        throw new TransactionOutcomeUnknownError('ROLLBACK', err, rollbackErr);
                    }
                    if (db.inTransaction === true) {
                        if (this._dbs.get(handle) === db) {
                            this._dbs.delete(handle);
                        }
                        this._invalidateHandleCaches(handle);
                        try {
                            if (db.open !== false) db.close();
                        } catch (closeErr) {
                            console.error(`Failed to close SQLite database still in transaction for handle "${handle}":`, closeErr);
                        }
                    }
                } else {
                    if (tx._settingsMutated) {
                        this._invalidateSettingsCache(handle);
                    }
                    if (tx._mutatedPresetKeys.size > 0) {
                        this._invalidatePresetKeys(tx._mutatedPresetKeys);
                    }
                }
                throw err;
            }
        });
        // Swallow rejection on the tail so a failed tx doesn't poison the
        // next caller's promise chain, and prune idle tails once settled.
        const tail = run.catch(() => {});
        this._txTail.set(handle, tail);
        tail.finally(() => {
            if (this._txTail.get(handle) === tail) {
                this._txTail.delete(handle);
            }
        });
        return run;
    }

    close() {
        this._closed = true;
        for (const db of this._dbs.values()) {
            db.close();
        }
        this._dbs.clear();
        this._txTail.clear();
        this._settingsReadCache.clear();
        this._settingsWriteEpoch.clear();
        this._presetReadCache.clear();
        this._presetWriteEpoch.clear();
    }

    /**
     * Drop the cached connection for a single handle. Subsequent storage
     * calls for that handle go through `_dbFor`, which lazily reopens
     * against whatever DB file is on disk at that time.
     *
     * After a caller swaps in a fresh `luker-storage.sqlite` by rename,
     * better-sqlite3's cached handle pins the OLD (now unlinked)
     * inode and silently returns stale data, so the caller MUST drop it before
     * the next read or write. Per-handle (rather than `close()`)
     * preserves any other user's connection in the same process.
     *
     * Concurrency: a caller that swaps the DB file must hold
     * the sync write gate's writer side across the swap and this call.
     * Every endpoint that writes synced data waits for a reader slot while
     * the writer is held, so no app write reaches the cached connection
     * between the swap and `closeHandle` and lands on the old inode.
     *
     * Idempotent: a handle with no cached connection is a no-op. Safe to
     * call multiple times in sequence.
     *
     * @param {string} handle
     */
    closeHandle(handle) {
        const db = this._dbs.get(handle);
        if (db) {
            db.close();
            this._dbs.delete(handle);
        }
        this._invalidateHandleCaches(handle);
        // Drop the per-handle tx tail too; any in-flight transaction
        // should already be drained by the caller's serialization, and a
        // dangling tail would keep the chained promise pinned in memory.
        this._txTail.delete(handle);
    }
}
