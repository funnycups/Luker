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
import { jsonTypeOf } from './json-value.js';
import { randomUUID } from 'node:crypto';
import { findNameMatch } from '../../util.js';

export class SqliteTransaction {
    constructor({
        db,
        handle,
        directoriesByHandle,
        settingsCache = null,
        getSettingsWriteEpoch = null,
        presetCache = null,
        getPresetWriteEpoch = null,
    }) {
        this._db = db;
        this._handle = handle;
        this._directoriesByHandle = directoriesByHandle;
        this._settingsCache = settingsCache;
        this._getSettingsWriteEpoch = getSettingsWriteEpoch;
        this._settingsMutated = false;
        this._presetCache = presetCache;
        this._getPresetWriteEpoch = getPresetWriteEpoch;
        this._mutatedPresetKeys = new Set();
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
        if (!h) throw new Error(`SqliteTransaction.${method}: unsupported kind ${kind}`);
        return h;
    }

    async getResource(key)       { return this._h(key.kind, 'getResource').get(key); }
    async readResource(key)      { return this._h(key.kind, 'readResource').read(key); }
    async putResource(key, rec)  { return this._h(key.kind, 'putResource').put(key, rec); }
    async deleteResource(key, options) { return this._h(key.kind, 'deleteResource').delete(key, options); }
    async listResources(filter)  { return this._h(filter.kind, 'listResources').list(filter); }

