import { Buffer } from 'node:buffer';
import _ from 'lodash';

import { UnreadableResourceError } from '../errors.js';
import { assertWritable } from '../read-only-mode.js';
import { getConfigValue } from '../../util/config.js';
import { assertNetStorageGrowthWithinQuota, evictStorageUsageCache } from '../quota-hook.js';
import { applyJsonPatch } from './json-patch.js';
import { createWorldIdentityResolver, isCompositeWorldMutationActive, withWorldDeletion } from '../world-reference-coordination.js';
import {
    isPlainObject,
    planWorldPatch,
    splitWorldDocument,
} from '../engines/doc-partition.js';

export class WorldInfoRepo {
    constructor({ engine }) { this._engine = engine; }

    _key(handle, name) { return { kind: 'world', handle, name }; }

    async get(handle, name) {
        return this._engine.withTransaction(handle, (tx) => tx.getResource(this._key(handle, name)));
    }

    async read(handle, name) {
        return this._engine.withTransaction(handle, (tx) => tx.readResource(this._key(handle, name)));
    }

    async save(handle, name, doc) {
        assertWritable();
        if (!_.isObjectLike(doc) || Array.isArray(doc) || !_.isObjectLike(doc.entries) || Array.isArray(doc.entries)) {
            throw new Error('WorldInfoRepo.save: doc must be an object with an entries object');
        }
        const key = this._key(handle, name);
        if (getConfigValue('enableUserAccounts', false, 'boolean')) {
            const existing = await this._engine.withTransaction(handle, (tx) => tx.getResource(key)).catch((err) => {
                if (err instanceof UnreadableResourceError) return null;
                throw err;
            });
            const oldBytes = existing != null ? Buffer.byteLength(JSON.stringify(existing), 'utf8') : 0;
            const newBytes = Buffer.byteLength(JSON.stringify(doc), 'utf8');
            await assertNetStorageGrowthWithinQuota(handle, oldBytes, newBytes);
        }
        const res = await this._engine.withTransaction(handle, (tx) => tx.putResource(key, { doc }));
        evictStorageUsageCache(handle);
        return res;
    }

    async getVersion(handle, name) {
        return this._engine.withTransaction(handle, (tx) => tx.getWorldInfoVersion(this._key(handle, name)));
    }

    async delete(handle, name, { expectedVersion, beforeDelete } = {}) {
        assertWritable();
        const remove = resolvedTarget => this._engine.withTransaction(handle, (tx) => tx.deleteResource(this._key(handle, name), { expectedVersion, resolvedTarget }));
        return expectedVersion !== undefined || beforeDelete || isCompositeWorldMutationActive(this._engine, handle)
            ? withWorldDeletion(this._engine, handle, name, remove, beforeDelete)
            : remove();
    }

    async exists(handle, name) {
        return this._engine.withTransaction(handle, async (tx) => {
            const canonical = await tx.resolveWorldName(this._key(handle, name));
            return canonical != null;
        });
    }

    async captureIdentity(handle) {
        const catalog = await this._engine.withTransaction(handle, tx => tx.captureWorldInfoIdentity(handle));
        return createWorldIdentityResolver(catalog);
    }

