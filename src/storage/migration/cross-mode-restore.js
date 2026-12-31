// Cross-mode restore orchestrator. Called by restoreUserBackupArchive when
// engineMeta.engineKind !== currentEngine.kind.
//
// Flow:
//   1. acquireMigrationLock + setReadOnly(true)
//   2. materializeTransientSource(engineMeta, zip, scratchCreds) — build a live
//      source engine instance populated from the ZIP's dump; an invalid dump
//      fails here, before any destination work
//   3. snapshot live destination (overwrite mode only) — so a failure can roll back
//   4. MigrationRunner(transient→liveEngine, categories=selectionToRunnerCategories,
//      skipInternalSnapshot=true, destHandle=realHandle).migrateUser(scratchHandle)
//   5. extractFsTreeCategories(zip, dirs, selection) — secrets/characters/etc.
//   6. transient.cleanup() — drop scratch dir / scratch DB rows
//   7. removeSnapshot (on success) or restoreFromSnapshot (on failure)
//   8. setReadOnly(false) + releaseMigrationLock
//
// Errors are surfaced as typed errors so the route handler maps to 400/500.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';

import { ChatRepo } from '../repositories/chat-repo.js';
import { SettingsRepo } from '../repositories/settings-repo.js';
import { PresetRepo } from '../repositories/preset-repo.js';
import { WorldInfoRepo } from '../repositories/world-info-repo.js';
import { NamedDocRepo } from '../repositories/named-doc-repo.js';
import { GroupRepo } from '../repositories/group-repo.js';
import { StatsRepo } from '../repositories/stats-repo.js';
import { ENGINE_DUMP_ENTRY, ENGINE_META_ENTRY, SCRATCH_HANDLE_PREFIX } from '../engine-backup-entries.js';
import { hasGitMetadataSegment } from '../../util.js';
import {
    classifyExtensionGitPath,
    hasNonCanonicalGitSegment,
    readStreamUtf8,
    sanitizeGitEntryContent,
} from '../../git/safe-git-archive.js';
import { assertWritable } from '../read-only-mode.js';
import { MigrationRunner } from './runner.js';
import { snapshotUser, restoreFromSnapshot, removeSnapshot } from './backup.js';
import { acquireMigrationLock, releaseMigrationLock, makeHolderId, startHeartbeat, stopHeartbeat } from './lock.js';
import { materializeTransientSource } from './transient-source.js';
import {
    ENGINE_CATEGORY_KEYS,
    FS_TREE_CATEGORIES,
    classifyBackupDirEntry,
    classifySkillDirEntry,
    selectionToEngineCategories,
    normalizeEngineCategories,
    intersectEngineCategories,
    hasAnyEngineCategory,
} from './selection-mapping.js';
import { RestoreDumpInvalidError } from '../errors.js';
import {
    snapshotDirectoryForOverwrite,
    discardRestoreSnapshots,
    rollbackRestoreSnapshots,
} from '../restore-snapshots.js';
import { STAGING_PREFIX } from '../../sync/staging.js';
import {
    CrossModeScratchCredsRequiredError,
    CrossModeScratchConnectionError,
    CrossModeConversionFailedError,
} from './cross-mode-errors.js';
import { getDirectorySizeBytes } from '../../admin-settings.js';
import { QuotaExceededError, evictStorageUsageCache, getUserQuotaStatus } from '../../users/quota-middleware.js';

/**
 * @typedef {object} CrossModeRestoreOpts
 * @property {string} dataRoot
 * @property {object} currentEngine
 * @property {Function} [getUserDirectories]   — directoriesByHandle factory for the live engine.
 * @property {(event: object) => void} [onProgress]
 * @property {{ mysqlUrl?: string, postgresUrl?: string, mysqlPoolSize?: number, postgresPoolSize?: number }} [scratchCreds]
 */

/**
 * Resolve the 8-key engine category map exported by an archive.
 * Legacy metadata omitting `categories` is treated as exporting all 8 categories;
 * a non-object `categories` field throws `RestoreDumpInvalidError`.
 *
 * @param {{ categories?: unknown }|null|undefined} engineMeta
 */
export function resolveExportedEngineCategories(engineMeta) {
    if (!engineMeta || engineMeta.categories === undefined || engineMeta.categories === null) {
        return Object.fromEntries(ENGINE_CATEGORY_KEYS.map((key) => [key, true]));
    }
    if (typeof engineMeta.categories !== 'object' || Array.isArray(engineMeta.categories)) {
        throw new RestoreDumpInvalidError(`Invalid ${ENGINE_META_ENTRY} categories: expected an object`);
    }
    return normalizeEngineCategories(engineMeta.categories);
}

