import path from 'node:path';

import { PUBLIC_DIRECTORIES, SETTINGS_FILE, USER_DIRECTORY_TEMPLATE } from '../../constants.js';
import { classifyExtensionGitPath, hasNonCanonicalGitSegment } from '../../git/safe-git-archive.js';
import { hasGitMetadataSegment, normalizeZipEntryPath } from '../../util.js';
import {
    FS_TREE_CATEGORIES,
    classifyBackupDirEntry,
    classifySkillDirEntry,
} from './selection-mapping.js';

export const GLOBAL_EXTENSION_ARCHIVE_PREFIXES = Object.freeze([
    'public/scripts/extensions/third-party',
    'scripts/extensions/third-party',
    'extensions/third-party',
    'third-party',
]);

const NON_WRAPPABLE_ARCHIVE_SEGMENTS = new Set([
    'scripts',
    'skills',
    ...Object.values(USER_DIRECTORY_TEMPLATE)
        .filter(Boolean)
        .map((relPath) => relPath.split('/')[0]),
]);

/**
 * Matches a normalized POSIX candidate path against one of the recognized
 * global third-party extension archive prefixes and returns the relative path
 * inside the global extensions directory, or `null` when it does not match.
 *
 * @param {string} candidatePath
 * @returns {string | null}
 */
export function matchGlobalExtensionArchivePrefix(candidatePath) {
    if (typeof candidatePath !== 'string' || !candidatePath) {
        return null;
    }

    for (const prefix of GLOBAL_EXTENSION_ARCHIVE_PREFIXES) {
        if (!candidatePath.startsWith(`${prefix}/`)) {
            continue;
        }
        const suffix = candidatePath.slice(prefix.length + 1);
        if (suffix) {
            return suffix;
        }
    }

    return null;
}

/**
 * Returns true when `segment` marks a source-tree boundary, a known user-data
 * root directory, or an internal dot/underscore directory that wrapper-prefix
 * stripping must not cut past.
 *
 * @param {string} segment
 * @returns {boolean}
 */
function isNonWrappableArchiveSegment(segment) {
    return NON_WRAPPABLE_ARCHIVE_SEGMENTS.has(segment)
        || segment.startsWith('.')
        || segment.startsWith('_');
}

/**
 * Normalizes a raw ZIP entry path for restore resolution.
 *
 * Rejects empty paths, NUL bytes, and traversal segments (`..`) except for
 * legacy global-extension archive entries whose leading `../` segments resolve
 * directly onto a recognized global-extension prefix without remaining `..`.
 *
 * @param {string} entryName
 * @returns {string | null}
 */
export function normalizeRestoreArchiveEntryPath(entryName) {
    if (typeof entryName !== 'string' || entryName.includes('\0')) {
        return null;
    }

    const raw = entryName.replace(/\\/g, '/').trim();
    if (!raw) {
        return null;
    }

    const rawSegments = raw.split('/').filter(Boolean);
    if (!rawSegments.includes('..')) {
        return normalizeZipEntryPath(raw);
    }

    const posixNormalized = path.posix.normalize(raw).replace(/^\/+/, '');
    const stripped = posixNormalized.replace(/^(\.\.\/)+/, '');
    if (!stripped || stripped.split('/').includes('..')) {
        return null;
    }

    if (matchGlobalExtensionArchivePrefix(stripped) === null) {
        return null;
    }

    return normalizeZipEntryPath(stripped);
}

/**
 * Converts `targetPath` to a normalized POSIX path relative to `basePath`, or
 * returns `''` when `targetPath` is equal to or outside `basePath`.
 *
 * @param {string} basePath
 * @param {string} targetPath
 * @returns {string}
 */
export function toPosixRelativePath(basePath, targetPath) {
    const relative = path.relative(path.resolve(basePath), path.resolve(targetPath));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        return '';
    }
    return path.posix.normalize(relative.split(path.sep).join('/'));
}

/**
 * Builds deduplicated archive-path aliases for allowed restore directories.
 * Global third-party extension archive prefixes are handled explicitly before
 * user-directory matching in `resolveAllowedRestorePath`.
 *
 * @param {string} rootPath
 * @param {string[]} allowedDirectories
 * @param {{ directory: string, match?: ((relPosixPath: string) => boolean) | null }[]} [filteredDirectories]
 * @returns {{ prefix: string, directory: string, match: ((relPosixPath: string) => boolean) | null }[]}
 */
