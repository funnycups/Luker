import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { isReadOnly } from '../storage/read-only-mode.js';
import { runGatedWrite } from '../sync/in-progress-gate.js';
import { createSkillRepository } from './repository.js';
import { parseSkillFrontmatter } from './frontmatter-parser.js';
import { hashFiles } from './file-hash.js';
import { invalidateSkillMemoryIndex } from './index-invalidation.js';

/**
 * Bundled-skill mirror logic.
 *
 * Luker ships bundled skills under:
 *   - `default/skills/global/`    -> `{ kind: 'global' }`
 *   - `default/skills/workbench/` -> `{ kind: 'workbench' }`
 *
 * On first startup we populate `<userRoot>/skills/global` and
 * `<userRoot>/skills/workbench` independently so existing upgrading users
 * receive bundled Workbench skills without touching their existing global
 * skills, and subsequent user edits or deletions are never overwritten.
 */

const BUNDLED_SCOPE_KINDS = Object.freeze(['global', 'workbench']);
const BUNDLED_SCOPE_SET = new Set(BUNDLED_SCOPE_KINDS);

const populatedUsers = new Set();
/** @type {Map<string, Promise<{ populated: boolean, installed: number, replaced: number, alreadyInstalled: number }>>} */
const inFlightPopulateByHandle = new Map();
/** @type {string | null} */
let configuredBundledDefaultRoot = null;

/**
 * Configure the default bundled skills root directory used by lazy population
 * entrypoints (`/api/skills`, LukerVfs `/skills` mount, `context.skills.forOwner`).
 * Pass `null` to disable implicit default-root resolution.
 * @param {string | null} rootDir
 */
export function setBundledSkillsDefaultRoot(rootDir) {
    configuredBundledDefaultRoot = typeof rootDir === 'string' && rootDir.trim()
        ? rootDir.trim()
        : null;
}

/**
 * Resolve the effective bundled skills root directory.
 * @param {string | null} [overrideRoot]
 * @returns {string | null}
 */
export function getBundledSkillsDefaultRoot(overrideRoot = null) {
    if (typeof overrideRoot === 'string' && overrideRoot.trim()) {
        return overrideRoot.trim();
    }
    return configuredBundledDefaultRoot;
}

/**
 * Clear memoized per-user bundled-skill population state (e.g. on user deletion,
 * reset, or overwrite restore). Pass no handle to reset all cached handles.
 * @param {string} [handle]
 */
export function resetBundledSkillPopulateState(handle) {
    if (typeof handle === 'string' && handle) {
        populatedUsers.delete(handle);
        inFlightPopulateByHandle.delete(handle);
        return;
    }
    populatedUsers.clear();
    inFlightPopulateByHandle.clear();
}

/**
 * Idempotently populate bundled skills for `handle` once per server process:
 * - Skips without mutating state when storage is in read-only mode.
 * - Deduplicates concurrent callers for the same handle via an in-flight Promise.
 * - Marks `populatedUsers` strictly AFTER `ensureFreshInstallPopulate` succeeds
 *   so transient failures surface and retry cleanly on the next access.
 *
 * @param {{
 *   handle?: string,
 *   userRoot?: string,
 *   defaultRoot?: string | null,
 *   runGated?: boolean,
 *   populateFn?: typeof ensureFreshInstallPopulate,
 * }} options
 */
export async function ensureBundledSkillsPopulatedForUser({
    handle,
    userRoot,
    defaultRoot = null,
    runGated = true,
    populateFn = ensureFreshInstallPopulate,
} = {}) {
    const cleanHandle = typeof handle === 'string' ? handle.trim() : '';
    const cleanUserRoot = typeof userRoot === 'string' ? userRoot.trim() : '';
    const resolvedDefaultRoot = getBundledSkillsDefaultRoot(defaultRoot);
    if (!cleanHandle || !cleanUserRoot || !resolvedDefaultRoot || isReadOnly()) {
        return { populated: false, installed: 0, replaced: 0, alreadyInstalled: 0, skipped: true };
    }
    if (populatedUsers.has(cleanHandle)) {
        return { populated: false, installed: 0, replaced: 0, alreadyInstalled: 0, cached: true };
    }
    const existingInFlight = inFlightPopulateByHandle.get(cleanHandle);
    if (existingInFlight) {
        return await existingInFlight;
    }

    const run = (async () => {
        const execute = () => populateFn({
            defaultRoot: resolvedDefaultRoot,
            userRoot: cleanUserRoot,
        });
        const result = runGated
            ? await runGatedWrite({ handle: cleanHandle, userRoot: cleanUserRoot }, execute)
            : await execute();
        populatedUsers.add(cleanHandle);
        if (result?.populated) {
            invalidateSkillMemoryIndex(cleanHandle);
        }
        return result;
    })();

    inFlightPopulateByHandle.set(cleanHandle, run);
    try {
        return await run;
    } finally {
        if (inFlightPopulateByHandle.get(cleanHandle) === run) {
            inFlightPopulateByHandle.delete(cleanHandle);
        }
    }
}

