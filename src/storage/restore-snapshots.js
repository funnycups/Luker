import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import { ensureDirectory } from '../util/fs.js';

const DIRECTORY_RENAME_IN_PLACE_CODES = new Set(['EBUSY', 'EXDEV', 'EACCES', 'EPERM', 'EROFS']);

/**
 * Determines whether a restore target directory exists and whether its
 * overwrite snapshot must stay in-place (mount boundary or symlink) rather
 * than renaming the directory itself to a sibling path.
 * @param {string} directoryPath
 * @returns {Promise<{ exists: boolean, inPlace: boolean }>}
 */
export async function isDirectoryRequiringInPlaceSnapshot(directoryPath) {
    let targetStat;
    try {
        targetStat = await fsPromises.lstat(directoryPath);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return { exists: false, inPlace: false };
        }
        throw error;
    }

    if (targetStat.isSymbolicLink()) {
        const resolvedStat = await fsPromises.stat(directoryPath);
        if (!resolvedStat.isDirectory()) {
            throw new Error(`Expected directory at restore target: ${directoryPath}`);
        }
        return { exists: true, inPlace: true };
    }

    if (!targetStat.isDirectory()) {
        throw new Error(`Expected directory at restore target: ${directoryPath}`);
    }

    const parentStat = await fsPromises.stat(path.dirname(directoryPath));
    // Different device IDs confirm a mount boundary where rename(2) to a
    // sibling cannot succeed. Same-filesystem bind mounts share st_dev and
    // are handled via DIRECTORY_RENAME_IN_PLACE_CODES when rename fails.
    return { exists: true, inPlace: targetStat.dev !== parentStat.dev };
}

/**
 * Snapshots all entries inside `directoryPath` into an in-place staging child
 * directory so overwrite extraction can run without renaming `directoryPath`.
 * @param {string} directoryPath
 * @param {string} inPlaceSnapshotName
 * @param {Array<object>} snapshots
 */
export async function snapshotDirectoryContentsInPlace(directoryPath, inPlaceSnapshotName, snapshots) {
    const existingEntries = await fsPromises.readdir(directoryPath);
    if (existingEntries.length === 0) {
        snapshots.push({
            type: 'directory-contents',
            original: directoryPath,
            snapshot: null,
            snapshotName: null,
            complete: true,
        });
        return;
    }

    const snapshotDir = path.join(directoryPath, inPlaceSnapshotName);
    await fsPromises.mkdir(snapshotDir);
    const record = {
        type: 'directory-contents',
        original: directoryPath,
        snapshot: snapshotDir,
        snapshotName: inPlaceSnapshotName,
        complete: false,
    };
    snapshots.push(record);

    for (const entryName of existingEntries) {
        await fsPromises.rename(
            path.join(directoryPath, entryName),
            path.join(snapshotDir, entryName),
        );
    }
    record.complete = true;
}

/**
 * Snapshots `directoryPath` prior to an overwrite restore, falling back to an
 * in-place contents snapshot when the directory cannot be renamed to a sibling
 * (bind mounts, read-only parent directories, or symlinks).
 * @param {string} directoryPath
 * @param {string} snapshotSuffix
 * @param {string} inPlaceSnapshotName
 * @param {Array<object>} snapshots
 */
export async function snapshotDirectoryForOverwrite(directoryPath, snapshotSuffix, inPlaceSnapshotName, snapshots) {
    const { exists, inPlace } = await isDirectoryRequiringInPlaceSnapshot(directoryPath);
    if (!exists) {
        snapshots.push({ type: 'created', original: directoryPath, snapshot: null });
        ensureDirectory(directoryPath);
        return;
    }

    if (inPlace) {
        await snapshotDirectoryContentsInPlace(directoryPath, inPlaceSnapshotName, snapshots);
        return;
    }

    const snapshot = directoryPath + snapshotSuffix;
    try {
        await fsPromises.rename(directoryPath, snapshot);
    } catch (error) {
        if (DIRECTORY_RENAME_IN_PLACE_CODES.has(error?.code)) {
            await snapshotDirectoryContentsInPlace(directoryPath, inPlaceSnapshotName, snapshots);
            return;
        }
        throw error;
    }
    snapshots.push({ type: 'directory', original: directoryPath, snapshot });
    ensureDirectory(directoryPath);
}

