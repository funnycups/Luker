import fs from 'node:fs';
import { makeTempMysqlEngineHarness } from '../harness/mysql-harness.js';
import { makeTempPgEngineHarness } from '../harness/pg-harness.js';
import {
    CURRENT_SCHEMA_VERSION as MYSQL_SCHEMA_VERSION,
    initSchema as initMysqlSchema,
} from '../../../src/storage/engines/mysql-schema.js';
import {
    CURRENT_SCHEMA_VERSION as PG_SCHEMA_VERSION,
    initSchema as initPgSchema,
} from '../../../src/storage/engines/postgres-schema.js';
import { WorldInfoRepo } from '../../../src/storage/repositories/world-info-repo.js';
import { SettingsRepo } from '../../../src/storage/repositories/settings-repo.js';
import { ChatRepo } from '../../../src/storage/repositories/chat-repo.js';

const describeMysql = process.env.LUKER_DISABLE_MYSQL_TESTS ? describe.skip : describe;
const describePg = process.env.LUKER_DISABLE_POSTGRES_TESTS ? describe.skip : describe;

describeMysql('MysqlEngine schema bootstrap', () => {
    let harness;
    beforeEach(async () => {
        harness = await makeTempMysqlEngineHarness({ fresh: true });
        await harness.engine.ping(harness.handle);
    });
    afterEach(async () => {
        if (harness) await harness.cleanup();
    });

    test('CURRENT_SCHEMA_VERSION includes v3 incremental normalization', () => {
        expect(MYSQL_SCHEMA_VERSION).toBe(3);
    });

    test('all expected tables exist (12 storage + _storage_meta)', async () => {
        const [rows] = await harness.engine._pool.query(
            'SELECT TABLE_NAME FROM information_schema.TABLES ' +
            'WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME',
        );
        const names = rows.map(r => r.TABLE_NAME);
        expect(names).toEqual(expect.arrayContaining([
            '_storage_meta',
            'chats', 'chat_messages', 'chat_states',
            'settings', 'settings_entries',
            'presets', 'preset_states',
            'worlds', 'world_entries',
            'named_docs', 'groups_table', 'stats',
        ]));
        expect(names.length).toBe(13);
    });

    test('chats.integrity is a STORED GENERATED column on JSON_UNQUOTE(JSON_EXTRACT(header_doc, ...))', async () => {
        const [rows] = await harness.engine._pool.query(
            'SELECT COLUMN_NAME, GENERATION_EXPRESSION, EXTRA, DATA_TYPE ' +
            'FROM information_schema.COLUMNS ' +
            'WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'chats\' AND COLUMN_NAME = \'integrity\'',
        );
        expect(rows.length).toBe(1);
        const col = rows[0];
        expect(String(col.EXTRA).toUpperCase()).toContain('STORED GENERATED');
        const expr = String(col.GENERATION_EXPRESSION).toLowerCase();
        expect(expr).toContain('json_unquote');
        expect(expr).toContain('json_extract');
        expect(expr).toContain('header_doc');
        expect(expr).toContain('integrity');
    });

    test('integrity column actually unquotes the value on insert', async () => {
        await harness.engine._pool.query(
            `INSERT INTO chats (handle, char_dir, name, is_group, group_id, header_doc, message_count, body_bytes, updated_at, created_at)
             VALUES (?, ?, ?, 0, '', ?, 0, 0, ?, ?)`,
            [harness.handle, 'TestChar', 'chat1',
                JSON.stringify({ chat_metadata: { integrity: 'abc-123' } }),
                100, 100],
        );
        const [rows] = await harness.engine._pool.query(
            'SELECT integrity FROM chats WHERE handle=? AND char_dir=? AND name=?',
            [harness.handle, 'TestChar', 'chat1'],
        );
        expect(rows.length).toBe(1);
        expect(rows[0].integrity).toBe('abc-123');
    });

    test('_storage_meta.schema_version is 3 and initSchema is idempotent', async () => {
        await expect(initMysqlSchema(harness.engine._pool)).resolves.toBeUndefined();
        const [rows] = await harness.engine._pool.query(
            'SELECT value FROM _storage_meta WHERE `key` = \'schema_version\'',
        );
        expect(rows.length).toBe(1);
        expect(rows[0].value).toBe('3');
    });
});

