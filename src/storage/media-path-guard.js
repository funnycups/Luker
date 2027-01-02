import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import { clientRelativePath, isPathUnderParent } from '../util.js';

export const TRANSIENT_MEDIA_DIRNAME = '_sandbox_tmp';

async function resolveNearestExistingRealPath(targetPath) {
    let cursor = path.resolve(targetPath);
    const missingParts = [];
    while (true) {
        try {
            const real = await fsPromises.realpath(cursor);
            return missingParts.length === 0 ? real : path.resolve(real, ...missingParts.reverse());
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                throw error;
            }
            try {
                const lstat = await fsPromises.lstat(cursor);
                if (lstat.isSymbolicLink()) {
                    return null;
                }
            } catch (lstatError) {
                if (lstatError?.code !== 'ENOENT') {
                    throw lstatError;
                }
            }
            const parent = path.dirname(cursor);
            if (parent === cursor) {
                return null;
            }
            missingParts.push(path.basename(cursor));
            cursor = parent;
        }
    }
}

function isWithinOrEqual(parentDir, candidatePath) {
    return candidatePath === parentDir || isPathUnderParent(parentDir, candidatePath);
}

/**
 * Resolves a client-relative (`/user/images/...`) or absolute media path strictly
 * inside `userRoot` and `allowedRoots`, blocking traversal, symlink escapes via
 * `lstat` + `realpath`, and `_sandbox_tmp` paths unless explicitly opted in.
 *
 * @param {string} userRoot Absolute user root directory
 * @param {string} relativeOrAbsPath Client-relative path starting with `/` or absolute disk path
 * @param {object} [options]
 * @param {string[]} [options.allowedRoots] Allowed root directories (defaults to `[<userRoot>/user/images]`)
 * @param {string[]} [options.subdirOnlyRoots] Subset of `allowedRoots` where direct children are disallowed
 * @param {string | null} [options.userImagesDir] Override for `user/images` used to evaluate `_sandbox_tmp`
 * @param {boolean} [options.allowSandboxTmp=false] Allow files inside `<userImages>/_sandbox_tmp`
 * @param {boolean} [options.rejectSymlinks=true] Reject leaf symbolic links via `lstat`
 * @param {boolean} [options.requireFile=true] Reject non-regular files when target exists
 * @param {boolean} [options.mustExist=false] Return null when target does not exist (`ENOENT`)
 * @returns {Promise<{
 *   diskPath: string,
 *   realPath: string,
 *   clientPath: string,
 *   matchedRoot: string,
 *   exists: boolean,
 *   stat: import('node:fs').Stats | null,
 * } | null>}
 */
