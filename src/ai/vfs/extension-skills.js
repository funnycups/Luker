import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import { PUBLIC_DIRECTORIES } from '../../constants.js';
import { serverDirectory } from '../../server-directory.js';
import { getSettings } from '../../settings/service.js';
import { parseSkillFrontmatter } from '../../skills/frontmatter-parser.js';
import { isStagingEntryName } from '../../sync/staging.js';
import { getConfigValue } from '../../util.js';
import {
    cachedVfsRead,
    isBlockedHostSegment,
    isMissingFsError,
    makeDirent,
    normalizeVfsOwner,
    resolveSafeWithinRealRoot,
} from './path-utils.js';

const SKILL_MD = 'SKILL.md';

/**
 * Normalize an extension identifier or settings key for `disabledExtensions` matching.
 * Strips any leading `third-party/` prefix, lowercases, and collapses hyphens/underscores.
 *
 * @param {string} name
 * @returns {string}
 */
export function normalizeExtKeyForMatch(name) {
    return String(name || '')
        .trim()
        .replace(/^third-party\//i, '')
        .toLowerCase()
        .replace(/[-_]+/g, '');
}

/**
 * Parse the `"skills"` field of an extension `manifest.json` into validated
 * relative path segment arrays. Accepts either a single string or an array of strings.
 *
 * @param {unknown} rawSkills
 * @param {string} extId
 * @returns {string[][]}
 */
function parseManifestSkillDirs(rawSkills, extId) {
    if (rawSkills === undefined || rawSkills === null) {
        return [];
    }
    const items = typeof rawSkills === 'string'
        ? [rawSkills]
        : (Array.isArray(rawSkills) ? rawSkills : null);
    if (!items) {
        console.warn(`[extension-skills] Ignoring non-string/non-array "skills" field in extension "${extId}"`);
        return [];
    }

    const out = [];
    for (const rawItem of items) {
        if (typeof rawItem !== 'string') {
            console.warn(`[extension-skills] Ignoring non-string skill path in extension "${extId}"`);
            continue;
        }
        const trimmed = rawItem.trim();
        if (!trimmed || trimmed.includes('\\') || trimmed.includes('\0') || trimmed.startsWith('/') || path.isAbsolute(trimmed)) {
            console.warn(`[extension-skills] Rejecting unsafe skill path "${rawItem}" in extension "${extId}"`);
            continue;
        }
        const withoutTrailingSlash = trimmed.replace(/\/+$/, '');
        const segs = withoutTrailingSlash.split('/');
        if (segs.length === 0 || segs.some(isBlockedHostSegment)) {
            console.warn(`[extension-skills] Rejecting invalid skill path "${rawItem}" in extension "${extId}"`);
            continue;
        }
        out.push(segs);
    }
    return out;
}

/**
 * Recursively list readable relative POSIX file paths inside `realSkillDir`,
 * skipping dot-prefixed entries, `.git`, and any symlink escaping `realSkillDir`.
 *
 * @param {string} realSkillDir
 * @returns {Promise<string[]>}
 */
async function collectSafeSkillFiles(realSkillDir) {
    const files = [];
    const visitedDirs = new Set([realSkillDir]);

    async function walk(relSegs) {
        const currentAbs = await resolveSafeWithinRealRoot(realSkillDir, relSegs);
        if (!currentAbs) return;
        let entries;
        try {
            entries = await fsPromises.readdir(currentAbs, { withFileTypes: true });
        } catch (err) {
            if (isMissingFsError(err)) return;
            throw err;
        }

        for (const entry of entries) {
            if (isBlockedHostSegment(entry.name)) continue;
            const childSegs = [...relSegs, entry.name];
            const childAbs = await resolveSafeWithinRealRoot(realSkillDir, childSegs);
            if (!childAbs) continue;

            let st;
            try {
                st = await fsPromises.stat(childAbs);
            } catch (err) {
                if (isMissingFsError(err)) continue;
                throw err;
            }

            if (st.isDirectory()) {
                if (visitedDirs.has(childAbs)) continue;
                visitedDirs.add(childAbs);
                await walk(childSegs);
            } else if (st.isFile()) {
                files.push(childSegs.join('/'));
            }
        }
    }

    await walk([]);
    files.sort((a, b) => {
        if (a === SKILL_MD) return -1;
        if (b === SKILL_MD) return 1;
        return a.localeCompare(b);
    });
    return files;
}

function areThirdPartyExtensionsEnabled(ctx) {
    return typeof ctx?.extensionsEnabled === 'boolean'
        ? ctx.extensionsEnabled
        : getConfigValue('extensions.enabled', true, 'boolean');
}

function resolveExtensionScanRoots(ctx) {
    const owner = normalizeVfsOwner(ctx?.owner);
    const builtInDir = ctx?.builtInExtensionsDir
        || (ctx?.scriptsDir
            ? path.join(ctx.scriptsDir, 'extensions')
            : path.resolve(serverDirectory, PUBLIC_DIRECTORIES.extensions));

    const roots = [
        { root: builtInDir, source: 'system', excludeThirdParty: true },
    ];
    if (!areThirdPartyExtensionsEnabled(ctx)) {
        return roots;
    }

    const globalDir = ctx?.globalExtensionsDir
        || ctx?.thirdPartyExtensionsDir
        || path.resolve(serverDirectory, PUBLIC_DIRECTORIES.globalExtensions);
    const userDir = owner?.directories?.extensions || '';

    roots.push(
        { root: globalDir, source: 'global', excludeThirdParty: false },
        { root: userDir, source: 'local', excludeThirdParty: false },
    );
    return roots;
}

async function discoverExtensionDirectories(ctx) {
    const byId = new Map();

    for (const { root, source, excludeThirdParty } of resolveExtensionScanRoots(ctx)) {
        if (!root || typeof root !== 'string') continue;

        let realScanRoot;
        try {
            realScanRoot = await fsPromises.realpath(root);
        } catch (err) {
            if (isMissingFsError(err)) continue;
            throw err;
        }

        let entries;
        try {
            entries = await fsPromises.readdir(realScanRoot, { withFileTypes: true });
        } catch (err) {
            if (isMissingFsError(err)) continue;
            throw err;
        }

        for (const entry of entries) {
            const name = entry.name;
            if (isBlockedHostSegment(name)) continue;
            if (excludeThirdParty && name === 'third-party') continue;
            if (source !== 'system' && isStagingEntryName(name)) continue;

            const realExtDir = await resolveSafeWithinRealRoot(realScanRoot, [name]);
            if (!realExtDir) continue;

            let st;
            try {
                st = await fsPromises.stat(realExtDir);
            } catch (err) {
                if (isMissingFsError(err)) continue;
                throw err;
            }
            if (!st.isDirectory()) continue;

            // Later roots override earlier roots: local (user) > global > system.
            byId.set(name, { extId: name, source, realExtDir });
        }
    }

    return byId;
}

async function loadDisabledExtensionMatchSet(ctx) {
    let settings = ctx?.settings;
    if (settings === undefined) {
        settings = ctx?.owner?.handle
            ? ((await cachedVfsRead(ctx, 'settings', () => getSettings(ctx.owner))) || {})
            : {};
    }
    const extSettings = settings?.extension_settings && typeof settings.extension_settings === 'object'
        ? settings.extension_settings
        : {};
    const disabledExtensions = Array.isArray(extSettings.disabledExtensions)
        ? extSettings.disabledExtensions
        : [];
    return new Set(
        disabledExtensions
            .map((item) => normalizeExtKeyForMatch(item))
            .filter(Boolean),
    );
}

async function scanEnabledExtensionSkillRecords(ctx) {
    const disabledMatchSet = await loadDisabledExtensionMatchSet(ctx);
    const extDirs = await discoverExtensionDirectories(ctx);
    const records = [];

    const sortedExts = [...extDirs.values()].sort((a, b) => a.extId.localeCompare(b.extId));
    for (const { extId, source, realExtDir } of sortedExts) {
        if (disabledMatchSet.has(normalizeExtKeyForMatch(extId))) {
            continue;
        }

        const manifestAbs = await resolveSafeWithinRealRoot(realExtDir, ['manifest.json']);
        if (!manifestAbs) continue;

        let manifestStat;
        try {
            manifestStat = await fsPromises.stat(manifestAbs);
        } catch (err) {
            if (isMissingFsError(err)) continue;
            throw err;
        }
        if (!manifestStat.isFile()) continue;

        let manifest;
        try {
            const rawText = await fsPromises.readFile(manifestAbs, 'utf8');
            manifest = JSON.parse(rawText);
        } catch (err) {
            console.warn(`[extension-skills] Failed to parse manifest.json for extension "${extId}": ${err?.message || err}`);
            continue;
        }
        if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
            continue;
        }

        const skillDirSegsList = parseManifestSkillDirs(manifest.skills, extId);
        if (skillDirSegsList.length === 0) continue;

        const seenSkillNames = new Set();
        for (const skillDirSegs of skillDirSegsList) {
            const realSkillDir = await resolveSafeWithinRealRoot(realExtDir, skillDirSegs);
            if (!realSkillDir) {
                console.warn(`[extension-skills] Skill directory "${skillDirSegs.join('/')}" in extension "${extId}" is missing or escapes the extension directory`);
                continue;
            }

            let dirStat;
            try {
                dirStat = await fsPromises.stat(realSkillDir);
            } catch (err) {
                if (isMissingFsError(err)) continue;
                throw err;
            }
            if (!dirStat.isDirectory()) {
                console.warn(`[extension-skills] Skill path "${skillDirSegs.join('/')}" in extension "${extId}" is not a directory`);
                continue;
            }

            const skillMdAbs = await resolveSafeWithinRealRoot(realSkillDir, [SKILL_MD]);
            if (!skillMdAbs) {
                console.warn(`[extension-skills] Skill directory "${skillDirSegs.join('/')}" in extension "${extId}" has no readable ${SKILL_MD}`);
                continue;
            }

            let skillMdStat;
            try {
                skillMdStat = await fsPromises.stat(skillMdAbs);
            } catch (err) {
                if (isMissingFsError(err)) continue;
                throw err;
            }
            if (!skillMdStat.isFile()) continue;

            let front;
            try {
                const text = await fsPromises.readFile(skillMdAbs, 'utf8');
                front = parseSkillFrontmatter(text);
            } catch (err) {
                console.warn(`[extension-skills] Invalid ${SKILL_MD} frontmatter in extension "${extId}" (${skillDirSegs.join('/')}): ${err?.message || err}`);
                continue;
            }

            if (seenSkillNames.has(front.name)) {
                console.warn(`[extension-skills] Duplicate skill name "${front.name}" in extension "${extId}"; skipping later declaration`);
                continue;
            }
            seenSkillNames.add(front.name);

            const files = await collectSafeSkillFiles(realSkillDir);
            const dir = `/skills/extensions/${extId}/${front.name}`;
            const vfsPath = `${dir}/${SKILL_MD}`;

            records.push({
                name: front.name,
                description: front.description,
                license: front.license,
                metadata: front.metadata,
                extension: extId,
                source,
                scope: { kind: 'extension', extension: extId },
                readOnly: true,
                dir,
                path: vfsPath,
                vfsPath,
                files,
                hostDir: realSkillDir,
            });
        }
    }

    records.sort((a, b) => a.extension.localeCompare(b.extension) || a.name.localeCompare(b.name));
    return records;
}

