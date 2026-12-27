import { Readable } from 'node:stream';
import { replaySqlDump, dumpInsertSql } from '../../src/storage/engines/sql-dump-replay.js';
import { RestoreDumpInvalidError } from '../../src/storage/errors.js';
import { MYSQL_DUMP_DIALECT } from '../../src/storage/engines/mysql-engine.js';
import { PG_DUMP_DIALECT } from '../../src/storage/engines/postgres-engine.js';

function streamLines(lines) {
    return Readable.from(lines.map((line) => `${line}\n`));
}

function makeRecord(dialect, tableName, params) {
    const table = dialect.tables.find((t) => t.name === tableName);
    if (!table) throw new Error(`Unknown table ${tableName}`);
    return JSON.stringify({
        sql: dumpInsertSql(table, dialect.placeholder),
        params,
    });
}

function buildSampleDumpLines(dialect) {
    return [
        makeRecord(dialect, 'settings', ['src', 100]),
        makeRecord(dialect, 'settings_entries', ['src', '', 'user_name', '"alice"']),
        makeRecord(dialect, 'stats', ['src', '{"totalChats":3}', 101]),
        makeRecord(dialect, 'groups_table', ['src', 'g1', '{"id":"g1","chats":["gc1"]}', 102, 100]),
        makeRecord(dialect, 'named_docs', ['src', 'globalStates', 'gs1', '{"active":true}', 103]),
        makeRecord(dialect, 'named_docs', ['src', 'themes', 't1', '{"accent":"#abc"}', 104]),
        makeRecord(dialect, 'named_docs', ['src', 'movingUI', 'm1', '{"layout":{}}', 105]),
        makeRecord(dialect, 'named_docs', ['src', 'quickReplies', 'qr1', '{"items":[]}', 106]),
        makeRecord(dialect, 'worlds', ['src', 'w1', '{}', 107]),
        makeRecord(dialect, 'world_entries', ['src', 'w1', '0', '{"uid":0,"content":"lore"}']),
        makeRecord(dialect, 'presets', ['src', 'OpenAI Settings', 'p1', '{"temperature":0.7}', 108]),
        makeRecord(dialect, 'preset_states', ['src', 'OpenAI Settings', 'p1', 'ns1', '{"note":"ok"}']),
        makeRecord(dialect, 'chats', ['src', 'Alice', 'c1', 0, '', '{}', 1, 14, 109, 100]),
        makeRecord(dialect, 'chat_messages', ['src', 'Alice', 'c1', 0, '', 0, '{"mes":"hi"}', '', '', 12]),
        makeRecord(dialect, 'chat_states', ['src', 'Alice', 'c1', 0, '', 'ns1', '{"k":"v"}']),
    ];
}

function allFalseCategories(overrides = {}) {
    return {
        settings: false,
        globalStates: false,
        presets: false,
        namedDocs: false,
        worlds: false,
        chats: false,
        groups: false,
        stats: false,
        ...overrides,
    };
}

