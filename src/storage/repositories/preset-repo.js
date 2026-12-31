import { Buffer } from 'node:buffer';

import { ConflictError, NotFoundError, UnreadableResourceError } from '../errors.js';
import { assertWritable } from '../read-only-mode.js';
import { assertNetStorageGrowthWithinQuota, evictStorageUsageCache } from '../quota-hook.js';
import { getConfigValue } from '../../util/config.js';
import { applyJsonPatch } from './json-patch.js';

export const PRESET_FOLDER_BY_API_ID = Object.freeze({
    kobold: 'koboldAI_Settings',
    koboldhorde: 'koboldAI_Settings',
    novel: 'novelAI_Settings',
    textgenerationwebui: 'textGen_Settings',
    openai: 'openAI_Settings',
    instruct: 'instruct',
    context: 'context',
    sysprompt: 'sysprompt',
    reasoning: 'reasoning',
});

export class PresetRepo {
    constructor({ engine }) { this._engine = engine; }

    _key(handle, apiId, name) {
        const dirKey = PRESET_FOLDER_BY_API_ID[apiId];
        if (!dirKey) throw new Error(`PresetRepo: invalid apiId ${apiId}`);
        return { kind: 'preset', handle, dirKey, name };
    }

    async get(handle, apiId, name) {
        return this._engine.withTransaction(handle, (tx) => tx.getResource(this._key(handle, apiId, name)));
    }

    async read(handle, apiId, name) {
        return this._engine.withTransaction(handle, (tx) => tx.readResource(this._key(handle, apiId, name)));
    }

    async save(handle, apiId, name, doc) {
        assertWritable();
        const key = this._key(handle, apiId, name);
        if (getConfigValue('enableUserAccounts', false, 'boolean')) {
            const existing = await this._engine.withTransaction(handle, (tx) => tx.getResource(key)).catch((err) => {
                if (err instanceof UnreadableResourceError) return null;
                throw err;
            });
            const oldBytes = existing != null ? Buffer.byteLength(JSON.stringify(existing), 'utf8') : 0;
            const newBytes = Buffer.byteLength(JSON.stringify(doc), 'utf8');
            await assertNetStorageGrowthWithinQuota(handle, oldBytes, newBytes);
        }
        await this._engine.withTransaction(handle, (tx) =>
            tx.putResource(key, { doc }));
        evictStorageUsageCache(handle);
    }

    // Document deletion resolves ownership before namespace cleanup, including
    // cleanup for an absent document. SQL engines commit the transaction as a
    // unit; filesystem operations have no rollback.
    async delete(handle, apiId, name) {
        assertWritable();
        const deleted = await this._engine.withTransaction(handle, async (tx) => {
            const key = this._key(handle, apiId, name);
            const removed = await tx.deleteResource(key);
            const namespaces = await tx.listPresetStateNamespaces(key);
            for (const ns of namespaces) {
                await tx.deletePresetState(key, ns);
            }
            return removed;
        });
        evictStorageUsageCache(handle);
        return deleted;
    }

    async exists(handle, apiId, name) {
        const key = this._key(handle, apiId, name);
        return this._engine.withTransaction(handle, async (tx) => {
            const envelope = await tx.readResource(key);
            return envelope.exists === true;
        });
    }

    async patch(handle, apiId, name, ops) {
        assertWritable();
        const patched = await this._engine.withTransaction(handle, async (tx) => {
            const key = this._key(handle, apiId, name);
            const existing = await tx.getResource(key);
            if (existing == null) throw new NotFoundError('preset', { handle, apiId, name });
            const next = applyJsonPatch(existing, ops);
            if (getConfigValue('enableUserAccounts', false, 'boolean')) {
                const oldBytes = Buffer.byteLength(JSON.stringify(existing), 'utf8');
                const newBytes = Buffer.byteLength(JSON.stringify(next), 'utf8');
                await assertNetStorageGrowthWithinQuota(handle, oldBytes, newBytes);
            }
            await tx.putResource(key, { doc: next });
            return next;
        });
        evictStorageUsageCache(handle);
        return patched;
    }

    async getState(handle, apiId, name, namespace) {
        return this._engine.withTransaction(handle, (tx) =>
            tx.getPresetState(this._key(handle, apiId, name), namespace));
    }

    async getStatesBatch(handle, apiId, name, namespaces) {
        const key = this._key(handle, apiId, name);
        const list = Array.isArray(namespaces) ? namespaces : [];
        if (list.length === 0) return {};
        return this._engine.withTransaction(handle, async (tx) => {
            const out = {};
            if (this._engine.kind === 'fs') {
                // FsTransaction caches readPresetInventory per transaction, so
                // every namespace lookup after the first is an O(1) Map lookup
                // while still enforcing PRESET_LEGACY_AMBIGUOUS checks.
                for (const ns of list) {
                    out[ns] = await tx.getPresetState(key, ns);
                }
                return out;
            }
            const existing = new Set(await tx.listPresetStateNamespaces(key));
            for (const ns of list) {
                out[ns] = existing.has(ns) ? await tx.getPresetState(key, ns) : null;
            }
            return out;
        });
    }

    async setState(handle, apiId, name, namespace, doc) {
        assertWritable();
        const key = this._key(handle, apiId, name);
        if (getConfigValue('enableUserAccounts', false, 'boolean')) {
            const existing = await this._engine.withTransaction(handle, (tx) => tx.getPresetState(key, namespace)).catch((err) => {
                if (err instanceof UnreadableResourceError) return null;
                throw err;
            });
            const oldBytes = existing != null ? Buffer.byteLength(JSON.stringify(existing), 'utf8') : 0;
            const newBytes = Buffer.byteLength(JSON.stringify(doc), 'utf8');
            await assertNetStorageGrowthWithinQuota(handle, oldBytes, newBytes);
        }
        await this._engine.withTransaction(handle, (tx) =>
            tx.putPresetState(key, namespace, doc));
        evictStorageUsageCache(handle);
    }

