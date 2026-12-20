import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

const characterFileQueues = new Map();
const characterFileLockContext = new AsyncLocalStorage();

async function acquireSingleCharacterFileLock(resolvedPath, task) {
    const previous = characterFileQueues.get(resolvedPath) || Promise.resolve();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const current = previous.then(() => gate);
    characterFileQueues.set(resolvedPath, current);
    await previous;
    try {
        return await task();
    } finally {
        release();
        if (characterFileQueues.get(resolvedPath) === current) {
            characterFileQueues.delete(resolvedPath);
        }
    }
}

/**
 * Determines whether the filesystem containing `dirPath` treats file names case-insensitively.
 * @param {string} dirPath Directory path to probe
 * @returns {boolean}
 */
export function isDirectoryCaseInsensitive(dirPath) {
    let current = path.resolve(dirPath);
    while (true) {
        const base = path.basename(current);
        const parent = path.dirname(current);
        if (parent === current) {
            return process.platform === 'win32';
        }
        const flipped = base === base.toLowerCase() ? base.toUpperCase() : base.toLowerCase();
        if (flipped !== base) {
            let actualStat;
            try {
                actualStat = fs.lstatSync(current, { bigint: true });
            } catch (error) {
                if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
                    current = parent;
                    continue;
                }
                throw error;
            }
            try {
                const flippedStat = fs.lstatSync(path.join(parent, flipped), { bigint: true });
                return actualStat.dev === flippedStat.dev && actualStat.ino === flippedStat.ino;
            } catch (error) {
                if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
                    return false;
                }
                throw error;
            }
        }
        current = parent;
    }
}

/**
 * Computes a canonical lock key for a character file path, normalizing symlinks and filesystem case sensitivity.
 * @param {string} filePath Character PNG path
 * @returns {string}
 */
export function normalizeCharacterLockKey(filePath) {
    const resolved = path.resolve(filePath);
    const dir = path.dirname(resolved);
    let canonicalDir = dir;
    try {
        canonicalDir = fs.realpathSync.native(dir);
    } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
    }
    const normalizedPath = path.join(canonicalDir, path.basename(resolved));
    return isDirectoryCaseInsensitive(canonicalDir)
        ? normalizedPath.toLowerCase()
        : normalizedPath;
}

/**
 * Resolves the target output PNG file name while preserving an existing same-stem file's extension casing.
 * @param {string} charactersDir User characters directory path
 * @param {string|Buffer} inputFile Source image path or buffer
 * @param {string} outputFile Target file stem
 * @param {{ outputFileName?: string }} [options] Optional explicit output file name override
 * @returns {string}
 */
export function resolveCharacterOutputFileName(charactersDir, inputFile, outputFile, options) {
    if (typeof options?.outputFileName === 'string' && options.outputFileName.length > 0) {
        return options.outputFileName;
    }
    if (typeof inputFile === 'string' && inputFile.length > 0) {
        const resolvedInput = path.resolve(inputFile);
        if (path.dirname(resolvedInput) === path.resolve(charactersDir)) {
            const inputBase = path.basename(resolvedInput);
            if (inputBase.replace(/\.png$/i, '') === outputFile) {
                return inputBase;
            }
        }
    }
    return `${outputFile}.png`;
}

/**
 * Serializes read-modify-write mutations per target character PNG path without
 * holding the user-wide world-reference queue across source preparation.
 * Deduplicates, normalizes, and sorts target paths to prevent AB-BA deadlocks,
 * and allows re-entrant acquisition within the same AsyncLocalStorage context.
 * @template T
 * @param {string[]} filePaths
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
export async function withCharacterFileLocks(filePaths, task) {
    const held = characterFileLockContext.getStore() || new Set();
    const candidates = Array.isArray(filePaths) ? filePaths : [];
    const needed = [...new Set(
        candidates
            .filter(filePath => typeof filePath === 'string' && filePath.length > 0)
            .map(filePath => normalizeCharacterLockKey(filePath))
            .filter(resolvedPath => !held.has(resolvedPath)),
    )].sort();
    if (needed.length === 0) {
        return await task();
    }
    if (held.size > 0) {
        let maxHeld = '';
        for (const key of held) {
            if (key > maxHeld) maxHeld = key;
        }
        const outOfOrder = needed.find(key => key < maxHeld);
        if (outOfOrder !== undefined) {
            throw new Error(
                `withCharacterFileLocks: out-of-order nested lock acquisition (${outOfOrder} < ${maxHeld}); acquire all target locks together at the outer scope`,
            );
        }
    }
    const nextHeld = new Set(held);
    const runAt = async index => {
        if (index >= needed.length) {
            return await characterFileLockContext.run(nextHeld, task);
        }
        const target = needed[index];
        nextHeld.add(target);
        return await acquireSingleCharacterFileLock(target, () => runAt(index + 1));
    };
    return await runAt(0);
}
