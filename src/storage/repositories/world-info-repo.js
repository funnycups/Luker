import _ from 'lodash';

import { UnreadableResourceError } from '../errors.js';
import { assertWritable } from '../read-only-mode.js';
import { applyJsonPatch } from './json-patch.js';
import { createWorldIdentityResolver, isCompositeWorldMutationActive, withWorldDeletion } from '../world-reference-coordination.js';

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
        return this._engine.withTransaction(handle, (tx) => tx.putResource(this._key(handle, name), { doc }));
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

    async patch(handle, name, ops, { normalize } = {}) {
        assertWritable();
        return this._engine.withTransaction(handle, async (tx) => {
            const key = this._key(handle, name);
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

    // Convenience: just the canonical names, sorted. Used by buildSettingsResponse
    // and the resource directory. Reads names without opening or parsing every book.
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