describePg('PgEngine schema bootstrap', () => {
    let harness;
    beforeEach(async () => {
        harness = await makeTempPgEngineHarness();
        await harness.engine.ping(harness.handle);
    });
    afterEach(async () => {
        if (harness) await harness.cleanup();
    });

    test('Postgres CURRENT_SCHEMA_VERSION includes v3 incremental normalization', () => {
        expect(PG_SCHEMA_VERSION).toBe(3);
    });

    test('Postgres all expected tables exist (12 storage + _storage_meta)', async () => {
        const r = await harness.engine._pool.query(
            `SELECT table_name FROM information_schema.tables
             WHERE table_schema = current_schema() ORDER BY table_name`,
        );
        const names = r.rows.map((row) => row.table_name);
        expect(names).toEqual(expect.arrayContaining([
            '_storage_meta',
            'chats', 'chat_messages', 'chat_states',
            'settings', 'settings_entries',
            'presets', 'preset_states',
            'worlds', 'world_entries',
            'named_docs', 'groups_table', 'stats',
        ]));
        expect(names.length).toBe(13);
    });

    test('chats.integrity is a STORED GENERATED column on header_doc #>> path', async () => {
        const r = await harness.engine._pool.query(
            `SELECT column_name, generation_expression, is_generated, data_type
             FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'chats' AND column_name = 'integrity'`,
        );
        expect(r.rows.length).toBe(1);
        const col = r.rows[0];
        expect(String(col.is_generated).toUpperCase()).toBe('ALWAYS');
        const expr = String(col.generation_expression).toLowerCase();
        expect(expr).toContain('#>>');
        expect(expr).toContain('header_doc');
        expect(expr).toContain('integrity');
        expect(expr).toContain('chat_metadata');
        expect(String(col.data_type).toLowerCase()).toBe('text');
    });

    test('integrity column actually extracts the value on insert', async () => {
        await harness.engine._pool.query(
            `INSERT INTO chats (handle, char_dir, name, is_group, group_id, header_doc, message_count, body_bytes, updated_at, created_at)
             VALUES ($1, $2, $3, 0, '', $4::jsonb, 0, 0, $5, $6)`,
            [harness.handle, 'TestChar', 'chat1',
                JSON.stringify({ chat_metadata: { integrity: 'abc-123' } }),
                100, 100],
        );
        const r = await harness.engine._pool.query(
            'SELECT integrity FROM chats WHERE handle=$1 AND char_dir=$2 AND name=$3',
            [harness.handle, 'TestChar', 'chat1'],
        );
        expect(r.rows.length).toBe(1);
        expect(r.rows[0].integrity).toBe('abc-123');
    });

    test('Postgres _storage_meta.schema_version is 3 and initSchema is idempotent', async () => {
        await expect(initPgSchema(harness.engine._pool)).resolves.toBeUndefined();
        const r = await harness.engine._pool.query(
            'SELECT value FROM _storage_meta WHERE "key" = \'schema_version\'',
        );
        expect(r.rows.length).toBe(1);
        expect(r.rows[0].value).toBe('3');
    });
});

