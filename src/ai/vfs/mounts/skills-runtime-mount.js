import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { getCapturedLogs } from '../../../log-capture.js';
import { getActivePersistedTasksForHandle } from '../../../luker-dispatch/chat-persistence.js';
import { isNodeHeapCaptureRunning, readNodeMemoryStats } from '../../../node-heap-snapshot.js';
import { getBufferForHandle } from '../../../request-inspector.js';
import { tryEnsureBundledSkillsPopulated } from '../../../skills/bundled.js';
import { parseSkillFrontmatter } from '../../../skills/frontmatter-parser.js';
import { invalidateSkillMemoryIndex } from '../../../skills/index-invalidation.js';
import { createSkillRepository } from '../../../skills/repository.js';
import { decodeScopePath, encodeScopePath } from '../../../skills/scope.js';
import { getStatsForHandle } from '../../../stats/service.js';
import { getStorageEngine, isStorageInitialized } from '../../../storage/index.js';
import { isGitMetadataSegment, resolvePathWithinParent } from '../../../util.js';
import { getServerDiagnosticsSnapshot } from '../../default-service-registry.js';
import { canAccessAdminRuntime, assertAdminRuntimeAccess } from './admin-mount.js';
import {
    cachedVfsRead,
    decodeResourceSeg,
    encodeResourceSeg,
    formatJson,
    makeDirStat,
    makeDirent,
    makeFileStat,
    makeSymlinkStat,
    normalizeVfsOwner,
    recordVfsMutation,
    toUtf8String,
    vfsError,
    withVfsPersistentWrite,
} from '../path-utils.js';

const ORCH_MODES = Object.freeze(['spec', 'agenda', 'loop', 'director']);
const ORCH_MODE_SET = new Set(ORCH_MODES);

const DOCS_EXCLUDED_DIR_NAMES = new Set([
    'node_modules',
    '.vitepress',
    'dist',
    'cache',
    'superpowers',
]);

const DOCS_EXCLUDED_REL_FILES = new Set([
    'changelog.md',
    'zh-cn/changelog.md',
    'zh-tw/changelog.md',
]);

function isBlockedHostSegment(seg) {
    return typeof seg !== 'string' || !seg || seg.startsWith('.') || isGitMetadataSegment(seg);
}

export function isAllowedSkillRelPath(relPath) {
    if (typeof relPath !== 'string' || !relPath) return false;
    const parts = relPath.split('/');
    return parts.length > 0 && !parts.some(isBlockedHostSegment);
}

function isMissingFsError(err) {
    return err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
}

function isExcludedDocsPath(segs) {
    for (const seg of segs) {
        if (isBlockedHostSegment(seg) || DOCS_EXCLUDED_DIR_NAMES.has(seg)) return true;
    }
    const relLower = segs.join('/').toLowerCase();
    return DOCS_EXCLUDED_REL_FILES.has(relLower);
}

function isAllowedDocFileName(name) {
    return typeof name === 'string' && name.toLowerCase().endsWith('.md');
}

/**
 * Safely resolve `segs` within `rootDir`, enforcing containment even across symlinks
 * while rejecting `.git` metadata and hidden dot-prefixed segments.
 * Throws real filesystem I/O errors (e.g. EACCES, EBUSY, EMFILE, EIO) instead of
 * disguising them as missing files.
 * @param {string} rootDir
 * @param {string[]} segs
 * @returns {string | null}
 */
function resolveSafeHostPath(rootDir, segs) {
    if (typeof rootDir !== 'string' || !rootDir) {
        return null;
    }
    if (Array.isArray(segs) && segs.some(isBlockedHostSegment)) {
        return null;
    }
    let realRoot;
    try {
        realRoot = fs.realpathSync(rootDir);
    } catch (err) {
        if (isMissingFsError(err)) return null;
        throw err;
    }
    const rel = segs.join('/');
    const candidate = rel ? resolvePathWithinParent(rootDir, rel) : path.resolve(rootDir);
    if (!candidate) return null;
    let realTarget;
    try {
        realTarget = fs.realpathSync(candidate);
    } catch (err) {
        if (isMissingFsError(err)) return null;
        throw err;
    }
    if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
        return null;
    }
    const resolvedRel = path.relative(realRoot, realTarget);
    if (resolvedRel) {
        const resolvedSegs = resolvedRel.split(path.sep).filter(Boolean);
        if (resolvedSegs.some(isBlockedHostSegment)) {
            return null;
        }
    }
    return realTarget;
}