/**
 * @param {string} zipPath
 * @param {{ engineKind: string, handle?: string, categories?: Record<string, unknown> }} engineMeta
 * @param {object} dirs        Live user's `directories` object (must have `.root`).
 * @param {object} selection   10-key backup-category selection.
 * @param {'merge'|'overwrite'} mode
 * @param {CrossModeRestoreOpts} opts
 */
export async function crossModeRestore(zipPath, engineMeta, dirs, selection, mode, opts) {
    const { dataRoot, currentEngine, onProgress, scratchCreds } = opts;
    if (!zipPath) throw new Error('crossModeRestore: zipPath is required');
    if (!engineMeta?.engineKind) throw new Error('crossModeRestore: engineMeta.engineKind is required');
    if (!dirs?.root) throw new Error('crossModeRestore: dirs.root is required');
    if (!currentEngine?.kind) throw new Error('crossModeRestore: currentEngine is required');
    if (!dataRoot) throw new Error('crossModeRestore: dataRoot is required');
    assertWritable();

    const requestedCategories = selectionToEngineCategories(selection);
    const exportedCategories = resolveExportedEngineCategories(engineMeta);
    const effectiveCategories = intersectEngineCategories(requestedCategories, exportedCategories);
    const shouldMigrateEngine = hasAnyEngineCategory(effectiveCategories);

    const handle = path.basename(dirs.root);
    const backupRoot = path.join(dataRoot, '_storage-migrations');
    fs.mkdirSync(backupRoot, { recursive: true });

    // Gate: if backup is from mysql/pg and engine data will be migrated, the
    // operator must supply a scratch DB connection string (400, not 500).
    if (shouldMigrateEngine && engineMeta.engineKind === 'mysql' && !scratchCreds?.mysqlUrl) {
        throw new CrossModeScratchCredsRequiredError('mysql');
    }
    if (shouldMigrateEngine && engineMeta.engineKind === 'postgres' && !scratchCreds?.postgresUrl) {
        throw new CrossModeScratchCredsRequiredError('postgres');
    }

    const scratchHandle = SCRATCH_HANDLE_PREFIX + crypto.randomBytes(16).toString('hex');
    const holderId = makeHolderId();
    const startedAt = Date.now();

    let snapshotPath = null;
    const externalSnapshots = [];
    let destinationStarted = false;
    let transient = null;
    let heartbeat = null;
    const lockAcquired = await tryAcquireLock(dataRoot, holderId);
    if (!lockAcquired.ok) {
        // Bubble the lock contention up so the route returns 409.
        const err = new Error(lockAcquired.message);
        err.code = 'MIGRATION_LOCKED';
        throw err;
    }
    heartbeat = startHeartbeat({ dataRoot, holderId });

    // Ensure the live user dir exists before snapshotting — snapshotUser
    // throws if userRoot is missing (e.g. fresh user dir, CLI ingest into a
    // brand-new handle). Treat missing dir as "nothing to snapshot" but
    // still create it so the subsequent extract has a target.
    if (!fs.existsSync(dirs.root)) {
        fs.mkdirSync(dirs.root, { recursive: true });
    }

    const preQuotaStatus = opts.quotaUser ? await getUserQuotaStatus(opts.quotaUser, { useCache: false }) : null;
    const quotaEnforced = Boolean(preQuotaStatus?.enforced);
    const snapshotEngine = (shouldMigrateEngine || currentEngine.kind === 'sqlite') ? currentEngine : null;
    const hasFsTreeWork = hasSelectedFsTreeTargets(selection, { includeGlobalExtensions: !!opts.includeGlobalExtensions });

    let cleanupWarning = null;
    try {
        let migrationStats = {
            settings: 0,
            presets: 0,
            preset_states: 0,
            worlds: 0,
            chats: 0,
            chat_states: 0,
            named_docs: 0,
            groups: 0,
            stats: 0,
        };

        if (shouldMigrateEngine) {
            // 1. Materialize transient source engine populated from the ZIP
            //    before touching any live destination state.
            transient = await materializeTransientSource(engineMeta, zipPath, {
                dataRoot, scratchHandle, scratchCreds,
            });
        }

        // 2. Snapshot live destination unconditionally in overwrite mode (and
        //    under quota enforcement so over-quota merges roll back atomically).
        if ((mode === 'overwrite' || quotaEnforced) && (shouldMigrateEngine || hasFsTreeWork)) {
            try {
                snapshotPath = await snapshotUser({
                    handle,
                    userRoot: dirs.root,
                    backupRoot,
                    engine: snapshotEngine,
                });
            } catch (err) {
                throw new CrossModeConversionFailedError(err, {
                    rollback: 'not-started',
                    snapshotPath: null,
                });
            }
        }

        if (shouldMigrateEngine) {
            // 3. MigrationRunner: scratch source → live destination.
            //    In overwrite mode, clear existing rows/files in the selected
            //    categories first so stale records do not survive as a merge.
            const sourceRepos = buildRepos(transient.engine);
            const destRepos = buildRepos(currentEngine);
            const runnerCategories = {
                settings: effectiveCategories.settings,
                globalStates: effectiveCategories.globalStates,
                presets: effectiveCategories.presets,
                namedDocs: effectiveCategories.namedDocs,
                worlds: effectiveCategories.worlds,
                chats: effectiveCategories.chats,
                groups: effectiveCategories.groups,
                stats: effectiveCategories.stats,
            };
            const runner = new MigrationRunner({
                sourceRepos,
                sourceEngine: transient.engine,
                destRepos,
                snapshotPaths: {
                    dataRoot,
                    backupRoot,
                    getUserRoot: () => transient.scratchDirs.root,
                },
                categories: runnerCategories,
                skipInternalSnapshot: true,
            });

            destinationStarted = true;
            if (mode === 'overwrite') {
                await currentEngine.clearUserCategories(handle, effectiveCategories);
            }
            migrationStats = await runner.migrateUser(scratchHandle, {
                destHandle: handle,
                onProgress: (event) => {
                    if (!onProgress || !event?.stage) return;
                    try {
                        onProgress({ phase: 'convert', stage: event.stage, counts: event.counts });
                    } catch { /* sink errors */ }
                },
            });
        }

        // 4. Extract fs-tree categories straight into the live user's dirs.
        if (hasFsTreeWork) {
            destinationStarted = true;
        }
        const extractResult = await extractFsTreeCategories(zipPath, dirs, selection, {
            mode,
            includeGlobalExtensions: !!opts.includeGlobalExtensions,
            onProgress,
            externalSnapshots,
        });

        if (quotaEnforced) {
            const resolvedUserRoot = path.resolve(dirs.root);
            let pendingSnapshotBytesInRoot = 0;
            for (const snap of externalSnapshots) {
                const snapPath = snap?.snapshot ? path.resolve(snap.snapshot) : '';
                if (!snapPath || (snapPath !== resolvedUserRoot && !snapPath.startsWith(resolvedUserRoot + path.sep))) {
                    continue;
                }
                if (snap.type === 'file') {
                    const stat = await fsPromises.stat(snapPath).catch(() => null);
                    if (stat?.isFile()) pendingSnapshotBytesInRoot += stat.size;
                } else if (snap.type === 'directory' || snap.type === 'directory-contents') {
                    pendingSnapshotBytesInRoot += await getDirectorySizeBytes(snapPath);
                }
            }
            evictStorageUsageCache(handle);
            const postQuota = await getUserQuotaStatus(opts.quotaUser, { useCache: false });
            const effectiveUsedBytes = Math.max(0, postQuota.usedBytes - pendingSnapshotBytesInRoot);
            if (postQuota.enforced && effectiveUsedBytes > postQuota.quotaBytes) {
                throw new QuotaExceededError(effectiveUsedBytes, postQuota.quotaBytes);
            }
        }

        // 5. Success: drop the snapshot and tear down the transient.
        if (externalSnapshots.length > 0) {
            await discardRestoreSnapshots(externalSnapshots);
            externalSnapshots.length = 0;
        }
        if (snapshotPath) {
            try { removeSnapshot(snapshotPath); } catch { /* preserve on rm failure */ }
            snapshotPath = null;
        }
        if (transient) {
            try {
                await transient.cleanup();
            } catch (err) {
                cleanupWarning = err instanceof Error ? err.message : String(err);
            }
            transient = null;
        }

        return {
            restoredCount: extractResult.restoredCount,
            failedCount: extractResult.failedCount,
            crossMode: {
                sourceKind: engineMeta.engineKind,
                destKind: currentEngine.kind,
                scratchHandle,
                durationMs: Date.now() - startedAt,
                converted: {
                    settings: migrationStats.settings,
                    presets: migrationStats.presets,
                    preset_states: migrationStats.preset_states,
                    worlds: migrationStats.worlds,
                    chats: migrationStats.chats,
                    chat_states: migrationStats.chat_states,
                    named_docs: migrationStats.named_docs,
                    groups: migrationStats.groups,
                    stats: migrationStats.stats,
                },
                cleanupWarning,
            },
        };
    } catch (err) {
        // Rollback path. Three states:
        //   - overwrite + snapshot exists  → restore live dest from snapshot
        //   - merge (no snapshot)          → cannot roll back, surface warning
        //   - rollback itself fails        → CCFE.partial with snapshotPath
        // Always try to clean up the transient last so a leaked scratch
        // doesn't survive the failure.
        //
        // Don't re-wrap if `err` is already a typed cross-mode error or an
        // invalid engine dump: those carry their own HTTP code (400 for
        // creds/connection/invalid dump, 500 for the generic conversion
        // failure). Wrapping a creds-required error in a
        // generic conversion failure would silently degrade it to 500 and
        // lose the structured payload the UI uses to prompt the operator.
        return await recoverCrossModeFailure(err, { destinationStarted, snapshotPath, externalSnapshots, transient, handle, dirs, currentEngine: snapshotEngine });
    } finally {
        if (heartbeat) {
            try { stopHeartbeat(heartbeat); } catch { /* best-effort */ }
        }
        try { await releaseMigrationLock({ dataRoot, holderId }); } catch { /* best-effort */ }
    }
}