function toPublicExtensionSkill(record) {
    const { hostDir: _hostDir, ...pub } = record;
    return {
        ...pub,
        scope: { ...pub.scope },
        metadata: {
            ...pub.metadata,
            tags: [...(pub.metadata?.tags || [])],
        },
        files: [...pub.files],
    };
}

async function getEnabledExtensionSkillRecords(ctx) {
    return await cachedVfsRead(ctx, 'skills:extensions:records', () => scanEnabledExtensionSkillRecords(ctx));
}

/**
 * List all skills declared by currently enabled extensions accessible to `ctx.owner`.
 * Never exposes host filesystem paths.
 *
 * @param {object} ctx
 * @returns {Promise<Array<object>>}
 */
export async function listEnabledExtensionSkills(ctx) {
    const records = await getEnabledExtensionSkillRecords(ctx);
    return records.map(toPublicExtensionSkill);
}

/**
 * List sorted extension IDs that are currently enabled and expose at least one valid skill.
 *
 * @param {object} ctx
 * @returns {Promise<string[]>}
 */
export async function listEnabledExtensionIds(ctx) {
    const records = await getEnabledExtensionSkillRecords(ctx);
    const ids = [...new Set(records.map((r) => r.extension))];
    ids.sort((a, b) => a.localeCompare(b));
    return ids;
}