export function buildRestoreDirectoryAliases(rootPath, allowedDirectories, filteredDirectories = []) {
    const aliases = [];

    const addDirectoryAliases = (directory, match = null) => {
        const resolvedDirectory = path.resolve(directory);
        const fromRoot = toPosixRelativePath(rootPath, resolvedDirectory);
        if (fromRoot) {
            aliases.push({ prefix: fromRoot, directory: resolvedDirectory, match });
        }

        const fromCwd = toPosixRelativePath(process.cwd(), resolvedDirectory);
        if (fromCwd) {
            aliases.push({ prefix: fromCwd, directory: resolvedDirectory, match });
        }
    };

    for (const directory of allowedDirectories) {
        addDirectoryAliases(directory, null);
    }

    for (const { directory, match } of filteredDirectories) {
        addDirectoryAliases(directory, match ?? null);
    }

    const deduplicated = new Map();
    for (const alias of aliases) {
        if (!alias.prefix) {
            continue;
        }

        const key = `${alias.directory}::${alias.prefix}`;
        if (!deduplicated.has(key)) {
            deduplicated.set(key, alias);
        }
    }

    return [...deduplicated.values()];
}

/**
 * Resolves a normalized archive entry path onto an allowed restore target path.
 *
 * Leading wrapper directories (such as `default-user/` or `data/default-user/`)
 * are stripped one segment at a time until a target matches or a non-wrappable
 * boundary segment is reached. Global third-party extension prefixes are
 * evaluated before user-directory matching so `extensions/third-party/...` and
 * wrapped `data/extensions/third-party/...` never fall into `<userRoot>/extensions`.
 *
 * @param {string} normalizedEntryPath
 * @param {string} rootPath
 * @param {Set<string>} allowedFiles
 * @param {string[]} allowedDirectories
 * @param {{ prefix: string, directory: string, match?: ((relPosixPath: string) => boolean) | null }[]} [directoryAliases]
 * @param {{ directory: string, match: (relPosixPath: string) => boolean }[]} [filteredDirectories]
 * @param {{ globalExtensionsDir?: string | null }} [options]
 * @returns {string} Resolved absolute path, or `''` when skipped/unmatched
 */
export function resolveAllowedRestorePath(
    normalizedEntryPath,
    rootPath,
    allowedFiles,
    allowedDirectories,
    directoryAliases = [],
    filteredDirectories = [],
    options = {},
) {
    const resolvedRoot = path.resolve(rootPath);
    const configuredGlobalExtDir = options.globalExtensionsDir !== undefined
        ? (options.globalExtensionsDir ? path.resolve(options.globalExtensionsDir) : '')
        : path.resolve(PUBLIC_DIRECTORIES.globalExtensions);
    const globalExtensionsSelected = Boolean(
        configuredGlobalExtDir
        && allowedDirectories.includes(configuredGlobalExtDir),
    );

    const parts = normalizedEntryPath.split('/').filter(Boolean);
    for (let index = 0; index < parts.length; index++) {
        const candidate = parts.slice(index).join('/');
        if (!candidate || candidate === 'manifest.json') {
            break;
        }

        const globalSuffix = matchGlobalExtensionArchivePrefix(candidate);
        if (globalSuffix !== null) {
            if (!globalExtensionsSelected) {
                return '';
            }
            const mappedGlobalPath = path.resolve(path.join(configuredGlobalExtDir, globalSuffix));
            return mappedGlobalPath.startsWith(configuredGlobalExtDir + path.sep) ? mappedGlobalPath : '';
        }

        const resolved = path.resolve(path.join(resolvedRoot, candidate));

        if (allowedFiles.has(resolved)) {
            return resolved;
        }

        for (const directory of allowedDirectories) {
            if (resolved.startsWith(directory + path.sep)) {
                return resolved;
            }
        }

        for (const { directory, match } of filteredDirectories) {
            if (resolved.startsWith(directory + path.sep)) {
                const relPosix = toPosixRelativePath(directory, resolved);
                if (relPosix && match(relPosix)) {
                    return resolved;
                }
            }
        }

        for (const alias of directoryAliases) {
            if (!candidate.startsWith(`${alias.prefix}/`)) {
                continue;
            }

            const suffix = candidate.slice(alias.prefix.length + 1);
            if (!suffix) {
                continue;
            }

            if (typeof alias.match === 'function' && !alias.match(suffix)) {
                continue;
            }

            const mappedPath = path.resolve(path.join(alias.directory, suffix));
            if (mappedPath.startsWith(alias.directory + path.sep)) {
                return mappedPath;
            }
        }

        if (isNonWrappableArchiveSegment(parts[index])) {
            break;
        }
    }

    return '';
}

