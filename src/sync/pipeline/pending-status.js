import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import git from 'isomorphic-git';

import { SYNC_CATEGORIES, resolveCategoryPaths } from '../categories.js';
import { describeSqlRecordPath, isSqlBackedCategory, parseSqlRecordBlob, readSqlRecordValue } from '../materialize.js';
import { buildPresetIdentityView, decodePresetRecordPath, resolvePresetChoicePath } from '../preset-projection.js';
import { getShadowPaths } from '../shadow.js';
import { isChatPublicationArtifactPath, isStagingEntryName } from '../staging.js';
import { assertConfinedPath } from '../../storage/path-confinement.js';
import { readPresetEntry, readPresetInventory } from '../../storage/preset-inventory.js';
import { presetRecordIdentity } from '../../storage/preset-paths.js';
import { atomicFs } from './atomic-fs.js';
import { CONFLICTS_PATH, NOTICES_PATH, conflictRecordVersion, readEntries } from './conflict-records.js';
import { MAIN_REF } from './cycle.js';
import { SYNC_METADATA_DIR, blobOidOf, readBlobBytes, readCommitFiles, resolveTreePathUnder } from './git-tree.js';
import { readLocalConflictSides } from './local-conflict-sides.js';

export { conflictRecordVersion };

/**
 * @typedef {object} PendingConflict
 * @property {string} path
 * @property {string} backendId backend of the newest `createdAt`
 * @property {string[]} backends every backend that records the path
 * @property {string | null} kept
 * @property {string | null} ours
 * @property {string | null} theirs
 * @property {string | null} current current live or retained blob of the path on `backendId`
 * @property {Record<string, string>} recordVersions record fingerprint per reporting backend
 * @property {Record<string, string | null>} currentVersions current blob per reporting backend
 * @property {boolean} stale true when any reporting backend no longer holds its `kept`
 * @property {string} oursDevice
 * @property {string} theirsDevice
 * @property {'ours' | 'theirs' | null} localSide which recorded side came from this device, or null when unknown
 * @property {number | null} oursUpdatedAt author timestamp (ms) of the `ours` merge parent, or null
 * @property {number | null} theirsUpdatedAt author timestamp (ms) of the `theirs` merge parent, or null
 * @property {string} createdAt
 */

/**
 * @typedef {object} PendingNotice
 * @property {string} path
 * @property {string} backendId
 * @property {string[]} backends
 * @property {'fork' | 'restored'} kind
 * @property {string} [chat] the chat a fork branched from
 * @property {string} device
 * @property {string} [deletedBy] the device that deleted a restored chat
 * @property {string} createdAt
 * @property {import('./conflict-records.js').NoticeTarget} target
 */

const toPosix = p => p.split(path.sep).join('/');

function enabledTargets(directories, categories) {
    const enabled = new Set(categories || []);
    const targets = [];
    for (const category of SYNC_CATEGORIES) {
        if (!enabled.has(category.id)) continue;
        for (const resolved of resolveCategoryPaths(category, directories)) {
            targets.push({
                categoryId: category.id,
                kind: resolved.kind,
                rel: toPosix(path.relative(directories.root, resolved.absolutePath)),
            });
        }
    }
    return targets;
}

function owningTarget(targets, relPath) {
    return targets.find(t => (t.kind === 'file' ? relPath === t.rel : relPath.startsWith(`${t.rel}/`))) ?? null;
}

function isExcludedPath(directories, relPath) {
    const segments = relPath.split('/');
    return segments[0] === SYNC_METADATA_DIR || segments.includes('.git') || segments.some(isStagingEntryName) || isChatPublicationArtifactPath(directories, relPath);
}

function serializeSqlRecordValue(record, value) {
    if (record.kind === 'chat') {
        const lines = [JSON.stringify(value.header)];
        for (const message of value.body || []) lines.push(JSON.stringify(message));
        return Buffer.from(`${lines.join('\n')}\n`, 'utf-8');
    }
    return Buffer.from(JSON.stringify(value, null, 4), 'utf-8');
}