/**
 * Non-blocking wrapper for read-oriented entrypoints (`/api/skills`, LukerVfs
 * `/skills` mount, `context.skills.forOwner`). Logs failures without poisoning
 * `populatedUsers` and without blocking reads of existing skills.
 */
export async function tryEnsureBundledSkillsPopulated(options = {}) {
    try {
        return await ensureBundledSkillsPopulatedForUser(options);
    } catch (err) {
        console.warn('[skills] ensureFreshInstallPopulate failed:', err?.message ?? err);
        return { populated: false, installed: 0, replaced: 0, alreadyInstalled: 0, failed: true };
    }
}

function normalizeBundledScopeFilter(scope) {
    if (scope === null || scope === undefined) return null;
    const kind = typeof scope === 'string'
        ? scope.trim()
        : (typeof scope === 'object' ? String(scope.kind || '').trim() : '');
    if (!BUNDLED_SCOPE_SET.has(kind)) {
        throw new Error(`unsupported bundled scope: ${kind || String(scope)}`);
    }
    return kind;
}

function normalizeBundledNameFilter(name) {
    if (name === null || name === undefined) return null;
    if (typeof name !== 'string' || !name.trim()) {
        throw new Error('invalid bundled skill name');
    }
    return name.trim();
}

async function listBundledSkillDirs(defaultRoot, scopeKind) {
    const scopeDir = join(defaultRoot, 'skills', scopeKind);
    let items;
    try {
        items = (await fs.readdir(scopeDir)).sort();
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return [];
        }
        throw err;
    }
    const out = [];
    for (const name of items) {
        const skillDir = join(scopeDir, name);
        const stat = await fs.stat(skillDir).catch(() => null);
        if (!stat || !stat.isDirectory()) continue;
        out.push({ name, skillDir });
    }
    return out;
}

/**
 * Populate missing bundled skill scopes independently:
 * - `global`: populate from `defaultRoot/skills/global` when `<userRoot>/skills/global`
 *   is missing or empty (preserves existing fresh-install behavior).
 * - `workbench`: populate from `defaultRoot/skills/workbench` when `<userRoot>/skills/workbench`
 *   directory does not yet exist on disk (covers both fresh installs and existing
 *   upgrading users who already have `skills/global/`). Once `<userRoot>/skills/workbench/`
 *   exists, subsequent runs never overwrite user edits or resurrect deleted skills even if
 *   all skills inside `skills/workbench/` were deleted by the user.
 *
 * Always returns `{ populated, installed, replaced, alreadyInstalled }` so
 * callers don't need to branch on the result shape.
 *
 * @param {object} opts
 * @param {string} opts.defaultRoot - root containing skills/{global,workbench}/.
 * @param {string} opts.userRoot - user data root.
 * @returns {Promise<{populated:boolean, installed:number, replaced:number, alreadyInstalled:number}>}
 */
export async function ensureFreshInstallPopulate({ defaultRoot, userRoot }) {
    const userGlobal = join(userRoot, 'skills/global');
    const isGlobalDir = await fs.stat(userGlobal).then(s => s.isDirectory()).catch(() => false);
    let needGlobal = !isGlobalDir;
    if (isGlobalDir) {
        const items = await fs.readdir(userGlobal);
        needGlobal = items.length === 0;
    }

    const userWorkbench = join(userRoot, 'skills/workbench');
    const isWorkbenchDir = await fs.stat(userWorkbench).then(s => s.isDirectory()).catch(() => false);
    const defaultWorkbenchEntries = !isWorkbenchDir
        ? await listBundledSkillDirs(defaultRoot, 'workbench')
        : [];
    const needWorkbench = !isWorkbenchDir && defaultWorkbenchEntries.length > 0;

    if (!needGlobal && !needWorkbench) {
        return { populated: false, installed: 0, replaced: 0, alreadyInstalled: 0 };
    }

    const repository = createSkillRepository(userRoot);
    let installed = 0;
    let replaced = 0;
    let alreadyInstalled = 0;

    if (needGlobal) {
        const globalResult = await importBundledSkills({
            defaultRoot,
            repository,
            scope: { kind: 'global' },
        });
        installed += globalResult.installed;
        replaced += globalResult.replaced;
        alreadyInstalled += globalResult.alreadyInstalled;
    }

    if (needWorkbench) {
        await fs.mkdir(userWorkbench, { recursive: true });
        const wbResult = await importBundledSkills({
            defaultRoot,
            repository,
            scope: { kind: 'workbench' },
        });
        installed += wbResult.installed;
        replaced += wbResult.replaced;
        alreadyInstalled += wbResult.alreadyInstalled;
    }

    return { populated: true, installed, replaced, alreadyInstalled };
}

