import { Buffer } from 'node:buffer';
import { InvalidArgumentError, UnreadableResourceError } from '../errors.js';
import { assertSafeRepoNameShape } from '../name-validation.js';
import { assertWritable } from '../read-only-mode.js';
import { getConfigValue } from '../../util/config.js';
import { assertNetStorageGrowthWithinQuota, evictStorageUsageCache } from '../quota-hook.js';

function assertSafeGroupId(id) {
    const normalized = String(id ?? '').trim();
    if (!normalized || /^\.+$/.test(normalized) || /[/\\\0]/.test(normalized)) {
        throw new InvalidArgumentError(`group.id is invalid: ${id}`);
    }
    return normalized;
}

function normalizeGroupChatIds(chats) {
    if (!Array.isArray(chats)) return [];
    const seen = new Set();
    for (const rawId of chats) {
        const trimmed = String(rawId ?? '').trim().replace(/\.jsonl$/i, '');
        if (trimmed) seen.add(trimmed);
    }
    return [...seen];
}

export class GroupRepo {
    constructor({ engine }) {
        this._engine = engine;
    }

    _key(handle, id) {
        return { kind: 'group', handle, id: assertSafeGroupId(id) };
    }

    async get(handle, id) {
        const key = this._key(handle, id);
        return this._engine.withTransaction(handle, (tx) => tx.getResource(key));
    }

    async save(handle, id, doc) {
        assertWritable();
        const canonicalId = assertSafeRepoNameShape(id, { field: 'group.id' });
        const key = { kind: 'group', handle, id: canonicalId };
        if (getConfigValue('enableUserAccounts', false, 'boolean')) {
            const existing = await this._engine.withTransaction(handle, (tx) => tx.getResource(key)).catch((err) => {
                if (err instanceof UnreadableResourceError) return null;
                throw err;
            });
            const oldBytes = existing != null ? Buffer.byteLength(JSON.stringify(existing), 'utf8') : 0;
            const newBytes = Buffer.byteLength(JSON.stringify(doc ?? {}), 'utf8');
            await assertNetStorageGrowthWithinQuota(handle, oldBytes, newBytes);
        }
        await this._engine.withTransaction(handle, async (tx) => {
            // Stamp doc.date_added on first save so the value survives FS↔DB
            // migration: FS reports file birthtime and DB reports row
            // created_at, neither of which round-trip through a copy. Once
            // stored in the doc, both engines surface it verbatim via
            // listGroupsWithChatStats.
            if (typeof doc?.date_added !== 'number' || !Number.isFinite(doc.date_added)) {
                const existing = await tx.getResource(key);
                const stamped = (typeof existing?.date_added === 'number' && Number.isFinite(existing.date_added))
                    ? existing.date_added
                    : Date.now();
                doc = { ...doc, date_added: stamped };
            }
            await tx.putResource(key, { doc });
        });
        evictStorageUsageCache(handle);
    }

    async delete(handle, id, { deleteChats = true } = {}) {
        assertWritable();
        const key = this._key(handle, id);
        return this._engine.withTransaction(handle, async (tx) => {
            const group = await tx.getResource(key);
            let chatsDeleted = 0;
            if (deleteChats && group && Array.isArray(group.chats)) {
                for (const chatId of normalizeGroupChatIds(group.chats)) {
                    const removed = await tx.deleteResource({
                        kind: 'chat',
                        handle,
                        isGroup: true,
                        groupId: chatId,
                    });
                    if (removed) chatsDeleted++;
                }
            }
            const groupRemoved = await tx.deleteResource(key);
            return { deleted: groupRemoved, chatsDeleted };
        });
    }

    async list(handle) {
        const entries = await this._engine.withTransaction(handle, (tx) =>
            tx.listResources({ kind: 'group', handle }));
        return entries.sort((a, b) => (a.key.id < b.key.id ? -1 : (a.key.id > b.key.id ? 1 : 0)));
    }

    async listWithChatStats(handle) {
        return this._engine.withTransaction(handle, (tx) =>
            tx.listGroupsWithChatStats({ kind: 'group', handle }));
    }
}