/**
 * Builds the full user-root target set for materializing a transient scratch
 * `FsEngine` directory from a backup archive. Global extensions and internal
 * host metadata directories are excluded so only canonical user-root data
 * lands inside `scratchDirs.root`.
 *
 * @param {Record<string, string>} scratchDirs
 */
export function createScratchUserRootResolver(scratchDirs) {
    const resolvedRoot = path.resolve(scratchDirs.root);
    const allowedFiles = new Set([
        path.resolve(resolvedRoot, SETTINGS_FILE),
        path.resolve(resolvedRoot, 'secrets.json'),
        path.resolve(resolvedRoot, 'stats.json'),
        path.resolve(resolvedRoot, 'image-metadata.json'),
    ]);
    const directorySet = new Set();
    for (const [key, dirPath] of Object.entries(scratchDirs)) {
        if (key === 'root' || !dirPath) continue;
        directorySet.add(path.resolve(dirPath));
    }
    directorySet.add(path.resolve(resolvedRoot, 'skills'));
    const allowedDirectories = [...directorySet];
    const directoryAliases = buildRestoreDirectoryAliases(resolvedRoot, allowedDirectories);

    return (rawEntryName) => {
        const normalized = normalizeRestoreArchiveEntryPath(rawEntryName);
        if (!normalized) {
            return '';
        }
        return resolveAllowedRestorePath(
            normalized,
            resolvedRoot,
            allowedFiles,
            allowedDirectories,
            directoryAliases,
            [],
            { globalExtensionsDir: null },
        );
    };
}

/**
 * Builds the FS-tree restore target plan for cross-mode restores (all on-disk
 * categories that do not flow through database repositories, plus filtered
 * `backups/` and `skills/` entries).
 *
 * @param {Record<string, string>} dirs
 * @param {Record<string, boolean>} selection
 * @param {{ includeGlobalExtensions?: boolean }} [options]
 */
