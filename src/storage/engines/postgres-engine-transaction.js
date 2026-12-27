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

export class PgTransaction {
    constructor({ client, handle }) {
        this._client = client;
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
        if (!h) throw new Error(`PgTransaction.${method}: unsupported kind ${kind}`);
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
    const client = tx._client;

    async function readHeaderRow(p, { lock = false } = {}) {
        const r = await client.query(
            `SELECT header_doc::text AS header_doc, integrity, message_count, body_bytes, updated_at, created_at
             FROM chats WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5${lock ? ' FOR UPDATE' : ''}`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
        );
        return r.rows[0] || null;
    }

    async function upsertMessageRow(p, m) {
        await client.query(
            `INSERT INTO chat_messages (handle, char_dir, name, is_group, group_id, seq, doc, gen_id, luker_gen_id, byte_len)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)
             ON CONFLICT (handle, char_dir, name, is_group, group_id, seq)
             DO UPDATE SET doc = EXCLUDED.doc, gen_id = EXCLUDED.gen_id, luker_gen_id = EXCLUDED.luker_gen_id, byte_len = EXCLUDED.byte_len`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id, m.seq, m.docJson, m.genId, m.lukerGenId, m.byteLen],
        );
    }

    tx._handlers.set('chat', {
        async get(key) {
            const p = chatKeyToParams(key);
            const row = await readHeaderRow(p);
            if (!row) return null;
            const header = parseChatHeader(row.header_doc, key);
            const msgRes = await client.query(
                `SELECT seq, doc::text AS doc FROM chat_messages
                 WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5
                 ORDER BY seq ASC`,
                [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
            );
            const body = msgRes.rows.map((m) => parseChatJson(m.doc, chatLocation(key, `message:${m.seq}`)));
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
                const result = await client.query(
                    `INSERT INTO chats (handle, char_dir, name, is_group, group_id, header_doc, message_count, body_bytes, updated_at, created_at)
                     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)
                     ON CONFLICT (handle, char_dir, name, is_group, group_id) DO NOTHING`,
                    [p.handle, p.char_dir, p.name, p.is_group, p.group_id, split.headerJson, split.messageCount, split.bodyBytes, updatedAt, createdAt],
                );
                if (result.rowCount === 0) return false;
                for (const m of split.messages) {
                    await upsertMessageRow(p, m);
                }
                return true;
            }
            await client.query(
                `INSERT INTO chats (handle, char_dir, name, is_group, group_id, header_doc, message_count, body_bytes, updated_at, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)
                 ON CONFLICT (handle, char_dir, name, is_group, group_id)
                 DO UPDATE SET
                     header_doc = EXCLUDED.header_doc,
                     message_count = EXCLUDED.message_count,
                     body_bytes = EXCLUDED.body_bytes,
                     updated_at = EXCLUDED.updated_at`,
                [p.handle, p.char_dir, p.name, p.is_group, p.group_id, split.headerJson, split.messageCount, split.bodyBytes, updatedAt, createdAt],
            );
            await client.query(
                'DELETE FROM chat_messages WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5',
                [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
            );
            for (const m of split.messages) {
                await upsertMessageRow(p, m);
            }
        },
        async delete(key) {
            const p = chatKeyToParams(key);
            const r = await client.query(
                'DELETE FROM chats WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5',
                [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
            );
            return r.rowCount > 0;
        },
        async list(filter) {
            const where = ['handle = $1'];
            const args = [filter.handle];
            if (typeof filter.charDir === 'string') {
                args.push(filter.charDir);
                where.push(`char_dir = $${args.length}`);
            }
            if (typeof filter.isGroup === 'boolean') {
                args.push(filter.isGroup ? 1 : 0);
                where.push(`is_group = $${args.length}`);
            }
            if (typeof filter.groupId === 'string') {
                args.push(filter.groupId);
                where.push(`group_id = $${args.length}`);
            }
            const orderClause = filter.orderBy === 'name' ? 'ORDER BY name ASC' : 'ORDER BY updated_at DESC';
            const r = await client.query(
                `SELECT char_dir, name, is_group, group_id, updated_at, created_at
                 FROM chats WHERE ${where.join(' AND ')} ${orderClause}`,
                args,
            );
            const out = r.rows.map((row) => ({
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
            const tailRes = await client.query(
                `SELECT seq, doc::text AS doc FROM chat_messages
                 WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5
                 ORDER BY seq DESC LIMIT 1`,
                [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
            );
            if (tailRes.rows[0]) {
                lastMessage = parseChatJson(tailRes.rows[0].doc, chatLocation(key, `message:${tailRes.rows[0].seq}`));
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
        const r = await client.query(
            `SELECT seq, doc::text AS doc FROM chat_messages
             WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5 AND seq = ANY($6::int[])`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id, unique],
        );
        for (const row of r.rows) {
            out.set(Number(row.seq), parseChatJson(row.doc, chatLocation(key, `message:${row.seq}`)));
        }
        return out;
    };

    tx.getChatMessagesRange = async (key, fromSeq = 0) => {
        const p = chatKeyToParams(key);
        const start = Math.max(0, Number(fromSeq) || 0);
        const r = await client.query(
            `SELECT seq, doc::text AS doc FROM chat_messages
             WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5 AND seq >= $6
             ORDER BY seq ASC`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id, start],
        );
        return r.rows.map((row) => ({
            seq: Number(row.seq),
            doc: parseChatJson(row.doc, chatLocation(key, `message:${row.seq}`)),
        }));
    };

    tx.getLastChatMessage = async (key) => {
        const p = chatKeyToParams(key);
        const r = await client.query(
            `SELECT seq, doc::text AS doc FROM chat_messages
             WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5
             ORDER BY seq DESC LIMIT 1`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
        );
        if (!r.rows[0]) return null;
        return {
            seq: Number(r.rows[0].seq),
            doc: parseChatJson(r.rows[0].doc, chatLocation(key, `message:${r.rows[0].seq}`)),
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
                const r = await client.query(
                    `SELECT seq, doc::text AS doc FROM chat_messages
                     WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5 AND gen_id = ANY($6::text[])`,
                    [p.handle, p.char_dir, p.name, p.is_group, p.group_id, tokens],
                );
                for (const row of r.rows) {
                    const msg = parseChatJson(row.doc, chatLocation(key, `message:${row.seq}`));
                    const gid = extractChatMessageGenId(msg);
                    if (gid && wantRaw.has(gid)) matchedGenIds.add(gid);
                }
            }
        }

        if (lukerGenIds.length > 0) {
            const wantRaw = new Set(lukerGenIds.map((s) => String(s || '').trim()).filter(Boolean));
            const tokens = [...new Set([...wantRaw].map(encodeIndexedGenId).filter(Boolean))];
            if (tokens.length > 0) {
                const r = await client.query(
                    `SELECT seq, doc::text AS doc FROM chat_messages
                     WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5 AND luker_gen_id = ANY($6::text[])`,
                    [p.handle, p.char_dir, p.name, p.is_group, p.group_id, tokens],
                );
                for (const row of r.rows) {
                    const msg = parseChatJson(row.doc, chatLocation(key, `message:${row.seq}`));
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
        await client.query(
            `UPDATE chats SET header_doc = $1::jsonb, message_count = $2, body_bytes = $3, updated_at = $4
             WHERE handle=$5 AND char_dir=$6 AND name=$7 AND is_group=$8 AND group_id=$9`,
            [headerJson, nextCount, nextBytes, ts, p.handle, p.char_dir, p.name, p.is_group, p.group_id],
        );
    };

    tx.updateChatHeader = async (key, { header, integrity, updatedAt }) => {
        assertChatKeyShape(key);
        const p = chatKeyToParams(key);
        const headerJson = JSON.stringify(chatHeaderWithIntegrity({ header, integrity }));
        const ts = normalizeChatTimestampMs(updatedAt ?? Date.now());
        const r = await client.query(
            `UPDATE chats SET header_doc = $1::jsonb, updated_at = $2
             WHERE handle=$3 AND char_dir=$4 AND name=$5 AND is_group=$6 AND group_id=$7`,
            [headerJson, ts, p.handle, p.char_dir, p.name, p.is_group, p.group_id],
        );
        if (r.rowCount === 0) throw new NotFoundError('chat', key);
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
            await client.query(
                `DELETE FROM chat_messages
                 WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5 AND seq >= $6`,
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
            const sumRes = await client.query(
                `SELECT COALESCE(SUM(byte_len), 0) AS total_bytes FROM chat_messages
                 WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5`,
                [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
            );
            nextBodyBytes = Number(sumRes.rows[0]?.total_bytes) || 0;
        }

        const headerJson = JSON.stringify(chatHeaderWithIntegrity({ header, integrity }));
        const ts = normalizeChatTimestampMs(updatedAt ?? Date.now());
        await client.query(
            `UPDATE chats SET header_doc = $1::jsonb, message_count = $2, body_bytes = $3, updated_at = $4
             WHERE handle=$5 AND char_dir=$6 AND name=$7 AND is_group=$8 AND group_id=$9`,
            [headerJson, messageCount, nextBodyBytes, ts, p.handle, p.char_dir, p.name, p.is_group, p.group_id],
        );
    };

    tx.hasChatResource = async chatKey => {
        const p = chatKeyToParams(chatKey);
        const result = await client.query('SELECT 1 FROM chats WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5', [p.handle, p.char_dir, p.name, p.is_group, p.group_id]);
        return result.rows.length > 0;
    };

    tx.getChatState = async (chatKey, namespace, { required = false } = {}) => {
        const p = chatKeyToParams(chatKey);
        const r = await client.query(
            `SELECT doc::text AS doc FROM chat_states
             WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5 AND namespace=$6`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id, namespace],
        );
        const row = r.rows[0];
        if (!row) {
            if (required) throw new Error(`Cannot read enumerated chat state at ${chatLocation(chatKey, namespace)}: row is missing`);
            return null;
        }
        return parseChatJson(row.doc, chatLocation(chatKey, namespace));
    };

    tx.putChatState = async (chatKey, namespace, doc, { ifAbsent = false } = {}) => {
        const p = chatKeyToParams(chatKey);
        const parentRows = await client.query(
            'SELECT 1 FROM chats WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5',
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
        );
        if (!parentRows.rows.length) {
            throw new NotFoundError('chat', {
                handle: chatKey.handle,
                charDir: chatKey.charDir,
                name: chatKey.name,
            });
        }
        if (ifAbsent) {
            const result = await client.query(
                `INSERT INTO chat_states (handle, char_dir, name, is_group, group_id, namespace, doc)
                 VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
                 ON CONFLICT (handle, char_dir, name, is_group, group_id, namespace) DO NOTHING`,
                [p.handle, p.char_dir, p.name, p.is_group, p.group_id, namespace, JSON.stringify(doc)],
            );
            if (result.rowCount === 0) throw new ConflictError('rename_target_exists', { ...chatKey, namespace });
            return;
        }
        await client.query(
            `INSERT INTO chat_states (handle, char_dir, name, is_group, group_id, namespace, doc)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
             ON CONFLICT (handle, char_dir, name, is_group, group_id, namespace)
             DO UPDATE SET doc = EXCLUDED.doc`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id, namespace, JSON.stringify(doc)],
        );
    };

    tx.deleteChatState = async (chatKey, namespace) => {
        const p = chatKeyToParams(chatKey);
        const r = await client.query(
            `DELETE FROM chat_states
             WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5 AND namespace=$6`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id, namespace],
        );
        return r.rowCount > 0;
    };

    tx.listChatStateNamespaces = async (chatKey) => {
        const p = chatKeyToParams(chatKey);
        const r = await client.query(
            `SELECT namespace FROM chat_states
             WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5`,
            [p.handle, p.char_dir, p.name, p.is_group, p.group_id],
        );
        return r.rows.map((row) => row.namespace);
    };

    const params = key => { const p = chatKeyToParams(key); return [p.handle, p.char_dir, p.name, p.is_group, p.group_id]; };
    registerSqlChatMove(tx, {
        readParent: key => readHeaderRow(chatKeyToParams(key), { lock: true }),
        readMessages: async key => (await client.query(
            `SELECT seq, doc::text AS doc, gen_id, luker_gen_id, byte_len FROM chat_messages
             WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5 ORDER BY seq ASC FOR UPDATE`,
            params(key),
        )).rows,
        readStates: async key => (await client.query(
            `SELECT namespace, doc::text AS doc FROM chat_states
             WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5 FOR UPDATE`,
            params(key),
        )).rows,
        insertParent: async (key, row) => (await client.query(
            `INSERT INTO chats (handle, char_dir, name, is_group, group_id, header_doc, message_count, body_bytes, updated_at, created_at)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)
             ON CONFLICT (handle, char_dir, name, is_group, group_id) DO NOTHING`,
            [...params(key), row.header_doc, row.message_count, row.body_bytes, row.updated_at, row.created_at],
        )).rowCount > 0,
        insertMessage: async (key, m) => (await client.query(
            `INSERT INTO chat_messages (handle, char_dir, name, is_group, group_id, seq, doc, gen_id, luker_gen_id, byte_len)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)
             ON CONFLICT (handle, char_dir, name, is_group, group_id, seq) DO NOTHING`,
            [...params(key), m.seq, m.doc, m.gen_id, m.luker_gen_id, m.byte_len],
        )).rowCount > 0,
        insertState: async (key, state) => (await client.query(
            `INSERT INTO chat_states (handle, char_dir, name, is_group, group_id, namespace, doc)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
             ON CONFLICT (handle, char_dir, name, is_group, group_id, namespace) DO NOTHING`,
            [...params(key), state.namespace, state.doc],
        )).rowCount > 0,
        deleteParent: key => client.query('DELETE FROM chats WHERE handle=$1 AND char_dir=$2 AND name=$3 AND is_group=$4 AND group_id=$5', params(key)),
    });
}

export function registerSettingsHandler(tx) {
    const client = tx._client;

    async function parentExists(handle) {
        const r = await client.query('SELECT 1 FROM settings WHERE handle=$1', [handle]);
        return r.rows.length > 0;
    }

    async function loadFreshSettings(handle) {
        if (!(await parentExists(handle))) return null;
        const r = await client.query(
            'SELECT section, entry_key, doc::text AS doc FROM settings_entries WHERE handle=$1',
            [handle],
        );
        const parsed = r.rows.map((row) => ({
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
                const sentinel = await client.query(
                    'SELECT doc::text AS doc FROM settings_entries WHERE handle=$1 AND section=$2 AND entry_key=$3',
                    [handle, SETTINGS_ROOT_SECTION, SETTINGS_EXT_SECTION],
                );
                if (sentinel.rows.length) {
                    const parsed = parseJsonStrict(sentinel.rows[0].doc);
                    return { exists: true, value: parsed, type: jsonTypeOf(parsed) };
                }
                const extRes = await client.query(
                    'SELECT entry_key, doc::text AS doc FROM settings_entries WHERE handle=$1 AND section=$2',
                    [handle, SETTINGS_EXT_SECTION],
                );
                if (extRes.rows.length === 0) return { exists: false };
                const extObj = {};
                for (const row of extRes.rows) extObj[row.entry_key] = parseJsonStrict(row.doc);
                return { exists: true, value: extObj, type: 'object' };
            }
            const extRes = await client.query(
                'SELECT doc::text AS doc FROM settings_entries WHERE handle=$1 AND section=$2 AND entry_key=$3',
                [handle, SETTINGS_EXT_SECTION, segments[1]],
            );
            if (!extRes.rows.length) return { exists: false };
            const extVal = parseJsonStrict(extRes.rows[0].doc);
            if (segments.length === 2) {
                return { exists: true, value: extVal, type: jsonTypeOf(extVal), parentType: 'object' };
            }
            return walkObjectField(extVal, segments.slice(2));
        }

        const rootRes = await client.query(
            'SELECT doc::text AS doc FROM settings_entries WHERE handle=$1 AND section=$2 AND entry_key=$3',
            [handle, SETTINGS_ROOT_SECTION, top],
        );
        if (!rootRes.rows.length) return { exists: false };
        const rootVal = parseJsonStrict(rootRes.rows[0].doc);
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
                const sentinel = await client.query(
                    'SELECT doc::text AS doc FROM settings_entries WHERE handle=$1 AND section=$2 AND entry_key=$3',
                    [key.handle, SETTINGS_ROOT_SECTION, SETTINGS_EXT_SECTION],
                );
                if (sentinel.rows.length) {
                    return { exists: true, type: jsonTypeOf(parseJsonStrict(sentinel.rows[0].doc)) };
                }
                const anyExt = await client.query(
                    'SELECT 1 FROM settings_entries WHERE handle=$1 AND section=$2 LIMIT 1',
                    [key.handle, SETTINGS_EXT_SECTION],
                );
                return anyExt.rows.length > 0 ? { exists: true, type: 'object' } : { exists: false };
            }
            const resolved = await readDirectField(key.handle, segments);
            if (!resolved.exists) return { exists: false };
            return { exists: true, type: resolved.type };
        },
        async put(key, record) {
            await client.query(
                `INSERT INTO settings (handle, updated_at) VALUES ($1, $2)
                 ON CONFLICT (handle) DO UPDATE SET updated_at = EXCLUDED.updated_at`,
                [key.handle, Date.now()],
            );
            await client.query('DELETE FROM settings_entries WHERE handle=$1', [key.handle]);
            for (const entry of splitSettingsDocument(record.doc)) {
                await client.query(
                    `INSERT INTO settings_entries (handle, section, entry_key, doc) VALUES ($1, $2, $3, $4::jsonb)
                     ON CONFLICT (handle, section, entry_key) DO UPDATE SET doc = EXCLUDED.doc`,
                    [key.handle, entry.section, entry.entryKey, entry.docJson],
                );
            }
        },
        async delete(key) {
            const r = await client.query('DELETE FROM settings WHERE handle=$1', [key.handle]);
            return r.rowCount > 0;
        },
        list() { throw new Error('PgTransaction.list: settings is a singleton'); },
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
            const res = await client.query(
                `SELECT section, entry_key, doc::text AS doc FROM settings_entries
                 WHERE handle=$1 AND section='' AND entry_key = ANY($2::text[])`,
                [handle, uniqueRoot],
            );
            for (const r of res.rows) {
                rows.push({ section: r.section, entryKey: r.entry_key, doc: parseJsonStrict(r.doc) });
            }
        }
        let hasOtherExtKeys = false;
        if (loadAllExt) {
            const res = await client.query(
                'SELECT section, entry_key, doc::text AS doc FROM settings_entries WHERE handle=$1 AND section=$2',
                [handle, SETTINGS_EXT_SECTION],
            );
            for (const r of res.rows) {
                rows.push({ section: r.section, entryKey: r.entry_key, doc: parseJsonStrict(r.doc) });
            }
        } else {
            const uniqueExt = [...new Set(extKeys)];
            if (uniqueExt.length > 0) {
                const res = await client.query(
                    `SELECT section, entry_key, doc::text AS doc FROM settings_entries
                     WHERE handle=$1 AND section=$2 AND entry_key = ANY($3::text[])`,
                    [handle, SETTINGS_EXT_SECTION, uniqueExt],
                );
                for (const r of res.rows) {
                    rows.push({ section: r.section, entryKey: r.entry_key, doc: parseJsonStrict(r.doc) });
                }
                const other = await client.query(
                    `SELECT 1 FROM settings_entries
                     WHERE handle=$1 AND section=$2 AND NOT (entry_key = ANY($3::text[])) LIMIT 1`,
                    [handle, SETTINGS_EXT_SECTION, uniqueExt],
                );
                hasOtherExtKeys = other.rows.length > 0;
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
            await client.query('DELETE FROM settings_entries WHERE handle=$1 AND section=$2', [handle, SETTINGS_EXT_SECTION]);
        }
        for (const del of deletes) {
            await client.query(
                'DELETE FROM settings_entries WHERE handle=$1 AND section=$2 AND entry_key=$3',
                [handle, del.section, del.entryKey],
            );
        }
        for (const up of upserts) {
            await client.query(
                `INSERT INTO settings_entries (handle, section, entry_key, doc) VALUES ($1, $2, $3, $4::jsonb)
                 ON CONFLICT (handle, section, entry_key) DO UPDATE SET doc = EXCLUDED.doc`,
                [handle, up.section, up.entryKey, up.docJson],
            );
        }
        await client.query('UPDATE settings SET updated_at=$1 WHERE handle=$2', [updatedAt, handle]);
    };
}

function presetKeyToParams(key) {
    return { handle: key.handle, dir_key: key.dirKey, name: key.name };
}

export function registerPresetHandler(tx) {
    const client = tx._client;
    tx._handlers.set('preset', {
        async get(key) {
            const p = presetKeyToParams(key);
            const r = await client.query(
                'SELECT doc FROM presets WHERE handle=$1 AND dir_key=$2 AND name=$3',
                [p.handle, p.dir_key, p.name],
            );
            if (!r.rows.length) return null;
            const parsed = coerceJson(r.rows[0].doc);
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
            const r = await client.query(
                'SELECT doc FROM presets WHERE handle=$1 AND dir_key=$2 AND name=$3',
                [p.handle, p.dir_key, p.name],
            );
            if (!r.rows.length) return { exists: false };
            const parsed = coerceJson(r.rows[0].doc);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return { exists: true, valid: true, value: parsed };
            }
            return { exists: true, valid: false, detail: 'Preset document is not valid JSON.' };
        },
        async put(key, record) {
            assertSafeRepoNameShape(key.name, { field: 'preset.name' });
            const p = presetKeyToParams(key);
            await client.query(
                `INSERT INTO presets (handle, dir_key, name, doc, updated_at) VALUES ($1, $2, $3, $4::jsonb, $5)
                 ON CONFLICT (handle, dir_key, name) DO UPDATE SET doc = EXCLUDED.doc, updated_at = EXCLUDED.updated_at`,
                [p.handle, p.dir_key, p.name, JSON.stringify(record.doc), Date.now()],
            );
        },
        async delete(key) {
            const p = presetKeyToParams(key);
            await client.query(
                'DELETE FROM preset_states WHERE handle=$1 AND dir_key=$2 AND name=$3',
                [p.handle, p.dir_key, p.name],
            );
            const r = await client.query(
                'DELETE FROM presets WHERE handle=$1 AND dir_key=$2 AND name=$3',
                [p.handle, p.dir_key, p.name],
            );
            return r.rowCount > 0;
        },
        async list(filter) {
            const r = await client.query(
                'SELECT name FROM presets WHERE handle=$1 AND dir_key=$2 ORDER BY name ASC',
                [filter.handle, filter.dirKey],
            );
            return r.rows.map((row) => ({
                key: { kind: 'preset', handle: filter.handle, dirKey: filter.dirKey, name: row.name },
            }));
        },
    });

    tx.getPresetState = async (key, namespace) => {
        const p = presetKeyToParams(key);
        const r = await client.query(
            'SELECT doc FROM preset_states WHERE handle=$1 AND dir_key=$2 AND name=$3 AND namespace=$4',
            [p.handle, p.dir_key, p.name, namespace],
        );
        if (!r.rows.length) return null;
        const parsed = coerceJson(r.rows[0].doc);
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
        await client.query(
            `INSERT INTO preset_states (handle, dir_key, name, namespace, doc) VALUES ($1, $2, $3, $4, $5::jsonb)
             ON CONFLICT (handle, dir_key, name, namespace) DO UPDATE SET doc = EXCLUDED.doc`,
            [p.handle, p.dir_key, p.name, namespace, JSON.stringify(doc)],
        );
    };

    tx.deletePresetState = async (key, namespace) => {
        const p = presetKeyToParams(key);
        const r = await client.query(
            'DELETE FROM preset_states WHERE handle=$1 AND dir_key=$2 AND name=$3 AND namespace=$4',
            [p.handle, p.dir_key, p.name, namespace],
        );
        return r.rowCount > 0;
    };

    tx.listPresetStateNamespaces = async (key) => {
        const p = presetKeyToParams(key);
        const r = await client.query(
            'SELECT namespace FROM preset_states WHERE handle=$1 AND dir_key=$2 AND name=$3',
            [p.handle, p.dir_key, p.name],
        );
        return r.rows.map((row) => row.namespace);
    };
    tx.listPresetStateRecords = async ({ handle, dirKey }) => {
        const result = await client.query('SELECT name, namespace FROM preset_states WHERE handle=$1 AND dir_key=$2 ORDER BY name, namespace', [handle, dirKey]);
        return result.rows;
    };
}

export function registerWorldInfoHandler(tx) {
    const client = tx._client;

    async function listAllNames(handle) {
        const r = await client.query('SELECT name FROM worlds WHERE handle=$1 ORDER BY name ASC', [handle]);
        return r.rows;
    }

    async function resolveCanonical(handle, requested, catalog) {
        if (catalog) return findNameMatch(catalog, requested) || null;
        const trimmed = String(requested || '').trim();
        if (!trimmed) return null;
        const exactRows = await client.query(
            'SELECT name FROM worlds WHERE handle=$1 AND name=$2',
            [handle, trimmed],
        );
        if (exactRows.rows.length) return exactRows.rows[0].name;
        const all = await listAllNames(handle);
        return findNameMatch(all.map(row => row.name), trimmed) || null;
    }

    async function readAssembledWorld(handle, canonical) {
        const r = await client.query(
            'SELECT meta_doc::text AS meta_doc FROM worlds WHERE handle=$1 AND name=$2',
            [handle, canonical],
        );
        if (!r.rows.length) return { exists: false };
        const parsedMeta = coerceJson(r.rows[0].meta_doc);
        if (!isPlainObject(parsedMeta)) {
            return { exists: true, valid: false, canonical };
        }
        const entryRes = await client.query(
            'SELECT entry_key, doc::text AS doc FROM world_entries WHERE handle=$1 AND world_name=$2',
            [handle, canonical],
        );
        try {
            const parsedEntries = entryRes.rows.map((row) => ({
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
            await client.query(
                `INSERT INTO worlds (handle, name, meta_doc, updated_at, revision) VALUES ($1, $2, $3::jsonb, $4, $5)
                 ON CONFLICT (handle, name) DO UPDATE SET meta_doc = EXCLUDED.meta_doc, updated_at = EXCLUDED.updated_at, revision = EXCLUDED.revision`,
                [key.handle, targetName, split.metaJson, Date.now(), revision],
            );
            await client.query('DELETE FROM world_entries WHERE handle=$1 AND world_name=$2', [key.handle, targetName]);
            for (const entry of split.entries) {
                await client.query(
                    `INSERT INTO world_entries (handle, world_name, entry_key, doc) VALUES ($1, $2, $3, $4::jsonb)
                     ON CONFLICT (handle, world_name, entry_key) DO UPDATE SET doc = EXCLUDED.doc`,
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
            const r = await client.query(
                'DELETE FROM worlds WHERE handle=$1 AND name=$2' + (expectedVersion === undefined ? '' : ' AND revision=$3'),
                expectedVersion === undefined ? [key.handle, canonical] : [key.handle, canonical, expectedVersion],
            );
            if (expectedVersion !== undefined && !r.rowCount) throw new ConflictError('world_changed');
            return r.rowCount > 0;
        },
        async list(filter) {
            const r = await client.query(
                `SELECT name,
                        CASE WHEN jsonb_typeof(meta_doc) = 'object' AND jsonb_typeof(meta_doc->'name') = 'string'
                             THEN meta_doc->>'name' END AS display_name,
                        CASE WHEN jsonb_typeof(meta_doc) = 'object' AND jsonb_typeof(meta_doc->'extensions') = 'object'
                             THEN meta_doc->'extensions' END AS extensions
                 FROM worlds WHERE handle=$1 ORDER BY name ASC`,
                [filter.handle],
            );
            return r.rows.map((row) => {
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
        const r = await client.query(
            'SELECT name FROM worlds WHERE handle=$1 ORDER BY name ASC',
            [handle],
        );
        return r.rows.map((row) => row.name);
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
        const r = await client.query('SELECT revision FROM worlds WHERE handle=$1 AND name=$2', [key.handle, canonical]);
        return r.rows[0]?.revision ?? null;
    };

    tx.getWorldMeta = async (key) => {
        const canonical = await resolveCanonical(key.handle, key.name);
        if (canonical == null) return { exists: false };
        const r = await client.query(
            'SELECT meta_doc::text AS meta_doc FROM worlds WHERE handle=$1 AND name=$2',
            [key.handle, canonical],
        );
        if (!r.rows.length) return { exists: false };
        const parsed = coerceJson(r.rows[0].meta_doc);
        if (!isPlainObject(parsed)) return { exists: true, valid: false, canonical };
        return { exists: true, valid: true, canonical, metaDoc: parsed };
    };

    tx.getWorldEntries = async (key, canonical, entryKeys) => {
        const unique = [...new Set(entryKeys)];
        if (unique.length === 0) return [];
        const r = await client.query(
            `SELECT entry_key, doc::text AS doc FROM world_entries
             WHERE handle=$1 AND world_name=$2 AND entry_key = ANY($3::text[])`,
            [key.handle, canonical, unique],
        );
        return r.rows.map((row) => ({ entryKey: row.entry_key, doc: parseJsonStrict(row.doc) }));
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

        const parentRes = await client.query(
            'SELECT 1 FROM worlds WHERE handle=$1 AND name=$2',
            [key.handle, targetName],
        );
        if (!parentRes.rows.length) {
            await client.query(
                'INSERT INTO worlds (handle, name, meta_doc, updated_at, revision) VALUES ($1, $2, $3::jsonb, $4, $5)',
                [key.handle, targetName, JSON.stringify(metaDoc ?? {}), updatedAt, revision],
            );
        } else if (metaDoc !== null) {
            await client.query(
                'UPDATE worlds SET meta_doc=$1::jsonb, updated_at=$2, revision=$3 WHERE handle=$4 AND name=$5',
                [JSON.stringify(metaDoc), updatedAt, revision, key.handle, targetName],
            );
        } else {
            await client.query(
                'UPDATE worlds SET updated_at=$1, revision=$2 WHERE handle=$3 AND name=$4',
                [updatedAt, revision, key.handle, targetName],
            );
        }

        if (replaceAllEntries) {
            await client.query('DELETE FROM world_entries WHERE handle=$1 AND world_name=$2', [key.handle, targetName]);
        } else {
            for (const delKey of deletes) {
                await client.query(
                    'DELETE FROM world_entries WHERE handle=$1 AND world_name=$2 AND entry_key=$3',
                    [key.handle, targetName, delKey],
                );
            }
        }
        for (const up of upserts) {
            await client.query(
                `INSERT INTO world_entries (handle, world_name, entry_key, doc) VALUES ($1, $2, $3, $4::jsonb)
                 ON CONFLICT (handle, world_name, entry_key) DO UPDATE SET doc = EXCLUDED.doc`,
                [key.handle, targetName, up.entryKey, up.docJson],
            );
        }
        return revision;
    };
}

export function registerNamedDocHandler(tx) {
    const client = tx._client;
    tx._handlers.set('named-doc', {
        async get(key) {
            const r = await client.query(
                'SELECT doc FROM named_docs WHERE handle=$1 AND bucket=$2 AND name=$3',
                [key.handle, key.bucket, key.name],
            );
            if (!r.rows.length) return null;
            const parsed = coerceJson(r.rows[0].doc);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
            return parsed;
        },
        async read(key) {
            const r = await client.query(
                'SELECT doc FROM named_docs WHERE handle=$1 AND bucket=$2 AND name=$3',
                [key.handle, key.bucket, key.name],
            );
            if (!r.rows.length) return { exists: false };
            const parsed = coerceJson(r.rows[0].doc);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return { exists: true, valid: true, value: parsed };
            }
            return { exists: true, valid: false, detail: 'Document is not valid JSON.' };
        },
        async put(key, record) {
            assertSafeRepoNameShape(key.name, { field: 'named-doc.name' });
            await client.query(
                `INSERT INTO named_docs (handle, bucket, name, doc, updated_at) VALUES ($1, $2, $3, $4::jsonb, $5)
                 ON CONFLICT (handle, bucket, name) DO UPDATE SET doc = EXCLUDED.doc, updated_at = EXCLUDED.updated_at`,
                [key.handle, key.bucket, key.name, JSON.stringify(record.doc), Date.now()],
            );
        },
        async delete(key) {
            const r = await client.query(
                'DELETE FROM named_docs WHERE handle=$1 AND bucket=$2 AND name=$3',
                [key.handle, key.bucket, key.name],
            );
            return r.rowCount > 0;
        },
        async list(filter) {
            const r = await client.query(
                'SELECT name FROM named_docs WHERE handle=$1 AND bucket=$2 ORDER BY name ASC',
                [filter.handle, filter.bucket],
            );
            return r.rows.map((row) => ({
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
    const client = tx._client;

    async function readRow(p) {
        const r = await client.query(
            'SELECT doc, created_at FROM groups_table WHERE handle=$1 AND id=$2',
            [p.handle, p.id],
        );
        return r.rows[0] || null;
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
            await client.query(
                `INSERT INTO groups_table (handle, id, doc, updated_at, created_at) VALUES ($1, $2, $3::jsonb, $4, $5)
                 ON CONFLICT (handle, id) DO UPDATE SET doc = EXCLUDED.doc, updated_at = EXCLUDED.updated_at`,
                [p.handle, p.id, JSON.stringify(record.doc), updatedAt, createdAt],
            );
        },
        async delete(key) {
            const p = groupKeyToParams(key);
            const r = await client.query(
                'DELETE FROM groups_table WHERE handle=$1 AND id=$2',
                [p.handle, p.id],
            );
            return r.rowCount > 0;
        },
        async list(filter) {
            const r = await client.query(
                'SELECT id FROM groups_table WHERE handle=$1 ORDER BY id ASC',
                [filter.handle],
            );
            return r.rows.map((row) => ({
                key: { kind: 'group', handle: filter.handle, id: row.id },
            }));
        },
    });

    tx.listGroupsWithChatStats = async (filter) => {
        const groupQ = await client.query(
            'SELECT id, doc, created_at FROM groups_table WHERE handle=$1 ORDER BY id ASC',
            [filter.handle],
        );
        const chatQ = await client.query(
            `SELECT group_id, updated_at, (octet_length(header_doc::text) + body_bytes) AS doc_len
             FROM chats WHERE handle=$1 AND is_group=1`,
            [filter.handle],
        );
        const chatByGroupId = new Map();
        for (const c of chatQ.rows) {
            const arr = chatByGroupId.get(c.group_id);
            if (arr) arr.push(c);
            else chatByGroupId.set(c.group_id, [c]);
        }
        const out = [];
        for (const row of groupQ.rows) {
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
    const client = tx._client;
    tx._handlers.set('stats', {
        async get(key) {
            const r = await client.query('SELECT doc FROM stats WHERE handle=$1', [key.handle]);
            if (!r.rows.length) return null;
            return coerceJson(r.rows[0].doc);
        },
        async put(key, record) {
            await client.query(
                `INSERT INTO stats (handle, doc, updated_at) VALUES ($1, $2::jsonb, $3)
                 ON CONFLICT (handle) DO UPDATE SET doc = EXCLUDED.doc, updated_at = EXCLUDED.updated_at`,
                [key.handle, JSON.stringify(record.doc), Date.now()],
            );
        },
        async delete(key) {
            const r = await client.query('DELETE FROM stats WHERE handle=$1', [key.handle]);
            return r.rowCount > 0;
        },
        list() { throw new Error('PgTransaction.list: stats is a singleton'); },
    });
}