/** Recover the destination before preserving a typed refusal or reporting partial data. */
export async function recoverCrossModeFailure(error, { destinationStarted, snapshotPath, externalSnapshots = [], transient, handle, dirs, currentEngine }) {
    const typed = error instanceof CrossModeConversionFailedError
        || error instanceof CrossModeScratchCredsRequiredError
        || error instanceof CrossModeScratchConnectionError
        || error instanceof RestoreDumpInvalidError
        || error instanceof QuotaExceededError;
    let rollback = destinationStarted ? 'merge-no-snapshot' : 'not-started';
    let rollbackError = null;
    try {
        const hasUserSnapshot = Boolean(destinationStarted && snapshotPath);
        const hasExternalSnapshots = Array.isArray(externalSnapshots) && externalSnapshots.length > 0;
        if (hasUserSnapshot || hasExternalSnapshots) {
            const rollbackErrors = [];
            if (hasUserSnapshot) {
                try {
                    await restoreFromSnapshot({ handle, userRoot: dirs.root, backupPath: snapshotPath, engine: currentEngine });
                } catch (userRollbackError) {
                    rollbackErrors.push(userRollbackError);
                }
            }
            if (hasExternalSnapshots) {
                try {
                    const orphaned = await rollbackRestoreSnapshots(externalSnapshots);
                    if (orphaned.length > 0) {
                        const paths = orphaned.map(snap => snap.snapshot ?? snap.original).join(', ');
                        rollbackErrors.push(new Error(`Manual recovery required for global extensions snapshot(s): ${paths}`));
                    }
                } catch (extRollbackError) {
                    rollbackErrors.push(extRollbackError);
                }
            }
            if (rollbackErrors.length === 0) {
                rollback = 'ok';
            } else {
                rollback = 'partial';
                rollbackError = rollbackErrors.length === 1
                    ? rollbackErrors[0]
                    : Object.assign(
                        new Error(rollbackErrors.map(e => e?.message || String(e)).join('; ')),
                        { errors: rollbackErrors },
                    );
            }
        }
    } finally {
        if (transient) {
            try { await transient.cleanup(); } catch (cleanupError) {
                // Keep the recovery error authoritative, but retain cleanup
                // diagnostics rather than suppressing them.
                error.cleanupError = cleanupError;
            }
        }
    }
    if (typed && (rollback === 'not-started' || rollback === 'ok')) throw error;
    throw new CrossModeConversionFailedError(error, { rollback, rollbackError, snapshotPath });
}

