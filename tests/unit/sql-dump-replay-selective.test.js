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
        makeRecord(dialect, 'settings', ['src', '{"user_name":"alice"}', 100]),
        makeRecord(dialect, 'stats', ['src', '{"totalChats":3}', 101]),
        makeRecord(dialect, 'groups_table', ['src', 'g1', '{"id":"g1","chats":["gc1"]}', 102, 100]),
        makeRecord(dialect, 'named_docs', ['src', 'globalStates', 'gs1', '{"active":true}', 103]),
        makeRecord(dialect, 'named_docs', ['src', 'themes', 't1', '{"accent":"#abc"}', 104]),
        makeRecord(dialect, 'named_docs', ['src', 'movingUI', 'm1', '{"layout":{}}', 105]),
        makeRecord(dialect, 'named_docs', ['src', 'quickReplies', 'qr1', '{"items":[]}', 106]),
        makeRecord(dialect, 'worlds', ['src', 'w1', '{"entries":{}}', 107]),
        makeRecord(dialect, 'presets', ['src', 'OpenAI Settings', 'p1', '{"temperature":0.7}', 108]),
        makeRecord(dialect, 'preset_states', ['src', 'OpenAI Settings', 'p1', 'ns1', '{"note":"ok"}']),
        makeRecord(dialect, 'chats', ['src', 'Alice', 'c1', 0, '', '{"header":{},"body":[]}', 109, 100]),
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

        expect(settingsExecuted.map((e) => e.sql.match(/^INSERT INTO (\w+)/)[1])).toEqual(['settings', 'named_docs']);
        expect(settingsExecuted[0].params[0]).toBe('dst');
        expect(settingsExecuted[1].params[0]).toBe('dst');
        expect(settingsExecuted[1].params[1]).toBe('globalStates');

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
        const settingsLine = makeRecord(dialect, 'settings', ['src', '{"ok":true}', 1]);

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

        expect(executed).toHaveLength(12);
        for (const { sql, params } of executed) {
            expect(sql).toContain('ON DUPLICATE KEY UPDATE');
            expect(params[0]).toBe('dst');
        }

        const chatsSql = executed.find((e) => e.sql.startsWith('INSERT INTO chats ')).sql;
        expect(chatsSql).not.toContain('integrity');
        expect(chatsSql).toMatch(/ON DUPLICATE KEY UPDATE.*doc = new\.doc/);
        expect(chatsSql).toMatch(/updated_at = new\.updated_at/);
        expect(chatsSql).toMatch(/created_at = new\.created_at/);

        const worldsSql = executed.find((e) => e.sql.startsWith('INSERT INTO worlds ')).sql;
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

        expect(executed).toHaveLength(12);
        for (const { sql, params } of executed) {
            expect(sql).toMatch(/ON CONFLICT \([^)]+\) DO UPDATE SET /);
            expect(params[0]).toBe('dst');
        }

        const chatsSql = executed.find((e) => e.sql.startsWith('INSERT INTO chats ')).sql;
        expect(chatsSql).not.toContain('integrity');
        expect(chatsSql).toContain('ON CONFLICT (handle, char_dir, name, is_group, group_id) DO UPDATE SET doc = EXCLUDED.doc, updated_at = EXCLUDED.updated_at, created_at = EXCLUDED.created_at');

        const namedDocsSql = executed.find((e) => e.sql.startsWith('INSERT INTO named_docs ')).sql;
        expect(namedDocsSql).toContain('ON CONFLICT (handle, bucket, name) DO UPDATE SET doc = EXCLUDED.doc, updated_at = EXCLUDED.updated_at');

        const worldsSql = executed.find((e) => e.sql.startsWith('INSERT INTO worlds ')).sql;
        expect(worldsSql).toMatch(/revision = NULL/);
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