    async putResourceIfMatch(key, expectedIntegrity, record) {
        if (key.kind === 'chat' && expectedIntegrity === null) {
            return { updated: this._h('chat', 'putResourceIfMatch').put(key, record, { ifAbsent: true }) };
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

function chatKeyToParams(key) {
    // Group-chat parity with FsTransaction: the FS handler resolves group chat paths via
    // `groupId ?? name`, so callers may pass only one of the two. Mirror that here by
    // back-filling each from the other before binding to SQL — otherwise stored rows
    // (which always have both populated) won't match a later lookup that drops one side.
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
    const db = tx._db;
    const stmt = {
        get: db.prepare(`SELECT doc, integrity, updated_at, created_at
                         FROM chats WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?`),
        upsert: db.prepare(`INSERT INTO chats (handle, char_dir, name, is_group, group_id, doc, updated_at, created_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                            ON CONFLICT(handle, char_dir, name, is_group, group_id) DO UPDATE SET
                                doc = excluded.doc, updated_at = excluded.updated_at`),
        insert: db.prepare(`INSERT INTO chats (handle, char_dir, name, is_group, group_id, doc, updated_at, created_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                            ON CONFLICT(handle, char_dir, name, is_group, group_id) DO NOTHING`),
        del: db.prepare('DELETE FROM chats WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?'),
        countMatchingParent: db.prepare(`SELECT 1 FROM chats
                                         WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?`),
        getSidecar: db.prepare(`SELECT doc FROM chat_states
                                WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? AND namespace=?`),
        upsertSidecar: db.prepare(`INSERT INTO chat_states (handle, char_dir, name, is_group, group_id, namespace, doc)
                                    VALUES (?, ?, ?, ?, ?, ?, ?)
                                    ON CONFLICT(handle, char_dir, name, is_group, group_id, namespace)
                                        DO UPDATE SET doc = excluded.doc`),
        insertSidecar: db.prepare(`INSERT INTO chat_states (handle, char_dir, name, is_group, group_id, namespace, doc)
                                   VALUES (?, ?, ?, ?, ?, ?, ?)
                                   ON CONFLICT(handle, char_dir, name, is_group, group_id, namespace) DO NOTHING`),
        delSidecar: db.prepare(`DELETE FROM chat_states
                                WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? AND namespace=?`),
        listSidecars: db.prepare(`SELECT namespace FROM chat_states
                                  WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?`),
    };

    tx._handlers.set('chat', {
        get(key) {
            const p = chatKeyToParams(key);
            const row = stmt.get.get(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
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
        put(key, record, { ifAbsent = false } = {}) {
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
            const existing = stmt.get.get(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
            const now = Date.now();
            const updatedAt = normalizeChatTimestampMs(record.updatedAt ?? now);
            const createdAt = normalizeChatTimestampMs(record.createdAt ?? existing?.created_at ?? now);
            if (ifAbsent) return stmt.insert.run(p.handle, p.char_dir, p.name, p.is_group, p.group_id, doc, updatedAt, createdAt).changes > 0;
            stmt.upsert.run(p.handle, p.char_dir, p.name, p.is_group, p.group_id, doc, updatedAt, createdAt);
        },
        delete(key) {
            // FK CASCADE drops chat_states rows automatically when parent row goes.
            const p = chatKeyToParams(key);
            const result = stmt.del.run(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
            return result.changes > 0;
        },
        list(filter) {
            // Build the WHERE clause dynamically — sqlite handles this fine
            // without prepared-statement caching since the contracts run once
            // per query shape. Filters: charDir, isGroup, groupId, limit, orderBy.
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
            const orderClause = filter.orderBy === 'name'
                ? 'ORDER BY name ASC'
                : 'ORDER BY updated_at DESC';
            const sql = `SELECT char_dir, name, is_group, group_id, updated_at, created_at
                         FROM chats WHERE ${where.join(' AND ')} ${orderClause}`;
            const rows = db.prepare(sql).all(...args);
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

    // Sidecar tx methods — direct on tx, matching FsTransaction surface.
    tx.hasChatResource = chatKey => {
        const p = chatKeyToParams(chatKey);
        return !!stmt.countMatchingParent.get(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
    };

    tx.getChatState = (chatKey, namespace, { required = false } = {}) => {
        const p = chatKeyToParams(chatKey);
        const row = stmt.getSidecar.get(p.handle, p.char_dir, p.name, p.is_group, p.group_id, namespace);
        if (!row) {
            if (required) throw new Error(`Cannot read enumerated chat state at ${chatLocation(chatKey, namespace)}: row is missing`);
            return null;
        }
        return parseChatJson(row.doc, chatLocation(chatKey, namespace));
    };

    tx.putChatState = (chatKey, namespace, doc, { ifAbsent = false } = {}) => {
        const p = chatKeyToParams(chatKey);
        // Precheck parent exists so we raise a typed NotFoundError instead of
        // bubbling SQLite's raw "FOREIGN KEY constraint failed".
        const parent = stmt.countMatchingParent.get(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
        if (!parent) {
            throw new NotFoundError('chat', {
                handle: chatKey.handle,
                charDir: chatKey.charDir,
                name: chatKey.name,
            });
        }
        const result = (ifAbsent ? stmt.insertSidecar : stmt.upsertSidecar).run(p.handle, p.char_dir, p.name, p.is_group, p.group_id, namespace, JSON.stringify(doc));
        if (ifAbsent && result.changes === 0) throw new ConflictError('rename_target_exists', { ...chatKey, namespace });
    };

    tx.deleteChatState = (chatKey, namespace) => {
        const p = chatKeyToParams(chatKey);
        const result = stmt.delSidecar.run(p.handle, p.char_dir, p.name, p.is_group, p.group_id, namespace);
        return result.changes > 0;
    };

    tx.listChatStateNamespaces = (chatKey) => {
        const p = chatKeyToParams(chatKey);
        return stmt.listSidecars.all(p.handle, p.char_dir, p.name, p.is_group, p.group_id).map((r) => r.namespace);
    };

    const params = key => { const p = chatKeyToParams(key); return [p.handle, p.char_dir, p.name, p.is_group, p.group_id]; };
    const moveStates = db.prepare('SELECT namespace, doc FROM chat_states WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?');
    registerSqlChatMove(tx, {
        readParent: key => stmt.get.get(...params(key)) ?? null,
        readStates: key => moveStates.all(...params(key)),
        insertParent: (key, row) => stmt.insert.run(...params(key), row.doc, row.updated_at, row.created_at).changes > 0,
        insertState: (key, state) => stmt.insertSidecar.run(...params(key), state.namespace, state.doc).changes > 0,
        deleteParent: key => stmt.del.run(...params(key)),
    });
}

export function registerSettingsHandler(tx) {
    const db = tx._db;
    const stmt = {
        get: db.prepare('SELECT doc FROM settings WHERE handle = ?'),
        field: db.prepare('SELECT json_type(doc, ?) AS type, json_extract(doc, ?) AS value FROM settings WHERE handle = ?'),
        fieldType: db.prepare('SELECT json_type(doc, ?) AS type FROM settings WHERE handle = ?'),
        upsert: db.prepare(`INSERT INTO settings (handle, doc, updated_at) VALUES (?, ?, ?)
                            ON CONFLICT(handle) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`),
        del: db.prepare('DELETE FROM settings WHERE handle = ?'),
    };
    function readSettingsCacheEntry(handle) {
        if (!tx._settingsCache || tx._settingsMutated) {
            const row = stmt.get.get(handle);
            if (!row) return null;
            try {
                return { value: JSON.parse(row.doc), cacheEntry: null };
            } catch (err) {
                throw new SyntaxError(`Corrupt settings JSON for handle "${handle}": ${err.message}`, { cause: err });
            }
        }
        const dataVersion = db.pragma('data_version', { simple: true });
        const writeEpoch = tx._getSettingsWriteEpoch ? tx._getSettingsWriteEpoch() : 0;
        const cached = tx._settingsCache.get(handle);
        if (cached && cached.dataVersion === dataVersion && cached.writeEpoch === writeEpoch) {
            return cached;
        }
        const row = stmt.get.get(handle);
        if (!row) {
            tx._settingsCache.delete(handle);
            return null;
        }
        let value;
        try {
            value = JSON.parse(row.doc);
        } catch (err) {
            tx._settingsCache.delete(handle);
            throw new SyntaxError(`Corrupt settings JSON for handle "${handle}": ${err.message}`, { cause: err });
        }
        return tx._settingsCache.store(handle, { dataVersion, writeEpoch, value });
    }

    function walkObjectField(doc, segments) {
        let current = doc;
        let parentType;
        for (const segment of segments) {
            if (current === null || typeof current !== 'object' || Array.isArray(current)
                || !Object.prototype.hasOwnProperty.call(current, segment)) {
                return { exists: false };
            }
            parentType = jsonTypeOf(current);
            current = current[segment];
        }
        return { exists: true, value: current, type: jsonTypeOf(current), parentType };
    }

    tx._handlers.set('settings', {
        get(key) {
            const row = stmt.get.get(key.handle);
            if (!row) return null;
            try {
                return JSON.parse(row.doc);
            } catch (err) {
                throw new SyntaxError(`Corrupt settings JSON for handle "${key.handle}": ${err.message}`, { cause: err });
            }
        },
        read(key) {
            const entry = readSettingsCacheEntry(key.handle);
            if (!entry) return { exists: false };
            return { exists: true, valid: true, value: entry.value, cacheEntry: entry.cacheEntry };
        },
        getResourceField(key, segments) {
            if (tx._settingsCache && !tx._settingsMutated) {
                const entry = readSettingsCacheEntry(key.handle);
                if (!entry) return { exists: false };
                const resolved = walkObjectField(entry.value, segments);
                if (!resolved.exists) return { exists: false };
                return { ...resolved, cacheEntry: entry.cacheEntry };
            }
            const path = toSqlJsonPath(segments);
            const row = stmt.field.get(path, path, key.handle);
            if (!row || row.type == null) return { exists: false };
            let value = row.value;
            if (row.type === 'null') value = null;
            else if (row.type === 'true') value = true;
            else if (row.type === 'false') value = false;
            else if (row.type === 'object' || row.type === 'array') value = JSON.parse(value);
            const type = row.type === 'true' || row.type === 'false'
                ? 'boolean'
                : (row.type === 'integer' || row.type === 'real'
                    ? 'number'
                    : (row.type === 'text' ? 'string' : row.type));
            return { exists: true, value, type };
        },
        getResourceFieldType(key, segments) {
            if (tx._settingsCache && !tx._settingsMutated) {
                const entry = readSettingsCacheEntry(key.handle);
                if (!entry) return { exists: false };
                const resolved = walkObjectField(entry.value, segments);
                if (!resolved.exists) return { exists: false };
                return { exists: true, type: resolved.type };
            }
            const path = toSqlJsonPath(segments);
            const row = stmt.fieldType.get(path, key.handle);
            if (!row || row.type == null) return { exists: false };
            const type = row.type === 'true' || row.type === 'false'
                ? 'boolean'
                : (row.type === 'integer' || row.type === 'real'
                    ? 'number'
                    : (row.type === 'text' ? 'string' : row.type));
            return { exists: true, type };
        },
        put(key, record) {
            stmt.upsert.run(key.handle, JSON.stringify(record.doc), Date.now());
            tx._settingsMutated = true;
        },
        delete(key) {
            const result = stmt.del.run(key.handle);
            if (result.changes > 0) {
                tx._settingsMutated = true;
            }
            return result.changes > 0;
        },
        list() { throw new Error('SqliteTransaction.list: settings is a singleton'); },
    });
    tx.getResourceField = (key, segments) => tx._h('settings', 'getResourceField').getResourceField(key, segments);
    tx.getResourceFieldType = (key, segments) => tx._h('settings', 'getResourceFieldType').getResourceFieldType(key, segments);
}

function presetKeyToParams(key) {
    return { handle: key.handle, dir_key: key.dirKey, name: key.name };
}

function presetCacheKey(p) {
    return `${p.handle}\0${p.dir_key}\0${p.name}`;
}

export function registerPresetHandler(tx) {
    const db = tx._db;
    const stmt = {
        get: db.prepare('SELECT doc FROM presets WHERE handle=? AND dir_key=? AND name=?'),
        upsert: db.prepare(`INSERT INTO presets (handle, dir_key, name, doc, updated_at) VALUES (?, ?, ?, ?, ?)
                            ON CONFLICT(handle, dir_key, name) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`),
        del: db.prepare('DELETE FROM presets WHERE handle=? AND dir_key=? AND name=?'),
        list: db.prepare('SELECT name FROM presets WHERE handle=? AND dir_key=? ORDER BY name ASC'),
        // Cascading sidecar delete on preset delete is manual (no FK).
        delSidecarsForPreset: db.prepare('DELETE FROM preset_states WHERE handle=? AND dir_key=? AND name=?'),
        getSidecar: db.prepare('SELECT doc FROM preset_states WHERE handle=? AND dir_key=? AND name=? AND namespace=?'),
        upsertSidecar: db.prepare(`INSERT INTO preset_states (handle, dir_key, name, namespace, doc) VALUES (?, ?, ?, ?, ?)
                                    ON CONFLICT(handle, dir_key, name, namespace) DO UPDATE SET doc = excluded.doc`),
        delSidecar: db.prepare('DELETE FROM preset_states WHERE handle=? AND dir_key=? AND name=? AND namespace=?'),
        listSidecars: db.prepare('SELECT namespace FROM preset_states WHERE handle=? AND dir_key=? AND name=?'),
    };
    function readPresetCacheEntry(p) {
        const cacheKey = presetCacheKey(p);
        if (!tx._presetCache || tx._mutatedPresetKeys.has(cacheKey)) {
            const row = stmt.get.get(p.handle, p.dir_key, p.name);
            if (!row) return { exists: false };
            try {
                const parsed = JSON.parse(row.doc);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    return { exists: true, valid: true, value: parsed, cacheEntry: null };
                }
                return { exists: true, valid: false, detail: 'Preset document is not valid JSON.' };
            } catch {
                return { exists: true, valid: false, detail: 'Preset document is not valid JSON.' };
            }
        }
        const dataVersion = db.pragma('data_version', { simple: true });
        const writeEpoch = tx._getPresetWriteEpoch ? tx._getPresetWriteEpoch() : 0;
        const cached = tx._presetCache.get(cacheKey);
        if (cached && cached.dataVersion === dataVersion && cached.writeEpoch === writeEpoch) {
            return { exists: true, valid: true, value: cached.value, cacheEntry: cached.cacheEntry };
        }
        const row = stmt.get.get(p.handle, p.dir_key, p.name);
        if (!row) {
            tx._presetCache.delete(cacheKey);
            return { exists: false };
        }
        let parsed;
        try {
            parsed = JSON.parse(row.doc);
        } catch {
            tx._presetCache.delete(cacheKey);
            return { exists: true, valid: false, detail: 'Preset document is not valid JSON.' };
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            tx._presetCache.delete(cacheKey);
            return { exists: true, valid: false, detail: 'Preset document is not valid JSON.' };
        }
        const stored = tx._presetCache.store(cacheKey, { dataVersion, writeEpoch, value: parsed });
        return { exists: true, valid: true, value: stored.value, cacheEntry: stored.cacheEntry };
    }
    tx._handlers.set('preset', {
        get(key) {
            const p = presetKeyToParams(key);
            const row = stmt.get.get(p.handle, p.dir_key, p.name);
            if (!row) return null;
            let parsed;
            try {
                parsed = JSON.parse(row.doc);
            } catch {
                throw Object.assign(
                    new Error(`Invalid preset JSON for ${p.dir_key}/${p.name}; restore or import this resource`),
                    { code: 'PRESET_DOCUMENT_INVALID' },
                );
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw Object.assign(
                    new Error(`Unsupported preset document shape for ${p.dir_key}/${p.name}; expected an object`),
                    { code: 'PRESET_DOCUMENT_INVALID' },
                );
            }
            return parsed;
        },
        read(key) {
            return readPresetCacheEntry(presetKeyToParams(key));
        },
        put(key, record) {
            assertSafeRepoNameShape(key.name, { field: 'preset.name' });
            const p = presetKeyToParams(key);
            stmt.upsert.run(p.handle, p.dir_key, p.name, JSON.stringify(record.doc), Date.now());
            tx._mutatedPresetKeys.add(presetCacheKey(p));
        },
        delete(key) {
            const p = presetKeyToParams(key);
            // Cascade sidecars manually (no FK).
            stmt.delSidecarsForPreset.run(p.handle, p.dir_key, p.name);
            const result = stmt.del.run(p.handle, p.dir_key, p.name);
            if (result.changes > 0) {
                tx._mutatedPresetKeys.add(presetCacheKey(p));
            }
            return result.changes > 0;
        },
        list(filter) {
            const rows = stmt.list.all(filter.handle, filter.dirKey);
            return rows.map((row) => ({
                key: { kind: 'preset', handle: filter.handle, dirKey: filter.dirKey, name: row.name },
            }));
        },
    });

    tx.getPresetState = (key, namespace) => {
        const p = presetKeyToParams(key);
        const row = stmt.getSidecar.get(p.handle, p.dir_key, p.name, namespace);
        if (!row) return null;
        let parsed;
        try {
            parsed = JSON.parse(row.doc);
        } catch {
            throw Object.assign(
                new Error(`Invalid preset JSON for ${p.dir_key}/${p.name} [${namespace}]; restore or import this resource`),
                { code: 'PRESET_DOCUMENT_INVALID' },
            );
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw Object.assign(
                new Error(`Unsupported preset document shape for ${p.dir_key}/${p.name} [${namespace}]; expected an object`),
                { code: 'PRESET_DOCUMENT_INVALID' },
            );
        }
        return parsed;
    };

    tx.putPresetState = (key, namespace, doc) => {
        const p = presetKeyToParams(key);
        // PERMISSIVE: no parent-exists precheck (matches the FS behavior).
        stmt.upsertSidecar.run(p.handle, p.dir_key, p.name, namespace, JSON.stringify(doc));
    };

    tx.deletePresetState = (key, namespace) => {
        const p = presetKeyToParams(key);
        const result = stmt.delSidecar.run(p.handle, p.dir_key, p.name, namespace);
        return result.changes > 0;
    };

    tx.listPresetStateNamespaces = (key) => {
        const p = presetKeyToParams(key);
        return stmt.listSidecars.all(p.handle, p.dir_key, p.name).map((r) => r.namespace);
    };
    tx.listPresetStateRecords = ({ handle, dirKey }) => db.prepare('SELECT name, namespace FROM preset_states WHERE handle=? AND dir_key=? ORDER BY name, namespace').all(handle, dirKey);
}

export function registerWorldInfoHandler(tx) {
    const db = tx._db;
    const stmt = {
        get: db.prepare('SELECT doc FROM worlds WHERE handle=? AND name=?'),
        upsert: db.prepare(`INSERT INTO worlds (handle, name, doc, updated_at, revision) VALUES (?, ?, ?, ?, ?)
                            ON CONFLICT(handle, name) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at, revision = excluded.revision`),
        del: db.prepare('DELETE FROM worlds WHERE handle=? AND name=?'),
        delIfMatch: db.prepare('DELETE FROM worlds WHERE handle=? AND name=? AND revision=?'),
        version: db.prepare('SELECT revision FROM worlds WHERE handle=? AND name=?'),
        listNames: db.prepare('SELECT name FROM worlds WHERE handle=? ORDER BY name ASC'),
        list: db.prepare(`SELECT name,
                                 CASE WHEN json_valid(doc) THEN CASE WHEN json_type(doc) = 'object' AND json_type(doc, '$.name') = 'text'
                                      THEN json_extract(doc, '$.name') END END AS display_name,
                                 CASE WHEN json_valid(doc) THEN CASE WHEN json_type(doc) = 'object' AND json_type(doc, '$.extensions') = 'object'
                                      THEN json_extract(doc, '$.extensions') END END AS extensions
                          FROM worlds WHERE handle=? ORDER BY name ASC`),
    };

    function resolveCanonical(handle, requested, catalog = stmt.listNames.all(handle).map(row => row.name)) {
        return findNameMatch(catalog, requested) || null;
    }

    tx._handlers.set('world', {
        get(key) {
            const canonical = resolveCanonical(key.handle, key.name);
            if (canonical == null) return null;
            const row = stmt.get.get(key.handle, canonical);
            if (!row) return null;
            try {
                const parsed = JSON.parse(row.doc);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
                return parsed;
            } catch { return null; }
        },
        read(key) {
            const canonical = resolveCanonical(key.handle, key.name);
            if (canonical == null) return { exists: false };
            const row = stmt.get.get(key.handle, canonical);
            if (!row) return { exists: false };
            let parsed;
            try {
                parsed = JSON.parse(row.doc);
            } catch {
                return { exists: true, valid: false, canonical };
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                return { exists: true, valid: false, canonical };
            }
            return { exists: true, valid: true, canonical, value: parsed, cacheEntry: null };
        },
        put(key, record) {
            assertSafeRepoNameShape(key.name, { field: 'world.name' });
            // Match FS behavior: if a tolerant match exists under a different name, overwrite THAT one.
            const canonical = resolveCanonical(key.handle, key.name);
            const targetName = canonical ?? String(key.name || '').trim();
            if (!targetName) throw new Error(`world put: invalid name ${key.name}`);
            const revision = randomUUID();
            stmt.upsert.run(key.handle, targetName, JSON.stringify(record.doc), Date.now(), revision);
            return revision;
        },
        delete(key, { expectedVersion, resolvedTarget } = {}) {
            const canonical = resolvedTarget === undefined ? resolveCanonical(key.handle, key.name) : resolvedTarget?.locator ?? null;
            if (canonical == null) {
                if (expectedVersion !== undefined) throw new ConflictError('world_changed');
                return false;
            }
            const result = expectedVersion === undefined
                ? stmt.del.run(key.handle, canonical)
                : stmt.delIfMatch.run(key.handle, canonical, expectedVersion);
            if (expectedVersion !== undefined && !result.changes) throw new ConflictError('world_changed');
            return result.changes > 0;
        },
        list(filter) {
            const rows = stmt.list.all(filter.handle);
            return rows.map((row) => {
                let extensions = {};
                if (row.extensions != null) {
                    const candidateExt = JSON.parse(row.extensions);
                    if (candidateExt && typeof candidateExt === 'object' && !Array.isArray(candidateExt)) {
                        extensions = candidateExt;
                    }
                }
                return {
                    key: { kind: 'world', handle: filter.handle, name: row.name },
                    name: row.display_name || row.name,
                    extensions,
                };
            });
        },
    });

    tx.listWorldNames = (handle) => stmt.listNames.all(handle).map((row) => row.name);

    // Returns the canonical world name (no extension) — what WorldInfoRepo.get/save expect.
    tx.resolveWorldName = (key) => resolveCanonical(key.handle, key.name);
    tx.captureWorldInfoIdentity = handle => {
        const names = stmt.listNames.all(handle).map(row => row.name);
        return {
            resolve: requested => {
                const name = resolveCanonical(handle, requested, names);
                return name === null ? null : { name, locator: name };
            },
            has: locator => names.includes(locator),
        };
    };
    tx.getWorldInfoVersion = (key) => {
        const canonical = resolveCanonical(key.handle, key.name);
        return canonical == null ? null : stmt.version.get(key.handle, canonical)?.revision ?? null;
    };
}

export function registerNamedDocHandler(tx) {
    const db = tx._db;
    const stmt = {
        get: db.prepare('SELECT doc FROM named_docs WHERE handle=? AND bucket=? AND name=?'),
        upsert: db.prepare(`INSERT INTO named_docs (handle, bucket, name, doc, updated_at) VALUES (?, ?, ?, ?, ?)
                            ON CONFLICT(handle, bucket, name) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`),
        del: db.prepare('DELETE FROM named_docs WHERE handle=? AND bucket=? AND name=?'),
        list: db.prepare('SELECT name FROM named_docs WHERE handle=? AND bucket=? ORDER BY name ASC'),
    };
    tx._handlers.set('named-doc', {
        get(key) {
            const row = stmt.get.get(key.handle, key.bucket, key.name);
            if (!row) return null;
            try {
                const parsed = JSON.parse(row.doc);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
                return parsed;
            } catch { return null; }
        },
        read(key) {
            const row = stmt.get.get(key.handle, key.bucket, key.name);
            if (!row) return { exists: false };
            try {
                const parsed = JSON.parse(row.doc);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    return { exists: true, valid: true, value: parsed };
                }
                return { exists: true, valid: false, detail: 'Document is not valid JSON.' };
            } catch {
                return { exists: true, valid: false, detail: 'Document is not valid JSON.' };
            }
        },
        put(key, record) {
            assertSafeRepoNameShape(key.name, { field: 'named-doc.name' });
            stmt.upsert.run(key.handle, key.bucket, key.name, JSON.stringify(record.doc), Date.now());
        },
        delete(key) {
            const result = stmt.del.run(key.handle, key.bucket, key.name);
            return result.changes > 0;
        },
        list(filter) {
            const rows = stmt.list.all(filter.handle, filter.bucket);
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
    const db = tx._db;
    const stmt = {
        get: db.prepare('SELECT doc, created_at FROM groups_table WHERE handle=? AND id=?'),
        upsert: db.prepare(`INSERT INTO groups_table (handle, id, doc, updated_at, created_at) VALUES (?, ?, ?, ?, ?)
                            ON CONFLICT(handle, id) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`),
        del: db.prepare('DELETE FROM groups_table WHERE handle=? AND id=?'),
        list: db.prepare('SELECT id FROM groups_table WHERE handle=? ORDER BY id ASC'),
        listWithDoc: db.prepare('SELECT id, doc, created_at FROM groups_table WHERE handle=? ORDER BY id ASC'),
        // chat_size in FS mode is fs.statSync().size of the .jsonl file. We have no
        // file here — best available proxy is length() of the serialized JSON doc.
        // The numbers DO NOT match FS; the frontend uses chat_size as a rough size
        // indicator only (not load-bearing).
        listGroupChats: db.prepare(`SELECT group_id, updated_at, octet_length(doc) AS doc_len
                                    FROM chats WHERE handle=? AND is_group=1`),
    };

    tx._handlers.set('group', {
        get(key) {
            const p = groupKeyToParams(key);
            const row = stmt.get.get(p.handle, p.id);
            if (!row) return null;
            try {
                const parsed = JSON.parse(row.doc);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
                return parsed;
            } catch { return null; }
        },
        put(key, record) {
            assertSafeRepoNameShape(key.id, { field: 'group.id' });
            const p = groupKeyToParams(key);
            if (!p.id) throw new Error(`group put: invalid id ${key.id}`);
            // Preserve existing created_at on overwrite; freshly set on first insert.
            const existing = stmt.get.get(p.handle, p.id);
            const now = Date.now();
            const updatedAt = record.updatedAt ?? now;
            const createdAt = record.createdAt ?? existing?.created_at ?? now;
            stmt.upsert.run(p.handle, p.id, JSON.stringify(record.doc), updatedAt, createdAt);
        },
        delete(key) {
            const p = groupKeyToParams(key);
            const result = stmt.del.run(p.handle, p.id);
            return result.changes > 0;
        },
        list(filter) {
            const rows = stmt.list.all(filter.handle);
            return rows.map((row) => ({
                key: { kind: 'group', handle: filter.handle, id: row.id },
            }));
        },
    });

    // Composite read for /all — mirrors FsTransaction.listGroupsWithChatStats.
    // chat_size here is the JSON-doc string length of each group chat row, NOT a
    // byte count of an on-disk JSONL file; the two values are not equal.
    tx.listGroupsWithChatStats = (filter) => {
        const groupRows = stmt.listWithDoc.all(filter.handle);
        const chatRows = stmt.listGroupChats.all(filter.handle);
        const chatByGroupId = new Map();
        for (const c of chatRows) {
            const arr = chatByGroupId.get(c.group_id);
            if (arr) arr.push(c);
            else chatByGroupId.set(c.group_id, [c]);
        }
        const out = [];
        for (const row of groupRows) {
            let group;
            try { group = JSON.parse(row.doc); } catch { continue; }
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
                        chat_size += c.doc_len;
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
    const db = tx._db;
    const stmt = {
        get: db.prepare('SELECT doc FROM stats WHERE handle=?'),
        upsert: db.prepare(`INSERT INTO stats (handle, doc, updated_at) VALUES (?, ?, ?)
                            ON CONFLICT(handle) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`),
        del: db.prepare('DELETE FROM stats WHERE handle=?'),
    };
    tx._handlers.set('stats', {
        get(key) {
            const row = stmt.get.get(key.handle);
            if (!row) return null;
            try { return JSON.parse(row.doc); } catch { return null; }
        },
        put(key, record) {
            stmt.upsert.run(key.handle, JSON.stringify(record.doc), Date.now());
        },
        delete(key) {
            const result = stmt.del.run(key.handle);
            return result.changes > 0;
        },
        list() { throw new Error('SqliteTransaction.list: stats is a singleton'); },
    });
}
