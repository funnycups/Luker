import { AsyncLocalStorage } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import { assertWritable } from '../../storage/read-only-mode.js';
import { runGatedWrite } from '../../sync/in-progress-gate.js';
import { resolveOwnerDirectories, resolveOwnerUserRoot } from '../../trash/service.js';
import { isGitMetadataSegment, resolvePathWithinParent } from '../../util.js';
import { ByteBoundedLruMap } from '../../util/byte-budget.js';
import { computeBashExecutionLimits } from '../memory-limits.js';

/**
 * Hydrate omitted `owner.directories` from storage/user directory resolution and
 * map `PluginUserOwner` profile fields (`profile.admin`, `profile.storageQuotaBytes`)
 * to top-level VFS owner fields while leaving explicitly provided values untouched.
 * @template T
 * @param {T} owner
 * @returns {T}
 */
export function normalizeVfsOwner(owner) {
    if (!owner || typeof owner !== 'object') return owner;
    const needsDirs = owner.directories === undefined;
    const directories = needsDirs ? resolveOwnerDirectories(owner) : owner.directories;
    const hasProfile = Boolean(owner.profile && typeof owner.profile === 'object');
    const needsIsAdmin = owner.isAdmin === undefined && hasProfile && owner.profile.admin !== undefined;
    const needsQuota = owner.storageQuotaBytes === undefined && hasProfile && owner.profile.storageQuotaBytes !== undefined;

    if ((!needsDirs || !directories) && !needsIsAdmin && !needsQuota) {
        return owner;
    }
    const next = { ...owner };
    if (needsDirs && directories) {
        next.directories = directories;
    }
    if (needsIsAdmin) {
        next.isAdmin = Boolean(owner.profile.admin);
    }
    if (needsQuota) {
        next.storageQuotaBytes = owner.profile.storageQuotaBytes;
    }
    return next;
}

const DEFAULT_EPOCH = new Date(0);
const ownerWriteQueues = new Map();
const heldOwnerWriteLocks = new AsyncLocalStorage();

/**
 * Create a per-operation read cache with in-flight Promise coalescing and
 * memory-bounded LRU retention. Deduplicates concurrent reads of the same
 * backing resource within one `createLukerVfs` instance (e.g. `rg`/`grep`
 * scanning virtual entries of one chat, worldbook, or settings doc) and
 * invalidates immediately on any persistent mutation.
 *
 * @param {{ budgetBytes?: number }} [options]
 */
export function createVfsReadCache({ budgetBytes = computeBashExecutionLimits().maxLiveBytes } = {}) {
    const resolved = new ByteBoundedLruMap(budgetBytes);
    /** @type {Map<string, Promise<any>>} */
    const inflight = new Map();
    let generation = 0;
    let activeScopes = 0;

    return {
        getOrLoad(key, loader) {
            if (activeScopes > 0 && resolved.has(key)) {
                return Promise.resolve(resolved.get(key));
            }
            const existing = inflight.get(key);
            if (existing) {
                return existing;
            }
            const loadGen = generation;
            const pending = Promise.resolve()
                .then(loader)
                .then((value) => {
                    if (inflight.get(key) === pending) {
                        inflight.delete(key);
                    }
                    if (activeScopes > 0 && loadGen === generation) {
                        resolved.set(key, value);
                    }
                    return value;
                }, (err) => {
                    if (inflight.get(key) === pending) {
                        inflight.delete(key);
                    }
                    throw err;
                });
            inflight.set(key, pending);
            return pending;
        },

        async withScope(fn) {
            activeScopes += 1;
            try {
                return await fn();
            } finally {
                activeScopes = Math.max(0, activeScopes - 1);
                if (activeScopes === 0) {
                    generation += 1;
                    resolved.clear();
                }
            }
        },

        clear() {
            generation += 1;
            resolved.clear();
            inflight.clear();
        },
    };
}

/**
 * Load a read-only resource through `ctx.readCache` when present, falling back
 * to a direct `loader()` invocation when called without a VFS read cache.
 *
 * @template T
 * @param {object | null | undefined} ctx
 * @param {string} key
 * @param {() => Promise<T> | T} loader
 * @returns {Promise<T>}
 */