/**
 * Discards overwrite restore snapshots after extraction succeeds.
 * @param {Array<object>} snapshots
 */
export async function discardRestoreSnapshots(snapshots) {
    await Promise.all(snapshots.map(async (snap) => {
        if (snap.type === 'created' || !snap.snapshot) {
            return;
        }
        try {
            if (snap.type === 'file') {
                await fsPromises.rm(snap.snapshot, { force: true });
            } else {
                await fsPromises.rm(snap.snapshot, { recursive: true, force: true });
            }
        } catch (error) {
            console.warn(`Failed to remove restore snapshot ${snap.snapshot}:`, error);
        }
    }));
}

async function rollbackDirectoryContentsSnapshot(snap) {
    let partialCleanFailed = false;

    // Only clear live entries when snapshotting finished for this directory.
    // If snapshotting aborted mid-way (complete === false), unmoved entries
    // in snap.original are still the user's untouched pre-restore data.
    if (snap.complete) {
        let liveEntries = [];
        try {
            liveEntries = await fsPromises.readdir(snap.original);
        } catch (error) {
            console.error(`Failed to list partial restore directory ${snap.original} during rollback:`, error);
            return snap;
        }

        for (const entryName of liveEntries) {
            if (snap.snapshotName && entryName === snap.snapshotName) {
                continue;
            }
            try {
                await fsPromises.rm(path.join(snap.original, entryName), { recursive: true, force: true });
            } catch (error) {
                console.error(`Failed to remove partial restore entry ${path.join(snap.original, entryName)} during rollback:`, error);
                partialCleanFailed = true;
            }
        }
    }

    if (!snap.snapshot) {
        return partialCleanFailed ? snap : null;
    }

    let snapshotEntries = [];
    try {
        snapshotEntries = await fsPromises.readdir(snap.snapshot);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return partialCleanFailed ? { ...snap, snapshot: null } : null;
        }
        console.error(`Failed to list snapshot directory ${snap.snapshot} during rollback:`, error);
        return snap;
    }

    let restoreEntryFailed = false;
    for (const entryName of snapshotEntries) {
        try {
            await fsPromises.rename(
                path.join(snap.snapshot, entryName),
                path.join(snap.original, entryName),
            );
        } catch (error) {
            console.error(`Failed to roll back snapshot entry ${path.join(snap.snapshot, entryName)} -> ${path.join(snap.original, entryName)}:`, error);
            restoreEntryFailed = true;
        }
    }

    if (restoreEntryFailed) {
        return snap;
    }

    try {
        await fsPromises.rmdir(snap.snapshot);
    } catch (error) {
        if (error?.code !== 'ENOENT') {
            console.warn(`Failed to remove empty restore snapshot directory ${snap.snapshot}:`, error);
        }
    }

    return partialCleanFailed ? { ...snap, snapshot: null } : null;
}

/**
 * Rolls back a list of overwrite restore snapshots. Returns any snapshots
 * that could not be cleanly restored or cleaned up.
 * @param {Array<object>} snapshots
 * @returns {Promise<Array<object>>}
 */
export async function rollbackRestoreSnapshots(snapshots) {
    const results = await Promise.all(snapshots.map(async (snap) => {
        if (snap.type === 'created') {
            try {
                await fsPromises.rm(snap.original, { recursive: true, force: true });
                return null;
            } catch (error) {
                console.error(`Failed to remove newly created restore target ${snap.original} during rollback:`, error);
                return snap;
            }
        }

        if (snap.type === 'directory-contents') {
            return rollbackDirectoryContentsSnapshot(snap);
        }

        try {
            if (snap.type === 'file') {
                await fsPromises.rm(snap.original, { force: true });
            } else {
                await fsPromises.rm(snap.original, { recursive: true, force: true });
            }
        } catch (error) {
            console.warn(`Failed to clear partial restore at ${snap.original} before rollback:`, error);
        }

        try {
            await fsPromises.rename(snap.snapshot, snap.original);
            return null;
        } catch (error) {
            console.error(`Failed to roll back snapshot ${snap.snapshot} -> ${snap.original}:`, error);
            return snap;
        }
    }));
    return results.filter((snap) => snap !== null);
}