function buildRepos(engine) {
    return {
        chat: new ChatRepo({ engine }),
        settings: new SettingsRepo({ engine }),
        preset: new PresetRepo({ engine }),
        worldInfo: new WorldInfoRepo({ engine }),
        namedDoc: new NamedDocRepo({ engine }),
        group: new GroupRepo({ engine }),
        stats: new StatsRepo({ engine }),
    };
}

async function tryAcquireLock(dataRoot, holderId) {
    try {
        await acquireMigrationLock({ dataRoot, holderId });
        return { ok: true };
    } catch (err) {
        return { ok: false, message: err?.message || String(err) };
    }
}

function hasSelectedFsTreeTargets(selection, { includeGlobalExtensions = false } = {}) {
    for (const cat of FS_TREE_CATEGORIES) {
        if (cat === 'globalExtensions' && !includeGlobalExtensions) continue;
        if (selection?.[cat]) return true;
    }
    if (selection?.chats || selection?.settings || selection?.secrets) return true;
    if (selection?.settings || selection?.presets || selection?.characters) return true;
    return false;
}

async function clearDirectoryContents(dirPath) {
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
}

async function clearFilteredDirectoryEntries(rootDir, match) {
    const walk = async (currentDir, relPrefix) => {
        let entries;
        try {
            entries = await fsPromises.readdir(currentDir, { withFileTypes: true });
        } catch (err) {
            if (err?.code === 'ENOENT') return;
            throw err;
        }
        for (const entry of entries) {
            const fullPath = path.join(currentDir, entry.name);
            const relPosixPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                await walk(fullPath, relPosixPath);
                const remaining = await fsPromises.readdir(fullPath).catch(() => null);
                if (Array.isArray(remaining) && remaining.length === 0) {
                    await fsPromises.rmdir(fullPath).catch(() => {});
                }
            } else if (match(relPosixPath)) {
                await fsPromises.rm(fullPath, { force: true });
            }
        }
    };
    await walk(rootDir, '');
}