export function buildFsTreeRestorePlan(dirs, selection = {}, options = {}) {
    const includeGlobalExtensions = Boolean(options.includeGlobalExtensions);
    const resolvedRoot = path.resolve(dirs.root);
    const enabled = new Set();
    for (const category of FS_TREE_CATEGORIES) {
        if (category === 'globalExtensions' && !includeGlobalExtensions) continue;
        if (selection?.[category]) enabled.add(category);
    }

    /** @type {Set<string>} */
    const allowedFiles = new Set();
    /** @type {string[]} */
    const allowedDirectories = [];
    /** @type {{ directory: string, match: (relPosixPath: string) => boolean, allMatched: boolean }[]} */
    const filteredDirectories = [];
    /** @type {{ directory: string, category: 'extensions' | 'globalExtensions' }[]} */
    const extensionRoots = [];

    const addDirectory = (dirPath) => {
        if (!dirPath) return '';
        const resolved = path.resolve(dirPath);
        if (!allowedDirectories.includes(resolved)) {
            allowedDirectories.push(resolved);
        }
        return resolved;
    };

    if (enabled.has('secrets')) {
        allowedFiles.add(path.resolve(resolvedRoot, 'secrets.json'));
    }

    if (enabled.has('characters')) {
        addDirectory(dirs.characters);
        addDirectory(dirs.avatars);
        addDirectory(dirs.backgrounds);
        addDirectory(dirs.cardApps || path.join(resolvedRoot, 'card-apps'));
    }

    if (enabled.has('assets')) {
        addDirectory(dirs.assets);
        addDirectory(dirs.files);
        addDirectory(dirs.userImages);
        addDirectory(dirs.comfyWorkflows);
        allowedFiles.add(path.resolve(resolvedRoot, 'image-metadata.json'));
    }

    if (enabled.has('extensions') && dirs.extensions) {
        const extDir = addDirectory(dirs.extensions);
        extensionRoots.push({ directory: extDir, category: 'extensions' });
    }

    if (enabled.has('vectors')) {
        addDirectory(dirs.vectors);
    }

    let globalExtensionsDir = null;
    if (enabled.has('globalExtensions') && dirs.globalExtensions) {
        globalExtensionsDir = addDirectory(dirs.globalExtensions);
        extensionRoots.push({ directory: globalExtensionsDir, category: 'globalExtensions' });
    }

    if (selection?.chats || selection?.settings || selection?.secrets) {
        const backupsDir = dirs.backups ? path.resolve(dirs.backups) : path.resolve(resolvedRoot, 'backups');
        const allMatched = Boolean(selection?.chats && selection?.settings && selection?.secrets);
        filteredDirectories.push({
            directory: backupsDir,
            match: (relPosixPath) => Boolean(selection[classifyBackupDirEntry(relPosixPath)]),
            allMatched,
        });
    }

    if (selection?.settings || selection?.presets || selection?.characters) {
        const skillsDir = path.resolve(resolvedRoot, 'skills');
        const allMatched = Boolean(selection?.settings && selection?.presets && selection?.characters);
        filteredDirectories.push({
            directory: skillsDir,
            match: (relPosixPath) => Boolean(selection[classifySkillDirEntry(relPosixPath)]),
            allMatched,
        });
    }

    const directoryAliases = buildRestoreDirectoryAliases(resolvedRoot, allowedDirectories, filteredDirectories);

    const resolveEntry = (rawEntryName, { globalExtensionsOnly = false } = {}) => {
        if (typeof rawEntryName !== 'string' || rawEntryName.includes('\0')) {
            return null;
        }
        if (hasNonCanonicalGitSegment(rawEntryName)) {
            return null;
        }

        const normalized = normalizeRestoreArchiveEntryPath(rawEntryName);
        if (!normalized || hasNonCanonicalGitSegment(normalized)) {
            return null;
        }

        const activeDirectories = globalExtensionsOnly
            ? (globalExtensionsDir ? [globalExtensionsDir] : [])
            : allowedDirectories;
        const activeFiles = globalExtensionsOnly ? new Set() : allowedFiles;
        const activeFiltered = globalExtensionsOnly ? [] : filteredDirectories;
        const activeAliases = globalExtensionsOnly
            ? (globalExtensionsDir ? buildRestoreDirectoryAliases(resolvedRoot, [globalExtensionsDir]) : [])
            : directoryAliases;

        const targetPath = resolveAllowedRestorePath(
            normalized,
            resolvedRoot,
            activeFiles,
            activeDirectories,
            activeAliases,
            activeFiltered,
            { globalExtensionsDir },
        );
        if (!targetPath) {
            return null;
        }

        const containsGitSegment = hasGitMetadataSegment(rawEntryName) || hasGitMetadataSegment(normalized);
        let gitMeta = null;
        if (containsGitSegment) {
            const extRoot = extensionRoots.find(({ directory }) => targetPath.startsWith(directory + path.sep));
            if (!extRoot) {
                return null;
            }
            const relWithinExtRoot = toPosixRelativePath(extRoot.directory, targetPath);
            if (!relWithinExtRoot) {
                return null;
            }
            const classified = classifyExtensionGitPath(relWithinExtRoot);
            if (classified.kind === 'reject' || classified.kind === 'normal') {
                return null;
            }
            gitMeta = classified;
        }

        return {
            targetPath,
            gitMeta,
            isGlobalExtension: Boolean(globalExtensionsDir && targetPath.startsWith(globalExtensionsDir + path.sep)),
        };
    };

    const withoutGlobalExtensions = () => {
        if (!globalExtensionsDir) {
            return plan;
        }
        return buildFsTreeRestorePlan(dirs, { ...selection, globalExtensions: false }, { includeGlobalExtensions: false });
    };

    const plan = {
        rootPath: resolvedRoot,
        files: [...allowedFiles],
        directories: allowedDirectories,
        filteredDirectories,
        globalExtensionsDir,
        hasTargets: allowedFiles.size > 0 || allowedDirectories.length > 0 || filteredDirectories.length > 0,
        resolveEntry,
        withoutGlobalExtensions,
    };

    return plan;
}
