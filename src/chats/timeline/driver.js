import fs from 'node:fs';
import path from 'node:path';

export const TIMELINE_SCHEMA_VERSION = 1;

/** @type {{ kind: 'node:sqlite' | 'better-sqlite3', ctor: any } | null} */
let cachedDriver = null;
/** @type {Promise<{ kind: 'node:sqlite' | 'better-sqlite3', ctor: any }> | null} */
let driverLoadPromise = null;

/** 已打开的数据库连接池：resolvedDbPath -> { db, driverKind, dbPath, lastUsedAt } */
const openDbPool = new Map();
/** 正在并发冷打开同一库路径的 in-flight Promise 去重表，避免重复打开泄露 FD */
const openDbInflight = new Map();
const MAX_OPEN_DBS = 48;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS blobs (
    hash TEXT PRIMARY KEY,
    kind INTEGER NOT NULL,
    raw_size INTEGER NOT NULL,
    comp_size INTEGER NOT NULL,
    codec INTEGER NOT NULL,
    base_hash TEXT,
    delta_depth INTEGER NOT NULL DEFAULT 0,
    data BLOB NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_blobs_base_hash
    ON blobs(base_hash)
    WHERE base_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS commits (
    id TEXT PRIMARY KEY,
    chat_name TEXT NOT NULL,
    branch_id TEXT,
    parent_id TEXT,
    fork_floor INTEGER,
    op_kind TEXT NOT NULL,
    op_reason TEXT,
    op_turn_id TEXT,
    integrity TEXT,
    meta_manifest_hash TEXT NOT NULL,
    floor_list_hash TEXT NOT NULL,
    sidecar_manifest_hash TEXT NOT NULL,
    floor_count INTEGER NOT NULL DEFAULT 0,
    preview_text TEXT,
    is_state_only INTEGER NOT NULL DEFAULT 0,
    is_autosave INTEGER NOT NULL DEFAULT 0,
    is_auto_swipe INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    label TEXT,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_commits_chat_created
    ON commits(chat_name, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_commits_branch_created
    ON commits(branch_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_commits_parent
    ON commits(parent_id);

CREATE INDEX IF NOT EXISTS idx_commits_created
    ON commits(created_at DESC);

CREATE TABLE IF NOT EXISTS branches (
    id TEXT PRIMARY KEY,
    chat_family TEXT NOT NULL,
    chat_name TEXT NOT NULL,
    name TEXT NOT NULL,
    head_commit_id TEXT NOT NULL,
    root_commit_id TEXT NOT NULL,
    fork_from_branch_id TEXT,
    fork_from_commit_id TEXT,
    fork_floor INTEGER,
    branch_kind TEXT NOT NULL DEFAULT 'main',
    is_auto INTEGER NOT NULL DEFAULT 0,
    is_archived INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_branches_chat_updated
    ON branches(chat_name, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_branches_family_updated
    ON branches(chat_family, updated_at DESC);

CREATE TABLE IF NOT EXISTS checkpoints (
    id TEXT PRIMARY KEY,
    commit_id TEXT NOT NULL,
    floor_index INTEGER,
    name TEXT NOT NULL,
    note TEXT,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (commit_id) REFERENCES commits(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_checkpoints_commit
    ON checkpoints(commit_id);
`;

/**
 * 动态探测并加载 SQLite 驱动：优先使用 Node 原生 `node:sqlite`，不可用时回退 `better-sqlite3`。
 * @returns {Promise<{ kind: 'node:sqlite' | 'better-sqlite3', ctor: any }>}
 */
export async function loadSqliteDriver() {
    if (cachedDriver) {
        return cachedDriver;
    }
    if (!driverLoadPromise) {
        driverLoadPromise = (async () => {
            try {
                const mod = await import('node:sqlite');
                if (mod && typeof mod.DatabaseSync === 'function') {
                    cachedDriver = { kind: 'node:sqlite', ctor: mod.DatabaseSync };
                    return cachedDriver;
                }
            } catch {
                // 忽略，回退到 better-sqlite3
            }

            try {
                const mod = await import('better-sqlite3');
                const Database = mod?.default || mod;
                if (typeof Database === 'function') {
                    cachedDriver = { kind: 'better-sqlite3', ctor: Database };
                    return cachedDriver;
                }
            } catch (err) {
                throw new Error(`timeline: 无法加载 node:sqlite 或 better-sqlite3 (${err?.message || err})`);
            }

            throw new Error('timeline: 未找到可用的 SQLite 驱动');
        })();
    }
    try {
        return await driverLoadPromise;
    } catch (err) {
        driverLoadPromise = null;
        throw err;
    }
}

/**
 * 统一封装的轻量数据库包装器，屏蔽 `node:sqlite` 与 `better-sqlite3` 的细微差异。
 */
export class TimelineDbHandle {
    /**
     * @param {any} rawDb
     * @param {'node:sqlite' | 'better-sqlite3'} driverKind
     * @param {string} dbPath
     */
    constructor(rawDb, driverKind, dbPath) {
        this.raw = rawDb;
        this.driverKind = driverKind;
        this.dbPath = dbPath;
        this.closed = false;
        this.inTransaction = false;
        this.lastUsedAt = Date.now();
        /** @type {Map<string, any>} */
        this._stmtCache = new Map();
    }

    /**
     * 执行无返回值的 SQL 语句（支持多句 DDL/PRAGMA）。
     * @param {string} sql
     */
    exec(sql) {
        this.lastUsedAt = Date.now();
        this.raw.exec(sql);
    }

    /**
     * 获取或缓存预编译语句。
     * @param {string} sql
     * @returns {any}
     */
    prepare(sql) {
        this.lastUsedAt = Date.now();
        let stmt = this._stmtCache.get(sql);
        if (!stmt) {
            stmt = this.raw.prepare(sql);
            if (this._stmtCache.size >= 128) {
                const firstKey = this._stmtCache.keys().next().value;
                if (firstKey !== undefined) {
                    this._stmtCache.delete(firstKey);
                }
            }
            this._stmtCache.set(sql, stmt);
        }
        return stmt;
    }

    /**
     * 执行单条写语句。
     * @param {string} sql
     * @param {...any} params
     * @returns {any}
     */
    run(sql, ...params) {
        return this.prepare(sql).run(...params);
    }

    /**
     * 查询单行记录（无结果返回 undefined）。
     * @param {string} sql
     * @param {...any} params
     * @returns {any}
     */
    get(sql, ...params) {
        return this.prepare(sql).get(...params);
    }

    /**
     * 查询多行记录。
     * @param {string} sql
     * @param {...any} params
     * @returns {any[]}
     */
    all(sql, ...params) {
        return this.prepare(sql).all(...params);
    }

    /**
     * 在 `BEGIN IMMEDIATE` 事务内执行同步回调，支持嵌套重入（外层控制提交/回滚）。
     * @template T
     * @param {() => T} fn
     * @returns {T}
     */
    transaction(fn) {
        if (this.inTransaction) {
            return fn();
        }
        this.inTransaction = true;
        this.raw.exec('BEGIN IMMEDIATE;');
        try {
            const result = fn();
            this.raw.exec('COMMIT;');
            return result;
        } catch (err) {
            try {
                this.raw.exec('ROLLBACK;');
            } catch {
                // 回滚失败时保留原始异常
            }
            throw err;
        } finally {
            this.inTransaction = false;
        }
    }

    /**
     * 关闭底层连接并清理语句缓存。
     */
    close() {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this._stmtCache.clear();
        try {
            this.raw.close();
        } catch {
            // 忽略重复关闭异常
        }
    }
}

/**
 * 驱逐最久未使用的非事务连接，防止多卡场景句柄过多。
 */
function evictOldestIfNeeded() {
    if (openDbPool.size < MAX_OPEN_DBS) {
        return;
    }
    let oldestKey = null;
    let oldestTs = Infinity;
    for (const [key, handle] of openDbPool.entries()) {
        if (handle.inTransaction) continue;
        if (handle.lastUsedAt < oldestTs) {
            oldestTs = handle.lastUsedAt;
            oldestKey = key;
        }
    }
    if (oldestKey) {
        const evicted = openDbPool.get(oldestKey);
        openDbPool.delete(oldestKey);
        evicted?.close();
    }
}

/**
 * 打开（或按需创建）指定路径的时间线 SQLite 数据库，完成 PRAGMA 与 Schema 初始化。
 * @param {string} dbPath
 * @param {{ createIfMissing?: boolean, familyMeta?: { familyId: string, isGroup: boolean, familyKey: string } }} [options]
 * @returns {Promise<TimelineDbHandle | null>}
 */
export async function openTimelineDb(dbPath, options = {}) {
    const resolved = path.resolve(dbPath);
    const createIfMissing = options.createIfMissing !== false;

    const existing = openDbPool.get(resolved);
    if (existing && !existing.closed) {
        if (!createIfMissing && !fs.existsSync(resolved)) {
            openDbPool.delete(resolved);
            existing.close();
            return null;
        }
        existing.lastUsedAt = Date.now();
        return existing;
    }

    const fileExists = fs.existsSync(resolved);
    if (!createIfMissing && !fileExists) {
        return null;
    }

    const inflight = openDbInflight.get(resolved);
    if (inflight) {
        return inflight;
    }

    const openPromise = (async () => {
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        evictOldestIfNeeded();

        const driver = await loadSqliteDriver();
        const racedExisting = openDbPool.get(resolved);
        if (racedExisting && !racedExisting.closed) {
            racedExisting.lastUsedAt = Date.now();
            return racedExisting;
        }

        const rawDb = new driver.ctor(resolved);
        const handle = new TimelineDbHandle(rawDb, driver.kind, resolved);

        try {
            // 关键：auto_vacuum = INCREMENTAL 必须在首次建表前设置才能对新库生效
            handle.exec('PRAGMA auto_vacuum = INCREMENTAL;');
            handle.exec('PRAGMA journal_mode = WAL;');
            handle.exec('PRAGMA synchronous = NORMAL;');
            handle.exec('PRAGMA busy_timeout = 5000;');
            handle.exec('PRAGMA foreign_keys = ON;');
            handle.exec(SCHEMA_SQL);

            const now = String(Date.now());
            handle.run('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)', 'schema_version', String(TIMELINE_SCHEMA_VERSION));
            handle.run('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)', 'created_at', now);
            if (options.familyMeta) {
                handle.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', 'family_id', String(options.familyMeta.familyId));
                handle.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', 'is_group', options.familyMeta.isGroup ? '1' : '0');
                handle.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', 'family_key', String(options.familyMeta.familyKey));
            }
        } catch (err) {
            handle.close();
            throw err;
        }

        const poolHit = openDbPool.get(resolved);
        if (poolHit && !poolHit.closed) {
            handle.close();
            poolHit.lastUsedAt = Date.now();
            return poolHit;
        }

        openDbPool.set(resolved, handle);
        return handle;
    })().finally(() => {
        if (openDbInflight.get(resolved) === openPromise) {
            openDbInflight.delete(resolved);
        }
    });

    openDbInflight.set(resolved, openPromise);
    return openPromise;
}

/**
 * 关闭并移出指定路径的数据库连接，可选先执行 WAL checkpoint 便于文件移动或删除。
 * @param {string} dbPath
 * @param {{ checkpoint?: boolean }} [options]
 */
export function closeTimelineDb(dbPath, options = {}) {
    const resolved = path.resolve(dbPath);
    const handle = openDbPool.get(resolved);
    if (!handle) {
        return;
    }
    openDbPool.delete(resolved);
    if (options.checkpoint && !handle.closed) {
        try {
            handle.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {
            // 忽略 checkpoint 异常，仍正常关闭句柄
        }
    }
    handle.close();
}

/**
 * 关闭当前进程内打开的全部时间线 SQLite 句柄（供优雅退出与单测清理调用）。
 */
export function closeAllTimelineDbs() {
    for (const handle of openDbPool.values()) {
        try {
            if (!handle.closed) {
                handle.exec('PRAGMA wal_checkpoint(PASSIVE);');
            }
        } catch {
            // 忽略退出阶段 checkpoint 异常
        }
        handle.close();
    }
    openDbPool.clear();
}

/**
 * 执行增量空页回收，不阻塞长时锁表。
 * @param {TimelineDbHandle} db
 * @param {number} [pages]
 */
export function runIncrementalVacuum(db, pages = 256) {
    const safePages = Math.max(1, Math.min(10000, Math.floor(Number(pages) || 256)));
    db.exec(`PRAGMA incremental_vacuum(${safePages});`);
}

/**
 * 使用 `VACUUM INTO` 导出一份独立一致性的单文件快照，适合 NAS/WebDAV/S3 外部同步。
 * @param {TimelineDbHandle} db
 * @param {string} destPath
 */
export function vacuumIntoFile(db, destPath) {
    const resolvedDest = path.resolve(destPath);
    fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
    if (fs.existsSync(resolvedDest)) {
        fs.unlinkSync(resolvedDest);
    }
    const escaped = resolvedDest.replace(/'/g, '\'\'');
    db.exec(`VACUUM INTO '${escaped}';`);
}

/**
 * 计算某个时间线 SQLite 数据库文件（含 -wal 与 -shm）的实际磁盘占用字节数。
 * @param {string} dbPath
 * @returns {number}
 */
export function getDbDiskBytes(dbPath) {
    let total = 0;
    for (const suffix of ['', '-wal', '-shm']) {
        try {
            const st = fs.statSync(`${dbPath}${suffix}`);
            if (st.isFile()) {
                total += st.size;
            }
        } catch {
            // 文件不存在时忽略
        }
    }
    return total;
}

/**
 * 获取当前已加载的驱动名称（诊断/测试用）。
 * @returns {'node:sqlite' | 'better-sqlite3' | null}
 */
export function getLoadedDriverKind() {
    return cachedDriver?.kind || null;
}