async function clearFsTreeTargets(rules, { skipTargetDirs = new Set() } = {}) {
    const clearedExact = new Set();
    const clearedWholeDirs = new Set();
    for (const rule of rules) {
        if (rule.exact) {
            if (clearedExact.has(rule.targetPath)) continue;
            clearedExact.add(rule.targetPath);
            await fsPromises.rm(rule.targetPath, { force: true });
            continue;
        }
        if (skipTargetDirs.has(rule.targetDir)) continue;
        if (typeof rule.match === 'function') {
            if (clearedWholeDirs.has(rule.targetDir)) continue;
            await clearFilteredDirectoryEntries(rule.targetDir, rule.match);
            continue;
        }
        if (clearedWholeDirs.has(rule.targetDir)) continue;
        clearedWholeDirs.add(rule.targetDir);
        await clearDirectoryContents(rule.targetDir);
    }
}

async function zipHasMatchingFsTreeEntries(zipPath, rules) {
    if (!rules.length) return false;
    return await new Promise((resolve, reject) => {
        yauzl.open(zipPath, { lazyEntries: true, decodeStrings: true }, (openErr, zipfile) => {
            if (openErr) return reject(openErr);
            let settled = false;
            const finish = (err, found = false) => {
                if (settled) return;
                settled = true;
                try { zipfile.close(); } catch { /* best-effort */ }
                if (err) reject(err);
                else resolve(found);
            };
            zipfile.readEntry();
            zipfile.on('entry', (entry) => {
                const name = entry.fileName;
                if (name === ENGINE_META_ENTRY || name === ENGINE_DUMP_ENTRY || name === 'manifest.json' || name.endsWith('/')) {
                    zipfile.readEntry();
                    return;
                }
                const unixFileType = (entry.externalFileAttributes >> 16) & 0o170000;
                if (unixFileType === 0o120000) {
                    zipfile.readEntry();
                    return;
                }
                if (matchFsTreeRule(name, rules)) {
                    finish(null, true);
                    return;
                }
                zipfile.readEntry();
            });
            zipfile.on('end', () => finish(null, false));
            zipfile.on('error', (err) => finish(err));
        });
    });
}

/**
 * Stream-extract entries from `zipPath` into the live user's `dirs`, restricted
 * to the FS_TREE_CATEGORIES (plus filtered `backups/` and `skills/`) the user
 * selected. Engine sentinels and non-selected paths are skipped. Returns
 * `{restoredCount, failedCount}`.
 *
 * This is independent of users-private.js's restoreUserBackupArchive on
 * purpose: that function handles the same-mode path end-to-end (including
 * engine dump replay) and intermixes db-side work; cross-mode wants ONLY
 * fs-tree extracts, since the db-side has already been handled by
 * MigrationRunner.
 *
 * @param {string} zipPath
 * @param {object} dirs            Live user directories object (root + per-category subdirs).
 * @param {object} selection
 * @param {{ mode?: 'merge'|'overwrite', includeGlobalExtensions?: boolean, onProgress?: Function, externalSnapshots?: Array<object> }} opts
 */
