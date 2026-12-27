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
        if (key.kind === 'chat') {
            if (expectedIntegrity === null) {
                return { updated: await this._h('chat', 'putResourceIfMatch').put(key, record, { ifAbsent: true }) };
            }
            const existing = await this.getChatHeader(key);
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

function coerceJson(value) {
    if (value == null) return null;
    if (typeof value === 'object') return value;
    if (typeof value !== 'string') return null;
    try {
        return JSON.parse(value);
    } catch { return null; }
}

function parseJsonStrict(value) {
    if (typeof value === 'string') return JSON.parse(value);
    return value;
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
    const conn = tx._conn;

    async function readHeaderRow(p, { lock = false } = {}) {
        const [rows] = await conn.execute(
            `SELECT CAST(header_doc AS CHAR) AS header_doc, integrity, message_count, body_bytes, updated_at, created_at
             FROM chats WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?${lock ? ' FOR UPDATE' : ''}`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
        );
        return rows[0] || null;
    }

    async function upsertMessageRow(p, m) {
        await conn.execute(
            `INSERT INTO chat_messages (handle, char_dir, name, is_group, group_id, seq, doc, gen_id, luker_gen_id, byte_len)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS new
             ON DUPLICATE KEY UPDATE doc = new.doc, gen_id = new.gen_id, luker_gen_id = new.luker_gen_id, byte_len = new.byte_len`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id, m.seq, m.docJson, m.genId, m.lukerGenId, m.byteLen],
        );
    }

    tx._handlers.set('chat', {
        async get(key) {
            const p = chatKeyToParams(key);
            const row = await readHeaderRow(p);
            if (!row) return null;
            const header = parseChatHeader(row.header_doc, key);
            const [msgRows] = await conn.execute(
                `SELECT seq, CAST(doc AS CHAR) AS doc FROM chat_messages
                 WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?
                 ORDER BY seq ASC`,
                [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
            );
            const body = msgRows.map((m) => parseChatJson(m.doc, chatLocation(key, `message:${m.seq}`)));
            return {
                key,
                header,
                body,
                integrity: row.integrity ?? '',
                updatedAt: normalizeChatTimestampMs(row.updated_at),
                createdAt: normalizeChatTimestampMs(row.created_at),
            };
        },
        async put(key, record, { ifAbsent = false } = {}) {
            assertChatKeyShape(key);
            const p = chatKeyToParams(key);
            const split = splitChatDocument(record);
            const existing = await readHeaderRow(p);
            const now = Date.now();
            const updatedAt = normalizeChatTimestampMs(record.updatedAt ?? now);
            const createdAt = normalizeChatTimestampMs(record.createdAt ?? existing?.created_at ?? now);
            if (ifAbsent) {
                try {
                    await conn.execute(
                        `INSERT INTO chats (handle, char_dir, name, is_group, group_id, header_doc, message_count, body_bytes, updated_at, created_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [p.handle, p.char_dir, p.name, p.is_group, p.group_id, split.headerJson, split.messageCount, split.bodyBytes, updatedAt, createdAt],
                    );
                } catch (error) {
                    if (error.code === 'ER_DUP_ENTRY') return false;
                    throw error;
                }
                for (const m of split.messages) {
                    await upsertMessageRow(p, m);
                }
                return true;
            }
            await conn.execute(
                `INSERT INTO chats (handle, char_dir, name, is_group, group_id, header_doc, message_count, body_bytes, updated_at, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS new
                 ON DUPLICATE KEY UPDATE
                     header_doc = new.header_doc,
                     message_count = new.message_count,
                     body_bytes = new.body_bytes,
                     updated_at = new.updated_at`,
                [p.handle, p.char_dir, p.name, p.is_group, p.group_id, split.headerJson, split.messageCount, split.bodyBytes, updatedAt, createdAt],
            );
            await conn.execute(
                'DELETE FROM chat_messages WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?',
                [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
            );
            for (const m of split.messages) {
                await upsertMessageRow(p, m);
            }
        },
        async delete(key) {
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

    // Incremental chat primitives
    tx.getChatHeader = async (key, { forUpdate = false } = {}) => {
        const p = chatKeyToParams(key);
        const row = await readHeaderRow(p, { lock: forUpdate });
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

    tx.getChatInfo = async (key) => {
        const p = chatKeyToParams(key);
        const row = await readHeaderRow(p);
        if (!row) return null;
        const header = parseChatHeader(row.header_doc, key);
        const messageCount = Number(row.message_count) || 0;
        const bodyBytes = Number(row.body_bytes) || 0;
        let lastMessage = null;
        if (messageCount > 0) {
            const [tailRows] = await conn.execute(
                `SELECT seq, CAST(doc AS CHAR) AS doc FROM chat_messages
                 WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?
                 ORDER BY seq DESC LIMIT 1`,
                [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
            );
            if (tailRows[0]) {
                lastMessage = parseChatJson(tailRows[0].doc, chatLocation(key, `message:${tailRows[0].seq}`));
            }
        }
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

    tx.getChatMessagesBySeq = async (key, seqs) => {
        const out = new Map();
        if (!Array.isArray(seqs) || seqs.length === 0) return out;
        const unique = [...new Set(seqs.filter((n) => Number.isInteger(n) && n >= 0))];
        if (unique.length === 0) return out;
        const p = chatKeyToParams(key);
        const placeholders = unique.map(() => '?').join(', ');
        const [rows] = await conn.execute(
            `SELECT seq, CAST(doc AS CHAR) AS doc FROM chat_messages
             WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? AND seq IN (${placeholders})`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id, ...unique],
        );
        for (const r of rows) {
            out.set(Number(r.seq), parseChatJson(r.doc, chatLocation(key, `message:${r.seq}`)));
        }
        return out;
    };

    tx.getChatMessagesRange = async (key, fromSeq = 0) => {
        const p = chatKeyToParams(key);
        const start = Math.max(0, Number(fromSeq) || 0);
        const [rows] = await conn.execute(
            `SELECT seq, CAST(doc AS CHAR) AS doc FROM chat_messages
             WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? AND seq >= ?
             ORDER BY seq ASC`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id, start],
        );
        return rows.map((r) => ({
            seq: Number(r.seq),
            doc: parseChatJson(r.doc, chatLocation(key, `message:${r.seq}`)),
        }));
    };

    tx.getLastChatMessage = async (key) => {
        const p = chatKeyToParams(key);
        const [rows] = await conn.execute(
            `SELECT seq, CAST(doc AS CHAR) AS doc FROM chat_messages
             WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?
             ORDER BY seq DESC LIMIT 1`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
        );
        if (!rows[0]) return null;
        return {
            seq: Number(rows[0].seq),
            doc: parseChatJson(rows[0].doc, chatLocation(key, `message:${rows[0].seq}`)),
        };
    };

    tx.findChatMessagesByGenIds = async (key, { genIds = [], lukerGenIds = [] } = {}) => {
        const matchedGenIds = new Set();
        const matchedLukerGenIds = new Set();
        const p = chatKeyToParams(key);

        if (genIds.length > 0) {
            const wantRaw = new Set(genIds.filter((s) => typeof s === 'string' && s.length > 0));
            const tokens = [...new Set([...wantRaw].map(encodeIndexedGenId).filter(Boolean))];
            if (tokens.length > 0) {
                const placeholders = tokens.map(() => '?').join(', ');
                const [rows] = await conn.execute(
                    `SELECT seq, CAST(doc AS CHAR) AS doc FROM chat_messages
                     WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? AND gen_id IN (${placeholders})`,
                    [p.handle, p.char_dir, p.name, p.is_group, p.group_id, ...tokens],
                );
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
                const [rows] = await conn.execute(
                    `SELECT seq, CAST(doc AS CHAR) AS doc FROM chat_messages
                     WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? AND luker_gen_id IN (${placeholders})`,
                    [p.handle, p.char_dir, p.name, p.is_group, p.group_id, ...tokens],
                );
                for (const r of rows) {
                    const msg = parseChatJson(r.doc, chatLocation(key, `message:${r.seq}`));
                    const lgid = extractChatMessageLukerGenId(msg);
                    if (lgid && wantRaw.has(lgid)) matchedLukerGenIds.add(lgid);
                }
            }
        }

        return { matchedGenIds, matchedLukerGenIds };
    };

    tx.appendChatMessages = async (key, { header, integrity, messages, updatedAt }) => {
        assertChatKeyShape(key);
        const p = chatKeyToParams(key);
        const existing = await readHeaderRow(p, { lock: true });
        if (!existing) throw new NotFoundError('chat', key);
        const startSeq = Number(existing.message_count) || 0;
        const { rows, totalBytes } = buildChatMessageRows(messages, startSeq);
        for (const m of rows) {
            await upsertMessageRow(p, m);
        }
        const headerJson = JSON.stringify(chatHeaderWithIntegrity({ header, integrity }));
        const nextCount = startSeq + rows.length;
        const nextBytes = (Number(existing.body_bytes) || 0) + totalBytes;
        const ts = normalizeChatTimestampMs(updatedAt ?? Date.now());
        await conn.execute(
            `UPDATE chats SET header_doc = ?, message_count = ?, body_bytes = ?, updated_at = ?
             WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?`,
            [headerJson, nextCount, nextBytes, ts, p.handle, p.char_dir, p.name, p.is_group, p.group_id],
        );
    };

    tx.updateChatHeader = async (key, { header, integrity, updatedAt }) => {
        assertChatKeyShape(key);
        const p = chatKeyToParams(key);
        const headerJson = JSON.stringify(chatHeaderWithIntegrity({ header, integrity }));
        const ts = normalizeChatTimestampMs(updatedAt ?? Date.now());
        const [result] = await conn.execute(
            `UPDATE chats SET header_doc = ?, updated_at = ?
             WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?`,
            [headerJson, ts, p.handle, p.char_dir, p.name, p.is_group, p.group_id],
        );
        if (result.affectedRows === 0) throw new NotFoundError('chat', key);
    };

    tx.applyChatMessageMutations = async (key, {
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
        const existing = await readHeaderRow(p, { lock: true });
        if (!existing) throw new NotFoundError('chat', key);

        if (deleteFromSeq !== null && deleteFromSeq >= 0) {
            await conn.execute(
                `DELETE FROM chat_messages
                 WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? AND seq >= ?`,
                [p.handle, p.char_dir, p.name, p.is_group, p.group_id, deleteFromSeq],
            );
        }

        for (const item of upserts) {
            const docJson = JSON.stringify(item.doc);
            const byteLen = Buffer.byteLength(docJson, 'utf8');
            const genId = encodeIndexedGenId(extractChatMessageGenId(item.doc));
            const lukerGenId = encodeIndexedGenId(extractChatMessageLukerGenId(item.doc));
            await upsertMessageRow(p, { seq: item.seq, docJson, genId, lukerGenId, byteLen });
        }

        let nextBodyBytes;
        if (typeof byteDelta === 'number' && Number.isFinite(byteDelta) && deleteFromSeq === null) {
            nextBodyBytes = Math.max(0, (Number(existing.body_bytes) || 0) + byteDelta);
        } else {
            const [[sumRow]] = await conn.execute(
                `SELECT COALESCE(SUM(byte_len), 0) AS total_bytes FROM chat_messages
                 WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?`,
                [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
            );
            nextBodyBytes = Number(sumRow?.total_bytes) || 0;
        }

        const headerJson = JSON.stringify(chatHeaderWithIntegrity({ header, integrity }));
        const ts = normalizeChatTimestampMs(updatedAt ?? Date.now());
        await conn.execute(
            `UPDATE chats SET header_doc = ?, message_count = ?, body_bytes = ?, updated_at = ?
             WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?`,
            [headerJson, messageCount, nextBodyBytes, ts, p.handle, p.char_dir, p.name, p.is_group, p.group_id],
        );
    };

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
        readParent: key => readHeaderRow(chatKeyToParams(key), { lock: true }),
        readMessages: async key => (await conn.execute(
            `SELECT seq, CAST(doc AS CHAR) AS doc, gen_id, luker_gen_id, byte_len FROM chat_messages
             WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? ORDER BY seq ASC FOR UPDATE`,
            params(key),
        ))[0],
        readStates: async key => (await conn.execute(
            `SELECT namespace, CAST(doc AS CHAR) AS doc FROM chat_states
             WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=? FOR UPDATE`,
            params(key),
        ))[0],
        insertParent: (key, row) => insertOnly(
            `INSERT INTO chats (handle, char_dir, name, is_group, group_id, header_doc, message_count, body_bytes, updated_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [...params(key), row.header_doc, row.message_count, row.body_bytes, row.updated_at, row.created_at],
        ),
        insertMessage: (key, m) => insertOnly(
            `INSERT INTO chat_messages (handle, char_dir, name, is_group, group_id, seq, doc, gen_id, luker_gen_id, byte_len)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [...params(key), m.seq, m.doc, m.gen_id, m.luker_gen_id, m.byte_len],
        ),
        insertState: (key, state) => insertOnly(
            `INSERT INTO chat_states (handle, char_dir, name, is_group, group_id, namespace, doc)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [...params(key), state.namespace, state.doc],
        ),
        deleteParent: key => conn.execute('DELETE FROM chats WHERE handle=? AND char_dir=? AND name=? AND is_group=? AND group_id=?', params(key)),
    });
}

export function registerSettingsHandler(tx) {
    const conn = tx._conn;

    async function parentExists(handle) {
        const [rows] = await conn.execute('SELECT 1 FROM settings WHERE handle=?', [handle]);
        return rows.length > 0;
    }

    async function loadFreshSettings(handle) {
        if (!(await parentExists(handle))) return null;
        const [rows] = await conn.execute(
            'SELECT section, entry_key, CAST(doc AS CHAR) AS doc FROM settings_entries WHERE handle=?',
            [handle],
        );
        const parsed = rows.map((row) => ({
            section: row.section,
            entryKey: row.entry_key,
            doc: parseJsonStrict(row.doc),
        }));
        return assembleSettingsDocument(parsed);
    }

    async function readDirectField(handle, segments) {
        if (!(await parentExists(handle))) return { exists: false };
        if (segments.length === 0) {
            const full = await loadFreshSettings(handle);
            return full === null ? { exists: false } : { exists: true, value: full, type: jsonTypeOf(full) };
        }
        const top = segments[0];
        if (top === SETTINGS_EXT_SECTION) {
            if (segments.length === 1) {
                const [sentinelRows] = await conn.execute(
                    'SELECT CAST(doc AS CHAR) AS doc FROM settings_entries WHERE handle=? AND section=? AND entry_key=?',
                    [handle, SETTINGS_ROOT_SECTION, SETTINGS_EXT_SECTION],
                );
                if (sentinelRows.length) {
                    const parsed = parseJsonStrict(sentinelRows[0].doc);
                    return { exists: true, value: parsed, type: jsonTypeOf(parsed) };
                }
                const [extRows] = await conn.execute(
                    'SELECT entry_key, CAST(doc AS CHAR) AS doc FROM settings_entries WHERE handle=? AND section=?',
                    [handle, SETTINGS_EXT_SECTION],
                );
                if (extRows.length === 0) return { exists: false };
                const extObj = {};
                for (const row of extRows) extObj[row.entry_key] = parseJsonStrict(row.doc);
                return { exists: true, value: extObj, type: 'object' };
            }
            const [extRows] = await conn.execute(
                'SELECT CAST(doc AS CHAR) AS doc FROM settings_entries WHERE handle=? AND section=? AND entry_key=?',
                [handle, SETTINGS_EXT_SECTION, segments[1]],
            );
            if (!extRows.length) return { exists: false };
            const extVal = parseJsonStrict(extRows[0].doc);
            if (segments.length === 2) {
                return { exists: true, value: extVal, type: jsonTypeOf(extVal), parentType: 'object' };
            }
            return walkObjectField(extVal, segments.slice(2));
        }

        const [rootRows] = await conn.execute(
            'SELECT CAST(doc AS CHAR) AS doc FROM settings_entries WHERE handle=? AND section=? AND entry_key=?',
            [handle, SETTINGS_ROOT_SECTION, top],
        );
        if (!rootRows.length) return { exists: false };
        const rootVal = parseJsonStrict(rootRows[0].doc);
        if (segments.length === 1) {
            return { exists: true, value: rootVal, type: jsonTypeOf(rootVal), parentType: 'object' };
        }
        return walkObjectField(rootVal, segments.slice(1));
    }

    tx._handlers.set('settings', {
        async get(key) {
            return loadFreshSettings(key.handle);
        },
        async read(key) {
            const value = await loadFreshSettings(key.handle);
            if (value === null) return { exists: false };
            return { exists: true, valid: true, value };
        },
        async getResourceField(key, segments) {
            return readDirectField(key.handle, segments);
        },
        async getResourceFieldType(key, segments) {
            if (segments.length === 1 && segments[0] === SETTINGS_EXT_SECTION) {
                if (!(await parentExists(key.handle))) return { exists: false };
                const [sentinelRows] = await conn.execute(
                    'SELECT CAST(doc AS CHAR) AS doc FROM settings_entries WHERE handle=? AND section=? AND entry_key=?',
                    [key.handle, SETTINGS_ROOT_SECTION, SETTINGS_EXT_SECTION],
                );
                if (sentinelRows.length) {
                    return { exists: true, type: jsonTypeOf(parseJsonStrict(sentinelRows[0].doc)) };
                }
                const [anyExt] = await conn.execute(
                    'SELECT 1 FROM settings_entries WHERE handle=? AND section=? LIMIT 1',
                    [key.handle, SETTINGS_EXT_SECTION],
                );
                return anyExt.length > 0 ? { exists: true, type: 'object' } : { exists: false };
            }
            const resolved = await readDirectField(key.handle, segments);
            if (!resolved.exists) return { exists: false };
            return { exists: true, type: resolved.type };
        },
        async put(key, record) {
            await conn.execute(
                `INSERT INTO settings (handle, updated_at) VALUES (?, ?) AS new
                 ON DUPLICATE KEY UPDATE updated_at = new.updated_at`,
                [key.handle, Date.now()],
            );
            await conn.execute('DELETE FROM settings_entries WHERE handle=?', [key.handle]);
            for (const entry of splitSettingsDocument(record.doc)) {
                await conn.execute(
                    `INSERT INTO settings_entries (handle, section, entry_key, doc) VALUES (?, ?, ?, ?) AS new
                     ON DUPLICATE KEY UPDATE doc = new.doc`,
                    [key.handle, entry.section, entry.entryKey, entry.docJson],
                );
            }
        },
        async delete(key) {
            const [result] = await conn.execute('DELETE FROM settings WHERE handle=?', [key.handle]);
            return result.affectedRows > 0;
        },
        list() { throw new Error('MysqlTransaction.list: settings is a singleton'); },
    });

    tx.getResourceField = (key, segments) => tx._h('settings', 'getResourceField').getResourceField(key, segments);
    tx.getResourceFieldType = (key, segments) => tx._h('settings', 'getResourceFieldType').getResourceFieldType(key, segments);
    tx.hasSettingsResource = (handle) => parentExists(handle);

    tx.getSettingsEntries = async (handle, { rootKeys = [], extKeys = [], loadAllExt = false } = {}) => {
        if (!(await parentExists(handle))) {
            return { exists: false, rows: [], hasOtherExtKeys: false };
        }
        const rows = [];
        const uniqueRoot = [...new Set(rootKeys)];
        if (uniqueRoot.length > 0) {
            const placeholders = uniqueRoot.map(() => '?').join(', ');
            const [fetched] = await conn.execute(
                `SELECT section, entry_key, CAST(doc AS CHAR) AS doc FROM settings_entries
                 WHERE handle=? AND section='' AND entry_key IN (${placeholders})`,
                [handle, ...uniqueRoot],
            );
            for (const r of fetched) {
                rows.push({ section: r.section, entryKey: r.entry_key, doc: parseJsonStrict(r.doc) });
            }
        }
        let hasOtherExtKeys = false;
        if (loadAllExt) {
            const [fetched] = await conn.execute(
                'SELECT section, entry_key, CAST(doc AS CHAR) AS doc FROM settings_entries WHERE handle=? AND section=?',
                [handle, SETTINGS_EXT_SECTION],
            );
            for (const r of fetched) {
                rows.push({ section: r.section, entryKey: r.entry_key, doc: parseJsonStrict(r.doc) });
            }
        } else {
            const uniqueExt = [...new Set(extKeys)];
            if (uniqueExt.length > 0) {
                const placeholders = uniqueExt.map(() => '?').join(', ');
                const [fetched] = await conn.execute(
                    `SELECT section, entry_key, CAST(doc AS CHAR) AS doc FROM settings_entries
                     WHERE handle=? AND section=? AND entry_key IN (${placeholders})`,
                    [handle, SETTINGS_EXT_SECTION, ...uniqueExt],
                );
                for (const r of fetched) {
                    rows.push({ section: r.section, entryKey: r.entry_key, doc: parseJsonStrict(r.doc) });
                }
                const [other] = await conn.execute(
                    `SELECT 1 FROM settings_entries
                     WHERE handle=? AND section=? AND entry_key NOT IN (${placeholders}) LIMIT 1`,
                    [handle, SETTINGS_EXT_SECTION, ...uniqueExt],
                );
                hasOtherExtKeys = other.length > 0;
            }
        }
        return { exists: true, rows, hasOtherExtKeys };
    };

    tx.patchSettingsEntries = async (handle, {
        upserts = [],
        deletes = [],
        deleteAllExtSection = false,
        updatedAt = Date.now(),
    } = {}) => {
        if (!(await parentExists(handle))) {
            throw new NotFoundError('settings', { handle });
        }
        if (deleteAllExtSection) {
            await conn.execute('DELETE FROM settings_entries WHERE handle=? AND section=?', [handle, SETTINGS_EXT_SECTION]);
        }
        for (const del of deletes) {
            await conn.execute(
                'DELETE FROM settings_entries WHERE handle=? AND section=? AND entry_key=?',
                [handle, del.section, del.entryKey],
            );
        }
        for (const up of upserts) {
            await conn.execute(
                `INSERT INTO settings_entries (handle, section, entry_key, doc) VALUES (?, ?, ?, ?) AS new
                 ON DUPLICATE KEY UPDATE doc = new.doc`,
                [handle, up.section, up.entryKey, up.docJson],
            );
        }
        await conn.execute('UPDATE settings SET updated_at=? WHERE handle=?', [updatedAt, handle]);
    };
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
        const [exactRows] = await conn.execute(
            'SELECT name FROM worlds WHERE handle=? AND name=?',
            [handle, trimmed],
        );
        if (exactRows.length) return exactRows[0].name;
        const all = await listAllNames(handle);
        return findNameMatch(all.map(row => row.name), trimmed) || null;
    }

    async function readAssembledWorld(handle, canonical) {
        const [rows] = await conn.execute(
            'SELECT CAST(meta_doc AS CHAR) AS meta_doc FROM worlds WHERE handle=? AND name=?',
            [handle, canonical],
        );
        if (!rows.length) return { exists: false };
        const parsedMeta = coerceJson(rows[0].meta_doc);
        if (!isPlainObject(parsedMeta)) {
            return { exists: true, valid: false, canonical };
        }
        const [entryRows] = await conn.execute(
            'SELECT entry_key, CAST(doc AS CHAR) AS doc FROM world_entries WHERE handle=? AND world_name=?',
            [handle, canonical],
        );
        try {
            const parsedEntries = entryRows.map((row) => ({
                entryKey: row.entry_key,
                doc: parseJsonStrict(row.doc),
            }));
            const value = assembleWorldDocument(parsedMeta, parsedEntries);
            return { exists: true, valid: true, canonical, value, cacheEntry: null };
        } catch {
            return { exists: true, valid: false, canonical };
        }
    }

    tx._handlers.set('world', {
        async get(key) {
            const canonical = await resolveCanonical(key.handle, key.name);
            if (canonical == null) return null;
            const env = await readAssembledWorld(key.handle, canonical);
            return env.exists && env.valid ? env.value : null;
        },
        async read(key) {
            const canonical = await resolveCanonical(key.handle, key.name);
            if (canonical == null) return { exists: false };
            return readAssembledWorld(key.handle, canonical);
        },
        async put(key, record) {
            assertSafeRepoNameShape(key.name, { field: 'world.name' });
            const canonical = await resolveCanonical(key.handle, key.name);
            const targetName = canonical ?? String(key.name || '').trim();
            if (!targetName) throw new Error(`world put: invalid name ${key.name}`);
            const revision = randomUUID();
            const split = splitWorldDocument(record.doc);
            await conn.execute(
                `INSERT INTO worlds (handle, name, meta_doc, updated_at, revision) VALUES (?, ?, ?, ?, ?) AS new
                 ON DUPLICATE KEY UPDATE meta_doc = new.meta_doc, updated_at = new.updated_at, revision = new.revision`,
                [key.handle, targetName, split.metaJson, Date.now(), revision],
            );
            await conn.execute('DELETE FROM world_entries WHERE handle=? AND world_name=?', [key.handle, targetName]);
            for (const entry of split.entries) {
                await conn.execute(
                    `INSERT INTO world_entries (handle, world_name, entry_key, doc) VALUES (?, ?, ?, ?) AS new
                     ON DUPLICATE KEY UPDATE doc = new.doc`,
                    [key.handle, targetName, entry.entryKey, entry.docJson],
                );
            }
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
                        CASE WHEN JSON_TYPE(meta_doc) = 'OBJECT' AND JSON_TYPE(JSON_EXTRACT(meta_doc, '$.name')) = 'STRING'
                             THEN JSON_UNQUOTE(JSON_EXTRACT(meta_doc, '$.name')) END AS display_name,
                        CASE WHEN JSON_TYPE(meta_doc) = 'OBJECT' AND JSON_TYPE(JSON_EXTRACT(meta_doc, '$.extensions')) = 'OBJECT'
                             THEN JSON_EXTRACT(meta_doc, '$.extensions') END AS extensions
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

    tx.getWorldMeta = async (key) => {
        const canonical = await resolveCanonical(key.handle, key.name);
        if (canonical == null) return { exists: false };
        const [rows] = await conn.execute(
            'SELECT CAST(meta_doc AS CHAR) AS meta_doc FROM worlds WHERE handle=? AND name=?',
            [key.handle, canonical],
        );
        if (!rows.length) return { exists: false };
        const parsed = coerceJson(rows[0].meta_doc);
        if (!isPlainObject(parsed)) return { exists: true, valid: false, canonical };
        return { exists: true, valid: true, canonical, metaDoc: parsed };
    };

    tx.getWorldEntries = async (key, canonical, entryKeys) => {
        const unique = [...new Set(entryKeys)];
        if (unique.length === 0) return [];
        const placeholders = unique.map(() => '?').join(', ');
        const [rows] = await conn.execute(
            `SELECT entry_key, CAST(doc AS CHAR) AS doc FROM world_entries
             WHERE handle=? AND world_name=? AND entry_key IN (${placeholders})`,
            [key.handle, canonical, ...unique],
        );
        return rows.map((r) => ({ entryKey: r.entry_key, doc: parseJsonStrict(r.doc) }));
    };

    tx.patchWorldEntries = async (key, canonical, {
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

        const [parentRows] = await conn.execute(
            'SELECT 1 FROM worlds WHERE handle=? AND name=?',
            [key.handle, targetName],
        );
        if (!parentRows.length) {
            await conn.execute(
                'INSERT INTO worlds (handle, name, meta_doc, updated_at, revision) VALUES (?, ?, ?, ?, ?)',
                [key.handle, targetName, JSON.stringify(metaDoc ?? {}), updatedAt, revision],
            );
        } else if (metaDoc !== null) {
            await conn.execute(
                'UPDATE worlds SET meta_doc=?, updated_at=?, revision=? WHERE handle=? AND name=?',
                [JSON.stringify(metaDoc), updatedAt, revision, key.handle, targetName],
            );
        } else {
            await conn.execute(
                'UPDATE worlds SET updated_at=?, revision=? WHERE handle=? AND name=?',
                [updatedAt, revision, key.handle, targetName],
            );
        }

        if (replaceAllEntries) {
            await conn.execute('DELETE FROM world_entries WHERE handle=? AND world_name=?', [key.handle, targetName]);
        } else {
            for (const delKey of deletes) {
                await conn.execute(
                    'DELETE FROM world_entries WHERE handle=? AND world_name=? AND entry_key=?',
                    [key.handle, targetName, delKey],
                );
            }
        }
        for (const up of upserts) {
            await conn.execute(
                `INSERT INTO world_entries (handle, world_name, entry_key, doc) VALUES (?, ?, ?, ?) AS new
                 ON DUPLICATE KEY UPDATE doc = new.doc`,
                [key.handle, targetName, up.entryKey, up.docJson],
            );
        }
        return revision;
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

    tx.listGroupsWithChatStats = async (filter) => {
        const [groupRows] = await conn.execute(
            'SELECT id, doc, created_at FROM groups_table WHERE handle=? ORDER BY id ASC',
            [filter.handle],
        );
        const [chatRows] = await conn.execute(
            `SELECT group_id, updated_at, (OCTET_LENGTH(CAST(header_doc AS CHAR)) + body_bytes) AS doc_len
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