/**
 * List enabled skill entries for a specific extension ID, or `null` if the extension
 * is disabled or exposes no valid skills.
 *
 * @param {object} ctx
 * @param {string} extId
 * @returns {Promise<Array<object> | null>}
 */
export async function listEnabledExtensionSkillsForExt(ctx, extId) {
    if (isBlockedHostSegment(extId)) return null;
    const records = await getEnabledExtensionSkillRecords(ctx);
    const matched = records.filter((r) => r.extension === extId);
    return matched.length > 0 ? matched.map(toPublicExtensionSkill) : null;
}

/**
 * Resolve a file or directory inside an enabled extension skill strictly within its
 * realpath-verified skill directory. Rejects disabled extensions, `..`, dot-prefixed
 * segments, `.git`, and symlinks escaping the skill directory.
 *
 * @param {object} ctx
 * @param {string} extId
 * @param {string} skillName
 * @param {string[]} [relSegs=[]]
 * @returns {Promise<{ absPath: string, isDirectory: boolean, stat: import('node:fs').Stats, entry: object } | null>}
 */
export async function resolveExtensionSkillFile(ctx, extId, skillName, relSegs = []) {
    if (isBlockedHostSegment(extId) || isBlockedHostSegment(skillName)) return null;
    if (!Array.isArray(relSegs) || relSegs.some(isBlockedHostSegment)) return null;

    const records = await getEnabledExtensionSkillRecords(ctx);
    const record = records.find((r) => r.extension === extId && r.name === skillName);
    if (!record) return null;

    const absPath = await resolveSafeWithinRealRoot(record.hostDir, relSegs);
    if (!absPath) return null;

    let stat;
    try {
        stat = await fsPromises.stat(absPath);
    } catch (err) {
        if (isMissingFsError(err)) return null;
        throw err;
    }

    if (!stat.isDirectory() && !stat.isFile()) return null;

    return {
        absPath,
        isDirectory: stat.isDirectory(),
        stat,
        entry: toPublicExtensionSkill(record),
    };
}