export async function extractFsTreeCategories(zipPath, dirs, selection, opts = {}) {
    const mode = opts.mode === 'overwrite' ? 'overwrite' : 'merge';
    const includeGlobalExtensions = !!opts.includeGlobalExtensions;
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const managesOwnSnapshots = !Array.isArray(opts.externalSnapshots);
    const activeExternalSnapshots = managesOwnSnapshots ? [] : opts.externalSnapshots;

    // Build the set of category names we'll honor, then the per-category
    // prefix → target-dir map. We resolve a few category-to-relpath
    // mappings here (matching USER_DIRECTORY_TEMPLATE keys + the
    // categories that span multiple subdirs).
    const enabled = new Set();
    for (const cat of FS_TREE_CATEGORIES) {
        if (cat === 'globalExtensions' && !includeGlobalExtensions) continue;
        if (selection?.[cat]) enabled.add(cat);
    }
    const hasBackupSelection = Boolean(selection?.chats || selection?.settings || selection?.secrets);
    const hasSkillSelection = Boolean(selection?.settings || selection?.presets || selection?.characters);
    if (enabled.size === 0 && !hasBackupSelection && !hasSkillSelection) {
        return { restoredCount: 0, failedCount: 0 };
    }

    // Each entry: { prefix: zip-entry-prefix (relative, posix), targetDir: absolute }.
    // Exact rules match a single root-relative file (secrets.json, image-metadata.json).
    let rules = buildFsTreeRules(enabled, dirs, selection);
    if (rules.length === 0) {
        return { restoredCount: 0, failedCount: 0 };
    }

    const snapshottedTargetDirs = new Set();
    if (mode === 'overwrite') {
        const globalExtRules = rules.filter((rule) => rule.category === 'globalExtensions');
        if (globalExtRules.length > 0) {
            // Host-wide global extensions live outside per-user dirs.root (and outside
            // snapshotUser). Never wipe them when the archive has no global extension
            // entries, and take an explicit rollback-capable snapshot before overwriting.
            const hasGlobalExtEntries = await zipHasMatchingFsTreeEntries(zipPath, globalExtRules);
            if (!hasGlobalExtEntries) {
                rules = rules.filter((rule) => rule.category !== 'globalExtensions');
            } else {
                const globalExtDir = globalExtRules[0].targetDir;
                const snapshotId = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
                const snapshotSuffix = `.restore-snapshot-${snapshotId}`;
                const inPlaceSnapshotName = `${STAGING_PREFIX}replaced-restore-snapshot-${snapshotId}`;
                try {
                    await snapshotDirectoryForOverwrite(
                        globalExtDir,
                        snapshotSuffix,
                        inPlaceSnapshotName,
                        activeExternalSnapshots,
                    );
                } catch (snapshotError) {
                    const orphaned = await rollbackRestoreSnapshots(activeExternalSnapshots);
                    activeExternalSnapshots.length = 0;
                    const baseMessage = snapshotError instanceof Error ? snapshotError.message : String(snapshotError);
                    if (orphaned.length > 0) {
                        const paths = orphaned.map(snap => snap.snapshot ?? snap.original).join(', ');
                        throw new Error(`Failed to snapshot global extensions before overwrite: ${baseMessage}. Manual recovery required for: ${paths}`);
                    }
                    throw new Error(`Failed to snapshot global extensions before overwrite: ${baseMessage}`);
                }
                snapshottedTargetDirs.add(globalExtDir);
            }
        }
        if (rules.length === 0) {
            return { restoredCount: 0, failedCount: 0 };
        }
        await clearFsTreeTargets(rules, { skipTargetDirs: snapshottedTargetDirs });
    }

    let restoredCount = 0;
    let failedCount = 0;
    let extractTotal = 0;
    let lastProgressAt = 0;
    const reportProgress = (current, total, force = false) => {
        if (!onProgress) return;
        const now = Date.now();
        if (!force && now - lastProgressAt < 200) return;
        lastProgressAt = now;
        try {
            onProgress({ phase: 'extract', current, total });
        } catch { /* sink errors */ }
    };

    try {
        await new Promise((resolve, reject) => {
            yauzl.open(zipPath, { lazyEntries: true, decodeStrings: true }, (openErr, zipfile) => {
                if (openErr) return reject(openErr);
                extractTotal = typeof zipfile.entryCount === 'number' ? zipfile.entryCount : 0;
                let finished = false;
                const finish = (err) => {
                    if (finished) return;
                    finished = true;
                    if (err) {
                        try { zipfile.close(); } catch { /* best-effort */ }
                        reject(err);
                    } else {
                        resolve();
                    }
                };

                zipfile.readEntry();
                zipfile.on('entry', (entry) => {
                    (async () => {
                        const name = entry.fileName;
                        // Skip sentinels + manifest + directory entries; engine dump
                        // is consumed by transient source, not extracted here.
                        if (name === ENGINE_META_ENTRY || name === ENGINE_DUMP_ENTRY || name === 'manifest.json') {
                            zipfile.readEntry();
                            return;
                        }
                        if (name.endsWith('/')) {
                            zipfile.readEntry();
                            return;
                        }
                        const unixFileType = (entry.externalFileAttributes >> 16) & 0o170000;
                        if (unixFileType === 0o120000) {
                            zipfile.readEntry();
                            return;
                        }
                        const matched = matchFsTreeRule(name, rules);
                        if (!matched) {
                            zipfile.readEntry();
                            return;
                        }
                        const { targetPath: target, gitMeta } = matched;
                        const isTextGitMetadata = Boolean(gitMeta && gitMeta.kind !== 'binary');
                        if (!isTextGitMetadata) {
                            await fsPromises.mkdir(path.dirname(target), { recursive: true });
                        }
                        zipfile.openReadStream(entry, async (streamErr, readStream) => {
                            if (streamErr) return finish(streamErr);
                            try {
                                if (isTextGitMetadata) {
                                    const rawText = await readStreamUtf8(readStream);
                                    const sanitized = sanitizeGitEntryContent(gitMeta.kind, rawText, gitMeta.gitRelPath);
                                    if (sanitized === null) {
                                        zipfile.readEntry();
                                        return;
                                    }
                                    await fsPromises.mkdir(path.dirname(target), { recursive: true });
                                    await fsPromises.chmod(target, 0o644).catch(() => {});
                                    await fsPromises.writeFile(target, sanitized, { encoding: 'utf8', mode: 0o644 });
                                } else {
                                    await fsPromises.chmod(target, 0o644).catch(() => {});
                                    await pipeline(readStream, fs.createWriteStream(target, { mode: 0o644 }));
                                }
                                const lastModDate = typeof entry.getLastModDate === 'function' ? entry.getLastModDate() : null;
                                if (lastModDate instanceof Date && Number.isFinite(lastModDate.getTime())) {
                                    await fsPromises.utimes(target, lastModDate, lastModDate).catch(() => {});
                                }
                                restoredCount += 1;
                                reportProgress(restoredCount + failedCount, extractTotal, false);
                                zipfile.readEntry();
                            } catch (writeErr) {
                                failedCount += 1;
                                reportProgress(restoredCount + failedCount, extractTotal, true);
                                finish(writeErr);
                            }
                        });
                    })().catch(finish);
                });
                zipfile.on('end', () => finish());
                zipfile.on('error', finish);
            });
        });

        if (managesOwnSnapshots && activeExternalSnapshots.length > 0) {
            await discardRestoreSnapshots(activeExternalSnapshots);
        }
    } catch (err) {
        if (managesOwnSnapshots && activeExternalSnapshots.length > 0) {
            await rollbackRestoreSnapshots(activeExternalSnapshots);
        }
        throw err;
    }

    reportProgress(restoredCount + failedCount, extractTotal, true);
    return { restoredCount, failedCount };
}

