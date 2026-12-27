import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMigrationsSync } from './schema-runner.js';
import { parseChatDocument } from './chat-record.js';
import {
    splitChatDocument,
    splitSettingsDocument,
    splitWorldDocument,
} from './doc-partition.js';

export const CURRENT_SCHEMA_VERSION = 3;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

/**
 * Migrates a v2 SQLite database in-place to v3 using standard 12-step table
 * rebuilds so `chats.integrity` remains a `STORED GENERATED` column on
 * `header_doc` (SQLite refuses `ALTER TABLE ADD COLUMN ... STORED` on
 * non-empty tables) and all child tables keep `ON DELETE CASCADE` FKs.
 *
 * Caller MUST set `PRAGMA foreign_keys = OFF` before opening the outer
 * transaction, and restore it after `COMMIT`.
 */
function migrateSqliteToV3(db) {
    // 1. Rebuild `chats` and create `chat_messages`.
    db.exec(`
        CREATE TABLE chats_v3 (
            handle TEXT NOT NULL,
            char_dir TEXT NOT NULL,
            name TEXT NOT NULL,
            is_group INTEGER NOT NULL DEFAULT 0,
            group_id TEXT NOT NULL DEFAULT '',
            header_doc TEXT NOT NULL,
            integrity TEXT GENERATED ALWAYS AS (json_extract(header_doc, '$.chat_metadata.integrity')) STORED,
            message_count INTEGER NOT NULL DEFAULT 0,
            body_bytes INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (handle, char_dir, name, is_group, group_id)
        );
    `);

    const legacyChats = db.prepare(
        'SELECT handle, char_dir, name, is_group, group_id, doc, integrity, updated_at, created_at FROM chats',
    ).all();

    const insertChatV3 = db.prepare(`
        INSERT INTO chats_v3 (handle, char_dir, name, is_group, group_id, header_doc, message_count, body_bytes, updated_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const stagedMessages = [];
    for (const row of legacyChats) {
        const key = {
            handle: row.handle,
            charDir: row.char_dir,
            name: row.name,
            isGroup: Boolean(row.is_group),
            groupId: row.group_id,
        };
        const parsed = parseChatDocument(row.doc, key);
        const split = splitChatDocument({
            header: parsed.header,
            body: parsed.body,
            integrity: row.integrity ?? parsed.header?.chat_metadata?.integrity ?? '',
        });
        insertChatV3.run(
            row.handle,
            row.char_dir,
            row.name,
            row.is_group,
            row.group_id,
            split.headerJson,
            split.messageCount,
            split.bodyBytes,
            row.updated_at,
            row.created_at,
        );
        for (const msg of split.messages) {
            stagedMessages.push([
                row.handle,
                row.char_dir,
                row.name,
                row.is_group,
                row.group_id,
                msg.seq,
                msg.docJson,
                msg.genId,
                msg.lukerGenId,
                msg.byteLen,
            ]);
        }
    }

    db.exec(`
        DROP TABLE chats;
        ALTER TABLE chats_v3 RENAME TO chats;
        CREATE INDEX IF NOT EXISTS chats_updated ON chats(handle, updated_at DESC);

        CREATE TABLE chat_messages (
            handle TEXT NOT NULL,
            char_dir TEXT NOT NULL,
            name TEXT NOT NULL,
            is_group INTEGER NOT NULL DEFAULT 0,
            group_id TEXT NOT NULL DEFAULT '',
            seq INTEGER NOT NULL,
            doc TEXT NOT NULL,
            gen_id TEXT NOT NULL DEFAULT '',
            luker_gen_id TEXT NOT NULL DEFAULT '',
            byte_len INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (handle, char_dir, name, is_group, group_id, seq),
            FOREIGN KEY (handle, char_dir, name, is_group, group_id)
                REFERENCES chats(handle, char_dir, name, is_group, group_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS chat_messages_gen_id
            ON chat_messages(handle, char_dir, name, is_group, group_id, gen_id);
        CREATE INDEX IF NOT EXISTS chat_messages_luker_gen_id
            ON chat_messages(handle, char_dir, name, is_group, group_id, luker_gen_id);
    `);

    const insertMsg = db.prepare(`
        INSERT INTO chat_messages (handle, char_dir, name, is_group, group_id, seq, doc, gen_id, luker_gen_id, byte_len)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const params of stagedMessages) {
        insertMsg.run(...params);
    }

    // 2. Rebuild `settings` and create `settings_entries`.
    const legacySettings = db.prepare('SELECT handle, doc, updated_at FROM settings').all();
    db.exec(`
        CREATE TABLE settings_v3 (
            handle TEXT PRIMARY KEY,
            updated_at INTEGER NOT NULL
        );
    `);
    const insertSettingsV3 = db.prepare('INSERT INTO settings_v3 (handle, updated_at) VALUES (?, ?)');
    const stagedSettingsEntries = [];
    for (const row of legacySettings) {
        let parsed;
        try {
            parsed = JSON.parse(row.doc);
        } catch (err) {
            throw new SyntaxError(`Corrupt settings JSON during v3 migration for handle "${row.handle}": ${err.message}`, { cause: err });
        }
        insertSettingsV3.run(row.handle, row.updated_at);
        for (const entry of splitSettingsDocument(parsed)) {
            stagedSettingsEntries.push([row.handle, entry.section, entry.entryKey, entry.docJson]);
        }
    }
    db.exec(`
        DROP TABLE settings;
        ALTER TABLE settings_v3 RENAME TO settings;

        CREATE TABLE settings_entries (
            handle TEXT NOT NULL,
            section TEXT NOT NULL DEFAULT '',
            entry_key TEXT NOT NULL,
            doc TEXT NOT NULL,
            PRIMARY KEY (handle, section, entry_key),
            FOREIGN KEY (handle) REFERENCES settings(handle) ON DELETE CASCADE
        );
    `);
    const insertSettingsEntry = db.prepare(
        'INSERT INTO settings_entries (handle, section, entry_key, doc) VALUES (?, ?, ?, ?)',
    );
    for (const params of stagedSettingsEntries) {
        insertSettingsEntry.run(...params);
    }

    // 3. Rebuild `worlds` and create `world_entries`.
    const legacyWorlds = db.prepare('SELECT handle, name, doc, updated_at, revision FROM worlds').all();
    db.exec(`
        CREATE TABLE worlds_v3 (
            handle TEXT NOT NULL,
            name TEXT NOT NULL,
            meta_doc TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            revision TEXT,
            PRIMARY KEY (handle, name)
        );
    `);
    const insertWorldV3 = db.prepare(
        'INSERT INTO worlds_v3 (handle, name, meta_doc, updated_at, revision) VALUES (?, ?, ?, ?, ?)',
    );
    const stagedWorldEntries = [];
    for (const row of legacyWorlds) {
        let parsed;
        try {
            parsed = JSON.parse(row.doc);
        } catch (err) {
            throw new SyntaxError(`Corrupt world JSON during v3 migration for "${row.handle}/${row.name}": ${err.message}`, { cause: err });
        }
        const split = splitWorldDocument(parsed);
        insertWorldV3.run(row.handle, row.name, split.metaJson, row.updated_at, row.revision);
        for (const entry of split.entries) {
            stagedWorldEntries.push([row.handle, row.name, entry.entryKey, entry.docJson]);
        }
    }
    db.exec(`
        DROP TABLE worlds;
        ALTER TABLE worlds_v3 RENAME TO worlds;

        CREATE TABLE world_entries (
            handle TEXT NOT NULL,
            world_name TEXT NOT NULL,
            entry_key TEXT NOT NULL,
            doc TEXT NOT NULL,
            PRIMARY KEY (handle, world_name, entry_key),
            FOREIGN KEY (handle, world_name)
                REFERENCES worlds(handle, name) ON DELETE CASCADE
        );
    `);
    const insertWorldEntry = db.prepare(
        'INSERT INTO world_entries (handle, world_name, entry_key, doc) VALUES (?, ?, ?, ?)',
    );
    for (const params of stagedWorldEntries) {
        insertWorldEntry.run(...params);
    }

    const fkViolations = db.pragma('foreign_key_check');
    if (fkViolations.length > 0) {
        throw new Error(`SQLite v3 migration failed foreign_key_check (${fkViolations.length} violation(s))`);
    }
}

export function initSchema(db, { targetVersion = CURRENT_SCHEMA_VERSION } = {}) {
    const currentVersion = db.pragma('user_version', { simple: true });
    const needsTableRebuild = currentVersion < 3 && targetVersion >= 3;
    const prevForeignKeys = db.pragma('foreign_keys', { simple: true });

    // SQLite ignores PRAGMA foreign_keys changes inside an active transaction,
    // so toggle OFF before BEGIN when running the v3 12-step table rebuild.
    if (needsTableRebuild && prevForeignKeys) {
        db.pragma('foreign_keys = OFF');
    }

    db.exec('BEGIN');
    try {
        runMigrationsSync({
            kind: 'sqlite',
            executor: (sql) => db.exec(sql),
            migrationsDir: MIGRATIONS_DIR,
            targetVersion,
            readVersion: () => db.pragma('user_version', { simple: true }),
            writeVersion: (n) => db.pragma(`user_version = ${n}`),
            jsMigrations: {
                3: () => migrateSqliteToV3(db),
            },
        });
        db.exec('COMMIT');
    } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* engine may already have rolled back */ }
        throw err;
    } finally {
        if (needsTableRebuild && prevForeignKeys) {
            db.pragma('foreign_keys = ON');
        }
    }
}