async function readSafeHostDir(rootDir, segs, filterFn = null) {
    const abs = resolveSafeHostPath(rootDir, segs);
    if (!abs) return [];
    let stat;
    try {
        stat = await fsPromises.stat(abs);
    } catch (err) {
        if (isMissingFsError(err)) return [];
        throw err;
    }
    if (!stat.isDirectory()) {
        throw vfsError('ENOTDIR', `Not a directory: ${segs.join('/')}`);
    }
    const rawEntries = await fsPromises.readdir(abs, { withFileTypes: true });
    const out = [];
    for (const entry of rawEntries) {
        if (isBlockedHostSegment(entry.name)) continue;
        const childSegs = [...segs, entry.name];
        const resolved = resolveSafeHostPath(rootDir, childSegs);
        if (!resolved) continue;
        let childStat;
        try {
            childStat = await fsPromises.stat(resolved);
        } catch (err) {
            if (isMissingFsError(err)) continue;
            throw err;
        }
        if (filterFn && !filterFn(childSegs, entry, childStat)) continue;
        if (childStat.isDirectory()) out.push(makeDirent(entry.name, 'directory'));
        else if (childStat.isFile()) out.push(makeDirent(entry.name, 'file'));
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
}

// ────────────────────────── User Skills Helpers ──────────────────────────

function assertValidSkillSegment(seg, label) {
    if (isBlockedHostSegment(seg)) {
        throw vfsError('EINVAL', `Invalid skill ${label} segment: "${String(seg ?? '')}"`);
    }
}

function assertValidSkillSegments(scope, skillName = null, relPath = null) {
    if (scope && typeof scope === 'object') {
        if (scope.kind === 'preset' || scope.kind === 'orch-preset') {
            assertValidSkillSegment(scope.name, 'preset');
        } else if (scope.kind === 'character') {
            assertValidSkillSegment(scope.characterFile, 'character');
        }
    }
    if (skillName !== null && skillName !== undefined) {
        assertValidSkillSegment(skillName, 'name');
    }
    if (relPath !== null && relPath !== undefined) {
        const parts = String(relPath).split('/');
        if (parts.length === 0) {
            throw vfsError('EINVAL', 'Skill relative path must not be empty');
        }
        for (const seg of parts) {
            assertValidSkillSegment(seg, 'path');
        }
    }
}

function parseSkillRoute(segs) {
    if (segs.length === 0) return { kind: 'root' };
    const top = segs[0];
    if (top === 'workbench' || top === 'global') {
        const scope = { kind: top };
        if (segs.length === 1) return { kind: 'scope_dir', scope };
        const skillName = segs[1];
        assertValidSkillSegment(skillName, 'name');
        if (segs.length === 2) return { kind: 'skill_dir', scope, skillName };
        const relSegs = segs.slice(2);
        for (const seg of relSegs) assertValidSkillSegment(seg, 'path');
        return { kind: 'skill_file', scope, skillName, relPath: relSegs.join('/') };
    }
    if (top === 'preset') {
        if (segs.length === 1) return { kind: 'scope_group', group: 'preset' };
        const presetName = segs[1];
        assertValidSkillSegment(presetName, 'preset');
        const scope = { kind: 'preset', name: presetName };
        if (segs.length === 2) return { kind: 'scope_dir', scope };
        const skillName = segs[2];
        assertValidSkillSegment(skillName, 'name');
        if (segs.length === 3) return { kind: 'skill_dir', scope, skillName };
        const relSegs = segs.slice(3);
        for (const seg of relSegs) assertValidSkillSegment(seg, 'path');
        return { kind: 'skill_file', scope, skillName, relPath: relSegs.join('/') };
    }
    if (top === 'orch-preset') {
        if (segs.length === 1) return { kind: 'scope_group', group: 'orch-preset' };
        const mode = segs[1];
        if (!ORCH_MODE_SET.has(mode)) return null;
        if (segs.length === 2) return { kind: 'orch_mode_dir', mode };
        const presetName = segs[2];
        assertValidSkillSegment(presetName, 'preset');
        const scope = { kind: 'orch-preset', mode, name: presetName };
        if (segs.length === 3) return { kind: 'scope_dir', scope };
        const skillName = segs[3];
        assertValidSkillSegment(skillName, 'name');
        if (segs.length === 4) return { kind: 'skill_dir', scope, skillName };
        const relSegs = segs.slice(4);
        for (const seg of relSegs) assertValidSkillSegment(seg, 'path');
        return { kind: 'skill_file', scope, skillName, relPath: relSegs.join('/') };
    }
    if (top === 'character') {
        if (segs.length === 1) return { kind: 'scope_group', group: 'character' };
        const characterFile = segs[1];
        assertValidSkillSegment(characterFile, 'character');
        const scope = { kind: 'character', characterFile };
        if (segs.length === 2) return { kind: 'scope_dir', scope };
        const skillName = segs[2];
        assertValidSkillSegment(skillName, 'name');
        if (segs.length === 3) return { kind: 'skill_dir', scope, skillName };
        const relSegs = segs.slice(3);
        for (const seg of relSegs) assertValidSkillSegment(seg, 'path');
        return { kind: 'skill_file', scope, skillName, relPath: relSegs.join('/') };
    }
    return null;
}

function skillResourceId(scope, skillName, relPath) {
    return `skill:${encodeResourceSeg(encodeScopePath(scope))}:${encodeResourceSeg(skillName)}/${encodeResourceSeg(relPath)}`;
}

export function parseSkillResourceId(resourceId) {
    const rest = resourceId.slice('skill:'.length);
    const colonIdx = rest.indexOf(':');
    if (colonIdx <= 0) throw vfsError('EINVAL', `Invalid skill resourceId: ${resourceId}`);
    const scopePath = decodeResourceSeg(rest.slice(0, colonIdx));
    const tail = rest.slice(colonIdx + 1);
    const slashIdx = tail.indexOf('/');
    if (slashIdx <= 0) throw vfsError('EINVAL', `Invalid skill resourceId: ${resourceId}`);
    const scope = decodeScopePath(scopePath);
    const skillName = decodeResourceSeg(tail.slice(0, slashIdx));
    const relPath = decodeResourceSeg(tail.slice(slashIdx + 1));
    return { scope, skillName, relPath };
}

export async function readUserSkillFileSnapshot(owner, scope, skillName, relPath) {
    const userRoot = normalizeVfsOwner(owner)?.directories?.root;
    if (!userRoot) return { existed: false, kind: 'text', value: null };
    const abs = resolveSafeHostPath(path.join(userRoot, 'skills', encodeScopePath(scope), skillName), relPath.split('/'));
    if (!abs) return { existed: false, kind: 'text', value: null };
    try {
        const stat = await fsPromises.stat(abs);
        if (!stat.isFile()) return { existed: false, kind: 'text', value: null };
        const text = await fsPromises.readFile(abs, 'utf8');
        return { existed: true, kind: 'text', value: text };
    } catch (err) {
        if (isMissingFsError(err)) {
            return { existed: false, kind: 'text', value: null };
        }
        throw err;
    }
}

export async function writeUserSkillFileDirect(ctx, scope, skillName, relPath, content, { skipLedger = false, skipGate = false } = {}) {
    assertValidSkillSegments(scope, skillName, relPath);
    const userRoot = normalizeVfsOwner(ctx.owner)?.directories?.root;
    if (!userRoot) throw vfsError('EINVAL', 'User root directory is unavailable for skills write');
    const text = toUtf8String(content);
    const vfsPath = `/skills/${encodeScopePath(scope)}/${skillName}/${relPath}`;

    if (relPath === 'SKILL.md') {
        let front;
        try {
            front = parseSkillFrontmatter(text);
        } catch (err) {
            throw vfsError('EINVAL', `Invalid SKILL.md frontmatter for ${vfsPath}: ${err.message}`);
        }
        if (front.name !== skillName) {
            throw vfsError('EINVAL', `SKILL.md frontmatter name "${front.name}" must match directory "${skillName}"`);
        }
    }

    const beforeSnapshot = await readUserSkillFileSnapshot(ctx.owner, scope, skillName, relPath);
    const repo = createSkillRepository(userRoot);
    const existingSkill = await repo.get(skillName, scope);

    await withVfsPersistentWrite(ctx.owner, async () => {
        if (relPath === 'SKILL.md' && !existingSkill) {
            await repo.install({
                scope,
                payload: {
                    files: [{ path: 'SKILL.md', content: text, encoding: 'utf8' }],
                },
                conflictStrategy: 'replace',
            });
        } else {
            if (!existingSkill) {
                throw vfsError('ENOENT', `Skill "${skillName}" must be created via SKILL.md first before writing ${relPath}`);
            }
            await repo.writeFile({ scope, name: skillName, path: relPath, content: text });
        }
        invalidateSkillMemoryIndex(ctx.owner.handle);
    }, { skipGate });

    const afterSnapshot = await readUserSkillFileSnapshot(ctx.owner, scope, skillName, relPath);
    await recordVfsMutation(ctx, {
        resourceId: skillResourceId(scope, skillName, relPath),
        path: vfsPath,
        label: `Skill ${skillName}/${relPath}`,
        kind: 'text',
        beforeSnapshot,
        afterSnapshot,
        event: {
            domain: 'skill',
            target: `${encodeScopePath(scope)}/${skillName}/${relPath}`,
            action: beforeSnapshot.existed ? 'write' : 'create',
        },
        skipLedger,
    });
}

export async function listUserSkillAuxFiles(owner, scope, skillName) {
    const userRoot = normalizeVfsOwner(owner)?.directories?.root;
    if (!userRoot) return [];
    const skillDir = resolveSafeHostPath(path.join(userRoot, 'skills', encodeScopePath(scope)), [skillName]);
    if (!skillDir) return [];
    const repo = createSkillRepository(userRoot);
    try {
        const files = await repo.listFiles({ scope, name: skillName });
        return files
            .map(f => f.path)
            .filter(p => p !== 'SKILL.md' && isAllowedSkillRelPath(p));
    } catch (err) {
        if (isMissingFsError(err)) {
            return [];
        }
        throw err;
    }
}

export async function deleteUserSkillFileDirect(ctx, scope, skillName, relPath, { skipLedger = false, skipGate = false } = {}) {
    assertValidSkillSegments(scope, skillName, relPath);
    const userRoot = normalizeVfsOwner(ctx.owner)?.directories?.root;
    if (!userRoot) throw vfsError('EINVAL', 'User root directory is unavailable for skills delete');
    const scopeEncoded = encodeScopePath(scope);
    const vfsPath = `/skills/${scopeEncoded}/${skillName}/${relPath}`;
    const beforeSnapshot = await readUserSkillFileSnapshot(ctx.owner, scope, skillName, relPath);
    if (!beforeSnapshot.existed) {
        throw vfsError('ENOENT', `Skill file not found: ${vfsPath}`);
    }
    const repo = createSkillRepository(userRoot);

    // When deleting SKILL.md (the whole skill), capture sibling auxiliary files before repo.delete() wipes them.
    const siblingAuxFiles = [];
    if (relPath === 'SKILL.md') {
        const allFiles = await repo.listFiles({ scope, name: skillName });
        for (const f of allFiles) {
            if (f.path === 'SKILL.md' || !isAllowedSkillRelPath(f.path)) continue;
            siblingAuxFiles.push({
                relPath: f.path,
                content: f.buffer.toString('utf8'),
            });
        }
    }

    await withVfsPersistentWrite(ctx.owner, async () => {
        if (relPath === 'SKILL.md') {
            await repo.delete(skillName, scope);
        } else {
            await repo.deleteFile({ scope, name: skillName, path: relPath });
        }
        invalidateSkillMemoryIndex(ctx.owner.handle);
    }, { skipGate });

    // Record auxiliary file deletions BEFORE SKILL.md deletion so reverse-order revert
    // re-installs SKILL.md first and then restores every auxiliary file cleanly.
    for (const aux of siblingAuxFiles) {
        await recordVfsMutation(ctx, {
            resourceId: skillResourceId(scope, skillName, aux.relPath),
            path: `/skills/${scopeEncoded}/${skillName}/${aux.relPath}`,
            label: `Skill ${skillName}/${aux.relPath}`,
            kind: 'text',
            beforeSnapshot: { existed: true, kind: 'text', value: aux.content },
            afterSnapshot: { existed: false, kind: 'text', value: null },
            event: {
                domain: 'skill',
                target: `${scopeEncoded}/${skillName}/${aux.relPath}`,
                action: 'delete',
            },
            skipLedger,
        });
    }

    await recordVfsMutation(ctx, {
        resourceId: skillResourceId(scope, skillName, relPath),
        path: vfsPath,
        label: `Skill ${skillName}/${relPath}`,
        kind: 'text',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'text', value: null },
        event: {
            domain: 'skill',
            target: `${scopeEncoded}/${skillName}/${relPath}`,
            action: 'delete',
        },
        skipLedger,
    });
}