    async patchState(handle, apiId, name, namespace, patchOps) {
        assertWritable();
        const result = await this._engine.withTransaction(handle, async (tx) => {
            const key = this._key(handle, apiId, name);
            const existing = await tx.getPresetState(key, namespace);
            const seed = existing ?? {};
            const next = applyJsonPatch(seed, patchOps);
            if (getConfigValue('enableUserAccounts', false, 'boolean')) {
                const oldBytes = existing != null ? Buffer.byteLength(JSON.stringify(existing), 'utf8') : 0;
                const newBytes = Buffer.byteLength(JSON.stringify(next), 'utf8');
                await assertNetStorageGrowthWithinQuota(handle, oldBytes, newBytes);
            }
            await tx.putPresetState(key, namespace, next);
            return {
                state: next,
                created: existing == null,
                applied: patchOps.length,
            };
        });
        evictStorageUsageCache(handle);
        return result;
    }

    async deleteState(handle, apiId, name, namespace) {
        assertWritable();
        const deleted = await this._engine.withTransaction(handle, (tx) =>
            tx.deletePresetState(this._key(handle, apiId, name), namespace));
        evictStorageUsageCache(handle);
        return deleted;
    }

    async deleteAllStates(handle, apiId, name) {
        assertWritable();
        const deletedCount = await this._engine.withTransaction(handle, async (tx) => {
            const key = this._key(handle, apiId, name);
            const namespaces = await tx.listPresetStateNamespaces(key);
            let deleted = 0;
            for (const ns of namespaces) {
                const removed = await tx.deletePresetState(key, ns);
                if (removed) deleted++;
            }
            return deleted;
        });
        evictStorageUsageCache(handle);
        return deletedCount;
    }

    async renameStates(handle, apiId, oldName, newName) {
        assertWritable();
        return this._engine.withTransaction(handle, async (tx) => {
            const oldKey = this._key(handle, apiId, oldName);
            const newKey = this._key(handle, apiId, newName);
            const namespaces = await tx.listPresetStateNamespaces(oldKey);
            if (namespaces.length === 0) return 0;
            for (const ns of namespaces) {
                const conflict = await tx.getPresetState(newKey, ns);
                if (conflict != null) {
                    throw new ConflictError('preset_state_rename_collision', { newName, namespace: ns });
                }
            }
            let renamed = 0;
            for (const ns of namespaces) {
                const doc = await tx.getPresetState(oldKey, ns);
                await tx.putPresetState(newKey, ns, doc);
                await tx.deletePresetState(oldKey, ns);
                renamed++;
            }
            return renamed;
        });
    }

    async list(handle, apiId) {
        const dirKey = PRESET_FOLDER_BY_API_ID[apiId];
        if (!dirKey) throw new Error(`PresetRepo.list: invalid apiId ${apiId}`);
        // FS handler reads `apiId`; SQLite handler reads `dirKey`. Pass both so
        // each engine picks the one it needs, then sort deterministically at
        // the repo boundary so FS and SQL engines always return identical order.
        const entries = await this._engine.withTransaction(handle, (tx) =>
            tx.listResources({ kind: 'preset', handle, apiId, dirKey }));
        return entries.sort((a, b) => (a.key.name < b.key.name ? -1 : (a.key.name > b.key.name ? 1 : 0)));
    }

    // Like list(), but also fetches each preset's full doc in the same
    // transaction. Used by endpoints that need to ship preset *contents* to
    // the client (e.g. /api/settings/get and /api/settings/bootstrap). Doing
    // this in a single withTransaction means SQL engines reuse one connection
    // and FS mode opens each file once instead of round-tripping through the
    // Repo. Sorted by name ASC to match FS readdir's default presentation.
    async listWithDocs(handle, apiId) {
        const dirKey = PRESET_FOLDER_BY_API_ID[apiId];
        if (!dirKey) throw new Error(`PresetRepo.listWithDocs: invalid apiId ${apiId}`);
        return this._engine.withTransaction(handle, async (tx) => {
            const entries = await tx.listResources({ kind: 'preset', handle, apiId, dirKey });
            const out = [];
            for (const entry of entries) {
                const name = entry?.key?.name;
                if (!name) continue;
                try {
                    const doc = await tx.getResource({ kind: 'preset', handle, dirKey, name });
                    if (doc != null) out.push({ name, doc });
                } catch (err) {
                    if (err?.code === 'PRESET_DOCUMENT_INVALID' || err instanceof UnreadableResourceError) {
                        console.warn(`[PresetRepo.listWithDocs] skipping unreadable preset ${dirKey}/${name}:`, err.message);
                        continue;
                    }
                    throw err;
                }
            }
            out.sort((a, b) => a.name.localeCompare(b.name));
            return out;
        });
    }

    async listStateNamespaces(handle, apiId, name) {
        return this._engine.withTransaction(handle, (tx) =>
            tx.listPresetStateNamespaces(this._key(handle, apiId, name)));
    }

    async listStateRecords(handle, apiId) {
        const dirKey = PRESET_FOLDER_BY_API_ID[apiId];
        if (!dirKey) throw new Error(`PresetRepo.listStateRecords: invalid apiId ${apiId}`);
        return this._engine.withTransaction(handle, (tx) =>
            tx.listPresetStateRecords({ handle, dirKey }));
    }
}