/**
 * Build the per-category prefix→target-dir rules. Each rule has:
 *   - prefix: posix-style zip entry prefix (e.g. 'chats/', 'secrets.json')
 *   - targetDir: absolute path the suffix is appended to (for prefix-based
 *                rules) or the absolute file path (for exact-name rules)
 *   - exact:    true when prefix matches the whole entry name (no suffix).
 *
 * The category→prefix map mirrors getUserBackupTargets in src/users.js.
 */
function buildFsTreeRules(enabled, dirs, selection = {}) {
    const rules = [];
    if (enabled.has('secrets')) {
        rules.push({ prefix: 'secrets.json', targetPath: path.resolve(dirs.root, 'secrets.json'), exact: true });
    }
    if (enabled.has('characters')) {
        if (dirs.characters) rules.push({ prefix: 'characters/', targetDir: path.resolve(dirs.characters), exact: false });
        if (dirs.avatars) rules.push({ prefix: 'User Avatars/', targetDir: path.resolve(dirs.avatars), exact: false });
        if (dirs.backgrounds) rules.push({ prefix: 'backgrounds/', targetDir: path.resolve(dirs.backgrounds), exact: false });
        const cardAppsDir = dirs.cardApps ? path.resolve(dirs.cardApps) : (dirs.root ? path.resolve(dirs.root, 'card-apps') : null);
        if (cardAppsDir) rules.push({ prefix: 'card-apps/', targetDir: cardAppsDir, exact: false });
    }
    if (enabled.has('assets')) {
        if (dirs.assets) rules.push({ prefix: 'assets/', targetDir: path.resolve(dirs.assets), exact: false });
        if (dirs.files) rules.push({ prefix: 'user/files/', targetDir: path.resolve(dirs.files), exact: false });
        if (dirs.userImages) rules.push({ prefix: 'user/images/', targetDir: path.resolve(dirs.userImages), exact: false });
        if (dirs.comfyWorkflows) rules.push({ prefix: 'user/workflows/', targetDir: path.resolve(dirs.comfyWorkflows), exact: false });
        if (dirs.root) rules.push({ prefix: 'image-metadata.json', targetPath: path.resolve(dirs.root, 'image-metadata.json'), exact: true });
    }
    if (enabled.has('extensions') && dirs.extensions) {
        rules.push({ prefix: 'extensions/', targetDir: path.resolve(dirs.extensions), exact: false, allowSanitizedGit: true });
    }
    if (enabled.has('vectors') && dirs.vectors) {
        rules.push({ prefix: 'vectors/', targetDir: path.resolve(dirs.vectors), exact: false });
    }
    if (enabled.has('globalExtensions')) {
        // globalExtensions targets a process-global dir, NOT a per-user one.
        // We rely on the live runtime's PUBLIC_DIRECTORIES.globalExtensions.
        // To avoid pulling it through the import chain here (this module prefers
        // to stay self-contained) we expose the rule via dirs.globalExtensions
        // if the caller passed it; otherwise skip silently.
        if (dirs.globalExtensions) {
            rules.push({ prefix: 'public/scripts/extensions/third-party/', targetDir: path.resolve(dirs.globalExtensions), exact: false, allowSanitizedGit: true, category: 'globalExtensions' });
            rules.push({ prefix: 'scripts/extensions/third-party/', targetDir: path.resolve(dirs.globalExtensions), exact: false, allowSanitizedGit: true, category: 'globalExtensions' });
            rules.push({ prefix: 'extensions/third-party/', targetDir: path.resolve(dirs.globalExtensions), exact: false, allowSanitizedGit: true, category: 'globalExtensions' });
            rules.push({ prefix: 'third-party/', targetDir: path.resolve(dirs.globalExtensions), exact: false, allowSanitizedGit: true, category: 'globalExtensions' });
        }
    }
    if (selection?.chats || selection?.settings || selection?.secrets) {
        const backupsDir = dirs.backups ? path.resolve(dirs.backups) : (dirs.root ? path.resolve(dirs.root, 'backups') : null);
        if (backupsDir) {
            const allBackupsMatched = Boolean(selection?.chats && selection?.settings && selection?.secrets);
            rules.push({
                prefix: 'backups/',
                targetDir: backupsDir,
                exact: false,
                match: allBackupsMatched ? null : (suffix) => Boolean(selection[classifyBackupDirEntry(suffix)]),
            });
        }
    }
    if (selection?.settings || selection?.presets || selection?.characters) {
        const skillsDir = dirs.root ? path.resolve(dirs.root, 'skills') : null;
        if (skillsDir) {
            const allSkillsMatched = Boolean(selection?.settings && selection?.presets && selection?.characters);
            rules.push({
                prefix: 'skills/',
                targetDir: skillsDir,
                exact: false,
                match: allSkillsMatched ? null : (suffix) => Boolean(selection[classifySkillDirEntry(suffix)]),
            });
        }
    }
    return rules;
}