// ────────────────────────── Skills Mount ──────────────────────────

export function createSkillsMount(ctx) {
    function getUserSkillsRoot() {
        const userRoot = normalizeVfsOwner(ctx.owner)?.directories?.root;
        return userRoot ? path.join(userRoot, 'skills') : '';
    }

    async function ensurePopulated() {
        const handle = ctx.owner?.handle;
        const userRoot = normalizeVfsOwner(ctx.owner)?.directories?.root;
        if (!handle || !userRoot) return;
        await cachedVfsRead(ctx, 'skills:populated', () => tryEnsureBundledSkillsPopulated({
            handle,
            userRoot,
            defaultRoot: ctx.defaultRoot ?? null,
        }));
    }

    return {
        async lstat(segs) {
            const route = parseSkillRoute(segs);
            if (!route) throw vfsError('ENOENT', `Not found: /skills/${segs.join('/')}`);
            if (route.kind === 'root' || route.kind === 'scope_group' || route.kind === 'orch_mode_dir' || route.kind === 'scope_dir') {
                return makeDirStat();
            }
            await ensurePopulated();
            const abs = resolveSafeHostPath(getUserSkillsRoot(), segs);
            if (!abs) throw vfsError('ENOENT', `Not found: /skills/${segs.join('/')}`);
            const st = await fsPromises.stat(abs);
            return st.isDirectory() ? makeDirStat(st.mtime) : makeFileStat(st.size, st.mtime);
        },

        async readdir(segs) {
            const route = parseSkillRoute(segs);
            if (!route) throw vfsError('ENOENT', `Not found: /skills/${segs.join('/')}`);
            if (route.kind === 'root') {
                return [
                    makeDirent('workbench', 'directory'),
                    makeDirent('global', 'directory'),
                    makeDirent('preset', 'directory'),
                    makeDirent('orch-preset', 'directory'),
                    makeDirent('character', 'directory'),
                ];
            }
            if (route.kind === 'scope_group' && route.group === 'orch-preset') {
                return ORCH_MODES.map(m => makeDirent(m, 'directory'));
            }
            await ensurePopulated();
            return await readSafeHostDir(getUserSkillsRoot(), segs, (_childSegs, entry) => !entry.name.startsWith('.staging-'));
        },

        async readFile(segs) {
            const fullPath = `/skills/${segs.join('/')}`;
            const route = parseSkillRoute(segs);
            if (!route) throw vfsError('ENOENT', `File not found: ${fullPath}`);
            await ensurePopulated();
            const abs = resolveSafeHostPath(getUserSkillsRoot(), segs);
            if (!abs) throw vfsError('ENOENT', `Not found: ${fullPath}`);
            const st = await fsPromises.stat(abs);
            if (st.isDirectory()) throw vfsError('EISDIR', `Is a directory: ${fullPath}`);
            return await fsPromises.readFile(abs, 'utf8');
        },

        async readFileBuffer(segs) {
            const fullPath = `/skills/${segs.join('/')}`;
            const route = parseSkillRoute(segs);
            if (!route) throw vfsError('ENOENT', `Not found: ${fullPath}`);
            await ensurePopulated();
            const abs = resolveSafeHostPath(getUserSkillsRoot(), segs);
            if (!abs) throw vfsError('ENOENT', `Not found: ${fullPath}`);
            const st = await fsPromises.stat(abs);
            if (st.isDirectory()) throw vfsError('EISDIR', `Is a directory: ${fullPath}`);
            const buf = await fsPromises.readFile(abs);
            return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        },

        async writeFile(segs, content) {
            const fullPath = `/skills/${segs.join('/')}`;
            const route = parseSkillRoute(segs);
            if (!route || route.kind !== 'skill_file') {
                throw vfsError('EINVAL', `Invalid skill file path: ${fullPath}`);
            }
            await writeUserSkillFileDirect(ctx, route.scope, route.skillName, route.relPath, content);
        },

        async mkdir(segs) {
            const fullPath = `/skills/${segs.join('/')}`;
            const route = parseSkillRoute(segs);
            if (!route) throw vfsError('EINVAL', `Invalid skill directory: ${fullPath}`);
        },

        assertCanRemoveFile(segs) {
            const fullPath = `/skills/${segs.join('/')}`;
            const route = parseSkillRoute(segs);
            if (route?.kind === 'skill_file') return;
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },

        async rm(segs, options = {}) {
            const fullPath = `/skills/${segs.join('/')}`;
            const route = parseSkillRoute(segs);
            if (!route) throw vfsError('ENOENT', `Not found: ${fullPath}`);
            if (route.kind === 'skill_file') {
                await deleteUserSkillFileDirect(ctx, route.scope, route.skillName, route.relPath);
                return;
            }
            if (route.kind === 'skill_dir') {
                if (!options.recursive) {
                    throw vfsError('EISDIR', `Cannot remove skill directory without recursive flag: ${fullPath}`);
                }
                await deleteUserSkillFileDirect(ctx, route.scope, route.skillName, 'SKILL.md');
                return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },
    };
}

// ────────────────────────── Runtime Mount (Strictly Read-Only) ──────────────────────────

function isWorkbenchAgentEntry(entry) {
    return entry?.explicitSource === 'workbench-agent' || entry?.source === 'workbench-agent';
}

function getRequestsNewestFirst(handle) {
    return getBufferForHandle(handle).slice().reverse();
}

function findLatestNonWorkbenchRequest(handle) {
    const entries = getRequestsNewestFirst(handle);
    return entries.find(e => !isWorkbenchAgentEntry(e)) || null;
}

function formatRequestIndexJsonl(entries) {
    if (entries.length === 0) return '';
    return `${entries.map(e => JSON.stringify({
        id: e.id,
        timestamp: e.timestamp,
        type: e.type || 'chat',
        source: e.source || '',
        explicitSource: e.explicitSource || '',
        model: e.model || '',
        status: e.status || '',
        durationMs: e.durationMs ?? null,
        tokens: e.usage || null,
        errorSummary: e.error ? String(e.error) : '',
    })).join('\n')}\n`;
}

function formatRequestMeta(entry) {
    return {
        id: entry.id,
        timestamp: entry.timestamp,
        type: entry.type || 'chat',
        source: entry.source || '',
        explicitSource: entry.explicitSource || '',
        model: entry.model || '',
        status: entry.status || '',
        httpStatus: entry.httpStatus ?? null,
        durationMs: entry.durationMs ?? null,
        error: entry.error ?? null,
        nativeFinishReason: entry.nativeFinishReason ?? null,
        parseError: entry.parseError ?? null,
        plainTextFunctionCall: entry.plainTextFunctionCall ?? null,
        retryOf: entry.retryOf ?? null,
        attempt: entry.attempt ?? 1,
        tokens: entry.usage || null,
        endpoint: entry.endpoint || '',
    };
}

function formatRequestReply(entry) {
    const parts = [];
    if (entry.reasoningText) {
        parts.push(`<reasoning>\n${entry.reasoningText}\n</reasoning>`);
    }
    if (entry.responseText) {
        parts.push(String(entry.responseText));
    }
    return parts.length > 0 ? `${parts.join('\n\n')}\n` : '';
}

function canAccessServerLog(ctx) {
    return canAccessAdminRuntime(ctx);
}

function checkServerLogAccess(ctx) {
    assertAdminRuntimeAccess(ctx, 'Server logs');
}

const PUBLIC_CODE_TOP_ENTRIES = new Set([
    'css',
    'index.html',
    'init.js',
    'lib.js',
    'locales',
    'login.html',
    'manifest.json',
    'script.js',
    'style.css',
]);

function isAllowedPublicCodePath(segs) {
    if (!Array.isArray(segs) || segs.length === 0) return true;
    return PUBLIC_CODE_TOP_ENTRIES.has(segs[0]);
}

function formatServerLog() {
    // downstream-limit(storage): aligns with src/log-capture.js DEFAULT_CAPACITY (5000) in-memory ring buffer
    const { entries } = getCapturedLogs({ limit: 5000 });
    if (entries.length === 0) return '';
    return `${entries.map(e => `[${new Date(e.timestamp).toISOString()}] [${String(e.level || 'info').toUpperCase()}] ${e.message}`).join('\n')}\n`;
}

async function readPerfReport(ctx) {
    if (typeof ctx.pageRpc !== 'function') {
        throw vfsError('EIO', 'Page bridge unavailable for /runtime/perf/report.json');
    }
    const report = await ctx.pageRpc('read_perf_report', {});
    if (!report || typeof report !== 'object' || Array.isArray(report)) {
        throw vfsError('EIO', 'Invalid performance report returned by page bridge');
    }
    return report;
}

async function readServerPerfSnapshot(ctx) {
    assertAdminRuntimeAccess(ctx, '/runtime/perf/server.json');

    let storageInfo = { initialized: false, kind: 'uninitialized', ok: false, latencyMs: null };
    if (isStorageInitialized()) {
        const engine = getStorageEngine();
        const kind = String(engine?.kind || engine?.constructor?.name || 'unknown');
        const start = Date.now();
        try {
            if (typeof engine?.ping === 'function') {
                await engine.ping();
            }
            storageInfo = {
                initialized: true,
                kind,
                ok: true,
                latencyMs: Math.max(0, Date.now() - start),
            };
        } catch (err) {
            storageInfo = {
                initialized: true,
                kind,
                ok: false,
                latencyMs: Math.max(0, Date.now() - start),
                error: err?.message || String(err),
            };
        }
    }

    const diag = getServerDiagnosticsSnapshot();
    return {
        capturedAt: new Date().toISOString(),
        runtime: {
            node: process.version,
            platform: process.platform,
            arch: process.arch,
            pid: process.pid,
            uptimeSec: Math.round(process.uptime() * 1000) / 1000,
            nodeHeapCaptureRunning: isNodeHeapCaptureRunning(),
        },
        memory: readNodeMemoryStats(),
        storage: storageInfo,
        http: diag || { inFlightCount: 0, inFlightRequests: [] },
    };
}

function readUserStatsSnapshot(ctx) {
    const raw = getStatsForHandle(ctx.owner.handle);
    return raw && typeof raw === 'object' ? raw : {};
}

function readActiveGenerationTasks(ctx) {
    const tasks = getActivePersistedTasksForHandle(ctx.owner.handle);
    return {
        count: tasks.length,
        tasks,
    };
}

export function createRuntimeMount(ctx) {
    const docsDir = ctx.docsDir;
    const publicDir = ctx.publicDir || '';
    const scriptsDir = ctx.scriptsDir;
    const serverSrcDir = ctx.serverSrcDir || '';
    const userExtensionsDir = normalizeVfsOwner(ctx.owner)?.directories?.extensions || '';
    const thirdPartyExtensionsDir = ctx.thirdPartyExtensionsDir || '';

    function resolveUserExtensionHostPath(subSegs) {
        const fromUser = resolveSafeHostPath(userExtensionsDir, subSegs);
        if (fromUser) return fromUser;
        return resolveSafeHostPath(thirdPartyExtensionsDir, subSegs);
    }

    function readFrontendLogsCached() {
        return cachedVfsRead(ctx, 'runtime:frontend_log', async () => (
            typeof ctx.pageRpc === 'function' ? String((await ctx.pageRpc('read_frontend_logs', {})) || '') : ''
        ));
    }

    function readLastBudgetCached() {
        return cachedVfsRead(ctx, 'runtime:last_budget', async () => (
            typeof ctx.pageRpc === 'function' ? ((await ctx.pageRpc('read_last_budget', {})) ?? {}) : {}
        ));
    }

    function readWorldInfoTraceCached() {
        return cachedVfsRead(ctx, 'runtime:wi_trace', async () => (
            typeof ctx.pageRpc === 'function' ? String((await ctx.pageRpc('read_world_info_trace', {})) || '') : ''
        ));
    }

    function readPerfReportCached() {
        return cachedVfsRead(ctx, 'runtime:perf_report', () => readPerfReport(ctx));
    }

    function readServerPerfCached() {
        return cachedVfsRead(ctx, 'runtime:perf_server', () => readServerPerfSnapshot(ctx));
    }

    return {
        async lstat(segs) {
            if (segs.length === 0) return makeDirStat();

            if (segs[0] === 'requests') {
                if (segs.length === 1) return makeDirStat();
                if (segs.length === 2 && segs[1] === 'index.jsonl') {
                    const text = formatRequestIndexJsonl(getRequestsNewestFirst(ctx.owner.handle));
                    return makeFileStat(Buffer.byteLength(text, 'utf8'));
                }
                if (segs.length === 2 && segs[1] === 'latest') {
                    const latest = findLatestNonWorkbenchRequest(ctx.owner.handle);
                    if (!latest) throw vfsError('ENOENT', 'No non-workbench request captured yet');
                    return makeSymlinkStat(`./${latest.id}`);
                }
                const entry = getRequestsNewestFirst(ctx.owner.handle).find(e => e.id === segs[1]);
                if (!entry) throw vfsError('ENOENT', `Request not found: /runtime/${segs.join('/')}`);
                if (segs.length === 2) return makeDirStat(new Date(entry.timestamp || 0));
                if (segs.length === 3) {
                    if (segs[2] === 'meta.json') return makeFileStat(Buffer.byteLength(formatJson(formatRequestMeta(entry)), 'utf8'));
                    if (segs[2] === 'messages.json') return makeFileStat(Buffer.byteLength(formatJson(entry.fullMessages ?? []), 'utf8'));
                    if (segs[2] === 'tools.json') return makeFileStat(Buffer.byteLength(formatJson(entry.tools ?? entry.wireRequest?.tools ?? []), 'utf8'));
                    if (segs[2] === 'reply.md') return makeFileStat(Buffer.byteLength(formatRequestReply(entry), 'utf8'));
                }
                throw vfsError('ENOENT', `Not found: /runtime/${segs.join('/')}`);
            }

            if (segs[0] === 'logs') {
                if (segs.length === 1) return makeDirStat();
                if (segs.length === 2 && segs[1] === 'server.log') {
                    checkServerLogAccess(ctx);
                    return makeFileStat(Buffer.byteLength(formatServerLog(), 'utf8'));
                }
                if (segs.length === 2 && segs[1] === 'frontend.log') {
                    const text = await readFrontendLogsCached();
                    return makeFileStat(Buffer.byteLength(text, 'utf8'));
                }
                throw vfsError('ENOENT', `Not found: /runtime/${segs.join('/')}`);
            }

            if (segs[0] === 'prompt') {
                if (segs.length === 1) return makeDirStat();
                if (segs.length === 2 && segs[1] === 'last-budget.json') {
                    const data = await readLastBudgetCached();
                    return makeFileStat(Buffer.byteLength(formatJson(data), 'utf8'));
                }
                if (segs.length === 2 && segs[1] === 'world-info-trace.jsonl') {
                    const data = await readWorldInfoTraceCached();
                    return makeFileStat(Buffer.byteLength(data, 'utf8'));
                }
                throw vfsError('ENOENT', `Not found: /runtime/${segs.join('/')}`);
            }

            if (segs[0] === 'perf') {
                if (segs.length === 1) return makeDirStat();
                if (segs.length === 2 && segs[1] === 'report.json') {
                    const report = await readPerfReportCached();
                    return makeFileStat(Buffer.byteLength(formatJson(report), 'utf8'));
                }
                if (segs.length === 2 && segs[1] === 'server.json') {
                    const snap = await readServerPerfCached();
                    return makeFileStat(Buffer.byteLength(formatJson(snap), 'utf8'));
                }
                throw vfsError('ENOENT', `Not found: /runtime/${segs.join('/')}`);
            }

            if (segs[0] === 'generation') {
                if (segs.length === 1) return makeDirStat();
                if (segs.length === 2 && segs[1] === 'active.json') {
                    const data = readActiveGenerationTasks(ctx);
                    return makeFileStat(Buffer.byteLength(formatJson(data), 'utf8'));
                }
                throw vfsError('ENOENT', `Not found: /runtime/${segs.join('/')}`);
            }

            if (segs.length === 1 && segs[0] === 'stats.json') {
                const data = readUserStatsSnapshot(ctx);
                return makeFileStat(Buffer.byteLength(formatJson(data), 'utf8'));
            }

            if (segs[0] === 'docs') {
                const sub = segs.slice(1);
                if (sub.length === 0) return makeDirStat();
                if (isExcludedDocsPath(sub)) throw vfsError('ENOENT', `Excluded doc path: /runtime/${segs.join('/')}`);
                const abs = resolveSafeHostPath(docsDir, sub);
                if (!abs) throw vfsError('ENOENT', `Doc not found: /runtime/${segs.join('/')}`);
                const st = await fsPromises.stat(abs);
                if (st.isDirectory()) return makeDirStat(st.mtime);
                if (!isAllowedDocFileName(sub[sub.length - 1])) {
                    throw vfsError('ENOENT', `Doc not found: /runtime/${segs.join('/')}`);
                }
                return makeFileStat(st.size, st.mtime);
            }

            if (segs[0] === 'code') {
                if (segs.length === 1) return makeDirStat();
                if (segs[1] === 'public') {
                    const sub = segs.slice(2);
                    if (sub.length === 0) return makeDirStat();
                    if (!isAllowedPublicCodePath(sub)) throw vfsError('ENOENT', `Not found: /runtime/${segs.join('/')}`);
                    const abs = resolveSafeHostPath(publicDir, sub);
                    if (!abs) throw vfsError('ENOENT', `Not found: /runtime/${segs.join('/')}`);
                    const st = await fsPromises.stat(abs);
                    return st.isDirectory() ? makeDirStat(st.mtime) : makeFileStat(st.size, st.mtime);
                }
                if (segs[1] === 'scripts') {
                    if (segs.length === 2) return makeDirStat();
                    const abs = resolveSafeHostPath(scriptsDir, segs.slice(2));
                    if (!abs) throw vfsError('ENOENT', `Not found: /runtime/${segs.join('/')}`);
                    const st = await fsPromises.stat(abs);
                    return st.isDirectory() ? makeDirStat(st.mtime) : makeFileStat(st.size, st.mtime);
                }
                if (segs[1] === 'user-extensions') {
                    if (segs.length === 2) return makeDirStat();
                    const abs = resolveUserExtensionHostPath(segs.slice(2));
                    if (!abs) throw vfsError('ENOENT', `Not found: /runtime/${segs.join('/')}`);
                    const st = await fsPromises.stat(abs);
                    return st.isDirectory() ? makeDirStat(st.mtime) : makeFileStat(st.size, st.mtime);
                }
                if (segs[1] === 'server') {
                    assertAdminRuntimeAccess(ctx, '/runtime/code/server');
                    if (segs.length === 2) return makeDirStat();
                    const abs = resolveSafeHostPath(serverSrcDir, segs.slice(2));
                    if (!abs) throw vfsError('ENOENT', `Not found: /runtime/${segs.join('/')}`);
                    const st = await fsPromises.stat(abs);
                    return st.isDirectory() ? makeDirStat(st.mtime) : makeFileStat(st.size, st.mtime);
                }
            }

            throw vfsError('ENOENT', `Not found: /runtime/${segs.join('/')}`);
        },

        async readlink(segs) {
            if (segs.length === 2 && segs[0] === 'requests' && segs[1] === 'latest') {
                const latest = findLatestNonWorkbenchRequest(ctx.owner.handle);
                if (!latest) throw vfsError('ENOENT', 'No non-workbench request captured yet');
                return `./${latest.id}`;
            }
            throw vfsError('EINVAL', `Not a symlink: /runtime/${segs.join('/')}`);
        },

        async readdir(segs) {
            if (segs.length === 0) {
                return [
                    makeDirent('requests', 'directory'),
                    makeDirent('logs', 'directory'),
                    makeDirent('prompt', 'directory'),
                    makeDirent('perf', 'directory'),
                    makeDirent('generation', 'directory'),
                    makeDirent('stats.json', 'file'),
                    makeDirent('docs', 'directory'),
                    makeDirent('code', 'directory'),
                ];
            }
            if (segs[0] === 'requests') {
                if (segs.length === 1) {
                    const entries = getRequestsNewestFirst(ctx.owner.handle);
                    const out = [makeDirent('index.jsonl', 'file')];
                    if (findLatestNonWorkbenchRequest(ctx.owner.handle)) {
                        out.push(makeDirent('latest', 'symlink'));
                    }
                    for (const e of entries) {
                        out.push(makeDirent(e.id, 'directory'));
                    }
                    return out;
                }
                if (segs.length === 2) {
                    const entry = getRequestsNewestFirst(ctx.owner.handle).find(e => e.id === segs[1]);
                    if (!entry) throw vfsError('ENOENT', `Request not found: /runtime/${segs.join('/')}`);
                    return [
                        makeDirent('meta.json', 'file'),
                        makeDirent('messages.json', 'file'),
                        makeDirent('tools.json', 'file'),
                        makeDirent('reply.md', 'file'),
                    ];
                }
                throw vfsError('ENOTDIR', `Not a directory: /runtime/${segs.join('/')}`);
            }
            if (segs.length === 1 && segs[0] === 'logs') {
                return [
                    ...(canAccessServerLog(ctx) ? [makeDirent('server.log', 'file')] : []),
                    makeDirent('frontend.log', 'file'),
                ];
            }
            if (segs.length === 1 && segs[0] === 'prompt') {
                return [
                    makeDirent('last-budget.json', 'file'),
                    makeDirent('world-info-trace.jsonl', 'file'),
                ];
            }
            if (segs.length === 1 && segs[0] === 'perf') {
                return [
                    makeDirent('report.json', 'file'),
                    ...(canAccessAdminRuntime(ctx) ? [makeDirent('server.json', 'file')] : []),
                ];
            }
            if (segs.length === 1 && segs[0] === 'generation') {
                return [
                    makeDirent('active.json', 'file'),
                ];
            }
            if (segs[0] === 'docs') {
                const sub = segs.slice(1);
                if (isExcludedDocsPath(sub)) throw vfsError('ENOENT', `Excluded doc path: /runtime/${segs.join('/')}`);
                return await readSafeHostDir(
                    docsDir,
                    sub,
                    (childSegs, entry, childStat) => !isExcludedDocsPath(childSegs)
                        && (childStat.isDirectory() || isAllowedDocFileName(entry.name)),
                );
            }
            if (segs[0] === 'code') {
                if (segs.length === 1) {
                    return [
                        makeDirent('public', 'directory'),
                        makeDirent('scripts', 'directory'),
                        ...(canAccessAdminRuntime(ctx) ? [makeDirent('server', 'directory')] : []),
                        makeDirent('user-extensions', 'directory'),
                    ];
                }
                if (segs[1] === 'public') {
                    const sub = segs.slice(2);
                    if (!isAllowedPublicCodePath(sub)) throw vfsError('ENOENT', `Not found: /runtime/${segs.join('/')}`);
                    return await readSafeHostDir(
                        publicDir,
                        sub,
                        (childSegs) => isAllowedPublicCodePath(childSegs),
                    );
                }
                if (segs[1] === 'scripts') {
                    return await readSafeHostDir(scriptsDir, segs.slice(2));
                }
                if (segs[1] === 'server') {
                    assertAdminRuntimeAccess(ctx, '/runtime/code/server');
                    return await readSafeHostDir(serverSrcDir, segs.slice(2));
                }
                if (segs[1] === 'user-extensions') {
                    const sub = segs.slice(2);
                    const merged = new Map();
                    for (const rootDir of [thirdPartyExtensionsDir, userExtensionsDir]) {
                        if (!rootDir || !fs.existsSync(rootDir)) continue;
                        const abs = resolveSafeHostPath(rootDir, sub);
                        if (!abs) continue;
                        const items = await readSafeHostDir(rootDir, sub);
                        for (const item of items) {
                            merged.set(item.name, item);
                        }
                    }
                    return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
                }
            }
            throw vfsError('ENOTDIR', `Not a directory: /runtime/${segs.join('/')}`);
        },

        async readFile(segs) {
            const fullPath = `/runtime/${segs.join('/')}`;
            if (segs[0] === 'requests') {
                if (segs.length === 2 && segs[1] === 'index.jsonl') {
                    return formatRequestIndexJsonl(getRequestsNewestFirst(ctx.owner.handle));
                }
                if (segs.length === 3) {
                    const entry = getRequestsNewestFirst(ctx.owner.handle).find(e => e.id === segs[1]);
                    if (!entry) throw vfsError('ENOENT', `Request not found: ${fullPath}`);
                    if (segs[2] === 'meta.json') return formatJson(formatRequestMeta(entry));
                    if (segs[2] === 'messages.json') return formatJson(entry.fullMessages ?? []);
                    if (segs[2] === 'tools.json') return formatJson(entry.tools ?? entry.wireRequest?.tools ?? []);
                    if (segs[2] === 'reply.md') return formatRequestReply(entry);
                }
                throw vfsError('ENOENT', `Not found: ${fullPath}`);
            }
            if (segs[0] === 'logs' && segs.length === 2) {
                if (segs[1] === 'server.log') {
                    checkServerLogAccess(ctx);
                    return formatServerLog();
                }
                if (segs[1] === 'frontend.log') {
                    return await readFrontendLogsCached();
                }
            }
            if (segs[0] === 'prompt' && segs.length === 2) {
                if (segs[1] === 'last-budget.json') {
                    const data = await readLastBudgetCached();
                    return formatJson(data);
                }
                if (segs[1] === 'world-info-trace.jsonl') {
                    return await readWorldInfoTraceCached();
                }
            }
            if (segs[0] === 'perf' && segs.length === 2) {
                if (segs[1] === 'report.json') {
                    const report = await readPerfReportCached();
                    return formatJson(report);
                }
                if (segs[1] === 'server.json') {
                    const snap = await readServerPerfCached();
                    return formatJson(snap);
                }
            }
            if (segs[0] === 'generation' && segs.length === 2 && segs[1] === 'active.json') {
                return formatJson(readActiveGenerationTasks(ctx));
            }
            if (segs.length === 1 && segs[0] === 'stats.json') {
                return formatJson(readUserStatsSnapshot(ctx));
            }
            if (segs[0] === 'docs') {
                const sub = segs.slice(1);
                if (isExcludedDocsPath(sub)) throw vfsError('ENOENT', `Excluded doc path: ${fullPath}`);
                const abs = resolveSafeHostPath(docsDir, sub);
                if (!abs) throw vfsError('ENOENT', `Doc not found: ${fullPath}`);
                const st = await fsPromises.stat(abs);
                if (st.isDirectory()) throw vfsError('EISDIR', `Is a directory: ${fullPath}`);
                if (!isAllowedDocFileName(sub[sub.length - 1])) {
                    throw vfsError('ENOENT', `Doc not found: ${fullPath}`);
                }
                return await fsPromises.readFile(abs, 'utf8');
            }
            if (segs[0] === 'code') {
                let abs = null;
                if (segs[1] === 'public') {
                    const sub = segs.slice(2);
                    if (isAllowedPublicCodePath(sub)) {
                        abs = resolveSafeHostPath(publicDir, sub);
                    }
                } else if (segs[1] === 'scripts') {
                    abs = resolveSafeHostPath(scriptsDir, segs.slice(2));
                } else if (segs[1] === 'server') {
                    assertAdminRuntimeAccess(ctx, '/runtime/code/server');
                    abs = resolveSafeHostPath(serverSrcDir, segs.slice(2));
                } else if (segs[1] === 'user-extensions') {
                    abs = resolveUserExtensionHostPath(segs.slice(2));
                }
                if (!abs) throw vfsError('ENOENT', `File not found: ${fullPath}`);
                const st = await fsPromises.stat(abs);
                if (st.isDirectory()) throw vfsError('EISDIR', `Is a directory: ${fullPath}`);
                return await fsPromises.readFile(abs, 'utf8');
            }
            throw vfsError('ENOENT', `File not found: ${fullPath}`);
        },

        async writeFile(segs) {
            throw vfsError('EROFS', `Read-only runtime view: /runtime/${segs.join('/')}`);
        },

        async rm(segs) {
            throw vfsError('EROFS', `Read-only runtime view: /runtime/${segs.join('/')}`);
        },

        async mkdir(segs) {
            throw vfsError('EROFS', `Read-only runtime view: /runtime/${segs.join('/')}`);
        },
    };
}