export async function resolveConfinedMediaPath(userRoot, relativeOrAbsPath, options = {}) {
    const {
        allowedRoots,
        subdirOnlyRoots = [],
        userImagesDir,
        allowSandboxTmp = false,
        rejectSymlinks = true,
        requireFile = true,
        mustExist = false,
    } = options;

    if (typeof userRoot !== 'string' || !userRoot.trim() || userRoot.includes('\0')) {
        return null;
    }
    if (typeof relativeOrAbsPath !== 'string' || !relativeOrAbsPath.trim() || relativeOrAbsPath.includes('\0')) {
        return null;
    }

    const resolvedUserRoot = path.resolve(userRoot);
    const defaultUserImagesDir = path.join(resolvedUserRoot, 'user', 'images');
    const resolvedUserImagesDir = typeof userImagesDir === 'string' && userImagesDir.trim()
        ? path.resolve(userImagesDir)
        : (userImagesDir === null ? null : defaultUserImagesDir);
    const resolvedAllowedRoots = (Array.isArray(allowedRoots) && allowedRoots.length > 0
        ? allowedRoots.filter((entry) => typeof entry === 'string' && entry.trim() && !entry.includes('\0'))
        : [resolvedUserImagesDir ?? defaultUserImagesDir]
    ).map((entry) => path.resolve(entry));
    const subdirOnlySet = new Set(
        subdirOnlyRoots
            .filter((entry) => typeof entry === 'string' && entry.trim())
            .map((entry) => path.resolve(entry)),
    );

    let diskPath;
    if (path.isAbsolute(relativeOrAbsPath)) {
        const asAbsolute = path.resolve(relativeOrAbsPath);
        if (asAbsolute !== resolvedUserRoot && isPathUnderParent(resolvedUserRoot, asAbsolute)) {
            diskPath = asAbsolute;
        } else if (relativeOrAbsPath.startsWith('/')) {
            diskPath = path.resolve(resolvedUserRoot, `.${path.posix.normalize(relativeOrAbsPath)}`);
        } else {
            return null;
        }
    } else {
        const normalizedRel = path.posix.normalize(`/${relativeOrAbsPath.replace(/\\/g, '/')}`);
        diskPath = path.resolve(resolvedUserRoot, `.${normalizedRel}`);
    }

    if (diskPath === resolvedUserRoot || !isPathUnderParent(resolvedUserRoot, diskPath)) {
        return null;
    }

    const transientDir = resolvedUserImagesDir
        ? path.join(resolvedUserImagesDir, TRANSIENT_MEDIA_DIRNAME)
        : null;
    if (!allowSandboxTmp && transientDir && isWithinOrEqual(transientDir, diskPath)) {
        return null;
    }

    const matchedRoot = resolvedAllowedRoots.find((rootDir) => (
        diskPath !== rootDir
        && isPathUnderParent(rootDir, diskPath)
        && (!subdirOnlySet.has(rootDir) || path.dirname(diskPath) !== rootDir)
    ));
    if (!matchedRoot) {
        return null;
    }

    const realUserRoot = await resolveNearestExistingRealPath(resolvedUserRoot);
    const realMatchedRoot = await resolveNearestExistingRealPath(matchedRoot);
    if (!realUserRoot || !realMatchedRoot || !isWithinOrEqual(realUserRoot, realMatchedRoot)) {
        return null;
    }

    let stat = null;
    let exists = false;
    try {
        stat = await fsPromises.lstat(diskPath);
        exists = true;
    } catch (error) {
        // Text right after a path in a chat can turn it into an impossible path.
        if (error?.code === 'ENAMETOOLONG' || error?.code === 'ENOTDIR') {
            return null;
        }
        if (error?.code !== 'ENOENT') {
            throw error;
        }
    }

    if (!exists) {
        if (mustExist) {
            return null;
        }
        const realNearest = await resolveNearestExistingRealPath(path.dirname(diskPath));
        if (!realNearest || !isWithinOrEqual(realUserRoot, realNearest) || !isWithinOrEqual(realMatchedRoot, realNearest)) {
            return null;
        }
        const realPath = path.resolve(realNearest, path.basename(diskPath));
        if (!allowSandboxTmp && transientDir) {
            const realTransientDir = await resolveNearestExistingRealPath(transientDir);
            if (realTransientDir && isWithinOrEqual(realTransientDir, realPath)) {
                return null;
            }
        }
        return {
            diskPath,
            realPath,
            clientPath: clientRelativePath(resolvedUserRoot, diskPath),
            matchedRoot,
            exists: false,
            stat: null,
        };
    }

    if (rejectSymlinks && stat.isSymbolicLink()) {
        return null;
    }
    if (requireFile && !stat.isFile()) {
        return null;
    }

    let realPath;
    try {
        realPath = await fsPromises.realpath(diskPath);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return null;
        }
        throw error;
    }

    if (!isPathUnderParent(realUserRoot, realPath) || !isPathUnderParent(realMatchedRoot, realPath)) {
        return null;
    }
    if (subdirOnlySet.has(matchedRoot) && path.dirname(realPath) === realMatchedRoot) {
        return null;
    }
    if (!allowSandboxTmp && transientDir) {
        const realTransientDir = await resolveNearestExistingRealPath(transientDir);
        if (realTransientDir && isWithinOrEqual(realTransientDir, realPath)) {
            return null;
        }
    }

    return {
        diskPath,
        realPath,
        clientPath: clientRelativePath(resolvedUserRoot, diskPath),
        matchedRoot,
        exists: true,
        stat,
    };
}
