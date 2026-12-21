import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import { getCapturedLogs } from '../../../log-capture.js';
import { getBufferForHandle } from '../../../request-inspector.js';
import { parseSkillFrontmatter } from '../../../skills/frontmatter-parser.js';
import { invalidateSkillMemoryIndex } from '../../../skills/index-invalidation.js';
import { createSkillRepository } from '../../../skills/repository.js';
import { decodeScopePath, encodeScopePath } from '../../../skills/scope.js';
import { getConfigValue, resolvePathWithinParent } from '../../../util.js';
import {
    decodeResourceSeg,
    encodeResourceSeg,
    formatJson,
    makeDirStat,
    makeDirent,
    makeFileStat,
    makeSymlinkStat,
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

function isExcludedDocsPath(segs) {
    for (const seg of segs) {
        if (DOCS_EXCLUDED_DIR_NAMES.has(seg)) return true;
    }
    const relLower = segs.join('/').toLowerCase();
    return DOCS_EXCLUDED_REL_FILES.has(relLower);
}

/**
 * Safely resolve `segs` within `rootDir`, enforcing containment even across symlinks.
 * @param {string} rootDir
 * @param {string[]} segs
 * @returns {string | null}
 */
function resolveSafeHostPath(rootDir, segs) {
    if (typeof rootDir !== 'string' || !rootDir || !fs.existsSync(rootDir)) {
        return null;
    }
    const rel = segs.join('/');
    const candidate = rel ? resolvePathWithinParent(rootDir, rel) : path.resolve(rootDir);
    if (!candidate) return null;
    try {
        const realRoot = fs.realpathSync(rootDir);
        const realTarget = fs.realpathSync(candidate);
        if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
            return null;
        }
        return realTarget;
    } catch {
        return null;
    }
}