    async patch(handle, name, ops, { normalize, returnDoc = true } = {}) {
        assertWritable();
        return this._engine.withTransaction(handle, async (tx) => {
            const key = this._key(handle, name);
            const plan = planWorldPatch(ops);

            if (plan.mode === 'partial') {
                const metaEnv = await tx.getWorldMeta(key);
                if (metaEnv.exists && !metaEnv.valid) {
                    throw new UnreadableResourceError(
                        'world',
                        `Cannot patch unreadable world info "${name}" for handle "${handle}"`,
                        { handle, name },
                    );
                }

                // Legacy non-object or absent entries require full document patch semantics.
                const hasLegacyEntries = metaEnv.exists && isPlainObject(metaEnv.metaDoc)
                    && (Object.hasOwn(metaEnv.metaDoc, '__luker_legacy_entries')
                        || Object.hasOwn(metaEnv.metaDoc, '__luker_no_entries'));

                if (!hasLegacyEntries) {
                    const canonical = metaEnv.exists ? metaEnv.canonical : null;
                    const loadedEntries = (canonical && plan.entryKeys.length > 0)
                        ? await tx.getWorldEntries(key, canonical, plan.entryKeys)
                        : [];

                    const baseMeta = metaEnv.exists && isPlainObject(metaEnv.metaDoc)
                        ? _.cloneDeep(metaEnv.metaDoc)
                        : {};
                    const partialEntries = {};
                    const beforeEntryMap = new Map();
                    for (const row of loadedEntries) {
                        partialEntries[row.entryKey] = _.cloneDeep(row.doc);
                        beforeEntryMap.set(row.entryKey, row.doc);
                    }
                    const seed = { ...baseMeta, entries: partialEntries };
                    let next = applyJsonPatch(seed, ops, { mutate: true });
                    if (typeof normalize === 'function') {
                        next = normalize(next);
                    }
                    if (!isPlainObject(next)) {
                        throw new Error('World info patch must produce an object root.');
                    }
                    if (!('entries' in next) || !isPlainObject(next.entries)) {
                        throw new Error('World info patch must keep a valid entries object.');
                    }

                    const { metaObj: nextMeta } = splitWorldDocument(next);
                    const metaChanged = !metaEnv.exists || !_.isEqual(metaEnv.metaDoc, nextMeta);

                    const upserts = [];
                    const deletes = [];
                    const touchedKeys = new Set([...plan.entryKeys, ...Object.keys(next.entries)]);
                    for (const entryKey of touchedKeys) {
                        const hadBefore = beforeEntryMap.has(entryKey);
                        const hasAfter = Object.hasOwn(next.entries, entryKey) && next.entries[entryKey] !== undefined;
                        if (!hasAfter) {
                            if (hadBefore) deletes.push(entryKey);
                        } else if (!hadBefore || !_.isEqual(beforeEntryMap.get(entryKey), next.entries[entryKey])) {
                            upserts.push({ entryKey, docJson: JSON.stringify(next.entries[entryKey]) });
                        }
                    }

                    await tx.patchWorldEntries(key, canonical, {
                        metaDoc: metaChanged ? nextMeta : null,
                        upserts,
                        deletes,
                        replaceAllEntries: false,
                        updatedAt: Date.now(),
                    });

                    if (!returnDoc) return null;
                    return await tx.getResource(key);
                }
            }

            // Full patch path (root replacement, whole `/entries` replacement, or legacy array entries).
            const envelope = await tx.readResource(key);
            if (envelope.exists && !envelope.valid) {
                throw new UnreadableResourceError(
                    'world',
                    `Cannot patch unreadable world info "${name}" for handle "${handle}"`,
                    { handle, name },
                );
            }
            const existing = envelope.exists ? envelope.value : null;
            const seed = (_.isObjectLike(existing) && !Array.isArray(existing)) ? existing : { entries: {} };
            let next = applyJsonPatch(seed, ops, { mutate: true });
            if (typeof normalize === 'function') {
                next = normalize(next);
            }
            if (!_.isObjectLike(next) || Array.isArray(next)) {
                throw new Error('World info patch must produce an object root.');
            }
            if (!('entries' in next) || !_.isObjectLike(next.entries) || Array.isArray(next.entries)) {
                throw new Error('World info patch must keep a valid entries object.');
            }
            await tx.putResource(key, { doc: next });
            return next;
        });
    }

    async list(handle) {
        const entries = await this._engine.withTransaction(handle, (tx) => tx.listResources({ kind: 'world', handle }));
        return entries.sort((a, b) => (a.key.name < b.key.name ? -1 : (a.key.name > b.key.name ? 1 : 0)));
    }

    async listNames(handle) {
        const names = await this._engine.withTransaction(handle, (tx) => tx.listWorldNames(handle));
        return names
            .filter((name) => typeof name === 'string' && name.length > 0)
            .sort((a, b) => a.localeCompare(b));
    }

    async resolveName(handle, requested) {
        return this._engine.withTransaction(handle, (tx) => tx.resolveWorldName(this._key(handle, requested)));
    }
}
