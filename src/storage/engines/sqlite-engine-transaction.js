import { ConflictError, NotFoundError } from '../errors.js';
import { assertSafeRepoNameShape } from '../name-validation.js';
import {
    chatHeaderWithIntegrity,
    chatLocation,
    normalizeChatTimestampMs,
    parseChatHeader,
    parseChatJson,
} from './chat-record.js';
import { registerSqlChatMove } from './chat-move.js';
import { jsonTypeOf } from './json-value.js';
import { randomUUID } from 'node:crypto';
import { findNameMatch } from '../../util.js';
import {
    SETTINGS_EXT_SECTION,
    SETTINGS_ROOT_SECTION,
    assembleSettingsDocument,
    assembleWorldDocument,
    buildChatMessageRows,
    encodeIndexedGenId,
    estimateChatJsonlBytes,
    extractChatMessageGenId,
    extractChatMessageLukerGenId,
    isPlainObject,
    splitChatDocument,
    splitSettingsDocument,
    splitWorldDocument,
} from './doc-partition.js';

const STATIC_HANDLER_STMTS = new WeakMap();

function getCachedStmtGroup(db, groupKey, factory) {
    let groups = STATIC_HANDLER_STMTS.get(db);
    if (!groups) {
        groups = new Map();
        STATIC_HANDLER_STMTS.set(db, groups);
    }
    let stmts = groups.get(groupKey);
    if (!stmts) {
        stmts = factory(db);
        groups.set(groupKey, stmts);
    }
    return stmts;
}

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
        if (key.kind === 'chat') {
            if (expectedIntegrity === null) {
                return { updated: this._h('chat', 'putResourceIfMatch').put(key, record, { ifAbsent: true }) };
            }
            const existing = this.getChatHeader(key);
            if (existing === null) return { updated: false };
            if (existing.integrity !== expectedIntegrity) return { updated: false };
            await this.putResource(key, record);
            return { updated: true };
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

function assertChatKeyShape(key) {
    if (key.isGroup) {
        assertSafeRepoNameShape(key.groupId ?? key.name, { field: 'chat.groupId', extension: '.jsonl' });
    } else {
        assertSafeRepoNameShape(key.charDir, { field: 'chat.charDir', extension: '' });
        assertSafeRepoNameShape(key.name, { field: 'chat.name', extension: '.jsonl' });
    }
}

function mapRows(rows, fn) {
    const out = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
        out[i] = fn(rows[i], i);
    }
    return out;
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

export function registerChatHandler(tx) {
    const db = tx._db;
    const stmt = getCachedStmtGroup(db, 'chat', (conn) => ({
        getHeader: conn.prepare(`SELECT header_doc, integrity, message_count, body_bytes, updated_at, created_at
                               FROM chats WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?`),
        upsertParent: conn.prepare(`INSERT INTO chats (handle, char_dir, name, is_group, group_id, header_doc, message_count, body_bytes, updated_at, created_at)
                                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                  ON CONFLICT(handle, char_dir, name, is_group, group_id) DO UPDATE SET
                                      header_doc = excluded.header_doc,
                                      message_count = excluded.message_count,
                                      body_bytes = excluded.body_bytes,
                                      updated_at = excluded.updated_at`),
        insertParent: conn.prepare(`INSERT INTO chats (handle, char_dir, name, is_group, group_id, header_doc, message_count, body_bytes, updated_at, created_at)
                                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                  ON CONFLICT(handle, char_dir, name, is_group, group_id) DO NOTHING`),
        updateHeaderOnly: conn.prepare(`UPDATE chats SET header_doc = ?, updated_at = ?
                                      WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?`),
        updateHeaderAndStats: conn.prepare(`UPDATE chats SET header_doc = ?, message_count = ?, body_bytes = ?, updated_at = ?
                                          WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?`),
        del: conn.prepare('DELETE FROM chats WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?'),
        countMatchingParent: conn.prepare(`SELECT 1 FROM chats
                                         WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?`),

        // chat_messages
        getAllMessages: conn.prepare(`SELECT seq, doc FROM chat_messages
                                    WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?
                                    ORDER BY seq ASC`),
        getMessagesFrom: conn.prepare(`SELECT seq, doc FROM chat_messages
                                     WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? AND seq >= ?
                                     ORDER BY seq ASC`),
        getLastMessage: conn.prepare(`SELECT seq, doc FROM chat_messages
                                    WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?
                                    ORDER BY seq DESC LIMIT 1`),
        upsertMessage: conn.prepare(`INSERT INTO chat_messages (handle, char_dir, name, is_group, group_id, seq, doc, gen_id, luker_gen_id, byte_len)
                                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                   ON CONFLICT(handle, char_dir, name, is_group, group_id, seq) DO UPDATE SET
                                       doc = excluded.doc,
                                       gen_id = excluded.gen_id,
                                       luker_gen_id = excluded.luker_gen_id,
                                       byte_len = excluded.byte_len`),
        insertMessageIfAbsent: conn.prepare(`INSERT INTO chat_messages (handle, char_dir, name, is_group, group_id, seq, doc, gen_id, luker_gen_id, byte_len)
                                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                           ON CONFLICT(handle, char_dir, name, is_group, group_id, seq) DO NOTHING`),
        delAllMessages: conn.prepare(`DELETE FROM chat_messages
                                    WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?`),
        delMessagesFrom: conn.prepare(`DELETE FROM chat_messages
                                     WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? AND seq >= ?`),
        sumBodyBytes: conn.prepare(`SELECT COALESCE(SUM(byte_len), 0) AS total_bytes FROM chat_messages
                                  WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?`),

        // chat_states
        getSidecar: conn.prepare(`SELECT doc FROM chat_states
                                WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? AND namespace=?`),
        upsertSidecar: conn.prepare(`INSERT INTO chat_states (handle, char_dir, name, is_group, group_id, namespace, doc)
                                    VALUES (?, ?, ?, ?, ?, ?, ?)
                                    ON CONFLICT(handle, char_dir, name, is_group, group_id, namespace)
                                        DO UPDATE SET doc = excluded.doc`),
        insertSidecar: conn.prepare(`INSERT INTO chat_states (handle, char_dir, name, is_group, group_id, namespace, doc)
                                   VALUES (?, ?, ?, ?, ?, ?, ?)
                                   ON CONFLICT(handle, char_dir, name, is_group, group_id, namespace) DO NOTHING`),
        delSidecar: conn.prepare(`DELETE FROM chat_states
                                WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? AND namespace=?`),
        listSidecars: conn.prepare(`SELECT namespace FROM chat_states
                                  WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?`),
        moveMessages: conn.prepare(`SELECT seq, doc, gen_id, luker_gen_id, byte_len FROM chat_messages
                                     WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?
                                     ORDER BY seq ASC`),
        moveStates: conn.prepare(`SELECT namespace, doc FROM chat_states
                                   WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?`),
    }));

    tx._handlers.set('chat', {
        get(key) {
            const p = chatKeyToParams(key);
            const row = stmt.getHeader.get(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
            if (!row) return null;
            const header = parseChatHeader(row.header_doc, key);
            const msgRows = stmt.getAllMessages.all(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
            const body = mapRows(msgRows, (m) => parseChatJson(m.doc, chatLocation(key, `message:${m.seq}`)));
            return {
                key,
                header,
                body,
                integrity: row.integrity ?? '',
                updatedAt: normalizeChatTimestampMs(row.updated_at),
                createdAt: normalizeChatTimestampMs(row.created_at),
            };
        },
        put(key, record, { ifAbsent = false } = {}) {
            assertChatKeyShape(key);
            const p = chatKeyToParams(key);
            const split = splitChatDocument(record);
            const existing = stmt.getHeader.get(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
            const now = Date.now();
            const updatedAt = normalizeChatTimestampMs(record.updatedAt ?? now);
            const createdAt = normalizeChatTimestampMs(record.createdAt ?? existing?.created_at ?? now);
            if (ifAbsent) {
                const inserted = stmt.insertParent.run(
                    p.handle, p.char_dir, p.name, p.is_group, p.group_id,
                    split.headerJson, split.messageCount, split.bodyBytes, updatedAt, createdAt,
                ).changes > 0;
                if (!inserted) return false;
                for (const m of split.messages) {
                    stmt.upsertMessage.run(
                        p.handle, p.char_dir, p.name, p.is_group, p.group_id,
                        m.seq, m.docJson, m.genId, m.lukerGenId, m.byteLen,
                    );
                }
                return true;
            }
            stmt.upsertParent.run(
                p.handle, p.char_dir, p.name, p.is_group, p.group_id,
                split.headerJson, split.messageCount, split.bodyBytes, updatedAt, createdAt,
            );
            stmt.delAllMessages.run(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
            for (const m of split.messages) {
                stmt.upsertMessage.run(
                    p.handle, p.char_dir, p.name, p.is_group, p.group_id,
                    m.seq, m.docJson, m.genId, m.lukerGenId, m.byteLen,
                );
            }
        },
        delete(key) {
            const p = chatKeyToParams(key);
            const result = stmt.del.run(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
            return result.changes > 0;
        },
        list(filter) {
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

    // Incremental chat primitives
    tx.getChatHeader = (key) => {
        const p = chatKeyToParams(key);
        const row = stmt.getHeader.get(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
        if (!row) return null;
        return {
            key,
            header: parseChatHeader(row.header_doc, key),
            integrity: row.integrity ?? '',
            messageCount: Number(row.message_count) || 0,
            bodyBytes: Number(row.body_bytes) || 0,
            updatedAt: normalizeChatTimestampMs(row.updated_at),
            createdAt: normalizeChatTimestampMs(row.created_at),
        };
    };

    tx.getChatInfo = (key) => {
        const p = chatKeyToParams(key);
        const row = stmt.getHeader.get(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
        if (!row) return null;
        const header = parseChatHeader(row.header_doc, key);
        const messageCount = Number(row.message_count) || 0;
        const bodyBytes = Number(row.body_bytes) || 0;
        const tailRow = messageCount > 0
            ? stmt.getLastMessage.get(p.handle, p.char_dir, p.name, p.is_group, p.group_id)
            : null;
        const lastMessage = tailRow
            ? parseChatJson(tailRow.doc, chatLocation(key, `message:${tailRow.seq}`))
            : null;
        return {
            key,
            header,
            integrity: row.integrity ?? '',
            messageCount,
            byteSize: estimateChatJsonlBytes(row.header_doc, bodyBytes, messageCount),
            lastMessage,
            updatedAt: normalizeChatTimestampMs(row.updated_at),
            createdAt: normalizeChatTimestampMs(row.created_at),
        };
    };

    tx.getChatMessagesBySeq = (key, seqs) => {
        const out = new Map();
        if (!Array.isArray(seqs) || seqs.length === 0) return out;
        const unique = [...new Set(seqs.filter((n) => Number.isInteger(n) && n >= 0))];
        if (unique.length === 0) return out;
        const p = chatKeyToParams(key);
        const placeholders = unique.map(() => '?').join(', ');
        const rows = db.prepare(
            `SELECT seq, doc FROM chat_messages
             WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? AND seq IN (${placeholders})`,
        ).all(p.handle, p.char_dir, p.name, p.is_group, p.group_id, ...unique);
        for (const r of rows) {
            out.set(Number(r.seq), parseChatJson(r.doc, chatLocation(key, `message:${r.seq}`)));
        }
        return out;
    };

    tx.getChatMessagesRange = (key, fromSeq = 0) => {
        const p = chatKeyToParams(key);
        const start = Math.max(0, Number(fromSeq) || 0);
        const rows = stmt.getMessagesFrom.all(p.handle, p.char_dir, p.name, p.is_group, p.group_id, start);
        return mapRows(rows, (r) => ({
            seq: Number(r.seq),
            doc: parseChatJson(r.doc, chatLocation(key, `message:${r.seq}`)),
        }));
    };

    tx.getLastChatMessage = (key) => {
        const p = chatKeyToParams(key);
        const row = stmt.getLastMessage.get(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
        if (!row) return null;
        return {
            seq: Number(row.seq),
            doc: parseChatJson(row.doc, chatLocation(key, `message:${row.seq}`)),
        };
    };

    tx.findChatMessagesByGenIds = (key, { genIds = [], lukerGenIds = [] } = {}) => {
        const matchedGenIds = new Set();
        const matchedLukerGenIds = new Set();
        const p = chatKeyToParams(key);

        if (genIds.length > 0) {
            const wantRaw = new Set(genIds.filter((s) => typeof s === 'string' && s.length > 0));
            const tokens = [...new Set([...wantRaw].map(encodeIndexedGenId).filter(Boolean))];
            if (tokens.length > 0) {
                const placeholders = tokens.map(() => '?').join(', ');
                const rows = db.prepare(
                    `SELECT seq, doc FROM chat_messages
                     WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? AND gen_id IN (${placeholders})`,
                ).all(p.handle, p.char_dir, p.name, p.is_group, p.group_id, ...tokens);
                for (const r of rows) {
                    const msg = parseChatJson(r.doc, chatLocation(key, `message:${r.seq}`));
                    const gid = extractChatMessageGenId(msg);
                    if (gid && wantRaw.has(gid)) matchedGenIds.add(gid);
                }
            }
        }

        if (lukerGenIds.length > 0) {
            const wantRaw = new Set(lukerGenIds.map((s) => String(s || '').trim()).filter(Boolean));
            const tokens = [...new Set([...wantRaw].map(encodeIndexedGenId).filter(Boolean))];
            if (tokens.length > 0) {
                const placeholders = tokens.map(() => '?').join(', ');
                const rows = db.prepare(
                    `SELECT seq, doc FROM chat_messages
                     WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? AND luker_gen_id IN (${placeholders})`,
                ).all(p.handle, p.char_dir, p.name, p.is_group, p.group_id, ...tokens);
                for (const r of rows) {
                    const msg = parseChatJson(r.doc, chatLocation(key, `message:${r.seq}`));
                    const lgid = extractChatMessageLukerGenId(msg);
                    if (lgid && wantRaw.has(lgid)) matchedLukerGenIds.add(lgid);
                }
            }
        }

        return { matchedGenIds, matchedLukerGenIds };
    };

    tx.appendChatMessages = (key, { header, integrity, messages, updatedAt }) => {
        assertChatKeyShape(key);
        const p = chatKeyToParams(key);
        const existing = stmt.getHeader.get(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
        if (!existing) throw new NotFoundError('chat', key);
        const startSeq = Number(existing.message_count) || 0;
        const { rows, totalBytes } = buildChatMessageRows(messages, startSeq);
        for (const m of rows) {
            stmt.upsertMessage.run(
                p.handle, p.char_dir, p.name, p.is_group, p.group_id,
                m.seq, m.docJson, m.genId, m.lukerGenId, m.byteLen,
            );
        }
        const headerJson = JSON.stringify(chatHeaderWithIntegrity({ header, integrity }));
        const nextCount = startSeq + rows.length;
        const nextBytes = (Number(existing.body_bytes) || 0) + totalBytes;
        const ts = normalizeChatTimestampMs(updatedAt ?? Date.now());
        stmt.updateHeaderAndStats.run(
            headerJson, nextCount, nextBytes, ts,
            p.handle, p.char_dir, p.name, p.is_group, p.group_id,
        );
    };

    tx.updateChatHeader = (key, { header, integrity, updatedAt }) => {
        assertChatKeyShape(key);
        const p = chatKeyToParams(key);
        const headerJson = JSON.stringify(chatHeaderWithIntegrity({ header, integrity }));
        const ts = normalizeChatTimestampMs(updatedAt ?? Date.now());
        const res = stmt.updateHeaderOnly.run(
            headerJson, ts,
            p.handle, p.char_dir, p.name, p.is_group, p.group_id,
        );
        if (res.changes === 0) throw new NotFoundError('chat', key);
    };

    tx.applyChatMessageMutations = (key, {
        header,
        integrity,
        updatedAt,
        upserts = [],
        deleteFromSeq = null,
        messageCount,
        byteDelta = null,
    }) => {
        assertChatKeyShape(key);
        const p = chatKeyToParams(key);
        const existing = stmt.getHeader.get(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
        if (!existing) throw new NotFoundError('chat', key);

        if (deleteFromSeq !== null && deleteFromSeq >= 0) {
            stmt.delMessagesFrom.run(p.handle, p.char_dir, p.name, p.is_group, p.group_id, deleteFromSeq);
        }

        for (const item of upserts) {
            const docJson = JSON.stringify(item.doc);
            const byteLen = Buffer.byteLength(docJson, 'utf8');
            const genId = encodeIndexedGenId(extractChatMessageGenId(item.doc));
            const lukerGenId = encodeIndexedGenId(extractChatMessageLukerGenId(item.doc));
            stmt.upsertMessage.run(
                p.handle, p.char_dir, p.name, p.is_group, p.group_id,
                item.seq, docJson, genId, lukerGenId, byteLen,
            );
        }

        let nextBodyBytes;
        if (typeof byteDelta === 'number' && Number.isFinite(byteDelta) && deleteFromSeq === null) {
            nextBodyBytes = Math.max(0, (Number(existing.body_bytes) || 0) + byteDelta);
        } else {
            const sumRow = stmt.sumBodyBytes.get(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
            nextBodyBytes = Number(sumRow?.total_bytes) || 0;
        }

        const headerJson = JSON.stringify(chatHeaderWithIntegrity({ header, integrity }));
        const ts = normalizeChatTimestampMs(updatedAt ?? Date.now());
        stmt.updateHeaderAndStats.run(
            headerJson, messageCount, nextBodyBytes, ts,
            p.handle, p.char_dir, p.name, p.is_group, p.group_id,
        );
    };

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
        const parent = stmt.countMatchingParent.get(p.handle, p.char_dir, p.name, p.is_group, p.group_id);
        if (!parent) {
            throw new NotFoundError('chat', {
                handle: chatKey.handle,
                charDir: chatKey.charDir,
                name: chatKey.name,
            });
        }
        const result = (ifAbsent ? stmt.insertSidecar : stmt.upsertSidecar).run(
            p.handle, p.char_dir, p.name, p.is_group, p.group_id, namespace, JSON.stringify(doc),
        );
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
    registerSqlChatMove(tx, {
        readParent: key => stmt.getHeader.get(...params(key)) ?? null,
        readMessages: key => stmt.moveMessages.all(...params(key)),
        readStates: key => stmt.moveStates.all(...params(key)),
        insertParent: (key, row) => stmt.insertParent.run(
            ...params(key), row.header_doc, row.message_count, row.body_bytes, row.updated_at, row.created_at,
        ).changes > 0,
        insertMessage: (key, m) => stmt.insertMessageIfAbsent.run(
            ...params(key), m.seq, m.doc, m.gen_id, m.luker_gen_id, m.byte_len,
        ).changes > 0,
        insertState: (key, state) => stmt.insertSidecar.run(...params(key), state.namespace, state.doc).changes > 0,
        deleteParent: key => stmt.del.run(...params(key)),
    });
}

export function registerSettingsHandler(tx) {
    const db = tx._db;
    const stmt = getCachedStmtGroup(db, 'settings', (conn) => ({
        exists: conn.prepare('SELECT 1 FROM settings WHERE handle = ?'),
        getAllEntries: conn.prepare('SELECT section, entry_key, doc FROM settings_entries WHERE handle = ?'),
        getEntry: conn.prepare('SELECT doc FROM settings_entries WHERE handle = ? AND section = ? AND entry_key = ?'),
        getSectionEntries: conn.prepare('SELECT section, entry_key, doc FROM settings_entries WHERE handle = ? AND section = ?'),
        hasAnyInSection: conn.prepare('SELECT 1 FROM settings_entries WHERE handle = ? AND section = ? LIMIT 1'),
        upsertParent: conn.prepare(`INSERT INTO settings (handle, updated_at) VALUES (?, ?)
                                  ON CONFLICT(handle) DO UPDATE SET updated_at = excluded.updated_at`),
        updateParentTs: conn.prepare('UPDATE settings SET updated_at = ? WHERE handle = ?'),
        upsertEntry: conn.prepare(`INSERT INTO settings_entries (handle, section, entry_key, doc) VALUES (?, ?, ?, ?)
                                 ON CONFLICT(handle, section, entry_key) DO UPDATE SET doc = excluded.doc`),
        delAllEntries: conn.prepare('DELETE FROM settings_entries WHERE handle = ?'),
        delSectionEntries: conn.prepare('DELETE FROM settings_entries WHERE handle = ? AND section = ?'),
        delEntry: conn.prepare('DELETE FROM settings_entries WHERE handle = ? AND section = ? AND entry_key = ?'),
        delParent: conn.prepare('DELETE FROM settings WHERE handle = ?'),
    }));

    function loadFreshSettings(handle) {
        if (!stmt.exists.get(handle)) return null;
        const rows = stmt.getAllEntries.all(handle);
        try {
            const parsed = mapRows(rows, (row) => ({
                section: row.section,
                entryKey: row.entry_key,
                doc: JSON.parse(row.doc),
            }));
            return assembleSettingsDocument(parsed);
        } catch (err) {
            throw new SyntaxError(`Corrupt settings JSON for handle "${handle}": ${err.message}`, { cause: err });
        }
    }

    function readSettingsCacheEntry(handle) {
        if (!tx._settingsCache || tx._settingsMutated) {
            const value = loadFreshSettings(handle);
            if (value === null) return null;
            return { value, cacheEntry: null };
        }
        const dataVersion = db.pragma('data_version', { simple: true });
        const writeEpoch = tx._getSettingsWriteEpoch ? tx._getSettingsWriteEpoch() : 0;
        const cached = tx._settingsCache.get(handle);
        if (cached && cached.dataVersion === dataVersion && cached.writeEpoch === writeEpoch) {
            return cached;
        }
        const value = loadFreshSettings(handle);
        if (value === null) {
            tx._settingsCache.delete(handle);
            return null;
        }
        return tx._settingsCache.store(handle, { dataVersion, writeEpoch, value });
    }

    function readDirectField(handle, segments) {
        if (!stmt.exists.get(handle)) return { exists: false };
        if (segments.length === 0) {
            const full = loadFreshSettings(handle);
            return full === null ? { exists: false } : { exists: true, value: full, type: jsonTypeOf(full) };
        }
        const top = segments[0];
        if (top === SETTINGS_EXT_SECTION) {
            if (segments.length === 1) {
                const sentinel = stmt.getEntry.get(handle, SETTINGS_ROOT_SECTION, SETTINGS_EXT_SECTION);
                if (sentinel) {
                    const parsed = JSON.parse(sentinel.doc);
                    return { exists: true, value: parsed, type: jsonTypeOf(parsed) };
                }
                const extRows = stmt.getSectionEntries.all(handle, SETTINGS_EXT_SECTION);
                if (extRows.length === 0) return { exists: false };
                const extObj = {};
                for (const row of extRows) extObj[row.entry_key] = JSON.parse(row.doc);
                return { exists: true, value: extObj, type: 'object' };
            }
            const extRow = stmt.getEntry.get(handle, SETTINGS_EXT_SECTION, segments[1]);
            if (!extRow) return { exists: false };
            const extVal = JSON.parse(extRow.doc);
            if (segments.length === 2) {
                return { exists: true, value: extVal, type: jsonTypeOf(extVal), parentType: 'object' };
            }
            return walkObjectField(extVal, segments.slice(2));
        }

        const rootRow = stmt.getEntry.get(handle, SETTINGS_ROOT_SECTION, top);
        if (!rootRow) return { exists: false };
        const rootVal = JSON.parse(rootRow.doc);
        if (segments.length === 1) {
            return { exists: true, value: rootVal, type: jsonTypeOf(rootVal), parentType: 'object' };
        }
        return walkObjectField(rootVal, segments.slice(1));
    }

    tx._handlers.set('settings', {
        get(key) {
            return loadFreshSettings(key.handle);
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
            return readDirectField(key.handle, segments);
        },
        getResourceFieldType(key, segments) {
            if (tx._settingsCache && !tx._settingsMutated) {
                const entry = readSettingsCacheEntry(key.handle);
                if (!entry) return { exists: false };
                const resolved = walkObjectField(entry.value, segments);
                if (!resolved.exists) return { exists: false };
                return { exists: true, type: resolved.type };
            }
            if (segments.length === 1 && segments[0] === SETTINGS_EXT_SECTION) {
                if (!stmt.exists.get(key.handle)) return { exists: false };
                const sentinel = stmt.getEntry.get(key.handle, SETTINGS_ROOT_SECTION, SETTINGS_EXT_SECTION);
                if (sentinel) return { exists: true, type: jsonTypeOf(JSON.parse(sentinel.doc)) };
                return stmt.hasAnyInSection.get(key.handle, SETTINGS_EXT_SECTION)
                    ? { exists: true, type: 'object' }
                    : { exists: false };
            }
            const resolved = readDirectField(key.handle, segments);
            if (!resolved.exists) return { exists: false };
            return { exists: true, type: resolved.type };
        },
        put(key, record) {
            const now = Date.now();
            stmt.upsertParent.run(key.handle, now);
            stmt.delAllEntries.run(key.handle);
            for (const entry of splitSettingsDocument(record.doc)) {
                stmt.upsertEntry.run(key.handle, entry.section, entry.entryKey, entry.docJson);
            }
            tx._settingsMutated = true;
        },
        delete(key) {
            const result = stmt.delParent.run(key.handle);
            if (result.changes > 0) {
                tx._settingsMutated = true;
            }
            return result.changes > 0;
        },
        list() { throw new Error('SqliteTransaction.list: settings is a singleton'); },
    });

    tx.getResourceField = (key, segments) => tx._h('settings', 'getResourceField').getResourceField(key, segments);
    tx.getResourceFieldType = (key, segments) => tx._h('settings', 'getResourceFieldType').getResourceFieldType(key, segments);

    tx.hasSettingsResource = (handle) => !!stmt.exists.get(handle);

    tx.getSettingsEntries = (handle, { rootKeys = [], extKeys = [], loadAllExt = false } = {}) => {
        if (!stmt.exists.get(handle)) {
            return { exists: false, rows: [], hasOtherExtKeys: false };
        }
        const rows = [];
        const uniqueRoot = [...new Set(rootKeys)];
        if (uniqueRoot.length > 0) {
            const placeholders = uniqueRoot.map(() => '?').join(', ');
            const fetched = db.prepare(
                `SELECT section, entry_key, doc FROM settings_entries
                 WHERE handle = ? AND section = '' AND entry_key IN (${placeholders})`,
            ).all(handle, ...uniqueRoot);
            for (const r of fetched) {
                rows.push({ section: r.section, entryKey: r.entry_key, doc: JSON.parse(r.doc) });
            }
        }
        let hasOtherExtKeys = false;
        if (loadAllExt) {
            const fetched = stmt.getSectionEntries.all(handle, SETTINGS_EXT_SECTION);
            for (const r of fetched) {
                rows.push({ section: r.section, entryKey: r.entry_key, doc: JSON.parse(r.doc) });
            }
        } else {
            const uniqueExt = [...new Set(extKeys)];
            if (uniqueExt.length > 0) {
                const placeholders = uniqueExt.map(() => '?').join(', ');
                const fetched = db.prepare(
                    `SELECT section, entry_key, doc FROM settings_entries
                     WHERE handle = ? AND section = ? AND entry_key IN (${placeholders})`,
                ).all(handle, SETTINGS_EXT_SECTION, ...uniqueExt);
                for (const r of fetched) {
                    rows.push({ section: r.section, entryKey: r.entry_key, doc: JSON.parse(r.doc) });
                }
                const other = db.prepare(
                    `SELECT 1 FROM settings_entries
                     WHERE handle = ? AND section = ? AND entry_key NOT IN (${placeholders}) LIMIT 1`,
                ).get(handle, SETTINGS_EXT_SECTION, ...uniqueExt);
                hasOtherExtKeys = Boolean(other);
            }
        }
        return { exists: true, rows, hasOtherExtKeys };
    };

    tx.patchSettingsEntries = (handle, {
        upserts = [],
        deletes = [],
        deleteAllExtSection = false,
        updatedAt = Date.now(),
    } = {}) => {
        if (!stmt.exists.get(handle)) {
            throw new NotFoundError('settings', { handle });
        }
        if (deleteAllExtSection) {
            stmt.delSectionEntries.run(handle, SETTINGS_EXT_SECTION);
        }
        for (const del of deletes) {
            stmt.delEntry.run(handle, del.section, del.entryKey);
        }
        for (const up of upserts) {
            stmt.upsertEntry.run(handle, up.section, up.entryKey, up.docJson);
        }
        stmt.updateParentTs.run(updatedAt, handle);
        tx._settingsMutated = true;
    };
}

function presetKeyToParams(key) {
    return { handle: key.handle, dir_key: key.dirKey, name: key.name };
}

function presetCacheKey(p) {
    return `${p.handle}\0${p.dir_key}\0${p.name}`;
}

export function registerPresetHandler(tx) {
    const db = tx._db;
    const stmt = getCachedStmtGroup(db, 'preset', (conn) => ({
        get: conn.prepare('SELECT doc FROM presets WHERE handle=? AND dir_key=? AND name=?'),
        upsert: conn.prepare(`INSERT INTO presets (handle, dir_key, name, doc, updated_at) VALUES (?, ?, ?, ?, ?)
                            ON CONFLICT(handle, dir_key, name) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`),
        del: conn.prepare('DELETE FROM presets WHERE handle=? AND dir_key=? AND name=?'),
        list: conn.prepare('SELECT name FROM presets WHERE handle=? AND dir_key=? ORDER BY name ASC'),
        delSidecarsForPreset: conn.prepare('DELETE FROM preset_states WHERE handle=? AND dir_key=? AND name=?'),
        getSidecar: conn.prepare('SELECT doc FROM preset_states WHERE handle=? AND dir_key=? AND name=? AND namespace=?'),
        upsertSidecar: conn.prepare(`INSERT INTO preset_states (handle, dir_key, name, namespace, doc) VALUES (?, ?, ?, ?, ?)
                                    ON CONFLICT(handle, dir_key, name, namespace) DO UPDATE SET doc = excluded.doc`),
        delSidecar: conn.prepare('DELETE FROM preset_states WHERE handle=? AND dir_key=? AND name=? AND namespace=?'),
        listSidecars: conn.prepare('SELECT namespace FROM preset_states WHERE handle=? AND dir_key=? AND name=?'),
        listStateRecords: conn.prepare('SELECT name, namespace FROM preset_states WHERE handle=? AND dir_key=? ORDER BY name, namespace'),
    }));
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
    tx.listPresetStateRecords = ({ handle, dirKey }) => stmt.listStateRecords.all(handle, dirKey);
}

export function registerWorldInfoHandler(tx) {
    const db = tx._db;
    const stmt = getCachedStmtGroup(db, 'world', (conn) => ({
        getMeta: conn.prepare('SELECT meta_doc FROM worlds WHERE handle=? AND name=?'),
        getAllEntries: conn.prepare('SELECT entry_key, doc FROM world_entries WHERE handle=? AND world_name=?'),
        upsertParent: conn.prepare(`INSERT INTO worlds (handle, name, meta_doc, updated_at, revision) VALUES (?, ?, ?, ?, ?)
                                  ON CONFLICT(handle, name) DO UPDATE SET meta_doc = excluded.meta_doc, updated_at = excluded.updated_at, revision = excluded.revision`),
        updateParentMeta: conn.prepare('UPDATE worlds SET meta_doc = ?, updated_at = ?, revision = ? WHERE handle = ? AND name = ?'),
        updateParentRev: conn.prepare('UPDATE worlds SET updated_at = ?, revision = ? WHERE handle = ? AND name = ?'),
        upsertEntry: conn.prepare(`INSERT INTO world_entries (handle, world_name, entry_key, doc) VALUES (?, ?, ?, ?)
                                 ON CONFLICT(handle, world_name, entry_key) DO UPDATE SET doc = excluded.doc`),
        delAllEntries: conn.prepare('DELETE FROM world_entries WHERE handle=? AND world_name=?'),
        delEntry: conn.prepare('DELETE FROM world_entries WHERE handle=? AND world_name=? AND entry_key=?'),
        del: conn.prepare('DELETE FROM worlds WHERE handle=? AND name=?'),
        delIfMatch: conn.prepare('DELETE FROM worlds WHERE handle=? AND name=? AND revision=?'),
        version: conn.prepare('SELECT revision FROM worlds WHERE handle=? AND name=?'),
        listNames: conn.prepare('SELECT name FROM worlds WHERE handle=? ORDER BY name ASC'),
        list: conn.prepare(`SELECT name,
                                 CASE WHEN json_valid(meta_doc) THEN CASE WHEN json_type(meta_doc) = 'object' AND json_type(meta_doc, '$.name') = 'text'
                                      THEN json_extract(meta_doc, '$.name') END END AS display_name,
                                 CASE WHEN json_valid(meta_doc) THEN CASE WHEN json_type(meta_doc) = 'object' AND json_type(meta_doc, '$.extensions') = 'object'
                                      THEN json_extract(meta_doc, '$.extensions') END END AS extensions
                          FROM worlds WHERE handle=? ORDER BY name ASC`),
    }));

    function resolveCanonical(handle, requested, catalog = stmt.listNames.all(handle).map(row => row.name)) {
        return findNameMatch(catalog, requested) || null;
    }

    function readAssembledWorld(handle, canonical) {
        const metaRow = stmt.getMeta.get(handle, canonical);
        if (!metaRow) return { exists: false };
        let parsedMeta;
        try {
            parsedMeta = JSON.parse(metaRow.meta_doc);
        } catch {
            return { exists: true, valid: false, canonical };
        }
        if (!isPlainObject(parsedMeta)) {
            return { exists: true, valid: false, canonical };
        }
        const entryRows = stmt.getAllEntries.all(handle, canonical);
        try {
            const parsedEntries = mapRows(entryRows, (row) => ({
                entryKey: row.entry_key,
                doc: JSON.parse(row.doc),
            }));
            const value = assembleWorldDocument(parsedMeta, parsedEntries);
            return { exists: true, valid: true, canonical, value, cacheEntry: null };
        } catch {
            return { exists: true, valid: false, canonical };
        }
    }

    tx._handlers.set('world', {
        get(key) {
            const canonical = resolveCanonical(key.handle, key.name);
            if (canonical == null) return null;
            const env = readAssembledWorld(key.handle, canonical);
            return env.exists && env.valid ? env.value : null;
        },
        read(key) {
            const canonical = resolveCanonical(key.handle, key.name);
            if (canonical == null) return { exists: false };
            return readAssembledWorld(key.handle, canonical);
        },
        put(key, record) {
            assertSafeRepoNameShape(key.name, { field: 'world.name' });
            const canonical = resolveCanonical(key.handle, key.name);
            const targetName = canonical ?? String(key.name || '').trim();
            if (!targetName) throw new Error(`world put: invalid name ${key.name}`);
            const revision = randomUUID();
            const split = splitWorldDocument(record.doc);
            stmt.upsertParent.run(key.handle, targetName, split.metaJson, Date.now(), revision);
            stmt.delAllEntries.run(key.handle, targetName);
            for (const entry of split.entries) {
                stmt.upsertEntry.run(key.handle, targetName, entry.entryKey, entry.docJson);
            }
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

    tx.getWorldMeta = (key) => {
        const canonical = resolveCanonical(key.handle, key.name);
        if (canonical == null) return { exists: false };
        const row = stmt.getMeta.get(key.handle, canonical);
        if (!row) return { exists: false };
        let parsed;
        try {
            parsed = JSON.parse(row.meta_doc);
        } catch {
            return { exists: true, valid: false, canonical };
        }
        if (!isPlainObject(parsed)) {
            return { exists: true, valid: false, canonical };
        }
        return { exists: true, valid: true, canonical, metaDoc: parsed };
    };

    tx.getWorldEntries = (key, canonical, entryKeys) => {
        const unique = [...new Set(entryKeys)];
        if (unique.length === 0) return [];
        const placeholders = unique.map(() => '?').join(', ');
        const rows = db.prepare(
            `SELECT entry_key, doc FROM world_entries
             WHERE handle = ? AND world_name = ? AND entry_key IN (${placeholders})`,
        ).all(key.handle, canonical, ...unique);
        return mapRows(rows, (r) => ({ entryKey: r.entry_key, doc: JSON.parse(r.doc) }));
    };

    tx.patchWorldEntries = (key, canonical, {
        metaDoc = null,
        upserts = [],
        deletes = [],
        replaceAllEntries = false,
        updatedAt = Date.now(),
    } = {}) => {
        assertSafeRepoNameShape(key.name, { field: 'world.name' });
        const targetName = canonical ?? String(key.name || '').trim();
        if (!targetName) throw new Error(`world patch: invalid name ${key.name}`);
        const revision = randomUUID();

        const parentExists = !!stmt.getMeta.get(key.handle, targetName);
        if (!parentExists) {
            stmt.upsertParent.run(key.handle, targetName, JSON.stringify(metaDoc ?? {}), updatedAt, revision);
        } else if (metaDoc !== null) {
            stmt.updateParentMeta.run(JSON.stringify(metaDoc), updatedAt, revision, key.handle, targetName);
        } else {
            stmt.updateParentRev.run(updatedAt, revision, key.handle, targetName);
        }

        if (replaceAllEntries) {
            stmt.delAllEntries.run(key.handle, targetName);
        } else {
            for (const delKey of deletes) {
                stmt.delEntry.run(key.handle, targetName, delKey);
            }
        }
        for (const up of upserts) {
            stmt.upsertEntry.run(key.handle, targetName, up.entryKey, up.docJson);
        }
        return revision;
    };
}

export function registerNamedDocHandler(tx) {
    const db = tx._db;
    const stmt = getCachedStmtGroup(db, 'named-doc', (conn) => ({
        get: conn.prepare('SELECT doc FROM named_docs WHERE handle=? AND bucket=? AND name=?'),
        upsert: conn.prepare(`INSERT INTO named_docs (handle, bucket, name, doc, updated_at) VALUES (?, ?, ?, ?, ?)
                            ON CONFLICT(handle, bucket, name) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`),
        del: conn.prepare('DELETE FROM named_docs WHERE handle=? AND bucket=? AND name=?'),
        list: conn.prepare('SELECT name FROM named_docs WHERE handle=? AND bucket=? ORDER BY name ASC'),
    }));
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
    const stmt = getCachedStmtGroup(db, 'group', (conn) => ({
        get: conn.prepare('SELECT doc, created_at FROM groups_table WHERE handle=? AND id=?'),
        upsert: conn.prepare(`INSERT INTO groups_table (handle, id, doc, updated_at, created_at) VALUES (?, ?, ?, ?, ?)
                            ON CONFLICT(handle, id) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`),
        del: conn.prepare('DELETE FROM groups_table WHERE handle=? AND id=?'),
        list: conn.prepare('SELECT id FROM groups_table WHERE handle=? ORDER BY id ASC'),
        listWithDoc: conn.prepare('SELECT id, doc, created_at FROM groups_table WHERE handle=? ORDER BY id ASC'),
        listGroupChats: conn.prepare(`SELECT group_id, updated_at, (octet_length(header_doc) + body_bytes) AS doc_len
                                    FROM chats WHERE handle=? AND is_group=1`),
    }));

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
    const db = tx._db;
    const stmt = getCachedStmtGroup(db, 'stats', (conn) => ({
        get: conn.prepare('SELECT doc FROM stats WHERE handle=?'),
        upsert: conn.prepare(`INSERT INTO stats (handle, doc, updated_at) VALUES (?, ?, ?)
                            ON CONFLICT(handle) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`),
        del: conn.prepare('DELETE FROM stats WHERE handle=?'),
    }));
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