export function cachedVfsRead(ctx, key, loader) {
    if (ctx?.readCache && typeof ctx.readCache.getOrLoad === 'function') {
        return ctx.readCache.getOrLoad(key, loader);
    }
    return Promise.resolve().then(loader);
}

/**
 * Create a POSIX-style Error recognizable by just-bash commands.
 * @param {string} code POSIX code such as ENOENT, EINVAL, EROFS, EACCES, EISDIR, ENOTDIR, EEXIST
 * @param {string} message Human-readable diagnostic
 * @returns {Error & { code: string }}
 */
export function vfsError(code, message) {
    const err = new Error(`${code}: ${message}`);
    err.code = code;
    return err;
}

/**
 * Identify benign "missing path" filesystem errors without masking real I/O faults.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isMissingFsError(err) {
    return err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
}

/**
 * Reject empty segments, `.`/`..`, dot-prefixed hidden entries, `.git` metadata,
 * path separators, and NUL bytes when mapping VFS paths onto host directories.
 * @param {unknown} seg
 * @returns {boolean}
 */
export function isBlockedHostSegment(seg) {
    if (typeof seg !== 'string' || !seg) return true;
    if (seg === '.' || seg === '..') return true;
    if (seg.startsWith('.') || isGitMetadataSegment(seg)) return true;
    if (/[/\\\0]/.test(seg)) return true;
    return false;
}

/**
 * Resolve `relSegs` asynchronously within an already-realpath-resolved `realRoot`,
 * enforcing containment across symlinks while rejecting hidden dot-prefixed entries
 * and `.git` metadata.
 *
 * @param {string} realRoot
 * @param {string[]} relSegs
 * @returns {Promise<string | null>}
 */