async function readLiveConflictStates(ctx, side, recordPaths) {
    const view = buildPresetIdentityView({ directories: ctx.directories, files: side.files });
    const currentByPath = new Map();
    if (recordPaths.length === 0) return { view, currentByPath };

    const targets = ctx.directories?.root && Array.isArray(ctx.categories)
        ? enabledTargets(ctx.directories, ctx.categories)
        : null;
    const sqlItems = [];
    const presetItems = [];
    const fsItems = [];

    for (const relPath of recordPaths) {
        const choicePath = resolvePresetChoicePath({ directories: ctx.directories, files: side.files, recordPath: relPath, view });
        const shadowOid = side.files.get(choicePath)?.oid ?? null;
        if (!targets) {
            currentByPath.set(relPath, { oid: shadowOid, bytes: null });
            continue;
        }
        const owner = owningTarget(targets, choicePath);
        if (!owner || isExcludedPath(ctx.directories, choicePath)) {
            currentByPath.set(relPath, { oid: shadowOid, bytes: null });
            continue;
        }
        if (ctx.engine && ctx.engine.kind !== 'fs' && isSqlBackedCategory(owner.categoryId)) {
            const sqlRecord = describeSqlRecordPath(ctx.directories, choicePath);
            if (!sqlRecord) {
                currentByPath.set(relPath, { oid: null, bytes: null });
                continue;
            }
            sqlItems.push({ relPath, shadowOid, sqlRecord });
            continue;
        }
        const presetRecord = (!ctx.engine || ctx.engine.kind === 'fs') ? decodePresetRecordPath(ctx.directories, relPath) : null;
        if (presetRecord) presetItems.push({ relPath, shadowOid, presetRecord });
        else fsItems.push({ relPath, choicePath, shadowOid });
    }

    if (sqlItems.length > 0) {
        const values = await ctx.engine.withTransaction(ctx.handle, tx => Promise.all(
            sqlItems.map(item => readSqlRecordValue(tx, ctx.handle, item.sqlRecord)),
        ));
        for (let i = 0; i < sqlItems.length; i++) {
            const { relPath, shadowOid, sqlRecord } = sqlItems[i];
            const value = values[i];
            if (value === null) {
                currentByPath.set(relPath, { oid: null, bytes: null });
                continue;
            }
            const serialized = serializeSqlRecordValue(sqlRecord, value);
            const serializedOid = blobOidOf(serialized);
            if (shadowOid && shadowOid !== serializedOid) {
                const shadowBytes = await readBlobBytes({ gitdir: side.gitdir, oid: shadowOid });
                if (isDeepStrictEqual(parseSqlRecordBlob(sqlRecord, shadowBytes), value)) {
                    currentByPath.set(relPath, { oid: shadowOid, bytes: shadowBytes });
                    continue;
                }
            }
            currentByPath.set(relPath, { oid: serializedOid, bytes: serialized });
        }
    }

    if (presetItems.length > 0) {
        const inventories = new Map();
        for (const { relPath, shadowOid, presetRecord } of presetItems) {
            if (!inventories.has(presetRecord.dirKey)) {
                try {
                    inventories.set(presetRecord.dirKey, readPresetInventory({
                        folder: ctx.directories[presetRecord.dirKey],
                        dirKey: presetRecord.dirKey,
                        boundary: ctx.directories.root,
                    }));
                } catch (error) {
                    if (error?.code !== 'SYNC_UNSAFE_LIVE_PATH') throw error;
                    inventories.set(presetRecord.dirKey, null);
                }
            }
            const inventory = inventories.get(presetRecord.dirKey);
            if (!inventory) {
                currentByPath.set(relPath, { oid: shadowOid, bytes: null });
                continue;
            }
            const entry = inventory.entries.get(presetRecordIdentity(presetRecord));
            if (!entry) {
                currentByPath.set(relPath, { oid: null, bytes: null });
                continue;
            }
            const { bytes } = readPresetEntry(entry);
            currentByPath.set(relPath, { oid: blobOidOf(bytes), bytes });
        }
    }

    if (fsItems.length > 0) {
        await Promise.all(fsItems.map(async ({ relPath, choicePath, shadowOid }) => {
            let absPath;
            try {
                absPath = resolveTreePathUnder(ctx.directories.root, choicePath);
                assertConfinedPath({ boundary: ctx.directories.root, absolutePath: absPath });
            } catch (error) {
                if (error?.code && error.code !== 'SYNC_UNSAFE_LIVE_PATH' && error.code !== 'SYNC_INVALID_TREE_PATH') throw error;
                currentByPath.set(relPath, { oid: shadowOid, bytes: null });
                return;
            }
            let stat;
            try {
                stat = await fs.promises.lstat(absPath);
            } catch (error) {
                if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
                    currentByPath.set(relPath, { oid: null, bytes: null });
                    return;
                }
                throw error;
            }
            if (!stat.isFile()) {
                currentByPath.set(relPath, { oid: shadowOid, bytes: null });
                return;
            }
            const bytes = await fs.promises.readFile(absPath);
            currentByPath.set(relPath, { oid: blobOidOf(bytes), bytes });
        }));
    }

    return { view, currentByPath };
}

