import { Buffer } from 'node:buffer';
import { NotFoundError } from '../errors.js';
import { assertWritable } from '../read-only-mode.js';
import { getConfigValue } from '../../util/config.js';
import { assertNetStorageGrowthWithinQuota, evictStorageUsageCache } from '../quota-hook.js';
import { decodeJsonPointer } from '../json-pointer.js';
import { applyJsonPatch } from './json-patch.js';
import { getAuxiliaryWorldReferences, withWorldReferenceWrite } from '../world-reference-coordination.js';
import {
    assembleSettingsDocument,
    computePartialSettingsPatchDelta,
    planSettingsPatch,
} from '../engines/doc-partition.js';

export class SettingsRepo {
    constructor({ engine }) { this._engine = engine; }
    _key(handle) { return { kind: 'settings', handle }; }

    async get(handle) {
        return this._engine.withTransaction(handle, (tx) => tx.getResource(this._key(handle)));
    }

    async read(handle) {
        return this._engine.withTransaction(handle, (tx) => tx.readResource(this._key(handle)));
    }

    /**
     * Reads one JSON Pointer value without materializing the settings document.
     * @param {string} handle
     * @param {string} pointer RFC 6901 JSON Pointer
     * @returns {Promise<{exists: boolean, value?: unknown, type?: string}>}
     */
    async getField(handle, pointer) {
        const segments = decodeJsonPointer(pointer);
        return this._engine.withTransaction(handle, (tx) => tx.getResourceField(this._key(handle), segments));
    }

    async getFieldType(handle, pointer) {
        const segments = decodeJsonPointer(pointer);
        return this._engine.withTransaction(handle, (tx) => tx.getResourceFieldType(this._key(handle), segments));
    }

    async save(handle, doc) {
        assertWritable();
        await withWorldReferenceWrite(this._engine, handle, async assertReferences => {
            await assertReferences(getAuxiliaryWorldReferences(doc));
            if (getConfigValue('enableUserAccounts', false, 'boolean')) {
                const existing = await this._engine.withTransaction(handle, (tx) => tx.getResource(this._key(handle)));
                const oldBytes = existing != null ? Buffer.byteLength(JSON.stringify(existing), 'utf8') : 0;
                const newBytes = Buffer.byteLength(JSON.stringify(doc ?? {}), 'utf8');
                await assertNetStorageGrowthWithinQuota(handle, oldBytes, newBytes);
            }
            const res = await this._engine.withTransaction(handle, (tx) => tx.putResource(this._key(handle), { doc }));
            evictStorageUsageCache(handle);
            return res;
        });
    }

    async patch(handle, ops, { returnDoc = true } = {}) {
        assertWritable();
        return withWorldReferenceWrite(this._engine, handle, assertReferences => this._engine.withTransaction(handle, async (tx) => {
            const plan = planSettingsPatch(ops);
            if (plan.mode === 'full') {
                const existing = await tx.getResource(this._key(handle));
                if (existing == null) throw new NotFoundError('settings', { handle });
                const next = applyJsonPatch(existing, ops);
                await assertReferences(getAuxiliaryWorldReferences(next));
                await tx.putResource(this._key(handle), { doc: next });
                return next;
            }

            // Always include world_info / world_info_settings in the partial read so
            // auxiliary world-book deletion coordination inspects the exact same
            // reference set without reading unrelated settings partitions.
            const rootKeysToLoad = [...new Set([...plan.rootKeys, 'world_info', 'world_info_settings'])];
            const loaded = await tx.getSettingsEntries(handle, {
                rootKeys: rootKeysToLoad,
                extKeys: plan.extKeys,
                loadAllExt: plan.loadAllExt,
            });
            if (!loaded.exists) throw new NotFoundError('settings', { handle });

            const subset = assembleSettingsDocument(loaded.rows);
            const delta = computePartialSettingsPatchDelta(subset, ops, {
                rootKeys: plan.rootKeys,
                extKeys: plan.extKeys,
                loadAllExt: plan.loadAllExt,
                hadAnyOtherExtKeys: loaded.hasOtherExtKeys,
            });

            await assertReferences(getAuxiliaryWorldReferences(delta.patchedSubset));

            if (delta.upserts.length > 0 || delta.deletes.length > 0 || delta.deleteAllExtSection) {
                await tx.patchSettingsEntries(handle, {
                    upserts: delta.upserts,
                    deletes: delta.deletes,
                    deleteAllExtSection: delta.deleteAllExtSection,
                    updatedAt: Date.now(),
                });
            }

            if (!returnDoc) return null;
            return await tx.getResource(this._key(handle));
        }));
    }
}