function matchFsTreeRule(zipEntryName, rules) {
    // Refuse traversal-style entries and non-canonical Git metadata segments.
    if (zipEntryName.includes('..') || zipEntryName.startsWith('/') || zipEntryName.includes('\0') || hasNonCanonicalGitSegment(zipEntryName)) {
        return null;
    }
    const containsGitSegment = hasGitMetadataSegment(zipEntryName);
    for (const rule of rules) {
        if (rule.exact) {
            if (!containsGitSegment && zipEntryName === rule.prefix) {
                return { targetPath: rule.targetPath, gitMeta: null };
            }
            continue;
        }
        if (zipEntryName.startsWith(rule.prefix)) {
            const suffix = zipEntryName.slice(rule.prefix.length);
            if (!suffix) continue;
            if (typeof rule.match === 'function' && !rule.match(suffix)) {
                continue;
            }
            let gitMeta = null;
            if (containsGitSegment) {
                if (!rule.allowSanitizedGit) {
                    return null;
                }
                const classified = classifyExtensionGitPath(suffix);
                if (classified.kind === 'reject' || classified.kind === 'normal') {
                    return null;
                }
                gitMeta = classified;
            }
            const resolved = path.resolve(rule.targetDir, suffix);
            const root = path.resolve(rule.targetDir);
            if (resolved !== root && !resolved.startsWith(root + path.sep)) {
                // Sandbox check — refuse anything that resolves outside.
                continue;
            }
            return { targetPath: resolved, gitMeta };
        }
    }
    return null;
}