async function mainFilesOf(ctx) {
    const { gitDir } = getShadowPaths({ userRoot: ctx.userRoot, peerId: ctx.backendId });
    let main = null;
    try {
        main = await git.resolveRef({ fs: atomicFs, gitdir: gitDir, ref: MAIN_REF });
    } catch (error) {
        if (error.code !== 'NotFoundError') throw error;
    }
    return { gitdir: gitDir, files: main ? await readCommitFiles({ gitdir: gitDir, commitOid: main }) : new Map() };
}

/**
 * Read a conflict version blob from `gitdir`, or from the live workspace when
 * `oid` identifies an unsnapshotted live edit of a recorded pending conflict.
 *
 * @param {{ ctx: Omit<import('./cycle.js').CycleContext, 'backend'>, gitdir: string, oid: string, relPath?: string | null }} args
 * @returns {Promise<Buffer>}
 */
export async function readConflictBlobBytes({ ctx, gitdir, oid, relPath = null }) {
    try {
        return await readBlobBytes({ gitdir, oid });
    } catch (error) {
        if (error?.code !== 'NotFoundError') throw error;
        const side = await mainFilesOf(ctx);
        const records = await readEntries({ gitdir: side.gitdir, files: side.files, path: CONFLICTS_PATH, kind: 'conflicts' });
        const candidatePaths = relPath !== null
            ? (Object.hasOwn(records, relPath) ? [relPath] : [])
            : Object.keys(records);
        if (candidatePaths.length === 0) throw error;
        const { currentByPath } = await readLiveConflictStates(ctx, side, candidatePaths);
        for (const candidate of candidatePaths) {
            const live = currentByPath.get(candidate);
            if (live?.oid === oid && live.bytes !== null) return live.bytes;
        }
        throw error;
    }
}

function group(target, backendId, item) {
    const existing = target.get(item.path);
    if (!existing) {
        target.set(item.path, { ...item, backendId, backends: [backendId] });
        return;
    }
    existing.backends.push(backendId);
    const recordVersions = { ...existing.recordVersions, ...item.recordVersions };
    const currentVersions = { ...existing.currentVersions, ...item.currentVersions };
    const stale = Boolean(existing.stale || item.stale);
    const sameSides = existing.ours === item.ours && existing.theirs === item.theirs;
    const prevMeta = { localSide: existing.localSide, oursUpdatedAt: existing.oursUpdatedAt, theirsUpdatedAt: existing.theirsUpdatedAt };
    if (String(item.createdAt) > String(existing.createdAt)) {
        Object.assign(existing, item, { backendId, backends: existing.backends });
        if (sameSides) {
            existing.localSide ??= prevMeta.localSide ?? null;
            existing.oursUpdatedAt ??= prevMeta.oursUpdatedAt ?? null;
            existing.theirsUpdatedAt ??= prevMeta.theirsUpdatedAt ?? null;
        }
    } else if (sameSides) {
        existing.localSide ??= item.localSide ?? null;
        existing.oursUpdatedAt ??= item.oursUpdatedAt ?? null;
        existing.theirsUpdatedAt ??= item.theirsUpdatedAt ?? null;
    }
    if ('stale' in existing) existing.stale = stale;
    if (item.recordVersions) existing.recordVersions = recordVersions;
    if (item.currentVersions) existing.currentVersions = currentVersions;
}

