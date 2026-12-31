import { Buffer } from 'node:buffer';
import { InvalidArgumentError, NotFoundError, UnreadableResourceError } from '../errors.js';
import { assertSafeRepoNameShape } from '../name-validation.js';
import { assertWritable } from '../read-only-mode.js';
import { getConfigValue } from '../../util/config.js';
import { assertNetStorageGrowthWithinQuota, evictStorageUsageCache } from '../quota-hook.js';
import { applyJsonPatch } from './json-patch.js';

export const BUCKET_TO_DIR = Object.freeze({
    themes: 'themes',
    movingUI: 'movingUI',
    quickReplies: 'quickreplies',
    globalStates: 'states',
});

export class NamedDocRepo {
    constructor({ engine }) { this._engine = engine; }

    _key(handle, bucket, name) {
        if (!Object.prototype.hasOwnProperty.call(BUCKET_TO_DIR, bucket)) {
            throw new Error(`NamedDocRepo: invalid bucket ${bucket}`);
        }
        const rawName = String(name ?? '');
        if (!rawName || /^\.+$/.test(rawName.trim()) || /[/\\\0]/.test(rawName)) {
            throw new InvalidArgumentError(`named-doc.name is invalid: ${name}`);
        }
        return { kind: 'named-doc', handle, bucket, name: rawName };
    }

    async save(handle, bucket, name, doc) {
        assertWritable();
        if (!Object.prototype.hasOwnProperty.call(BUCKET_TO_DIR, bucket)) {
            throw new Error(`NamedDocRepo: invalid bucket ${bucket}`);
        }
        assertSafeRepoNameShape(name, { field: 'named-doc.name' });
        const key = this._key(handle, bucket, name);
        if (getConfigValue('enableUserAccounts', false, 'boolean')) {
            const existing = await this._engine.withTransaction(handle, (tx) => tx.getResource(key)).catch((err) => {
                if (err instanceof UnreadableResourceError) return null;
                throw err;
            });
            const oldBytes = existing != null ? Buffer.byteLength(JSON.stringify(existing), 'utf8') : 0;
            const newBytes = Buffer.byteLength(JSON.stringify(doc ?? {}), 'utf8');
            await assertNetStorageGrowthWithinQuota(handle, oldBytes, newBytes);
        }
        await this._engine.withTransaction(handle, (tx) =>
            tx.putResource(key, { doc }));
        evictStorageUsageCache(handle);
    }

    // Migration needs to enumerate + read named-docs cross-engine. Earlier
    // cleanup removed get/list as speculative API; restoring them now that
    // MigrationRunner is a real caller.
    async get(handle, bucket, name) {
        return this._engine.withTransaction(handle, (tx) =>
            tx.getResource(this._key(handle, bucket, name)));
    }

    async read(handle, bucket, name) {
        return this._engine.withTransaction(handle, (tx) =>
            tx.readResource(this._key(handle, bucket, name)));
    }

    async list(handle, bucket) {
        // _key validates bucket — call it for the side effect to fail fast on
        // unknown buckets, then drop the per-name field for the filter.
        this._key(handle, bucket, '__list__');
        const entries = await this._engine.withTransaction(handle, (tx) =>
            tx.listResources({ kind: 'named-doc', handle, bucket }));
        return entries.sort((a, b) => (a.key.name < b.key.name ? -1 : (a.key.name > b.key.name ? 1 : 0)));
    }

    // Like list(), but also fetches each doc's body in the same transaction.
    // Used by endpoints that need to ship named-doc contents to the client
    // (e.g. /api/settings/get and /api/settings/bootstrap surface themes /
    // movingUI / quickReplies as full objects, not just names).
    async listWithDocs(handle, bucket) {
        this._key(handle, bucket, '__list__');
        return this._engine.withTransaction(handle, async (tx) => {
            const entries = await tx.listResources({ kind: 'named-doc', handle, bucket });
            const out = [];
            for (const entry of entries) {
                const name = entry?.key?.name;
                if (!name) continue;
                const doc = await tx.getResource({ kind: 'named-doc', handle, bucket, name });
                if (doc != null) out.push({ name, doc });
            }
            out.sort((a, b) => a.name.localeCompare(b.name));
            return out;
        });
    }

    async delete(handle, bucket, name, { strict = false } = {}) {
        assertWritable();
        const removed = await this._engine.withTransaction(handle, (tx) =>
            tx.deleteResource(this._key(handle, bucket, name)));
        if (!removed && strict) {
            throw new NotFoundError('named-doc', { handle, bucket, name });
        }
        return removed;
    }

    async patch(handle, bucket, name, operations) {
        assertWritable();
        if (!Array.isArray(operations) || operations.length === 0) {
            throw new InvalidArgumentError('NamedDocRepo.patch: operations must be a non-empty array');
        }
        for (const op of operations) {
            if (!op || typeof op !== 'object' || Array.isArray(op)
                || typeof op.path !== 'string' || (op.path !== '' && !op.path.startsWith('/'))) {
                throw new InvalidArgumentError('NamedDocRepo.patch: each operation must be an object with a JSON Pointer path ("" or starting with "/")');
            }
        }
        const canonicalName = assertSafeRepoNameShape(name, { field: 'named-doc.name' });
        const key = this._key(handle, bucket, canonicalName);
        return this._engine.withTransaction(handle, async (tx) => {
            const envelope = await tx.readResource(key);
            if (envelope.exists && !envelope.valid) {
                throw new UnreadableResourceError(
                    'named-doc',
                    `Cannot patch unreadable named document "${bucket}/${canonicalName}" for handle "${handle}"`,
                    { handle, bucket, name: canonicalName },
                );
            }
            const existing = envelope.exists ? envelope.value : null;
            const seed = (existing && typeof existing === 'object' && !Array.isArray(existing)) ? existing : {};
            const next = applyJsonPatch(seed, operations);
            await tx.putResource(key, { doc: next });
            return {
                applied: operations.length,
                created: !envelope.exists,
                state: next,
            };
        });
    }
}
