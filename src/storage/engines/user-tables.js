import { normalizeEngineCategories } from '../migration/selection-mapping.js';

// Child rows precede their parents for foreign-key-safe account deletion.
export const USER_TABLES = Object.freeze([
    'chat_messages', 'chat_states', 'preset_states', 'world_entries', 'settings_entries',
    'chats', 'presets', 'worlds', 'named_docs', 'groups_table', 'settings', 'stats',
]);

// Legacy v1/v2 table list used when validating older SQLite backups prior to v3 upgrade.
export const LEGACY_V1_V2_USER_TABLES = Object.freeze([
    'chat_states', 'preset_states', 'chats', 'presets', 'worlds',
    'named_docs', 'groups_table', 'settings', 'stats',
]);

const TABLE_ENGINE_CATEGORY = Object.freeze({
    settings: 'settings',
    settings_entries: 'settings',
    stats: 'stats',
    groups_table: 'groups',
    worlds: 'worlds',
    world_entries: 'worlds',
    presets: 'presets',
    preset_states: 'presets',
    chats: 'chats',
    chat_messages: 'chats',
    chat_states: 'chats',
});

export function isTableSelected(table, categories) {
    if (categories == null) return true;
    const cats = normalizeEngineCategories(categories);
    if (table === 'named_docs') {
        return cats.globalStates || cats.namedDocs;
    }
    const category = TABLE_ENGINE_CATEGORY[table];
    if (!category) {
        throw new Error(`Unknown user table: ${table}`);
    }
    return cats[category];
}

export function namedDocBucketCondition(categories) {
    if (categories == null) return null;
    const cats = normalizeEngineCategories(categories);
    if (cats.globalStates && cats.namedDocs) return null;
    if (cats.globalStates) return 'bucket = \'globalStates\'';
    if (cats.namedDocs) return 'bucket <> \'globalStates\'';
    return null;
}

export async function deleteUserRows(connection, handle, placeholder, categories = null) {
    if (categories == null) {
        for (const table of USER_TABLES) {
            await connection.query(`DELETE FROM ${table} WHERE handle = ${placeholder}`, [handle]);
        }
        return;
    }
    const cats = normalizeEngineCategories(categories);
    for (const table of USER_TABLES) {
        if (!isTableSelected(table, cats)) continue;
        if (table === 'named_docs') {
            const condition = namedDocBucketCondition(cats);
            await connection.query(
                condition
                    ? `DELETE FROM named_docs WHERE handle = ${placeholder} AND ${condition}`
                    : `DELETE FROM named_docs WHERE handle = ${placeholder}`,
                [handle],
            );
            continue;
        }
        await connection.query(`DELETE FROM ${table} WHERE handle = ${placeholder}`, [handle]);
    }
}