export async function resolveSafeWithinRealRoot(realRoot, relSegs) {
    if (typeof realRoot !== 'string' || !realRoot) return null;
    if (!Array.isArray(relSegs) || relSegs.some(isBlockedHostSegment)) {
        return null;
    }

    const candidate = relSegs.length === 0
        ? realRoot
        : resolvePathWithinParent(realRoot, relSegs.join('/'));
    if (!candidate) return null;

    let realTarget;
    try {
        realTarget = await fsPromises.realpath(candidate);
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

/**
 * Safely resolve `segs` asynchronously within `rootDir`, enforcing realpath
 * containment even across symlinks while rejecting `.git` metadata and hidden
 * dot-prefixed segments.
 *
 * @param {string} rootDir
 * @param {string[]} segs
 * @returns {Promise<string | null>}
 */
export async function resolveSafeHostPath(rootDir, segs) {
    if (typeof rootDir !== 'string' || !rootDir) {
        return null;
    }
    if (!Array.isArray(segs) || segs.some(isBlockedHostSegment)) {
        return null;
    }
    let realRoot;
    try {
        realRoot = await fsPromises.realpath(rootDir);
    } catch (err) {
        if (isMissingFsError(err)) return null;
        throw err;
    }
    return await resolveSafeWithinRealRoot(realRoot, segs);
}

/**
 * Encode a dynamic segment inside a composite ResourceId so `#`, `:`, `/`, and `%`
 * never collide with ResourceId delimiters.
 * @param {string | number} segment
 * @returns {string}
 */
export function encodeResourceSeg(segment) {
    return encodeURIComponent(String(segment));
}

/**
 * Decode a dynamic segment from a composite ResourceId.
 * @param {string} segment
 * @returns {string}
 */
export function decodeResourceSeg(segment) {
    try {
        return decodeURIComponent(String(segment));
    } catch {
        throw vfsError('EINVAL', `Malformed encoded ResourceId segment: ${segment}`);
    }
}

/**
 * Normalize a virtual POSIX path into a canonical absolute path starting with `/`.
 * Rejects null bytes.
 * @param {string} rawPath
 * @returns {string}
 */
export function normalizeVfsPath(rawPath) {
    if (typeof rawPath !== 'string') {
        throw vfsError('EINVAL', 'Path must be a string');
    }
    if (rawPath.includes('\0')) {
        throw vfsError('EINVAL', 'Path must not contain null bytes');
    }
    const parts = rawPath.split('/');
    const stack = [];
    for (const part of parts) {
        if (!part || part === '.') continue;
        if (part === '..') {
            if (stack.length > 0) stack.pop();
            continue;
        }
        stack.push(part);
    }
    return `/${stack.join('/')}`;
}

/**
 * Resolve a possibly-relative path against a base virtual path.
 * @param {string} base
 * @param {string} target
 * @returns {string}
 */
export function resolveVfsPath(base, target) {
    if (typeof target !== 'string') {
        throw vfsError('EINVAL', 'Target path must be a string');
    }
    if (target.startsWith('/')) {
        return normalizeVfsPath(target);
    }
    const normalizedBase = normalizeVfsPath(base || '/');
    const joined = normalizedBase === '/' ? `/${target}` : `${normalizedBase}/${target}`;
    return normalizeVfsPath(joined);
}

/**
 * Split a normalized virtual path into non-empty segments.
 * @param {string} vfsPath
 * @returns {string[]}
 */
export function splitVfsPath(vfsPath) {
    const normalized = normalizeVfsPath(vfsPath);
    if (normalized === '/') return [];
    return normalized.slice(1).split('/');
}

/**
 * Return the parent directory of a normalized virtual path.
 * @param {string} vfsPath
 * @returns {string}
 */
export function dirnameVfs(vfsPath) {
    const segs = splitVfsPath(vfsPath);
    if (segs.length <= 1) return '/';
    return `/${segs.slice(0, -1).join('/')}`;
}

/**
 * Return the final segment of a normalized virtual path.
 * @param {string} vfsPath
 * @returns {string}
 */
export function basenameVfs(vfsPath) {
    const segs = splitVfsPath(vfsPath);
    return segs.length === 0 ? '/' : segs[segs.length - 1];
}

/**
 * Decode string or Uint8Array write content into a UTF-8 string.
 * @param {string | Uint8Array} content
 * @param {string | { encoding?: string | null }} [options]
 * @returns {string}
 */
export function toUtf8String(content, options) {
    const encoding = typeof options === 'string' ? options : (options?.encoding || 'utf8');
    if (typeof content === 'string') {
        if (encoding === 'base64' || encoding === 'hex' || encoding === 'binary' || encoding === 'latin1') {
            return Buffer.from(content, encoding).toString('utf8');
        }
        return content;
    }
    if (content instanceof Uint8Array) {
        return Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString('utf8');
    }
    throw vfsError('EINVAL', 'File content must be a string or Uint8Array');
}

/**
 * Encode string or Uint8Array into a Uint8Array.
 * @param {string | Uint8Array} content
 * @param {string | { encoding?: string | null }} [options]
 * @returns {Uint8Array}
 */
export function toUint8Array(content, options) {
    if (content instanceof Uint8Array) {
        return content;
    }
    const encoding = typeof options === 'string' ? options : (options?.encoding || 'utf8');
    const buf = Buffer.from(String(content ?? ''), encoding === 'utf-8' ? 'utf8' : encoding);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Format a JS value as canonical indented JSON with trailing newline.
 * @param {unknown} value
 * @returns {string}
 */
export function formatJson(value) {
    return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Parse JSON write content strictly, rejecting 0-byte/whitespace-only or malformed payloads
 * with EINVAL before any storage or ledger mutation occurs.
 * @param {string | Uint8Array} content
 * @param {string} vfsPath
 * @param {{ expectObject?: boolean, expectArray?: boolean }} [rules]
 * @returns {any}
 */
export function parseJsonWrite(content, vfsPath, { expectObject = false, expectArray = false } = {}) {
    const text = toUtf8String(content);
    if (!text || text.trim().length === 0) {
        throw vfsError(
            'EINVAL',
            `Invalid or empty JSON for mounted resource ${vfsPath}; write intermediate output to /scratch first or use wb_edit`,
        );
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch (err) {
        throw vfsError(
            'EINVAL',
            `Invalid or empty JSON for mounted resource ${vfsPath}; write intermediate output to /scratch first or use wb_edit (${err.message})`,
        );
    }
    if (expectObject && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
        throw vfsError('EINVAL', `Expected a JSON object for mounted resource ${vfsPath}`);
    }
    if (expectArray && !Array.isArray(parsed)) {
        throw vfsError('EINVAL', `Expected a JSON array for mounted resource ${vfsPath}`);
    }
    return parsed;
}

/**
 * Parse a `.json` filename segment into its non-empty base stem, or return null.
 * @param {string} segment
 * @returns {string | null}
 */
export function stripJsonSuffix(segment) {
    if (typeof segment !== 'string' || !segment.endsWith('.json') || segment.length <= 5) {
        return null;
    }
    return segment.slice(0, -5);
}

/**
 * Create a POSIX file FsStat object.
 * @param {number} size
 * @param {Date} [mtime]
 * @param {number} [mode]
 */
export function makeFileStat(size, mtime = DEFAULT_EPOCH, mode = 0o644) {
    return {
        isFile: true,
        isDirectory: false,
        isSymbolicLink: false,
        mode,
        size: Math.max(0, Number(size) || 0),
        mtime: mtime instanceof Date ? mtime : new Date(mtime || 0),
    };
}

/**
 * Create a POSIX directory FsStat object.
 * @param {Date} [mtime]
 * @param {number} [mode]
 */
export function makeDirStat(mtime = DEFAULT_EPOCH, mode = 0o755) {
    return {
        isFile: false,
        isDirectory: true,
        isSymbolicLink: false,
        mode,
        size: 0,
        mtime: mtime instanceof Date ? mtime : new Date(mtime || 0),
    };
}

/**
 * Create a POSIX symlink FsStat object.
 * @param {string} target
 * @param {Date} [mtime]
 */
export function makeSymlinkStat(target, mtime = DEFAULT_EPOCH) {
    return {
        isFile: false,
        isDirectory: false,
        isSymbolicLink: true,
        mode: 0o777,
        size: Buffer.byteLength(String(target || ''), 'utf8'),
        mtime: mtime instanceof Date ? mtime : new Date(mtime || 0),
    };
}

/**
 * Create a DirentEntry object.
 * @param {string} name
 * @param {'file' | 'directory' | 'symlink'} kind
 */
export function makeDirent(name, kind) {
    return {
        name,
        isFile: kind === 'file',
        isDirectory: kind === 'directory',
        isSymbolicLink: kind === 'symlink',
    };
}

/**
 * Re-entrant per-user FIFO async mutex serializing persistent VFS read-modify-write
 * transactions for the same `owner.handle` while allowing independent users and
 * nested helper calls on the same async execution chain to proceed without deadlock.
 *
 * @template T
 * @param {{ handle?: string } | null | undefined} owner
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withOwnerVfsWriteLock(owner, fn) {
    const handle = typeof owner?.handle === 'string' ? owner.handle.trim() : '';
    if (!handle) {
        return await fn();
    }
    const held = heldOwnerWriteLocks.getStore();
    if (held && held.has(handle)) {
        return await fn();
    }

    const prevTail = ownerWriteQueues.get(handle) || Promise.resolve();
    let releaseCurrent;
    const currentGate = new Promise((resolve) => {
        releaseCurrent = resolve;
    });
    const nextTail = prevTail.then(() => currentGate);
    ownerWriteQueues.set(handle, nextTail);

    await prevTail;
    const nextHeld = new Set(held || []);
    nextHeld.add(handle);
    try {
        return await heldOwnerWriteLocks.run(nextHeld, fn);
    } finally {
        releaseCurrent();
        if (ownerWriteQueues.get(handle) === nextTail) {
            ownerWriteQueues.delete(handle);
        }
    }
}

/**
 * Shared persistence write gate for all non-/scratch [RW] mounts.
 * Enforces read-only mode before entering the per-user write lock and sync write
 * gate so LAN Sync is notified strictly on committed persistent mutations.
 *
 * @template T
 * @param {{ handle: string, directories?: { root?: string } }} owner
 * @param {() => Promise<T>} fn
 * @param {{ skipGate?: boolean }} [options]
 * @returns {Promise<T>}
 */
export async function withVfsPersistentWrite(owner, fn, { skipGate = false } = {}) {
    assertWritable();
    return await withOwnerVfsWriteLock(owner, async () => {
        if (skipGate) {
            return await fn();
        }
        const userRoot = owner?.directories !== undefined ? owner.directories?.root : resolveOwnerUserRoot(owner);
        if (typeof userRoot !== 'string' || !userRoot) {
            throw vfsError('EINVAL', 'Persistent VFS write requires owner.directories.root');
        }
        return await runGatedWrite({ userRoot, handle: owner.handle }, fn);
    });
}

/**
 * Record a completed persistent mutation in the active TurnLedger (synchronously
 * with already-awaited snapshot objects) and notify `onMutated`.
 *
 * @param {object} ctx
 * @param {{
 *   resourceId: string,
 *   path: string,
 *   label: string,
 *   kind: 'json' | 'text',
 *   beforeSnapshot: { existed: boolean, kind: 'json' | 'text', value: any },
 *   afterSnapshot: { existed: boolean, kind: 'json' | 'text', value: any },
 *   event?: { domain: string, target: string, action: string, settingsDelta?: any, meta?: any } | null,
 *   skipLedger?: boolean,
 * }} params
 */
export async function recordVfsMutation(ctx, {
    resourceId,
    path,
    label,
    kind,
    beforeSnapshot,
    afterSnapshot,
    event = null,
    skipLedger = false,
}) {
    ctx?.readCache?.clear?.();
    let ledgerErr = null;
    if (!skipLedger && ctx?.turnLedger && ctx?.turnId) {
        try {
            ctx.turnLedger.recordMutation(ctx.owner, {
                turnId: ctx.turnId,
                resourceId,
                path,
                label,
                kind,
                readBefore: beforeSnapshot,
                readAfter: afterSnapshot,
            });
        } catch (err) {
            ledgerErr = err;
        }
    }
    if (event && typeof ctx?.onMutated === 'function') {
        await ctx.onMutated(event);
    }
    if (ledgerErr) {
        throw ledgerErr;
    }
}

/**
 * Synchronize OpenAI preset `prompts[]` with `prompt_order` group `character_id: 100001`.
 * Keeps existing ordering for surviving identifiers, drops identifiers removed from `prompts[]`,
 * and appends newly added prompt identifiers at the tail unless already ordered.
 *
 * @param {Record<string, any>} preset
 * @returns {Record<string, any>}
 */
export function syncPresetPromptOrder(preset) {
    if (!preset || typeof preset !== 'object' || Array.isArray(preset)) {
        return preset;
    }
    if (!Array.isArray(preset.prompts)) {
        return preset;
    }
    const next = JSON.parse(JSON.stringify(preset));
    const validIds = new Set();
    const promptById = new Map();
    for (const p of next.prompts) {
        if (p && typeof p === 'object' && typeof p.identifier === 'string' && p.identifier.length > 0) {
            validIds.add(p.identifier);
            if (!promptById.has(p.identifier)) {
                promptById.set(p.identifier, p);
            }
        }
    }

    if (!Array.isArray(next.prompt_order)) {
        next.prompt_order = [];
    }

    let group = next.prompt_order.find(g => g && typeof g === 'object' && Number(g.character_id) === 100001);
    if (!group) {
        group = { character_id: 100001, order: [] };
        next.prompt_order.push(group);
    }
    if (!Array.isArray(group.order)) {
        group.order = [];
    }

    const seenInOrder = new Set();
    const filtered = [];
    for (const entry of group.order) {
        if (!entry || typeof entry !== 'object' || typeof entry.identifier !== 'string') continue;
        if (!validIds.has(entry.identifier) || seenInOrder.has(entry.identifier)) continue;
        seenInOrder.add(entry.identifier);
        filtered.push(entry);
    }

    for (const [id, prompt] of promptById.entries()) {
        if (seenInOrder.has(id)) continue;
        seenInOrder.add(id);
        filtered.push({
            identifier: id,
            enabled: prompt.enabled !== false,
        });
    }

    group.order = filtered;
    return next;
}

/**
 * Shallow-safe deep clone for plain JSON documents.
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function cloneJson(value) {
    if (value === undefined || value === null) return value;
    return JSON.parse(JSON.stringify(value));
}

/**
 * Ensure `value` is a plain object.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
