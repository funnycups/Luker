import { ConflictError, NotFoundError } from '../errors.js';
import { assertSafeRepoNameShape } from '../name-validation.js';
import {
    chatHeaderWithIntegrity,
    chatLocation,
    normalizeChatTimestampMs,
    parseChatDocument,
    parseChatJson,
} from './chat-record.js';
import { registerSqlChatMove } from './chat-move.js';
import { toSqlJsonPath } from './json-field-path.js';
import { randomUUID } from 'node:crypto';
import { findNameMatch } from '../../util.js';

// MysqlTransaction — mysql2/promise port of SqliteTransaction. Same handler
// surface and per-kind methods so Repos remain engine-agnostic. Differences
// from the SQLite version:
//   - methods are `async` (mysql2 is async; SQLite was sync wrapped in
//     Promise.resolve at the engine boundary)
//   - `conn.execute(sql, params)` returns `[rows, fields]` — destructure
//   - upserts use the MySQL 8.0.20+ aliased ROW form
//     (`INSERT ... AS new ON DUPLICATE KEY UPDATE col = new.col`), avoiding
//     the deprecated `VALUES(col)` reference
//   - JSON columns are auto-parsed by mysql2 into JS objects on SELECT;
//     `coerceJson` defensively handles the rare case where a driver upgrade
//     starts returning strings, so we don't have to re-audit every handler
//   - chats.integrity is a STORED GENERATED column, populated automatically
//     by MySQL from the JSON path the schema declares
export class MysqlTransaction {
    constructor({ conn, handle }) {
        this._conn = conn;
        this._handle = handle;
        this._handlers = new Map();
        registerChatHandler(this);
        registerSettingsHandler(this);
        registerPresetHandler(this);
        registerWorldInfoHandler(this);
        registerNamedDocHandler(this);
        registerGroupHandler(this);
        registerStatsHandler(this);
    }

    _h(kind, method) {
        const h = this._handlers.get(kind);
        if (!h) throw new Error(`MysqlTransaction.${method}: unsupported kind ${kind}`);
        return h;
    }

    async getResource(key)       { return this._h(key.kind, 'getResource').get(key); }
    async readResource(key)      { return this._h(key.kind, 'readResource').read(key); }
    async putResource(key, rec)  { return this._h(key.kind, 'putResource').put(key, rec); }
    async deleteResource(key, options) { return this._h(key.kind, 'deleteResource').delete(key, options); }
    async listResources(filter)  { return this._h(filter.kind, 'listResources').list(filter); }

    async putResourceIfMatch(key, expectedIntegrity, record) {
        if (key.kind === 'chat' && expectedIntegrity === null) {
            return { updated: await this._h('chat', 'putResourceIfMatch').put(key, record, { ifAbsent: true }) };
        }
        const existing = await this.getResource(key);
        if (expectedIntegrity === null) {
            if (existing !== null) return { updated: false };
        } else {
            if (existing === null) return { updated: false };
            if (existing.integrity !== expectedIntegrity) return { updated: false };
        }
        await this.putResource(key, record);
        return { updated: true };
    }
}

// mysql2 auto-parses JSON columns to JS objects, but be defensive: a future
// connection-flag change or driver upgrade could revert to raw strings. This
// helper covers both shapes uniformly so each handler keeps a single read
// path. Returns the parsed object or null on parse failure / non-object.
function coerceJson(value) {
    if (value == null) return null;
    if (typeof value === 'object') return value;
    if (typeof value !== 'string') return null;
    try {
        const parsed = JSON.parse(value);
        return parsed;
    } catch { return null; }
}

// Same parity note as SqliteTransaction: group chats may be addressed by
// `groupId` alone or `name` alone; stored rows always have both populated,
// so back-fill each from the other before binding to SQL or a later lookup
// that drops one side won't match.
function chatKeyToParams(key) {
    const isGroup = !!key.isGroup;
    const groupIdRaw = key.groupId != null ? String(key.groupId) : '';
    const nameRaw = key.name != null ? String(key.name) : '';
    const groupId = isGroup ? (groupIdRaw || nameRaw) : groupIdRaw;
    const name = isGroup ? (nameRaw || groupIdRaw) : nameRaw;
    return {
        handle: key.handle,
        char_dir: key.charDir ?? '',
        name,
        is_group: isGroup ? 1 : 0,
        group_id: groupId,
    };
}

