import { AsyncLocalStorage } from 'node:async_hooks';
import fsPromises from 'node:fs/promises';
import path from 'node:path';

import { FsTransaction } from './fs-engine-transaction.js';
import { PRESET_FOLDER_BY_API_ID } from '../repositories/preset-repo.js';
import { BUCKET_TO_DIR } from '../repositories/named-doc-repo.js';
import {
    ENGINE_CATEGORY_KEYS,
    hasAnyEngineCategory,
    normalizeEngineCategories,
} from '../migration/selection-mapping.js';

export class FsEngine {
    constructor({ directoriesByHandle }) {
        if (typeof directoriesByHandle !== 'function') {
            throw new TypeError('FsEngine requires { directoriesByHandle: (handle) => dirs }');
        }
        this.kind = 'fs';
        this._directoriesByHandle = directoriesByHandle;
        this._txTail = new Map();
        this._txContext = new AsyncLocalStorage();
    }

    // Serialize in-process transactions per handle (reentrancy-safe via
    // AsyncLocalStorage) so concurrent read-modify-write operations on the same
    // user directory cannot interleave across `await` boundaries and lose updates.
    async withTransaction(handle, fn) {
        const key = String(handle ?? '');
        const activeHandles = this._txContext.getStore();
        if (activeHandles && activeHandles.has(key)) {
            const tx = new FsTransaction({ directoriesByHandle: this._directoriesByHandle });
            return await fn(tx);
        }

        const prev = this._txTail.get(key) || Promise.resolve();
        const nextActive = new Set(activeHandles || []);
        nextActive.add(key);

        const run = prev.then(() => this._txContext.run(nextActive, async () => {
            try {
                const tx = new FsTransaction({ directoriesByHandle: this._directoriesByHandle });
                return await fn(tx);
            } finally {
                nextActive.delete(key);
            }
        }));
        const tail = run.catch(() => {});
        this._txTail.set(key, tail);
        try {
            return await run;
        } finally {
            if (this._txTail.get(key) === tail) {
                this._txTail.delete(key);
            }
        }
    }

    async ping(handle) { /* nothing to do */ }

    /**
     * No-op by design: the fs engine has no engine-internal rows to wipe —
     * every byte of a user's data lives in the on-disk directory tree. The
     * admin `/delete` handler's `purge=true` branch is the single, explicit
     * owner of removing that directory; `deleteUser` here runs unconditionally
     * and must therefore preserve the dir when the admin chose `purge=false`.
     * Idempotent (it does nothing).
     * @param {string} _handle
     */
    async deleteUser(_handle) {
        // intentionally empty — see jsdoc above
    }

    /**
     * Clears on-disk storage for the selected engine categories so cross-mode
     * overwrite restores replace existing records rather than merging with them.
     * @param {string} handle
     * @param {Record<string, unknown>|null} [categories]
     */
    async clearUserCategories(handle, categories = null) {
        const cats = categories == null
            ? Object.fromEntries(ENGINE_CATEGORY_KEYS.map((key) => [key, true]))
            : normalizeEngineCategories(categories);
        if (!hasAnyEngineCategory(cats)) return;
        const dirs = this._directoriesByHandle(handle);
        const clearDirectoryContents = async (dirPath) => {
            if (!dirPath) return;
            let entries;
            try {
                entries = await fsPromises.readdir(dirPath);
            } catch (err) {
                if (err?.code === 'ENOENT') return;
                throw err;
            }
            for (const name of entries) {
                await fsPromises.rm(path.join(dirPath, name), { recursive: true, force: true });
            }
        };
        if (cats.settings && dirs.root) {
            await fsPromises.rm(path.join(dirs.root, 'settings.json'), { force: true });
        }
        if (cats.globalStates) {
            await clearDirectoryContents(dirs.states);
        }
        if (cats.presets) {
            const presetDirKeys = [...new Set(Object.values(PRESET_FOLDER_BY_API_ID))];
            for (const dirKey of presetDirKeys) {
                await clearDirectoryContents(dirs[dirKey]);
            }
        }
        if (cats.namedDocs) {
            for (const [bucket, dirKey] of Object.entries(BUCKET_TO_DIR)) {
                if (bucket === 'globalStates') continue;
                await clearDirectoryContents(dirs[dirKey]);
            }
        }
        if (cats.worlds) {
            await clearDirectoryContents(dirs.worlds);
        }
        if (cats.chats) {
            await clearDirectoryContents(dirs.chats);
            await clearDirectoryContents(dirs.groupChats);
        }
        if (cats.groups) {
            await clearDirectoryContents(dirs.groups);
        }
        if (cats.stats && dirs.root) {
            await fsPromises.rm(path.join(dirs.root, 'stats.json'), { force: true });
        }
    }

    /**
     * The fs engine has no engine-internal rows to dump. The on-disk
     * directory tree (already included by createBackupArchive's
     * file/directory loop) IS the backup. createBackupArchive's
     * `kind !== 'fs'` guard ensures this method is never called in
     * production. Returning null is the documented "nothing to dump"
     * signal.
     * @param {string} _handle
     * @returns {Promise<null>}
     */
    async dumpUser(_handle) {
        return null;
    }

    /**
     * fs restore is a no-op. Backup files for fs mode are
     * regular files inside the ZIP; restoreUserBackupArchive extracts them
     * via fs writes, not via this method. The engine.kind === 'fs' branch
     * in the restore handler does not call this.
     * @param {string} _handle
     * @param {import('node:stream').Readable} _stream
     * @returns {Promise<void>}
     */
    async restoreUser(_handle, _stream) {
        // Intentionally empty.
    }

    /**
     * The fs engine stores every byte on disk, so callers rely on the
     * directory walker directly.
     * @param {string} _handle
     * @returns {Promise<null>}
     */
    async getUserStorageUsage(_handle) {
        return null;
    }

    async close() { /* nothing to do */ }
}
