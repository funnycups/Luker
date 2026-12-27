import { dumpInsertSql } from './sql-dump-replay.js';
import { parseChatDocument } from './chat-record.js';
import {
    splitChatDocument,
    splitSettingsDocument,
    splitWorldDocument,
} from './doc-partition.js';

function parseLegacyJsonParam(raw, label) {
    if (typeof raw !== 'string') {
        throw new Error(`Legacy ${label} dump row must supply a JSON string doc`);
    }
    return JSON.parse(raw);
}

/**
 * Builds merge-mode child-row reset statements for normalized v3 parent tables
 * so overwriting an existing parent row during `mode: 'merge'` replaces its
 * normalized children cleanly without cascading into unrelated sidecars
 * (such as `chat_states`).
 *
 * @param {(index: number) => string} placeholder
 */
export function createMergeParentResetBuilder(placeholder) {
    const p = (i) => placeholder(i);
    const resetChatMessagesSql = `DELETE FROM chat_messages WHERE handle = ${p(0)} AND char_dir = ${p(1)} AND name = ${p(2)} AND is_group = ${p(3)} AND group_id = ${p(4)}`;
    const resetSettingsEntriesSql = `DELETE FROM settings_entries WHERE handle = ${p(0)}`;
    const resetWorldEntriesSql = `DELETE FROM world_entries WHERE handle = ${p(0)} AND world_name = ${p(1)}`;

    return function buildMergeParentReset(tableName, boundParams) {
        if (tableName === 'chats') {
            return [{ sql: resetChatMessagesSql, params: boundParams.slice(0, 5) }];
        }
        if (tableName === 'settings') {
            return [{ sql: resetSettingsEntriesSql, params: [boundParams[0]] }];
        }
        if (tableName === 'worlds') {
            return [{ sql: resetWorldEntriesSql, params: [boundParams[0], boundParams[1]] }];
        }
        return [];
    };
}

/**
 * Builds v1/v2 legacy dump adapters for MySQL and PostgreSQL so dumps captured
 * prior to Schema v3 replay cleanly into normalized v3 parent + child tables.
 *
 * @param {{
 *   tables: readonly { name: string, cols: string[], pkCols?: readonly string[] }[],
 *   placeholder: (index: number) => string,
 *   buildUpsertSql: (table: { name: string, cols: string[], pkCols?: readonly string[] }) => string,
 *   buildMergeParentReset: (tableName: string, boundParams: unknown[]) => Array<{ sql: string, params: unknown[] }>,
 * }} config
 */
export function buildLegacySqlDumpAdapters({
    tables,
    placeholder,
    buildUpsertSql,
    buildMergeParentReset,
}) {
    const byName = new Map(tables.map((t) => [t.name, t]));
    const stmtFor = (name, mode) => {
        const t = byName.get(name);
        if (!t) throw new Error(`Missing v3 dump table definition for "${name}"`);
        return mode === 'merge' ? buildUpsertSql(t) : dumpInsertSql(t, placeholder);
    };

    return Object.freeze([
        {
            table: {
                name: 'chats',
                cols: ['handle', 'char_dir', 'name', 'is_group', 'group_id', 'doc', 'updated_at', 'created_at'],
            },
            categoryTable: 'chats',
            expand(params, handle, mode) {
                const [, charDir, name, isGroup, groupId, rawDoc, updatedAt, createdAt] = params;
                const key = { handle, charDir, name, isGroup: Boolean(isGroup), groupId };
                const parsed = parseChatDocument(rawDoc, key);
                const split = splitChatDocument({
                    header: parsed.header,
                    body: parsed.body,
                    integrity: parsed.header?.chat_metadata?.integrity ?? '',
                });
                const parentParams = [
                    handle, charDir, name, isGroup, groupId,
                    split.headerJson, split.messageCount, split.bodyBytes,
                    updatedAt, createdAt,
                ];
                const steps = [];
                if (mode === 'merge') {
                    steps.push(...buildMergeParentReset('chats', parentParams));
                }
                steps.push({ sql: stmtFor('chats', mode), params: parentParams });
                const msgSql = stmtFor('chat_messages', mode);
                for (const m of split.messages) {
                    steps.push({
                        sql: msgSql,
                        params: [
                            handle, charDir, name, isGroup, groupId,
                            m.seq, m.docJson, m.genId, m.lukerGenId, m.byteLen,
                        ],
                    });
                }
                return steps;
            },
        },
        {
            table: {
                name: 'settings',
                cols: ['handle', 'doc', 'updated_at'],
            },
            categoryTable: 'settings',
            expand(params, handle, mode) {
                const [, rawDoc, updatedAt] = params;
                const parsed = parseLegacyJsonParam(rawDoc, 'settings');
                const parentParams = [handle, updatedAt];
                const steps = [];
                if (mode === 'merge') {
                    steps.push(...buildMergeParentReset('settings', parentParams));
                }
                steps.push({ sql: stmtFor('settings', mode), params: parentParams });
                const entrySql = stmtFor('settings_entries', mode);
                for (const entry of splitSettingsDocument(parsed)) {
                    steps.push({
                        sql: entrySql,
                        params: [handle, entry.section, entry.entryKey, entry.docJson],
                    });
                }
                return steps;
            },
        },
        {
            table: {
                name: 'worlds',
                cols: ['handle', 'name', 'doc', 'updated_at'],
            },
            categoryTable: 'worlds',
            expand(params, handle, mode) {
                const [, name, rawDoc, updatedAt] = params;
                const parsed = parseLegacyJsonParam(rawDoc, 'worlds');
                const split = splitWorldDocument(parsed);
                const parentParams = [handle, name, split.metaJson, updatedAt];
                const steps = [];
                if (mode === 'merge') {
                    steps.push(...buildMergeParentReset('worlds', parentParams));
                }
                steps.push({ sql: stmtFor('worlds', mode), params: parentParams });
                const entrySql = stmtFor('world_entries', mode);
                for (const entry of split.entries) {
                    steps.push({
                        sql: entrySql,
                        params: [handle, name, entry.entryKey, entry.docJson],
                    });
                }
                return steps;
            },
        },
    ]);
}
