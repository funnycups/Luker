import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMigrations } from './schema-runner.js';
import { parseChatDocument } from './chat-record.js';
import {
    splitChatDocument,
    splitSettingsDocument,
    splitWorldDocument,
} from './doc-partition.js';

export const CURRENT_SCHEMA_VERSION = 3;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

const META_TABLE = `CREATE TABLE IF NOT EXISTS _storage_meta (
    \`key\` VARCHAR(128) NOT NULL,
    value VARCHAR(128) NOT NULL,
    PRIMARY KEY (\`key\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`;

async function mysqlHasColumn(pool, tableName, columnName) {
    const [cols] = await pool.query(
        'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        [tableName, columnName],
    );
    return cols.length > 0;
}

async function mysqlAddColumnIfAbsent(pool, tableName, columnName, definitionSql) {
    if (await mysqlHasColumn(pool, tableName, columnName)) return;
    try {
        await pool.query(`ALTER TABLE \`${tableName}\` ADD COLUMN ${definitionSql}`);
    } catch (err) {
        if (err && err.code === 'ER_DUP_FIELDNAME') return;
        throw err;
    }
}

async function mysqlDropColumnIfPresent(pool, tableName, columnName) {
    if (!(await mysqlHasColumn(pool, tableName, columnName))) return;
    try {
        await pool.query(`ALTER TABLE \`${tableName}\` DROP COLUMN \`${columnName}\``);
    } catch (err) {
        if (err && err.code === 'ER_CANT_DROP_FIELD_OR_KEY') return;
        throw err;
    }
}

async function mysqlCreateIndexIfAbsent(pool, ddl) {
    try {
        await pool.query(ddl);
    } catch (err) {
        if (err && err.code === 'ER_DUP_KEYNAME') return;
        throw err;
    }
}

function parseRawJsonCell(raw, label) {
    if (raw != null && typeof raw === 'object') return raw;
    try {
        return JSON.parse(String(raw));
    } catch (err) {
        throw new SyntaxError(`Corrupt JSON during MySQL v3 migration (${label}): ${err.message}`, { cause: err });
    }
}

/**
 * Crash-idempotent MySQL 8 migration from v2 to v3.
 *
 * Every DDL step checks `information_schema` and every data backfill uses
 * `ON DUPLICATE KEY UPDATE`, so an interrupted run before `_storage_meta`
 * advances to `3` can be re-entered cleanly on restart.
 */
