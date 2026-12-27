import { ConflictError } from '../errors.js';
import { assertSafeRepoNameShape } from '../name-validation.js';
import { chatLocation, parseChatHeader, parseChatJson } from './chat-record.js';

// Native rows stay transaction-private; ordinary resource records carry no copy data.
export function registerSqlChatMove(tx, {
    readParent,
    readMessages,
    readStates,
    insertParent,
    insertMessage,
    insertState,
    deleteParent,
}) {
    const snapshots = new WeakMap();
    const select = async key => {
        const row = await readParent(key);
        if (row === null) return null;
        const header = parseChatHeader(row.header_doc, key);
        const messages = (await readMessages(key)).sort((a, b) => a.seq - b.seq);
        const body = messages.map((m) => parseChatJson(m.doc, chatLocation(key, `message:${m.seq}`)));
        const states = (await readStates(key)).sort((a, b) => a.namespace < b.namespace ? -1 : a.namespace > b.namespace ? 1 : 0);
        return {
            key: { ...key },
            row,
            messages,
            record: {
                key,
                header,
                body,
                integrity: row.integrity ?? '',
                updatedAt: row.updated_at,
                createdAt: row.created_at,
            },
            states: states.map(state => ({ ...state, value: parseChatJson(state.doc, chatLocation(key, state.namespace)) })),
        };
    };
    const assertSourceUnchanged = async snapshot => {
        const current = await select(snapshot.key);
        if (current === null
            || ['header_doc', 'integrity', 'message_count', 'body_bytes', 'updated_at', 'created_at'].some(field => current.row[field] !== snapshot.row[field])
            || current.messages.length !== snapshot.messages.length
            || current.messages.some((m, index) => (
                m.seq !== snapshot.messages[index].seq
                || m.doc !== snapshot.messages[index].doc
                || m.gen_id !== snapshot.messages[index].gen_id
                || m.luker_gen_id !== snapshot.messages[index].luker_gen_id
                || m.byte_len !== snapshot.messages[index].byte_len
            ))
            || current.states.length !== snapshot.states.length
            || current.states.some((state, index) => state.namespace !== snapshot.states[index].namespace || state.doc !== snapshot.states[index].doc)) {
            throw new ConflictError('rename_source_changed', snapshot.key);
        }
    };
    tx.captureChatMove = async key => {
        const snapshot = await select(key);
        if (snapshot === null) return null;
        const token = Object.freeze({});
        snapshots.set(token, snapshot);
        return token;
    };
    tx.publishChatMove = async (key, token) => {
        const snapshot = snapshots.get(token);
        if (key.isGroup) {
            assertSafeRepoNameShape(key.groupId ?? key.name, { field: 'chat.groupId', extension: '.jsonl' });
        } else {
            assertSafeRepoNameShape(key.charDir, { field: 'chat.charDir', extension: '' });
            assertSafeRepoNameShape(key.name, { field: 'chat.name', extension: '.jsonl' });
        }
        await assertSourceUnchanged(snapshot);
        if (!await insertParent(key, snapshot.row)) return { updated: false };
        for (const msg of snapshot.messages) {
            if (!await insertMessage(key, msg)) {
                throw new ConflictError('rename_target_exists', { ...key, seq: msg.seq });
            }
        }
        for (const state of snapshot.states) {
            if (!await insertState(key, state)) throw new ConflictError('rename_target_exists', { ...key, namespace: state.namespace });
        }
        return { updated: true };
    };
    tx.deleteChatMoveSource = async token => {
        const snapshot = snapshots.get(token);
        await assertSourceUnchanged(snapshot);
        await deleteParent(snapshot.key);
        snapshots.delete(token);
    };
}