/**
 * Explicit "Import bundled" / targeted "Install this" backend.
 *
 * Overwrites matching bundled skills with bundled versions and adds missing ones.
 * Optional `{ scope, name }` filters restrict the operation to a specific bundled
 * scope (`'global'` or `'workbench'`) and/or a single skill name so restoring one
 * skill never clobbers user edits on other skills.
 *
 * @param {object} opts
 * @param {string} opts.defaultRoot - root containing skills/{global,workbench}/.
 * @param {object} opts.repository - SkillRepository instance.
 * @param {object|string|null} [opts.scope=null] - optional `{ kind: 'global' | 'workbench' }` filter.
 * @param {string|null} [opts.name=null] - optional single skill name filter.
 * @returns {Promise<{installed:number, replaced:number, alreadyInstalled:number}>}
 */
export async function importBundledSkills({ defaultRoot, repository, scope = null, name = null }) {
    const scopeFilter = normalizeBundledScopeFilter(scope);
    const nameFilter = normalizeBundledNameFilter(name);
    const kinds = scopeFilter ? [scopeFilter] : BUNDLED_SCOPE_KINDS;

    let installed = 0;
    let replaced = 0;
    let alreadyInstalled = 0;

    for (const kind of kinds) {
        const entries = await listBundledSkillDirs(defaultRoot, kind);
        for (const entry of entries) {
            if (nameFilter && entry.name !== nameFilter) continue;
            const files = await collectFilesAsPayload(entry.skillDir);
            const result = await repository.install({
                scope: { kind },
                payload: { files },
                conflictStrategy: 'replace',
            });
            if (result.action === 'replaced') replaced++;
            else if (result.action === 'installed') installed++;
            else if (result.action === 'already_installed') alreadyInstalled++;
        }
    }
    return { installed, replaced, alreadyInstalled };
}

async function collectFilesAsPayload(rootDir) {
    const out = [];
    async function recurse(rel) {
        const abs = rel ? join(rootDir, rel) : rootDir;
        const entries = await fs.readdir(abs, { withFileTypes: true });
        for (const e of entries) {
            const relPath = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) {
                await recurse(relPath);
            } else if (e.isFile()) {
                const buf = await fs.readFile(join(abs, e.name));
                const isText = !buf.includes(0);
                out.push(isText
                    ? { path: relPath, encoding: 'utf8', content: buf.toString('utf8') }
                    : { path: relPath, encoding: 'base64', content: buf.toString('base64') });
            }
        }
    }
    await recurse('');
    return out;
}

/**
 * Build a manifest describing every bundled skill under `defaultRoot/skills/global/`
 * and `defaultRoot/skills/workbench/`.
 *
 * Each entry includes `scope: { kind: 'global' | 'workbench' }` alongside
 * `installedHash` (matching `repository.install`), `description`, `fileCount`,
 * and `totalBytes` so the Browse bundled UI can match local state per
 * `(scope.kind, name)` and restore individual skills without touching others.
 *
 * @param {object} opts
 * @param {string} opts.defaultRoot - root containing skills/{global,workbench}/.
 * @returns {Promise<Array<{name:string, scope:{kind:'global'|'workbench'}, installedHash:string, fileCount:number, totalBytes:number, description:string}>>}
 */
export async function buildBundledManifest({ defaultRoot }) {
    const out = [];
    for (const kind of BUNDLED_SCOPE_KINDS) {
        const entries = await listBundledSkillDirs(defaultRoot, kind);
        for (const { name, skillDir } of entries) {
            const files = await walkSkillFiles(skillDir);
            if (files.length === 0) continue;
            let description = '';
            const skillMd = files.find(f => f.relPath === 'SKILL.md');
            if (skillMd) {
                try {
                    const text = await fs.readFile(join(skillDir, 'SKILL.md'), 'utf8');
                    description = String(parseSkillFrontmatter(text).description || '');
                } catch {
                    description = '';
                }
            }
            out.push({
                name,
                scope: { kind },
                installedHash: hashFiles(files),
                fileCount: files.length,
                totalBytes: files.reduce((sum, f) => sum + f.sizeBytes, 0),
                description,
            });
        }
    }
    return out;
}

async function walkSkillFiles(skillDir) {
    const out = [];
    async function recurse(rel) {
        const abs = rel ? join(skillDir, rel) : skillDir;
        const entries = await fs.readdir(abs, { withFileTypes: true });
        for (const e of entries) {
            const relPath = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) await recurse(relPath);
            else if (e.isFile()) {
                const buf = await fs.readFile(join(abs, e.name));
                out.push({
                    relPath,
                    sizeBytes: buf.length,
                    sha256: createHash('sha256').update(buf).digest('hex'),
                });
            }
        }
    }
    await recurse('');
    out.sort((a, b) => a.relPath.localeCompare(b.relPath));
    return out;
}