async function readCommitTimestampMs(gitdir, oid, cache) {
    if (!oid) return null;
    if (cache.has(oid)) return cache.get(oid);
    let value = null;
    try {
        const { commit } = await git.readCommit({ fs: atomicFs, gitdir, oid });
        const ts = commit?.author?.timestamp ?? commit?.committer?.timestamp;
        if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) value = ts * 1000;
    } catch (error) {
        if (error?.code !== 'NotFoundError') throw error;
    }
    cache.set(oid, value);
    return value;
}

/**
 * Conflict records and notices on main of every backend of one owner,
 * one entry per path, each sorted by path. A backend whose main cannot be
 * read reports an error while readable backends remain available.
 *
 * @param {Map<string, Omit<import('./cycle.js').CycleContext, 'backend'>>} ctxByBackend
 * @returns {Promise<{ conflicts: PendingConflict[], notices: PendingNotice[], errors: object, conflictSources: Map<string, Map<string, { record: object, current: string | null }>> }>}
 */
export async function readPendingState(ctxByBackend) {
    const conflicts = new Map();
    const notices = new Map();
    const conflictSources = new Map();
    const errors = {};
    for (const [backendId, ctx] of ctxByBackend) {
        let side;
        let records;
        let pending;
        let rows;
        try {
            const read = async () => {
                side = await mainFilesOf(ctx);
                records = await readEntries({ gitdir: side.gitdir, files: side.files, path: CONFLICTS_PATH, kind: 'conflicts' });
                pending = await readEntries({ gitdir: side.gitdir, files: side.files, path: NOTICES_PATH, kind: 'notices' });
                const localSides = readLocalConflictSides({ userRoot: ctx.userRoot, backendId });
                const commitTimes = new Map();
                const recordEntries = Object.entries(records);
                const { currentByPath } = await readLiveConflictStates(ctx, side, recordEntries.map(([relPath]) => relPath));
                rows = await Promise.all(recordEntries.map(async ([relPath, record]) => {
                    const fingerprint = conflictRecordVersion(record);
                    const [oursUpdatedAt, theirsUpdatedAt] = await Promise.all([
                        readCommitTimestampMs(side.gitdir, record.mergeParents?.[0], commitTimes),
                        readCommitTimestampMs(side.gitdir, record.mergeParents?.[1], commitTimes),
                    ]);
                    return {
                        relPath,
                        record,
                        fingerprint,
                        localSide: localSides[fingerprint] ?? null,
                        oursUpdatedAt,
                        theirsUpdatedAt,
                        current: currentByPath.get(relPath)?.oid ?? null,
                    };
                }));
            };
            if (ctx.withRead) await ctx.withRead(read);
            else await read();
        } catch (error) {
            console.warn(`[sync] could not read pending records of ${backendId}`, error);
            errors[backendId] = { code: 'PENDING_READ_FAILED', message: 'Could not read pending sync records.' };
            continue;
        }
        conflictSources.set(backendId, new Map(rows.map(({ relPath, record, current }) => [relPath, { record, current }])));
        for (const { relPath, record, fingerprint, localSide, oursUpdatedAt, theirsUpdatedAt, current } of rows) {
            const { kept, ours, theirs, oursDevice, theirsDevice, createdAt } = record;
            group(conflicts, backendId, { path: relPath, kept, ours, theirs, current, stale: current !== kept, oursDevice, theirsDevice, localSide, oursUpdatedAt, theirsUpdatedAt, createdAt, recordVersions: { [backendId]: fingerprint }, currentVersions: { [backendId]: current } });
        }
        for (const [relPath, entry] of Object.entries(pending)) group(notices, backendId, { path: relPath, ...entry });
    }
    const byPath = (a, b) => a.path.localeCompare(b.path);
    return { conflicts: [...conflicts.values()].sort(byPath), notices: [...notices.values()].sort(byPath), errors, conflictSources };
}
