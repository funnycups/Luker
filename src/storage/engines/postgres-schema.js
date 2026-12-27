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
    "key" VARCHAR(128) NOT NULL,
    value VARCHAR(128) NOT NULL,
    PRIMARY KEY ("key")
)`;

async function pgHasColumn(client, tableName, columnName) {
    const r = await client.query(
        `SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
        [tableName, columnName],
    );
    return r.rows.length > 0;
}

function parseRawJsonCell(raw, label) {
    if (raw != null && typeof raw === 'object') return raw;
    try {
        return JSON.parse(String(raw));
    } catch (err) {
        throw new SyntaxError(`Corrupt JSON during PostgreSQL v3 migration (${label}): ${err.message}`, { cause: err });
    }
}

/**
 * Transactional PostgreSQL 16 migration from v2 to v3.
 * Postgres supports transactional DDL, so the entire schema alteration and data
 * backfill execute atomically inside one BEGIN/COMMIT block.
 */
async function migratePgToV3(pool) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // 1. Chats -> chats(header_doc, message_count, body_bytes, integrity) + chat_messages
        await client.query('ALTER TABLE chats ADD COLUMN IF NOT EXISTS header_doc JSONB');
        await client.query('ALTER TABLE chats ADD COLUMN IF NOT EXISTS message_count INTEGER NOT NULL DEFAULT 0');
        await client.query('ALTER TABLE chats ADD COLUMN IF NOT EXISTS body_bytes BIGINT NOT NULL DEFAULT 0');

        await client.query(`
            CREATE TABLE IF NOT EXISTS chat_messages (
                handle VARCHAR(128) NOT NULL,
                char_dir VARCHAR(128) NOT NULL,
                name VARCHAR(128) NOT NULL,
                is_group SMALLINT NOT NULL DEFAULT 0,
                group_id VARCHAR(128) NOT NULL DEFAULT '',
                seq INTEGER NOT NULL,
                doc JSONB NOT NULL,
                gen_id VARCHAR(128) NOT NULL DEFAULT '',
                luker_gen_id VARCHAR(128) NOT NULL DEFAULT '',
                byte_len INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (handle, char_dir, name, is_group, group_id, seq),
                CONSTRAINT chat_messages_fk_chats
                    FOREIGN KEY (handle, char_dir, name, is_group, group_id)
                    REFERENCES chats(handle, char_dir, name, is_group, group_id)
                    ON DELETE CASCADE
            )
        `);
        await client.query(
            'CREATE INDEX IF NOT EXISTS chat_messages_gen_id ON chat_messages(handle, char_dir, name, is_group, group_id, gen_id)',
        );
        await client.query(
            'CREATE INDEX IF NOT EXISTS chat_messages_luker_gen_id ON chat_messages(handle, char_dir, name, is_group, group_id, luker_gen_id)',
        );

        if (await pgHasColumn(client, 'chats', 'doc')) {
            const { rows } = await client.query(
                'SELECT handle, char_dir, name, is_group, group_id, doc::text AS doc, integrity FROM chats',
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
                await client.query(
                    `UPDATE chats SET header_doc = $1::jsonb, message_count = $2, body_bytes = $3
                     WHERE handle = $4 AND char_dir = $5 AND name = $6 AND is_group = $7 AND group_id = $8`,
                    [split.headerJson, split.messageCount, split.bodyBytes, row.handle, row.char_dir, row.name, row.is_group, row.group_id],
                );
                for (const msg of split.messages) {
                    await client.query(
                        `INSERT INTO chat_messages (handle, char_dir, name, is_group, group_id, seq, doc, gen_id, luker_gen_id, byte_len)
                         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)
                         ON CONFLICT (handle, char_dir, name, is_group, group_id, seq)
                         DO UPDATE SET doc = EXCLUDED.doc, gen_id = EXCLUDED.gen_id, luker_gen_id = EXCLUDED.luker_gen_id, byte_len = EXCLUDED.byte_len`,
                        [row.handle, row.char_dir, row.name, row.is_group, row.group_id, msg.seq, msg.docJson, msg.genId, msg.lukerGenId, msg.byteLen],
                    );
                }
            }
            await client.query('ALTER TABLE chats DROP COLUMN IF EXISTS integrity');
            await client.query('ALTER TABLE chats DROP COLUMN IF EXISTS doc');
        }

        await client.query('ALTER TABLE chats ALTER COLUMN header_doc SET NOT NULL');
        if (!(await pgHasColumn(client, 'chats', 'integrity'))) {
            await client.query(
                'ALTER TABLE chats ADD COLUMN integrity TEXT GENERATED ALWAYS AS (header_doc #>> \'{chat_metadata,integrity}\') STORED',
            );
        }

        // 2. Settings -> settings(handle, updated_at) + settings_entries
        await client.query(`
            CREATE TABLE IF NOT EXISTS settings_entries (
                handle VARCHAR(128) NOT NULL,
                section VARCHAR(64) NOT NULL DEFAULT '',
                entry_key TEXT NOT NULL,
                doc JSONB NOT NULL,
                PRIMARY KEY (handle, section, entry_key),
                CONSTRAINT settings_entries_fk_settings
                    FOREIGN KEY (handle)
                    REFERENCES settings(handle)
                    ON DELETE CASCADE
            )
        `);

        if (await pgHasColumn(client, 'settings', 'doc')) {
            const { rows } = await client.query('SELECT handle, doc::text AS doc FROM settings');
            for (const row of rows) {
                const parsed = parseRawJsonCell(row.doc, `settings:${row.handle}`);
                for (const entry of splitSettingsDocument(parsed)) {
                    await client.query(
                        `INSERT INTO settings_entries (handle, section, entry_key, doc)
                         VALUES ($1, $2, $3, $4::jsonb)
                         ON CONFLICT (handle, section, entry_key) DO UPDATE SET doc = EXCLUDED.doc`,
                        [row.handle, entry.section, entry.entryKey, entry.docJson],
                    );
                }
            }
            await client.query('ALTER TABLE settings DROP COLUMN IF EXISTS doc');
        }

        // 3. Worlds -> worlds(handle, name, meta_doc, updated_at, revision) + world_entries
        await client.query('ALTER TABLE worlds ADD COLUMN IF NOT EXISTS meta_doc JSONB');
        await client.query(`
            CREATE TABLE IF NOT EXISTS world_entries (
                handle VARCHAR(128) NOT NULL,
                world_name VARCHAR(128) NOT NULL,
                entry_key TEXT NOT NULL,
                doc JSONB NOT NULL,
                PRIMARY KEY (handle, world_name, entry_key),
                CONSTRAINT world_entries_fk_worlds
                    FOREIGN KEY (handle, world_name)
                    REFERENCES worlds(handle, name)
                    ON DELETE CASCADE
            )
        `);

        if (await pgHasColumn(client, 'worlds', 'doc')) {
            const { rows } = await client.query('SELECT handle, name, doc::text AS doc FROM worlds');
            for (const row of rows) {
                const parsed = parseRawJsonCell(row.doc, `worlds:${row.handle}/${row.name}`);
                const split = splitWorldDocument(parsed);
                await client.query(
                    'UPDATE worlds SET meta_doc = $1::jsonb WHERE handle = $2 AND name = $3',
                    [split.metaJson, row.handle, row.name],
                );
                for (const entry of split.entries) {
                    await client.query(
                        `INSERT INTO world_entries (handle, world_name, entry_key, doc)
                         VALUES ($1, $2, $3, $4::jsonb)
                         ON CONFLICT (handle, world_name, entry_key) DO UPDATE SET doc = EXCLUDED.doc`,
                        [row.handle, row.name, entry.entryKey, entry.docJson],
                    );
                }
            }
            await client.query('ALTER TABLE worlds DROP COLUMN IF EXISTS doc');
        }
        await client.query('ALTER TABLE worlds ALTER COLUMN meta_doc SET NOT NULL');

        await client.query('COMMIT');
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch { /* best-effort */ }
        throw err;
    } finally {
        client.release();
    }
}

export async function initSchema(pool) {
    await pool.query(META_TABLE);

    await runMigrations({
        kind: 'postgres',
        executor: async (sql) => {
            const stmts = sql.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);
            for (const stmt of stmts) {
                await pool.query(stmt);
            }
        },
        migrationsDir: MIGRATIONS_DIR,
        readVersion: async () => {
            const r = await pool.query(
                'SELECT value FROM _storage_meta WHERE "key" = \'schema_version\'',
            );
            return r.rows.length === 0 ? 0 : Number(r.rows[0].value);
        },
        writeVersion: async (n) => {
            await pool.query(
                `INSERT INTO _storage_meta ("key", value) VALUES ('schema_version', $1)
                 ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value`,
                [String(n)],
            );
        },
        jsMigrations: {
            3: () => migratePgToV3(pool),
        },
    });
}