describe('replaySqlDump selective & merge mode', () => {
    test.each([
        ['mysql', MYSQL_DUMP_DIALECT],
        ['postgres', PG_DUMP_DIALECT],
    ])('%s: filters by categories including named_docs globalStates split', async (_label, dialect) => {
        const lines = buildSampleDumpLines(dialect);

        const settingsExecuted = [];
        await replaySqlDump(
            streamLines(lines),
            dialect,
            'dst',
            async (sql, params) => { settingsExecuted.push({ sql, params }); },
            { categories: allFalseCategories({ settings: true, globalStates: true }), mode: 'overwrite' },
        );

        expect(settingsExecuted.map((e) => e.sql.match(/^INSERT INTO (\w+)/)[1])).toEqual(['settings', 'settings_entries', 'named_docs']);
        expect(settingsExecuted[0].params[0]).toBe('dst');
        expect(settingsExecuted[1].params[0]).toBe('dst');
        expect(settingsExecuted[2].params[0]).toBe('dst');
        expect(settingsExecuted[2].params[1]).toBe('globalStates');

        const presetsExecuted = [];
        await replaySqlDump(
            streamLines(lines),
            dialect,
            'dst',
            async (sql, params) => { presetsExecuted.push({ sql, params }); },
            { categories: allFalseCategories({ presets: true, namedDocs: true }), mode: 'overwrite' },
        );

        const presetTables = presetsExecuted.map((e) => e.sql.match(/^INSERT INTO (\w+)/)[1]);
        expect(presetTables).toEqual(['named_docs', 'named_docs', 'named_docs', 'presets', 'preset_states']);
        const buckets = presetsExecuted.slice(0, 3).map((e) => e.params[1]);
        expect(buckets).toEqual(['themes', 'movingUI', 'quickReplies']);
    });

    test.each([
        ['mysql', MYSQL_DUMP_DIALECT],
        ['postgres', PG_DUMP_DIALECT],
    ])('%s: validates unselected lines against injection and corruption', async (_label, dialect) => {
        const settingsOnly = allFalseCategories({ settings: true, globalStates: true });
        const settingsLine = makeRecord(dialect, 'settings', ['src', 1]);

        // Injected SQL on an unselected table.
        await expect(replaySqlDump(
            streamLines([settingsLine, JSON.stringify({ sql: 'DELETE FROM worlds', params: [] })]),
            dialect,
            'dst',
            async () => {},
            { categories: settingsOnly, mode: 'overwrite' },
        )).rejects.toThrow(RestoreDumpInvalidError);

        // Malformed JSON line after valid row.
        await expect(replaySqlDump(
            streamLines([settingsLine, '{not-json']),
            dialect,
            'dst',
            async () => {},
            { categories: settingsOnly, mode: 'overwrite' },
        )).rejects.toThrow(RestoreDumpInvalidError);

        // Wrong param count on an unselected table.
        await expect(replaySqlDump(
            streamLines([settingsLine, makeRecord(dialect, 'worlds', ['src', 'w1'])]),
            dialect,
            'dst',
            async () => {},
            { categories: settingsOnly, mode: 'overwrite' },
        )).rejects.toThrow(RestoreDumpInvalidError);

        // Non-scalar param on an unselected table.
        await expect(replaySqlDump(
            streamLines([settingsLine, makeRecord(dialect, 'worlds', ['src', 'w1', { bad: true }, 1])]),
            dialect,
            'dst',
            async () => {},
            { categories: settingsOnly, mode: 'overwrite' },
        )).rejects.toThrow(RestoreDumpInvalidError);

        // Non-string named_docs bucket param.
        await expect(replaySqlDump(
            streamLines([settingsLine, makeRecord(dialect, 'named_docs', ['src', 123, 'n1', '{}', 1])]),
            dialect,
            'dst',
            async () => {},
            { categories: settingsOnly, mode: 'overwrite' },
        )).rejects.toThrow(RestoreDumpInvalidError);
    });

    test('mysql merge mode emits ON DUPLICATE KEY UPDATE with non-PK columns and clears worlds.revision', async () => {
        const executed = [];
        await replaySqlDump(
            streamLines(buildSampleDumpLines(MYSQL_DUMP_DIALECT)),
            MYSQL_DUMP_DIALECT,
            'dst',
            async (sql, params) => { executed.push({ sql, params }); },
            { mode: 'merge' },
        );

        const inserts = executed.filter((e) => e.sql.startsWith('INSERT INTO '));
        const resets = executed.filter((e) => e.sql.startsWith('DELETE FROM '));
        expect(inserts).toHaveLength(15);
        expect(resets.map((e) => e.sql)).toEqual([
            'DELETE FROM settings_entries WHERE handle = ?',
            'DELETE FROM world_entries WHERE handle = ? AND world_name = ?',
            'DELETE FROM chat_messages WHERE handle = ? AND char_dir = ? AND name = ? AND is_group = ? AND group_id = ?',
        ]);
        for (const { sql, params } of inserts) {
            expect(sql).toContain('ON DUPLICATE KEY UPDATE');
            expect(params[0]).toBe('dst');
        }

        const chatsSql = inserts.find((e) => e.sql.startsWith('INSERT INTO chats ')).sql;
        expect(chatsSql).not.toContain('integrity');
        expect(chatsSql).toMatch(/ON DUPLICATE KEY UPDATE.*header_doc = new\.header_doc/);
        expect(chatsSql).toMatch(/updated_at = new\.updated_at/);
        expect(chatsSql).toMatch(/created_at = new\.created_at/);

        const worldsSql = inserts.find((e) => e.sql.startsWith('INSERT INTO worlds ')).sql;
        expect(worldsSql).toMatch(/meta_doc = new\.meta_doc/);
        expect(worldsSql).toMatch(/revision = NULL/);
    });

    test('postgres merge mode emits ON CONFLICT (...) DO UPDATE SET with non-PK columns and clears worlds.revision', async () => {
        const executed = [];
        await replaySqlDump(
            streamLines(buildSampleDumpLines(PG_DUMP_DIALECT)),
            PG_DUMP_DIALECT,
            'dst',
            async (sql, params) => { executed.push({ sql, params }); },
            { mode: 'merge' },
        );

        const inserts = executed.filter((e) => e.sql.startsWith('INSERT INTO '));
        const resets = executed.filter((e) => e.sql.startsWith('DELETE FROM '));
        expect(inserts).toHaveLength(15);
        expect(resets.map((e) => e.sql)).toEqual([
            'DELETE FROM settings_entries WHERE handle = $1',
            'DELETE FROM world_entries WHERE handle = $1 AND world_name = $2',
            'DELETE FROM chat_messages WHERE handle = $1 AND char_dir = $2 AND name = $3 AND is_group = $4 AND group_id = $5',
        ]);
        for (const { sql, params } of inserts) {
            expect(sql).toMatch(/ON CONFLICT \([^)]+\) DO UPDATE SET /);
            expect(params[0]).toBe('dst');
        }

        const chatsSql = inserts.find((e) => e.sql.startsWith('INSERT INTO chats ')).sql;
        expect(chatsSql).not.toContain('integrity');
        expect(chatsSql).toContain('ON CONFLICT (handle, char_dir, name, is_group, group_id) DO UPDATE SET header_doc = EXCLUDED.header_doc, message_count = EXCLUDED.message_count, body_bytes = EXCLUDED.body_bytes, updated_at = EXCLUDED.updated_at, created_at = EXCLUDED.created_at');

        const namedDocsSql = inserts.find((e) => e.sql.startsWith('INSERT INTO named_docs ')).sql;
        expect(namedDocsSql).toContain('ON CONFLICT (handle, bucket, name) DO UPDATE SET doc = EXCLUDED.doc, updated_at = EXCLUDED.updated_at');

        const worldsSql = inserts.find((e) => e.sql.startsWith('INSERT INTO worlds ')).sql;
        expect(worldsSql).toMatch(/meta_doc = EXCLUDED\.meta_doc/);
        expect(worldsSql).toMatch(/revision = NULL/);
    });

    test.each([
        ['mysql', MYSQL_DUMP_DIALECT],
        ['postgres', PG_DUMP_DIALECT],
    ])('%s: expands legacy v1/v2 chats, settings, and worlds dump lines into v3 parent+child tables', async (_label, dialect) => {
        const legacyLines = [
            JSON.stringify({
                sql: dumpInsertSql({ name: 'settings', cols: ['handle', 'doc', 'updated_at'] }, dialect.placeholder),
                params: ['src', JSON.stringify({ user_name: 'legacy', extension_settings: { mem: { on: true } } }), 100],
            }),
            JSON.stringify({
                sql: dumpInsertSql({ name: 'worlds', cols: ['handle', 'name', 'doc', 'updated_at'] }, dialect.placeholder),
                params: ['src', 'LegacyWorld', JSON.stringify({ name: 'LegacyWorld', entries: { '0': { uid: 0, content: 'a' }, '1': { uid: 1, content: 'b' } } }), 101],
            }),
            JSON.stringify({
                sql: dumpInsertSql({ name: 'chats', cols: ['handle', 'char_dir', 'name', 'is_group', 'group_id', 'doc', 'updated_at', 'created_at'] }, dialect.placeholder),
                params: ['src', 'Alice', 'c1', 0, '', JSON.stringify({ header: { chat_metadata: { integrity: 'i-old' } }, body: [{ mes: 'm0' }, { mes: 'm1' }] }), 102, 90],
            }),
        ];

        const executed = [];
        await replaySqlDump(
            streamLines(legacyLines),
            dialect,
            'dst',
            async (sql, params) => { executed.push({ sql, params }); },
            { mode: 'overwrite' },
        );

        const tables = executed.map((e) => e.sql.match(/^INSERT INTO (\w+)/)[1]);
        expect(tables).toEqual([
            'settings', 'settings_entries', 'settings_entries',
            'worlds', 'world_entries', 'world_entries',
            'chats', 'chat_messages', 'chat_messages',
        ]);
        for (const { params } of executed) {
            expect(params[0]).toBe('dst');
        }
    });

    test('merge mode rejects dialect without buildUpsertSql', async () => {
        const bareDialect = {
            tables: [{ name: 'settings', cols: ['handle', 'doc', 'updated_at'] }],
            placeholder: () => '?',
            isInvalidRow: () => false,
        };
        const line = JSON.stringify({
            sql: dumpInsertSql(bareDialect.tables[0], bareDialect.placeholder),
            params: ['src', '{}', 1],
        });
        await expect(replaySqlDump(
            streamLines([line]),
            bareDialect,
            'dst',
            async () => {},
            { mode: 'merge' },
        )).rejects.toThrow(/buildUpsertSql/);
    });
});