export function registerChatHandler(tx) {
    const conn = tx._conn;

    async function readRow(p, { lock = false } = {}) {
        const [rows] = await conn.execute(
            `SELECT CAST(doc AS CHAR) AS doc, integrity, updated_at, created_at
             FROM chats WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?${lock ? ' FOR UPDATE' : ''}`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
        );
        return rows[0] || null;
    }

    tx._handlers.set('chat', {
        async get(key) {
            const p = chatKeyToParams(key);
            const row = await readRow(p);
            if (!row) return null;
            const parsed = parseChatDocument(row.doc, key);
            return {
                key,
                header: parsed.header,
                body: parsed.body,
                integrity: row.integrity ?? '',
                updatedAt: normalizeChatTimestampMs(row.updated_at),
                createdAt: normalizeChatTimestampMs(row.created_at),
            };
        },
        async put(key, record, { ifAbsent = false } = {}) {
            if (key.isGroup) {
                assertSafeRepoNameShape(key.groupId ?? key.name, { field: 'chat.groupId', extension: '.jsonl' });
            } else {
                assertSafeRepoNameShape(key.charDir, { field: 'chat.charDir', extension: '' });
                assertSafeRepoNameShape(key.name, { field: 'chat.name', extension: '.jsonl' });
            }
            const p = chatKeyToParams(key);
            const headerWithIntegrity = chatHeaderWithIntegrity(record);
            const doc = JSON.stringify({ header: headerWithIntegrity, body: record.body });
            // Preserve existing created_at on upsert; only set fresh on first insert.
            const existing = await readRow(p);
            const now = Date.now();
            const updatedAt = normalizeChatTimestampMs(record.updatedAt ?? now);
            const createdAt = normalizeChatTimestampMs(record.createdAt ?? existing?.created_at ?? now);
            if (ifAbsent) {
                try {
                    await conn.execute(`INSERT INTO chats (handle, char_dir, name, is_group, group_id, doc, updated_at, created_at)
                                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [p.handle, p.char_dir, p.name, p.is_group, p.group_id, doc, updatedAt, createdAt]);
                    return true;
                } catch (error) {
                    if (error.code === 'ER_DUP_ENTRY') return false;
                    throw error;
                }
            }
            await conn.execute(
                `INSERT INTO chats (handle, char_dir, name, is_group, group_id, doc, updated_at, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?) AS new
                 ON DUPLICATE KEY UPDATE doc = new.doc, updated_at = new.updated_at`,
                [p.handle, p.char_dir, p.name, p.is_group, p.group_id, doc, updatedAt, createdAt],
            );
        },
        async delete(key) {
            // FK CASCADE drops chat_states rows automatically when parent row goes.
            const p = chatKeyToParams(key);
            const [result] = await conn.execute(
                'DELETE FROM chats WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?',
                [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
            );
            return result.affectedRows > 0;
        },
        async list(filter) {
            const where = ['handle = ?'];
            const args = [filter.handle];
            if (typeof filter.charDir === 'string') {
                where.push('char_dir = ?');
                args.push(filter.charDir);
            }
            if (typeof filter.isGroup === 'boolean') {
                where.push('is_group = ?');
                args.push(filter.isGroup ? 1 : 0);
            }
            if (typeof filter.groupId === 'string') {
                where.push('group_id = ?');
                args.push(filter.groupId);
            }
            const orderClause = filter.orderBy === 'name' ? 'ORDER BY name ASC' : 'ORDER BY updated_at DESC';
            const [rows] = await conn.execute(
                `SELECT char_dir, name, is_group, group_id, updated_at, created_at
                 FROM chats WHERE ${where.join(' AND ')} ${orderClause}`,
                args,
            );
            const out = rows.map((row) => ({
                key: {
                    kind: 'chat',
                    handle: filter.handle,
                    charDir: row.char_dir,
                    name: row.name,
                    isGroup: !!row.is_group,
                    groupId: row.group_id || undefined,
                },
                header: undefined,
                body: undefined,
                integrity: undefined,
                updatedAt: normalizeChatTimestampMs(row.updated_at),
                createdAt: normalizeChatTimestampMs(row.created_at),
            }));
            if (filter.orderBy !== 'name') {
                out.sort((a, b) => b.updatedAt - a.updatedAt);
            }
            if (typeof filter.limit === 'number') return out.slice(0, filter.limit);
            return out;
        },
    });

    // Sidecar tx methods — direct on tx, matching SqliteTransaction surface.
    tx.hasChatResource = async chatKey => {
        const p = chatKeyToParams(chatKey);
        const [rows] = await conn.execute('SELECT 1 FROM chats WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?', [p.handle, p.char_dir, p.name, p.is_group, p.group_id]);
        return rows.length > 0;
    };

    tx.getChatState = async (chatKey, namespace, { required = false } = {}) => {
        const p = chatKeyToParams(chatKey);
        const [rows] = await conn.execute(
            `SELECT CAST(doc AS CHAR) AS doc FROM chat_states
             WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? AND namespace=?`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id, namespace],
        );
        const row = rows[0];
        if (!row) {
            if (required) throw new Error(`Cannot read enumerated chat state at ${chatLocation(chatKey, namespace)}: row is missing`);
            return null;
        }
        return parseChatJson(row.doc, chatLocation(chatKey, namespace));
    };

    tx.putChatState = async (chatKey, namespace, doc, { ifAbsent = false } = {}) => {
        const p = chatKeyToParams(chatKey);
        // Precheck parent exists so we raise a typed NotFoundError instead of
        // bubbling MySQL's raw FK error (ER_NO_REFERENCED_ROW_2).
        const [parentRows] = await conn.execute(
            'SELECT 1 FROM chats WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?',
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
        );
        if (!parentRows.length) {
            throw new NotFoundError('chat', {
                handle: chatKey.handle,
                charDir: chatKey.charDir,
                name: chatKey.name,
            });
        }
        if (ifAbsent) {
            try {
                await conn.execute(`INSERT INTO chat_states (handle, char_dir, name, is_group, group_id, namespace, doc)
                                    VALUES (?, ?, ?, ?, ?, ?, ?)`, [p.handle, p.char_dir, p.name, p.is_group, p.group_id, namespace, JSON.stringify(doc)]);
                return;
            } catch (error) {
                if (error.code === 'ER_DUP_ENTRY') throw new ConflictError('rename_target_exists', { ...chatKey, namespace });
                throw error;
            }
        }
        await conn.execute(
            `INSERT INTO chat_states (handle, char_dir, name, is_group, group_id, namespace, doc)
             VALUES (?, ?, ?, ?, ?, ?, ?) AS new
             ON DUPLICATE KEY UPDATE doc = new.doc`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id, namespace, JSON.stringify(doc)],
        );
    };

    tx.deleteChatState = async (chatKey, namespace) => {
        const p = chatKeyToParams(chatKey);
        const [result] = await conn.execute(
            `DELETE FROM chat_states
             WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? AND namespace=?`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id, namespace],
        );
        return result.affectedRows > 0;
    };

    tx.listChatStateNamespaces = async (chatKey) => {
        const p = chatKeyToParams(chatKey);
        const [rows] = await conn.execute(
            `SELECT namespace FROM chat_states
             WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
        );
        return rows.map((r) => r.namespace);
    };

    const params = key => { const p = chatKeyToParams(key); return [p.handle, p.char_dir, p.name, p.is_group, p.group_id]; };
    const insertOnly = async (sql, values) => {
        try { await conn.execute(sql, values); return true; } catch (error) {
            if (error.code === 'ER_DUP_ENTRY') return false;
            throw error;
        }
    };
    registerSqlChatMove(tx, {
        readParent: key => readRow(chatKeyToParams(key), { lock: true }),
        readStates: async key => (await conn.execute(`SELECT namespace, CAST(doc AS CHAR) AS doc FROM chat_states
            WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? FOR UPDATE`, params(key)))[0],
        insertParent: (key, row) => insertOnly(`INSERT INTO chats (handle, char_dir, name, is_group, group_id, doc, updated_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [...params(key), row.doc, row.updated_at, row.created_at]),
        insertState: (key, state) => insertOnly(`INSERT INTO chat_states (handle, char_dir, name, is_group, group_id, namespace, doc)
            VALUES (?, ?, ?, ?, ?, ?, ?)`, [...params(key), state.namespace, state.doc]),
        deleteParent: key => conn.execute('DELETE FROM chats WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?', params(key)),
    });
}

export function registerSettingsHandler(tx) {
    const conn = tx._conn;
    tx._handlers.set('settings', {
        async get(key) {
            const [rows] = await conn.execute('SELECT CAST(doc AS CHAR) AS doc FROM settings WHERE handle=?', [key.handle]);
            if (!rows.length) return null;
            const raw = rows[0].doc;
            return typeof raw === 'string' ? JSON.parse(raw) : raw;
        },
        async read(key) {
            const [rows] = await conn.execute('SELECT CAST(doc AS CHAR) AS doc FROM settings WHERE handle=?', [key.handle]);
            if (!rows.length) return { exists: false };
            const raw = rows[0].doc;
            const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
            return { exists: true, valid: true, value };
        },
        async getResourceField(key, segments) {
            const path = toSqlJsonPath(segments);
            const [rows] = await conn.execute(
                'SELECT JSON_TYPE(JSON_EXTRACT(doc, ?)) AS type, JSON_EXTRACT(doc, ?) AS value FROM settings WHERE handle=?',
                [path, path, key.handle],
            );
            if (!rows.length || rows[0].type == null) return { exists: false };
            const rawType = String(rows[0].type).toLowerCase();
            let value = rows[0].value;
            if (rawType === 'null') value = null;
            else if (rawType === 'boolean') value = value === true || value === 1 || value === '1' || value === 'true';
            else if (rawType === 'object' || rawType === 'array') {
                value = typeof value === 'string' ? JSON.parse(value) : value;
            } else if (rawType === 'integer' || rawType === 'double' || rawType === 'decimal') {
                value = Number(value);
            }
            const type = rawType === 'boolean' ? 'boolean'
                : (rawType === 'integer' || rawType === 'double' || rawType === 'decimal' ? 'number'
                    : (rawType === 'string' ? 'string' : rawType));
            return { exists: true, value, type };
        },
        async getResourceFieldType(key, segments) {
            const path = toSqlJsonPath(segments);
            const [rows] = await conn.execute(
                'SELECT JSON_TYPE(JSON_EXTRACT(doc, ?)) AS type FROM settings WHERE handle=?',
                [path, key.handle],
            );
            if (!rows.length || rows[0].type == null) return { exists: false };
            const raw = String(rows[0].type).toLowerCase();
            const type = raw === 'boolean' ? 'boolean'
                : (raw === 'integer' || raw === 'double' || raw === 'decimal' ? 'number'
                    : (raw === 'string' ? 'string' : raw));
            return { exists: true, type };
        },
        async put(key, record) {
            await conn.execute(
                `INSERT INTO settings (handle, doc, updated_at) VALUES (?, ?, ?) AS new
                 ON DUPLICATE KEY UPDATE doc = new.doc, updated_at = new.updated_at`,
                [key.handle, JSON.stringify(record.doc), Date.now()],
            );
        },
        async delete(key) {
            const [result] = await conn.execute('DELETE FROM settings WHERE handle=?', [key.handle]);
            return result.affectedRows > 0;
        },
        list() { throw new Error('MysqlTransaction.list: settings is a singleton'); },
    });
    tx.getResourceField = (key, segments) => tx._h('settings', 'getResourceField').getResourceField(key, segments);
    tx.getResourceFieldType = (key, segments) => tx._h('settings', 'getResourceFieldType').getResourceFieldType(key, segments);
}

function presetKeyToParams(key) {
    return { handle: key.handle, dir_key: key.dirKey, name: key.name };
}

export function registerPresetHandler(tx) {
    const conn = tx._conn;
    tx._handlers.set('preset', {
        async get(key) {
            const p = presetKeyToParams(key);
            const [rows] = await conn.execute(
                'SELECT doc FROM presets WHERE handle=? AND dir_key=? AND name=?',
                [p.handle, p.dir_key, p.name],
            );
            if (!rows.length) return null;
            const parsed = coerceJson(rows[0].doc);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw Object.assign(
                    new Error(`Unsupported preset document shape for ${p.dir_key}/${p.name}; expected an object`),
                    { code: 'PRESET_DOCUMENT_INVALID' },
                );
            }
            return parsed;
        },
        async read(key) {
            const p = presetKeyToParams(key);
            const [rows] = await conn.execute(
                'SELECT doc FROM presets WHERE handle=? AND dir_key=? AND name=?',
                [p.handle, p.dir_key, p.name],
            );
            if (!rows.length) return { exists: false };
            const parsed = coerceJson(rows[0].doc);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return { exists: true, valid: true, value: parsed };
            }
            return { exists: true, valid: false, detail: 'Preset document is not valid JSON.' };
        },
        async put(key, record) {
            assertSafeRepoNameShape(key.name, { field: 'preset.name' });
            const p = presetKeyToParams(key);
            await conn.execute(
                `INSERT INTO presets (handle, dir_key, name, doc, updated_at) VALUES (?, ?, ?, ?, ?) AS new
                 ON DUPLICATE KEY UPDATE doc = new.doc, updated_at = new.updated_at`,
                [p.handle, p.dir_key, p.name, JSON.stringify(record.doc), Date.now()],
            );
        },
        async delete(key) {
            const p = presetKeyToParams(key);
            // Cascade sidecars manually (no FK on preset_states; mirrors SQLite).
            await conn.execute(
                'DELETE FROM preset_states WHERE handle=? AND dir_key=? AND name=?',
                [p.handle, p.dir_key, p.name],
            );
            const [result] = await conn.execute(
                'DELETE FROM presets WHERE handle=? AND dir_key=? AND name=?',
                [p.handle, p.dir_key, p.name],
            );
            return result.affectedRows > 0;
        },
        async list(filter) {
            const [rows] = await conn.execute(
                'SELECT name FROM presets WHERE handle=? AND dir_key=? ORDER BY name ASC',
                [filter.handle, filter.dirKey],
            );
            return rows.map((row) => ({
                key: { kind: 'preset', handle: filter.handle, dirKey: filter.dirKey, name: row.name },
            }));
        },
    });

    tx.getPresetState = async (key, namespace) => {
        const p = presetKeyToParams(key);
        const [rows] = await conn.execute(
            'SELECT doc FROM preset_states WHERE handle=? AND dir_key=? AND name=? AND namespace=?',
            [p.handle, p.dir_key, p.name, namespace],
        );
        if (!rows.length) return null;
        const parsed = coerceJson(rows[0].doc);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw Object.assign(
                new Error(`Unsupported preset document shape for ${p.dir_key}/${p.name} [${namespace}]; expected an object`),
                { code: 'PRESET_DOCUMENT_INVALID' },
            );
        }
        return parsed;
    };

    tx.putPresetState = async (key, namespace, doc) => {
        const p = presetKeyToParams(key);
        // PERMISSIVE: no parent-exists precheck (matches FsTransaction and
        // SqliteTransaction; the schema's missing FK on preset_states is the
        // structural counterpart of this policy).
        await conn.execute(
            `INSERT INTO preset_states (handle, dir_key, name, namespace, doc) VALUES (?, ?, ?, ?, ?) AS new
             ON DUPLICATE KEY UPDATE doc = new.doc`,
            [p.handle, p.dir_key, p.name, namespace, JSON.stringify(doc)],
        );
    };

    tx.deletePresetState = async (key, namespace) => {
        const p = presetKeyToParams(key);
        const [result] = await conn.execute(
            'DELETE FROM preset_states WHERE handle=? AND dir_key=? AND name=? AND namespace=?',
            [p.handle, p.dir_key, p.name, namespace],
        );
        return result.affectedRows > 0;
    };

    tx.listPresetStateNamespaces = async (key) => {
        const p = presetKeyToParams(key);
        const [rows] = await conn.execute(
            'SELECT namespace FROM preset_states WHERE handle=? AND dir_key=? AND name=?',
            [p.handle, p.dir_key, p.name],
        );
        return rows.map((r) => r.namespace);
    };
    tx.listPresetStateRecords = async ({ handle, dirKey }) => {
        const [rows] = await conn.execute('SELECT name, namespace FROM preset_states WHERE handle=? AND dir_key=? ORDER BY name, namespace', [handle, dirKey]);
        return rows;
    };
}

export function registerWorldInfoHandler(tx) {
    const conn = tx._conn;

    async function listAllNames(handle) {
        const [rows] = await conn.execute('SELECT name FROM worlds WHERE handle=? ORDER BY name ASC', [handle]);
        return rows;
    }

    async function resolveCanonical(handle, requested, catalog) {
        if (catalog) return findNameMatch(catalog, requested) || null;
        const trimmed = String(requested || '').trim();
        if (!trimmed) return null;
        // Exact match first (cheap path: utf8mb4_bin makes WHERE name=? exact).
        const [exactRows] = await conn.execute(
            'SELECT name FROM worlds WHERE handle=? AND name=?',
            [handle, trimmed],
        );
        if (exactRows.length) return exactRows[0].name;
        // Tolerant fallback via normalizeLookupText (NFC + variation-selector strip).
        const all = await listAllNames(handle);
        return findNameMatch(all.map(row => row.name), trimmed) || null;
    }

    tx._handlers.set('world', {
        async get(key) {
            const canonical = await resolveCanonical(key.handle, key.name);
            if (canonical == null) return null;
            const [rows] = await conn.execute(
                'SELECT doc FROM worlds WHERE handle=? AND name=?',
                [key.handle, canonical],
            );
            if (!rows.length) return null;
            const parsed = coerceJson(rows[0].doc);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
            return parsed;
        },
        async read(key) {
            const canonical = await resolveCanonical(key.handle, key.name);
            if (canonical == null) return { exists: false };
            const [rows] = await conn.execute(
                'SELECT doc FROM worlds WHERE handle=? AND name=?',
                [key.handle, canonical],
            );
            if (!rows.length) return { exists: false };
            const parsed = coerceJson(rows[0].doc);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                return { exists: true, valid: false, canonical };
            }
            return { exists: true, valid: true, canonical, value: parsed, cacheEntry: null };
        },
        async put(key, record) {
            assertSafeRepoNameShape(key.name, { field: 'world.name' });
            // Match FS behavior: if a tolerant match exists under a different
            // name, overwrite THAT one (so users can't accidentally create a
            // visually-identical-but-byte-distinct duplicate).
            const canonical = await resolveCanonical(key.handle, key.name);
            const targetName = canonical ?? String(key.name || '').trim();
            if (!targetName) throw new Error(`world put: invalid name ${key.name}`);
            const revision = randomUUID();
            await conn.execute(
                `INSERT INTO worlds (handle, name, doc, updated_at, revision) VALUES (?, ?, ?, ?, ?) AS new
                 ON DUPLICATE KEY UPDATE doc = new.doc, updated_at = new.updated_at, revision = new.revision`,
                [key.handle, targetName, JSON.stringify(record.doc), Date.now(), revision],
            );
            return revision;
        },
        async delete(key, { expectedVersion, resolvedTarget } = {}) {
            const canonical = resolvedTarget === undefined ? await resolveCanonical(key.handle, key.name) : resolvedTarget?.locator ?? null;
            if (canonical == null) {
                if (expectedVersion !== undefined) throw new ConflictError('world_changed');
                return false;
            }
            const [result] = await conn.execute(
                'DELETE FROM worlds WHERE handle=? AND name=?' + (expectedVersion === undefined ? '' : ' AND revision=?'),
                expectedVersion === undefined ? [key.handle, canonical] : [key.handle, canonical, expectedVersion],
            );
            if (expectedVersion !== undefined && !result.affectedRows) throw new ConflictError('world_changed');
            return result.affectedRows > 0;
        },
        async list(filter) {
            const [rows] = await conn.execute(
                `SELECT name,
                        CASE WHEN JSON_TYPE(doc) = 'OBJECT' AND JSON_TYPE(JSON_EXTRACT(doc, '$.name')) = 'STRING'
                             THEN JSON_UNQUOTE(JSON_EXTRACT(doc, '$.name')) END AS display_name,
                        CASE WHEN JSON_TYPE(doc) = 'OBJECT' AND JSON_TYPE(JSON_EXTRACT(doc, '$.extensions')) = 'OBJECT'
                             THEN JSON_EXTRACT(doc, '$.extensions') END AS extensions
                 FROM worlds WHERE handle=? ORDER BY name ASC`,
                [filter.handle],
            );
            return rows.map((row) => {
                const candidateExt = row.extensions != null ? coerceJson(row.extensions) : null;
                const extensions = candidateExt && typeof candidateExt === 'object' && !Array.isArray(candidateExt)
                    ? candidateExt
                    : {};
                return {
                    key: { kind: 'world', handle: filter.handle, name: row.name },
                    name: row.display_name || row.name,
                    extensions,
                };
            });
        },
    });

    tx.listWorldNames = async (handle) => {
        const [rows] = await conn.execute(
            'SELECT name FROM worlds WHERE handle=? ORDER BY name ASC',
            [handle],
        );
        return rows.map((row) => row.name);
    };

    // Returns the canonical world name (no extension) — what WorldInfoRepo.get/save expect.
    tx.resolveWorldName = async (key) => resolveCanonical(key.handle, key.name);
    tx.captureWorldInfoIdentity = async handle => {
        const names = (await listAllNames(handle)).map(row => row.name);
        return {
            resolve: async requested => {
                const name = await resolveCanonical(handle, requested, names);
                return name === null ? null : { name, locator: name };
            },
            has: locator => names.includes(locator),
        };
    };
    tx.getWorldInfoVersion = async (key) => {
        const canonical = await resolveCanonical(key.handle, key.name);
        if (canonical == null) return null;
        const [rows] = await conn.execute('SELECT revision FROM worlds WHERE handle=? AND name=?', [key.handle, canonical]);
        return rows[0]?.revision ?? null;
    };
}

export function registerNamedDocHandler(tx) {
    const conn = tx._conn;
    tx._handlers.set('named-doc', {
        async get(key) {
            const [rows] = await conn.execute(
                'SELECT doc FROM named_docs WHERE handle=? AND bucket=? AND name=?',
                [key.handle, key.bucket, key.name],
            );
            if (!rows.length) return null;
            const parsed = coerceJson(rows[0].doc);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
            return parsed;
        },
        async read(key) {
            const [rows] = await conn.execute(
                'SELECT doc FROM named_docs WHERE handle=? AND bucket=? AND name=?',
                [key.handle, key.bucket, key.name],
            );
            if (!rows.length) return { exists: false };
            const parsed = coerceJson(rows[0].doc);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return { exists: true, valid: true, value: parsed };
            }
            return { exists: true, valid: false, detail: 'Document is not valid JSON.' };
        },
        async put(key, record) {
            assertSafeRepoNameShape(key.name, { field: 'named-doc.name' });
            await conn.execute(
                `INSERT INTO named_docs (handle, bucket, name, doc, updated_at) VALUES (?, ?, ?, ?, ?) AS new
                 ON DUPLICATE KEY UPDATE doc = new.doc, updated_at = new.updated_at`,
                [key.handle, key.bucket, key.name, JSON.stringify(record.doc), Date.now()],
            );
        },
        async delete(key) {
            const [result] = await conn.execute(
                'DELETE FROM named_docs WHERE handle=? AND bucket=? AND name=?',
                [key.handle, key.bucket, key.name],
            );
            return result.affectedRows > 0;
        },
        async list(filter) {
            const [rows] = await conn.execute(
                'SELECT name FROM named_docs WHERE handle=? AND bucket=? ORDER BY name ASC',
                [filter.handle, filter.bucket],
            );
            return rows.map((row) => ({
                key: {
                    kind: 'named-doc',
                    handle: filter.handle,
                    bucket: filter.bucket,
                    name: row.name,
                },
            }));
        },
    });
}

function groupKeyToParams(key) {
    return { handle: key.handle, id: String(key.id ?? '') };
}

export function registerGroupHandler(tx) {
    const conn = tx._conn;

    async function readRow(p) {
        const [rows] = await conn.execute(
            'SELECT doc, created_at FROM groups_table WHERE handle=? AND id=?',
            [p.handle, p.id],
        );
        return rows[0] || null;
    }

    tx._handlers.set('group', {
        async get(key) {
            const p = groupKeyToParams(key);
            const row = await readRow(p);
            if (!row) return null;
            const parsed = coerceJson(row.doc);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
            return parsed;
        },
        async put(key, record) {
            assertSafeRepoNameShape(key.id, { field: 'group.id' });
            const p = groupKeyToParams(key);
            if (!p.id) throw new Error(`group put: invalid id ${key.id}`);
            // Preserve existing created_at on overwrite; freshly set on first insert.
            const existing = await readRow(p);
            const now = Date.now();
            const updatedAt = record.updatedAt ?? now;
            const createdAt = record.createdAt ?? existing?.created_at ?? now;
            await conn.execute(
                `INSERT INTO groups_table (handle, id, doc, updated_at, created_at) VALUES (?, ?, ?, ?, ?) AS new
                 ON DUPLICATE KEY UPDATE doc = new.doc, updated_at = new.updated_at`,
                [p.handle, p.id, JSON.stringify(record.doc), updatedAt, createdAt],
            );
        },
        async delete(key) {
            const p = groupKeyToParams(key);
            const [result] = await conn.execute(
                'DELETE FROM groups_table WHERE handle=? AND id=?',
                [p.handle, p.id],
            );
            return result.affectedRows > 0;
        },
        async list(filter) {
            const [rows] = await conn.execute(
                'SELECT id FROM groups_table WHERE handle=? ORDER BY id ASC',
                [filter.handle],
            );
            return rows.map((row) => ({
                key: { kind: 'group', handle: filter.handle, id: row.id },
            }));
        },
    });

    // Composite read for /all — mirrors FsTransaction.listGroupsWithChatStats.
    // chat_size note: SQLite uses length(doc) which returns the JSON text
    // length. In MySQL the equivalent is LENGTH(CAST(doc AS CHAR)) — but
    // MySQL re-serializes JSON with extra whitespace (e.g. "a": 1 vs "a":1),
    // so the integer differs from both SQLite's length() and the original
    // JSON.stringify length. The frontend treats chat_size as a rough size
    // indicator only (not load-bearing), so the divergence is documented
    // and accepted (sqlite-engine-transaction.js comments same caveat).
    tx.listGroupsWithChatStats = async (filter) => {
        const [groupRows] = await conn.execute(
            'SELECT id, doc, created_at FROM groups_table WHERE handle=? ORDER BY id ASC',
            [filter.handle],
        );
        const [chatRows] = await conn.execute(
            `SELECT group_id, updated_at, OCTET_LENGTH(CAST(doc AS CHAR)) AS doc_len
             FROM chats WHERE handle=? AND is_group=1`,
            [filter.handle],
        );
        const chatByGroupId = new Map();
        for (const c of chatRows) {
            const arr = chatByGroupId.get(c.group_id);
            if (arr) arr.push(c);
            else chatByGroupId.set(c.group_id, [c]);
        }
        const out = [];
        for (const row of groupRows) {
            const group = coerceJson(row.doc);
            if (!group || typeof group !== 'object' || Array.isArray(group)) continue;
            // Prefer doc.date_added (set by GroupRepo.save on first write)
            // so the value survives FS↔DB migration. Fall back to row.created_at
            // for groups created before the GroupRepo started stamping date_added.
            const docDateAdded = (typeof group.date_added === 'number' && Number.isFinite(group.date_added))
                ? group.date_added
                : null;
            group.date_added = docDateAdded ?? row.created_at;
            group.create_date = new Date(group.date_added).toISOString();
            let chat_size = 0;
            let date_last_chat = 0;
            if (Array.isArray(group.chats)) {
                const memberChats = new Set(
                    group.chats
                        .map((id) => String(id ?? '').trim().replace(/\.jsonl$/i, ''))
                        .filter(Boolean),
                );
                for (const chatId of memberChats) {
                    const matches = chatByGroupId.get(chatId);
                    if (!matches) continue;
                    for (const c of matches) {
                        chat_size += Number(c.doc_len) || 0;
                        const updatedAtMs = normalizeChatTimestampMs(c.updated_at);
                        if (updatedAtMs > date_last_chat) date_last_chat = updatedAtMs;
                    }
                }
            }
            group.date_last_chat = date_last_chat;
            group.chat_size = chat_size;
            out.push(group);
        }
        return out;
    };
}

export function registerStatsHandler(tx) {
    const conn = tx._conn;
    tx._handlers.set('stats', {
        async get(key) {
            const [rows] = await conn.execute('SELECT doc FROM stats WHERE handle=?', [key.handle]);
            if (!rows.length) return null;
            return coerceJson(rows[0].doc);
        },
        async put(key, record) {
            await conn.execute(
                `INSERT INTO stats (handle, doc, updated_at) VALUES (?, ?, ?) AS new
                 ON DUPLICATE KEY UPDATE doc = new.doc, updated_at = new.updated_at`,
                [key.handle, JSON.stringify(record.doc), Date.now()],
            );
        },
        async delete(key) {
            const [result] = await conn.execute('DELETE FROM stats WHERE handle=?', [key.handle]);
            return result.affectedRows > 0;
        },
        list() { throw new Error('MysqlTransaction.list: stats is a singleton'); },
    });
}