async function readSafeHostDir(rootDir, segs, filterFn = null) {
    const abs = resolveSafeHostPath(rootDir, segs);
    if (!abs) return [];
    let stat;
    try {
        stat = await fsPromises.stat(abs);
    } catch {
        return [];
    }
    if (!stat.isDirectory()) {
        throw vfsError('ENOTDIR', `Not a directory: ${segs.join('/')}`);
    }
    const rawEntries = await fsPromises.readdir(abs, { withFileTypes: true });
    const out = [];
    for (const entry of rawEntries) {
        const childSegs = [...segs, entry.name];
        if (filterFn && !filterFn(childSegs, entry)) continue;
        const resolved = resolveSafeHostPath(rootDir, childSegs);
        if (!resolved) continue;
        let childStat;
        try {
            childStat = await fsPromises.stat(resolved);
        } catch {
            continue;
        }
        if (childStat.isDirectory()) out.push(makeDirent(entry.name, 'directory'));
        else if (childStat.isFile()) out.push(makeDirent(entry.name, 'file'));
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
}

// ────────────────────────── User Skills Helpers ──────────────────────────

function parseUserSkillRoute(segs) {
    if (segs.length === 0) return { kind: 'root' };
    const top = segs[0];
    if (top === 'global') {
        if (segs.length === 1) return { kind: 'scope_dir', scope: { kind: 'global' } };
        const skillName = segs[1];
        if (segs.length === 2) return { kind: 'skill_dir', scope: { kind: 'global' }, skillName };
        return { kind: 'skill_file', scope: { kind: 'global' }, skillName, relPath: segs.slice(2).join('/') };
    }
    if (top === 'preset') {
        if (segs.length === 1) return { kind: 'scope_group', group: 'preset' };
        const presetName = segs[1];
        const scope = { kind: 'preset', name: presetName };
        if (segs.length === 2) return { kind: 'scope_dir', scope };
        const skillName = segs[2];
        if (segs.length === 3) return { kind: 'skill_dir', scope, skillName };
        return { kind: 'skill_file', scope, skillName, relPath: segs.slice(3).join('/') };
    }
    if (top === 'orch-preset') {
        if (segs.length === 1) return { kind: 'scope_group', group: 'orch-preset' };
        const mode = segs[1];
        if (!ORCH_MODE_SET.has(mode)) return null;
        if (segs.length === 2) return { kind: 'orch_mode_dir', mode };
        const presetName = segs[2];
        const scope = { kind: 'orch-preset', mode, name: presetName };
        if (segs.length === 3) return { kind: 'scope_dir', scope };
        const skillName = segs[3];
        if (segs.length === 4) return { kind: 'skill_dir', scope, skillName };
        return { kind: 'skill_file', scope, skillName, relPath: segs.slice(4).join('/') };
    }
    if (top === 'character') {
        if (segs.length === 1) return { kind: 'scope_group', group: 'character' };
        const characterFile = segs[1];
        const scope = { kind: 'character', characterFile };
        if (segs.length === 2) return { kind: 'scope_dir', scope };
        const skillName = segs[2];
        if (segs.length === 3) return { kind: 'skill_dir', scope, skillName };
        return { kind: 'skill_file', scope, skillName, relPath: segs.slice(3).join('/') };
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
    const userRoot = owner?.directories?.root;
    if (!userRoot) return { existed: false, kind: 'text', value: null };
    const abs = resolveSafeHostPath(path.join(userRoot, 'skills', encodeScopePath(scope), skillName), relPath.split('/'));
    if (!abs) return { existed: false, kind: 'text', value: null };
    try {
        const stat = await fsPromises.stat(abs);
        if (!stat.isFile()) return { existed: false, kind: 'text', value: null };
        const text = await fsPromises.readFile(abs, 'utf8');
        return { existed: true, kind: 'text', value: text };
    } catch {
        return { existed: false, kind: 'text', value: null };
    }
}

export async function writeUserSkillFileDirect(ctx, scope, skillName, relPath, content, { skipLedger = false, skipGate = false } = {}) {
    const userRoot = ctx.owner?.directories?.root;
    if (!userRoot) throw vfsError('EINVAL', 'User root directory is unavailable for skills write');
    const text = toUtf8String(content);
    const vfsPath = `/skills/user/${encodeScopePath(scope)}/${skillName}/${relPath}`;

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
    const userRoot = owner?.directories?.root;
    if (!userRoot) return [];
    const repo = createSkillRepository(userRoot);
    try {
        const files = await repo.listFiles({ scope, name: skillName });
        return files.map(f => f.path).filter(p => p !== 'SKILL.md');
    } catch {
        return [];
    }
}

export async function deleteUserSkillFileDirect(ctx, scope, skillName, relPath, { skipLedger = false, skipGate = false } = {}) {
    const userRoot = ctx.owner?.directories?.root;
    if (!userRoot) throw vfsError('EINVAL', 'User root directory is unavailable for skills delete');
    const scopeEncoded = encodeScopePath(scope);
    const vfsPath = `/skills/user/${scopeEncoded}/${skillName}/${relPath}`;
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
            if (f.path === 'SKILL.md') continue;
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
            path: `/skills/user/${scopeEncoded}/${skillName}/${aux.relPath}`,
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
    const systemSkillsDir = ctx.systemSkillsDir;

    function getUserSkillsRoot() {
        return ctx.owner?.directories?.root ? path.join(ctx.owner.directories.root, 'skills') : '';
    }

    return {
        async lstat(segs) {
            if (segs.length === 0) return makeDirStat();
            if (segs[0] === 'system') {
                if (segs.length === 1) return makeDirStat();
                const abs = resolveSafeHostPath(systemSkillsDir, segs.slice(1));
                if (!abs) throw vfsError('ENOENT', `Not found: /skills/${segs.join('/')}`);
                const st = await fsPromises.stat(abs);
                return st.isDirectory() ? makeDirStat(st.mtime) : makeFileStat(st.size, st.mtime);
            }
            if (segs[0] === 'user') {
                const sub = segs.slice(1);
                const route = parseUserSkillRoute(sub);
                if (!route) throw vfsError('ENOENT', `Not found: /skills/${segs.join('/')}`);
                if (route.kind === 'root' || route.kind === 'scope_group' || route.kind === 'orch_mode_dir') {
                    return makeDirStat();
                }
                const skillsRoot = getUserSkillsRoot();
                if (route.kind === 'scope_dir') {
                    return makeDirStat();
                }
                const abs = resolveSafeHostPath(skillsRoot, sub);
                if (!abs) throw vfsError('ENOENT', `Not found: /skills/${segs.join('/')}`);
                const st = await fsPromises.stat(abs);
                return st.isDirectory() ? makeDirStat(st.mtime) : makeFileStat(st.size, st.mtime);
            }
            throw vfsError('ENOENT', `Not found: /skills/${segs.join('/')}`);
        },

        async readdir(segs) {
            if (segs.length === 0) {
                return [
                    makeDirent('system', 'directory'),
                    makeDirent('user', 'directory'),
                ];
            }
            if (segs[0] === 'system') {
                return await readSafeHostDir(systemSkillsDir, segs.slice(1));
            }
            if (segs[0] === 'user') {
                const sub = segs.slice(1);
                const route = parseUserSkillRoute(sub);
                if (!route) throw vfsError('ENOENT', `Not found: /skills/${segs.join('/')}`);
                if (route.kind === 'root') {
                    return [
                        makeDirent('global', 'directory'),
                        makeDirent('preset', 'directory'),
                        makeDirent('orch-preset', 'directory'),
                        makeDirent('character', 'directory'),
                    ];
                }
                if (route.kind === 'scope_group' && route.group === 'orch-preset') {
                    return ORCH_MODES.map(m => makeDirent(m, 'directory'));
                }
                const skillsRoot = getUserSkillsRoot();
                return await readSafeHostDir(skillsRoot, sub, (_childSegs, entry) => !entry.name.startsWith('.staging-'));
            }
            throw vfsError('ENOTDIR', `Not a directory: /skills/${segs.join('/')}`);
        },

        async readFile(segs) {
            const fullPath = `/skills/${segs.join('/')}`;
            if (segs[0] === 'system') {
                const abs = resolveSafeHostPath(systemSkillsDir, segs.slice(1));
                if (!abs) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                const st = await fsPromises.stat(abs);
                if (st.isDirectory()) throw vfsError('EISDIR', `Is a directory: ${fullPath}`);
                return await fsPromises.readFile(abs, 'utf8');
            }
            if (segs[0] === 'user') {
                const abs = resolveSafeHostPath(getUserSkillsRoot(), segs.slice(1));
                if (!abs) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                const st = await fsPromises.stat(abs);
                if (st.isDirectory()) throw vfsError('EISDIR', `Is a directory: ${fullPath}`);
                return await fsPromises.readFile(abs, 'utf8');
            }
            throw vfsError('ENOENT', `File not found: ${fullPath}`);
        },

        async readFileBuffer(segs) {
            const fullPath = `/skills/${segs.join('/')}`;
            const rootDir = segs[0] === 'system' ? systemSkillsDir : segs[0] === 'user' ? getUserSkillsRoot() : '';
            const abs = resolveSafeHostPath(rootDir, segs.slice(1));
            if (!abs) throw vfsError('ENOENT', `Not found: ${fullPath}`);
            const st = await fsPromises.stat(abs);
            if (st.isDirectory()) throw vfsError('EISDIR', `Is a directory: ${fullPath}`);
            const buf = await fsPromises.readFile(abs);
            return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        },

        async writeFile(segs, content) {
            const fullPath = `/skills/${segs.join('/')}`;
            if (segs[0] === 'system') {
                throw vfsError('EROFS', `Built-in system skills are read-only: ${fullPath}`);
            }
            if (segs[0] === 'user') {
                const route = parseUserSkillRoute(segs.slice(1));
                if (!route || route.kind !== 'skill_file') {
                    throw vfsError('EINVAL', `Invalid user skill file path: ${fullPath}`);
                }
                await writeUserSkillFileDirect(ctx, route.scope, route.skillName, route.relPath, content);
                return;
            }
            throw vfsError('EROFS', `Cannot write to ${fullPath}`);
        },

        async mkdir(segs) {
            const fullPath = `/skills/${segs.join('/')}`;
            if (segs[0] === 'system') {
                throw vfsError('EROFS', `Built-in system skills are read-only: ${fullPath}`);
            }
            if (segs[0] === 'user') {
                const route = parseUserSkillRoute(segs.slice(1));
                if (!route) throw vfsError('EINVAL', `Invalid user skill directory: ${fullPath}`);
                return;
            }
            throw vfsError('EROFS', `Cannot create directory ${fullPath}`);
        },

        async rm(segs, options = {}) {
            const fullPath = `/skills/${segs.join('/')}`;
            if (segs[0] === 'system') {
                throw vfsError('EROFS', `Built-in system skills are read-only: ${fullPath}`);
            }
            if (segs[0] === 'user') {
                const route = parseUserSkillRoute(segs.slice(1));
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

function checkServerLogAccess(ctx) {
    const multiUserEnabled = ctx.enableUserAccounts !== undefined
        ? Boolean(ctx.enableUserAccounts)
        : Boolean(getConfigValue('enableUserAccounts', false, 'boolean'));
    if (multiUserEnabled && !ctx.owner?.isAdmin) {
        throw vfsError('EACCES', 'Server logs require administrator privileges when user accounts are enabled');
    }
}

function formatServerLog() {
    // downstream-limit(storage): aligns with src/log-capture.js DEFAULT_CAPACITY (5000) in-memory ring buffer
    const { entries } = getCapturedLogs({ limit: 5000 });
    if (entries.length === 0) return '';
    return `${entries.map(e => `[${new Date(e.timestamp).toISOString()}] [${String(e.level || 'info').toUpperCase()}] ${e.message}`).join('\n')}\n`;
}

export function createRuntimeMount(ctx) {
    const docsDir = ctx.docsDir;
    const scriptsDir = ctx.scriptsDir;
    const userExtensionsDir = ctx.owner?.directories?.extensions || '';
    const thirdPartyExtensionsDir = ctx.thirdPartyExtensionsDir || '';

    function resolveUserExtensionHostPath(subSegs) {
        const fromUser = resolveSafeHostPath(userExtensionsDir, subSegs);
        if (fromUser) return fromUser;
        return resolveSafeHostPath(thirdPartyExtensionsDir, subSegs);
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
                    const text = typeof ctx.pageRpc === 'function' ? String((await ctx.pageRpc('read_frontend_logs', {})) || '') : '';
                    return makeFileStat(Buffer.byteLength(text, 'utf8'));
                }
                throw vfsError('ENOENT', `Not found: /runtime/${segs.join('/')}`);
            }

            if (segs[0] === 'prompt') {
                if (segs.length === 1) return makeDirStat();
                if (segs.length === 2 && segs[1] === 'last-budget.json') {
                    const data = typeof ctx.pageRpc === 'function' ? ((await ctx.pageRpc('read_last_budget', {})) ?? {}) : {};
                    return makeFileStat(Buffer.byteLength(formatJson(data), 'utf8'));
                }
                if (segs.length === 2 && segs[1] === 'world-info-trace.jsonl') {
                    const data = typeof ctx.pageRpc === 'function' ? String((await ctx.pageRpc('read_world_info_trace', {})) || '') : '';
                    return makeFileStat(Buffer.byteLength(data, 'utf8'));
                }
                throw vfsError('ENOENT', `Not found: /runtime/${segs.join('/')}`);
            }

            if (segs[0] === 'docs') {
                const sub = segs.slice(1);
                if (sub.length === 0) return makeDirStat();
                if (isExcludedDocsPath(sub)) throw vfsError('ENOENT', `Excluded doc path: /runtime/${segs.join('/')}`);
                const abs = resolveSafeHostPath(docsDir, sub);
                if (!abs) throw vfsError('ENOENT', `Doc not found: /runtime/${segs.join('/')}`);
                const st = await fsPromises.stat(abs);
                return st.isDirectory() ? makeDirStat(st.mtime) : makeFileStat(st.size, st.mtime);
            }

            if (segs[0] === 'code') {
                if (segs.length === 1) return makeDirStat();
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
                    makeDirent('server.log', 'file'),
                    makeDirent('frontend.log', 'file'),
                ];
            }
            if (segs.length === 1 && segs[0] === 'prompt') {
                return [
                    makeDirent('last-budget.json', 'file'),
                    makeDirent('world-info-trace.jsonl', 'file'),
                ];
            }
            if (segs[0] === 'docs') {
                const sub = segs.slice(1);
                if (isExcludedDocsPath(sub)) throw vfsError('ENOENT', `Excluded doc path: /runtime/${segs.join('/')}`);
                return await readSafeHostDir(docsDir, sub, (childSegs) => !isExcludedDocsPath(childSegs));
            }
            if (segs[0] === 'code') {
                if (segs.length === 1) {
                    return [
                        makeDirent('scripts', 'directory'),
                        makeDirent('user-extensions', 'directory'),
                    ];
                }
                if (segs[1] === 'scripts') {
                    return await readSafeHostDir(scriptsDir, segs.slice(2));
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
                    return typeof ctx.pageRpc === 'function' ? String((await ctx.pageRpc('read_frontend_logs', {})) || '') : '';
                }
            }
            if (segs[0] === 'prompt' && segs.length === 2) {
                if (segs[1] === 'last-budget.json') {
                    const data = typeof ctx.pageRpc === 'function' ? ((await ctx.pageRpc('read_last_budget', {})) ?? {}) : {};
                    return formatJson(data);
                }
                if (segs[1] === 'world-info-trace.jsonl') {
                    return typeof ctx.pageRpc === 'function' ? String((await ctx.pageRpc('read_world_info_trace', {})) || '') : '';
                }
            }
            if (segs[0] === 'docs') {
                const sub = segs.slice(1);
                if (isExcludedDocsPath(sub)) throw vfsError('ENOENT', `Excluded doc path: ${fullPath}`);
                const abs = resolveSafeHostPath(docsDir, sub);
                if (!abs) throw vfsError('ENOENT', `Doc not found: ${fullPath}`);
                const st = await fsPromises.stat(abs);
                if (st.isDirectory()) throw vfsError('EISDIR', `Is a directory: ${fullPath}`);
                return await fsPromises.readFile(abs, 'utf8');
            }
            if (segs[0] === 'code') {
                let abs = null;
                if (segs[1] === 'scripts') {
                    abs = resolveSafeHostPath(scriptsDir, segs.slice(2));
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