/**
 * List directory entries inside an enabled extension skill directory, filtering out
 * hidden dot-prefixed entries, `.git`, and symlinks escaping the skill directory.
 *
 * @param {object} ctx
 * @param {string} extId
 * @param {string} skillName
 * @param {string[]} [relSegs=[]]
 * @returns {Promise<{ isDirectory: boolean, entries: Array<{ name: string, isFile: boolean, isDirectory: boolean, isSymbolicLink: boolean }> } | null>}
 */
export async function listExtensionSkillDir(ctx, extId, skillName, relSegs = []) {
    const resolved = await resolveExtensionSkillFile(ctx, extId, skillName, relSegs);
    if (!resolved) return null;
    if (!resolved.isDirectory) {
        return { isDirectory: false, entries: [] };
    }

    const records = await getEnabledExtensionSkillRecords(ctx);
    const record = records.find((r) => r.extension === extId && r.name === skillName);
    if (!record) return null;

    const rawEntries = await fsPromises.readdir(resolved.absPath, { withFileTypes: true });
    const out = [];
    for (const entry of rawEntries) {
        if (isBlockedHostSegment(entry.name)) continue;
        const childSegs = [...relSegs, entry.name];
        const childAbs = await resolveSafeWithinRealRoot(record.hostDir, childSegs);
        if (!childAbs) continue;

        let childStat;
        try {
            childStat = await fsPromises.stat(childAbs);
        } catch (err) {
            if (isMissingFsError(err)) continue;
            throw err;
        }

        if (childStat.isDirectory()) {
            out.push(makeDirent(entry.name, 'directory'));
        } else if (childStat.isFile()) {
            out.push(makeDirent(entry.name, 'file'));
        }
    }

    out.sort((a, b) => a.name.localeCompare(b.name));
    return { isDirectory: true, entries: out };
}