async function migrateMysqlToV3(pool) {
    // 1. Chats -> chats(header_doc, message_count, body_bytes, integrity) + chat_messages
    await mysqlAddColumnIfAbsent(pool, 'chats', 'header_doc', 'header_doc JSON NULL');
    await mysqlAddColumnIfAbsent(pool, 'chats', 'message_count', 'message_count INT NOT NULL DEFAULT 0');
    await mysqlAddColumnIfAbsent(pool, 'chats', 'body_bytes', 'body_bytes BIGINT NOT NULL DEFAULT 0');

    await pool.query(`
        CREATE TABLE IF NOT EXISTS chat_messages (
            handle VARCHAR(128) NOT NULL,
            char_dir VARCHAR(128) NOT NULL,
            name VARCHAR(128) NOT NULL,
            is_group TINYINT NOT NULL DEFAULT 0,
            group_id VARCHAR(128) NOT NULL DEFAULT '',
            seq INT NOT NULL,
            doc JSON NOT NULL,
            gen_id VARCHAR(128) NOT NULL DEFAULT '',
            luker_gen_id VARCHAR(128) NOT NULL DEFAULT '',
            byte_len INT NOT NULL DEFAULT 0,
            PRIMARY KEY (handle, char_dir, name, is_group, group_id, seq),
            CONSTRAINT chat_messages_fk_chats
                FOREIGN KEY (handle, char_dir, name, is_group, group_id)
                REFERENCES chats(handle, char_dir, name, is_group, group_id)
                ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin
    `);
    await mysqlCreateIndexIfAbsent(
        pool,
        'CREATE INDEX chat_messages_gen_id ON chat_messages(handle, char_dir, name, is_group, group_id, gen_id)',
    );
    await mysqlCreateIndexIfAbsent(
        pool,
        'CREATE INDEX chat_messages_luker_gen_id ON chat_messages(handle, char_dir, name, is_group, group_id, luker_gen_id)',
    );

    if (await mysqlHasColumn(pool, 'chats', 'doc')) {
        const [rows] = await pool.query(
            'SELECT handle, char_dir, name, is_group, group_id, CAST(doc AS CHAR) AS doc, integrity FROM chats',
        );
        for (const row of rows) {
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
            await pool.query(
                `UPDATE chats SET header_doc = ?, message_count = ?, body_bytes = ?
                 WHERE handle = ? AND char_dir = ? AND name = ? AND is_group = ? AND group_id = ?`,
                [split.headerJson, split.messageCount, split.bodyBytes, row.handle, row.char_dir, row.name, row.is_group, row.group_id],
            );
            for (const msg of split.messages) {
                await pool.query(
                    `INSERT INTO chat_messages (handle, char_dir, name, is_group, group_id, seq, doc, gen_id, luker_gen_id, byte_len)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS new
                     ON DUPLICATE KEY UPDATE doc = new.doc, gen_id = new.gen_id, luker_gen_id = new.luker_gen_id, byte_len = new.byte_len`,
                    [row.handle, row.char_dir, row.name, row.is_group, row.group_id, msg.seq, msg.docJson, msg.genId, msg.lukerGenId, msg.byteLen],
                );
            }
        }
        await mysqlDropColumnIfPresent(pool, 'chats', 'integrity');
        await mysqlDropColumnIfPresent(pool, 'chats', 'doc');
    }

    await pool.query('ALTER TABLE chats MODIFY COLUMN header_doc JSON NOT NULL');
    await mysqlAddColumnIfAbsent(
        pool,
        'chats',
        'integrity',
        'integrity VARCHAR(64) GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(header_doc, \'$.chat_metadata.integrity\'))) STORED',
    );

    // 2. Settings -> settings(handle, updated_at) + settings_entries
    await pool.query(`
        CREATE TABLE IF NOT EXISTS settings_entries (
            handle VARCHAR(128) NOT NULL,
            section VARCHAR(64) NOT NULL DEFAULT '',
            entry_key VARCHAR(255) NOT NULL,
            doc JSON NOT NULL,
            PRIMARY KEY (handle, section, entry_key),
            CONSTRAINT settings_entries_fk_settings
                FOREIGN KEY (handle)
                REFERENCES settings(handle)
                ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin
    `);

    if (await mysqlHasColumn(pool, 'settings', 'doc')) {
        const [rows] = await pool.query('SELECT handle, CAST(doc AS CHAR) AS doc FROM settings');
        for (const row of rows) {
            const parsed = parseRawJsonCell(row.doc, `settings:${row.handle}`);
            for (const entry of splitSettingsDocument(parsed)) {
                await pool.query(
                    `INSERT INTO settings_entries (handle, section, entry_key, doc)
                     VALUES (?, ?, ?, ?) AS new
                     ON DUPLICATE KEY UPDATE doc = new.doc`,
                    [row.handle, entry.section, entry.entryKey, entry.docJson],
                );
            }
        }
        await mysqlDropColumnIfPresent(pool, 'settings', 'doc');
    }

    // 3. Worlds -> worlds(handle, name, meta_doc, updated_at, revision) + world_entries
    await mysqlAddColumnIfAbsent(pool, 'worlds', 'meta_doc', 'meta_doc JSON NULL');
    await pool.query(`
        CREATE TABLE IF NOT EXISTS world_entries (
            handle VARCHAR(128) NOT NULL,
            world_name VARCHAR(128) NOT NULL,
            entry_key VARCHAR(128) NOT NULL,
            doc JSON NOT NULL,
            PRIMARY KEY (handle, world_name, entry_key),
            CONSTRAINT world_entries_fk_worlds
                FOREIGN KEY (handle, world_name)
                REFERENCES worlds(handle, name)
                ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin
    `);

    if (await mysqlHasColumn(pool, 'worlds', 'doc')) {
        const [rows] = await pool.query('SELECT handle, name, CAST(doc AS CHAR) AS doc FROM worlds');
        for (const row of rows) {
            const parsed = parseRawJsonCell(row.doc, `worlds:${row.handle}/${row.name}`);
            const split = splitWorldDocument(parsed);
            await pool.query(
                'UPDATE worlds SET meta_doc = ? WHERE handle = ? AND name = ?',
                [split.metaJson, row.handle, row.name],
            );
            for (const entry of split.entries) {
                await pool.query(
                    `INSERT INTO world_entries (handle, world_name, entry_key, doc)
                     VALUES (?, ?, ?, ?) AS new
                     ON DUPLICATE KEY UPDATE doc = new.doc`,
                    [row.handle, row.name, entry.entryKey, entry.docJson],
                );
            }
        }
        await mysqlDropColumnIfPresent(pool, 'worlds', 'doc');
    }
    await pool.query('ALTER TABLE worlds MODIFY COLUMN meta_doc JSON NOT NULL');
}

export async function initSchema(pool) {
    await pool.query(META_TABLE);

    await runMigrations({
        kind: 'mysql',
        executor: async (sql) => {
            const stmts = sql.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);
            for (const stmt of stmts) {
                const addColumnMatch = /^ALTER\s+TABLE\s+`?([A-Za-z0-9_]+)`?\s+ADD\s+COLUMN\s+`?([A-Za-z0-9_]+)`?\b/i.exec(stmt);
                if (addColumnMatch) {
                    const [, tableName, columnName] = addColumnMatch;
                    const [cols] = await pool.query(
                        'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
                        [tableName, columnName],
                    );
                    if (cols.length > 0) continue;
                }
                try {
                    await pool.query(stmt);
                } catch (err) {
                    if (err && err.code === 'ER_DUP_KEYNAME') continue;
                    if (addColumnMatch && err && err.code === 'ER_DUP_FIELDNAME') continue;
                    throw err;
                }
            }
        },
        migrationsDir: MIGRATIONS_DIR,
        readVersion: async () => {
            const [rows] = await pool.query(
                'SELECT value FROM _storage_meta WHERE `key` = \'schema_version\'',
            );
            return rows.length === 0 ? 0 : Number(rows[0].value);
        },
        writeVersion: async (n) => {
            await pool.query(
                'INSERT INTO _storage_meta (`key`, value) VALUES (?, ?) ' +
                'ON DUPLICATE KEY UPDATE value = VALUES(value)',
                ['schema_version', String(n)],
            );
        },
        jsMigrations: {
            3: () => migrateMysqlToV3(pool),
        },
    });
}