function registerWorldRevisionMigrationSuite(describeFn, kind, make) {
    describeFn(`existing world documents through ${kind} revision migration`, () => {
        let h;
        const book = {
            entries: { '7': { uid: 7, content: 'Preserved legacy document', retained: ['entry sibling'] } },
            extensions: { sibling: { enabled: false } },
        };

        const legacyChat = {
            header: { user_name: 'Tester', character_name: 'Alice', chat_metadata: { integrity: 'legacy-int-1' } },
            body: [
                { name: 'Tester', is_user: true, mes: 'hello from v1', extra: { gen_id: 'g-v1' } },
                { name: 'Alice', is_user: false, mes: 'preserved across v3' },
            ],
        };
        const legacySettings = {
            user_name: 'Tester',
            extension_settings: { memory: { depth: 3 }, empty_ext: {} },
        };

        beforeEach(async () => {
            h = await make();
            const pool = h.engine._pool;
            const sql = fs.readFileSync(
                new URL(`../../../src/storage/engines/migrations/${kind}/0001-initial.sql`, import.meta.url),
                'utf8',
            );
            for (const statement of sql.split(/;\s*\n/).map(text => text.trim()).filter(Boolean)) {
                await pool.query(statement);
            }
            await pool.query(kind === 'mysql'
                ? 'CREATE TABLE _storage_meta (`key` VARCHAR(128) PRIMARY KEY, value VARCHAR(128))'
                : 'CREATE TABLE _storage_meta ("key" VARCHAR(128) PRIMARY KEY, value VARCHAR(128))');
            await pool.query(kind === 'mysql'
                ? 'INSERT INTO _storage_meta (`key`, value) VALUES (\'schema_version\', \'1\')'
                : 'INSERT INTO _storage_meta ("key", value) VALUES (\'schema_version\', \'1\')');
            await pool.query(
                kind === 'mysql'
                    ? 'INSERT INTO worlds (handle, name, doc, updated_at) VALUES (?, ?, ?, ?)'
                    : 'INSERT INTO worlds (handle, name, doc, updated_at) VALUES ($1, $2, $3::jsonb, $4)',
                [h.handle, 'Owned', JSON.stringify(book), 100],
            );
            await pool.query(
                kind === 'mysql'
                    ? 'INSERT INTO chats (handle, char_dir, name, is_group, group_id, doc, updated_at, created_at) VALUES (?, ?, ?, 0, \'\', ?, ?, ?)'
                    : 'INSERT INTO chats (handle, char_dir, name, is_group, group_id, doc, updated_at, created_at) VALUES ($1, $2, $3, 0, \'\', $4::jsonb, $5, $6)',
                [h.handle, 'Alice', 'v1-chat', JSON.stringify(legacyChat), 200, 150],
            );
            await pool.query(
                kind === 'mysql'
                    ? 'INSERT INTO settings (handle, doc, updated_at) VALUES (?, ?, ?)'
                    : 'INSERT INTO settings (handle, doc, updated_at) VALUES ($1, $2::jsonb, $3)',
                [h.handle, JSON.stringify(legacySettings), 200],
            );
        });
        afterEach(async () => { if (h) await h.cleanup(); });

        test('legacy rows survive schema upgrade to v3 and restored dumps do not revive old receipts', async () => {
            await h.engine.ping(h.handle);
            const worlds = new WorldInfoRepo({ engine: h.engine });
            const settings = new SettingsRepo({ engine: h.engine });
            const chats = new ChatRepo({ engine: h.engine });
            expect(await worlds.get(h.handle, 'Owned')).toEqual(book);
            expect(await worlds.getVersion(h.handle, 'Owned')).toBeNull();
            expect(await settings.get(h.handle)).toEqual(legacySettings);
            const migratedChat = await chats.get(h.handle, 'Alice', 'v1-chat');
            expect(migratedChat.integrity).toBe('legacy-int-1');
            expect(migratedChat.body).toEqual(legacyChat.body);
            const originalVersion = await worlds.save(h.handle, 'Owned', book);
            expect(typeof originalVersion).toBe('string');
            const doc = { world_info_settings: { world_info: { charLore: [] } }, sibling: ['settings'] };
            await settings.save(h.handle, doc);
            const dump = await h.engine.dumpUser(h.handle);
            await h.engine.restoreUser(h.handle, dump);
            expect(await worlds.get(h.handle, 'Owned')).toEqual(book);
            expect(await settings.get(h.handle)).toEqual(doc);
            expect(await worlds.getVersion(h.handle, 'Owned')).toBeNull();
            await expect(worlds.delete(h.handle, 'Owned', { expectedVersion: originalVersion }))
                .rejects.toMatchObject({ code: 'world_changed' });
            const restoredVersion = await worlds.save(h.handle, 'Owned', book);
            expect(restoredVersion).not.toBe(originalVersion);
            expect(await worlds.delete(h.handle, 'Owned', { expectedVersion: restoredVersion })).toBe(true);
            expect(await worlds.get(h.handle, 'Owned')).toBeNull();
        });

        test('migration 0002+0003 is idempotent when worlds.revision already exists while schema_version is still 1', async () => {
            const pool = h.engine._pool;
            if (kind === 'mysql') {
                await pool.query('ALTER TABLE worlds ADD COLUMN revision VARCHAR(36) NULL');
                await pool.query('UPDATE worlds SET revision = ? WHERE handle = ? AND name = ?', ['pre-crash-rev', h.handle, 'Owned']);
            } else {
                await pool.query('ALTER TABLE worlds ADD COLUMN revision VARCHAR(36)');
                await pool.query('UPDATE worlds SET revision = $1 WHERE handle = $2 AND name = $3', ['pre-crash-rev', h.handle, 'Owned']);
            }

            await expect(h.engine.ping(h.handle)).resolves.toBeUndefined();

            const worlds = new WorldInfoRepo({ engine: h.engine });
            expect(await worlds.get(h.handle, 'Owned')).toEqual(book);
            expect(await worlds.getVersion(h.handle, 'Owned')).toBe('pre-crash-rev');
            const versionRows = kind === 'mysql'
                ? (await pool.query('SELECT value FROM _storage_meta WHERE `key` = \'schema_version\''))[0]
                : (await pool.query('SELECT value FROM _storage_meta WHERE "key" = \'schema_version\'')).rows;
            expect(versionRows[0].value).toBe('3');
        });
    });
}

registerWorldRevisionMigrationSuite(describeMysql, 'mysql', () => makeTempMysqlEngineHarness({ fresh: true }));
registerWorldRevisionMigrationSuite(describePg, 'postgres', makeTempPgEngineHarness);
