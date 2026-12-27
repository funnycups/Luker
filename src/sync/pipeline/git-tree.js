import crypto from 'node:crypto';
import path from 'node:path';
import git from 'isomorphic-git';

import { getNativeGit, parseCommitTreeOid } from '../../native/sync-git.js';
import { atomicFs } from './atomic-fs.js';

/** @typedef {{ oid: string, mode: string }} TreeFile */

/** Tree paths under this directory carry sync metadata, not user data. */
export const SYNC_METADATA_DIR = '.luker-sync';

/**
 * Git blob oid of `bytes`: sha1 over `blob <length>\0<bytes>`.
 *
 * @param {Buffer | Uint8Array} bytes
 * @returns {string}
 */
export function blobOidOf(bytes) {
    return crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/**
 * A tree path is unsafe when any segment is empty, `.`, `..`, a
 * case-insensitive `.git`, contains backslashes or NTFS stream syntax, or
 * collapses under Windows/HFS+ normalization to `.`, `..`, `.git`, or a
 * `.git` 8.3 short name. Tree contents come from other devices, so these
 * entries must never be turned into filesystem paths.
 *
 * @param {string} relPath
 * @returns {boolean}
 */
export function isUnsafeTreePath(relPath) {
    return relPath.split('/').some(segment => {
        if (segment === '' || segment === '.' || segment === '..' || segment.toLowerCase() === '.git') {
            return true;
        }
        if (segment.includes('\\') || segment.includes('\0')) {
            return true;
        }
        // Strip HFS+ ignorable characters and NTFS alternate data stream suffixes,
        // then trim Win32 trailing dots/spaces to catch `.git.`, `.. `, `.git~1`, etc.
        const hfsClean = segment.replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, '');
        const ntfsBase = hfsClean.split(':')[0];
        const normalized = ntfsBase.toLowerCase().replace(/[. ]+$/, '');
        if ((normalized === '' && ntfsBase !== '') || normalized === '.git' || /^\.?git~[1-9]$/.test(normalized)) {
            return true;
        }
        return false;
    });
}

const SYMLINK_MODE = '120000';

/**
 * Parses a raw Git tree object buffer (`<mode> <name>\0<20-byte sha1>`).
 * Reading raw tree bytes via `git.readObject({ format: 'content' })` keeps
 * per-entry classification and reporting in `readCommitEntries` instead of
 * letting a single unsafe entry abort reading the entire commit tree.
 *
 * @param {Uint8Array} raw
 * @returns {Array<{ mode: string, path: string, oid: string, type: 'tree' | 'blob' | 'commit' }>}
 */
function parseRawGitTree(raw) {
    const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const entries = [];
    let cursor = 0;
    while (cursor < buffer.length) {
        const space = buffer.indexOf(0x20, cursor);
        if (space === -1) {
            throw new Error(`Invalid git tree object: missing space separator at offset ${cursor}`);
        }
        const nul = buffer.indexOf(0x00, space + 1);
        if (nul === -1 || nul + 21 > buffer.length) {
            throw new Error(`Invalid git tree object: truncated entry at offset ${cursor}`);
        }
        let mode = buffer.subarray(cursor, space).toString('utf8');
        if (mode === '40000') mode = '040000';
        const entryPath = buffer.subarray(space + 1, nul).toString('utf8');
        const oid = buffer.subarray(nul + 1, nul + 21).toString('hex');
        const type = mode === '040000' ? 'tree' : (mode === '160000' ? 'commit' : 'blob');
        entries.push({ mode, path: entryPath, oid, type });
        cursor = nul + 21;
    }
    return entries;
}

/**
 * Every regular blob in a commit's tree, keyed by POSIX path, plus the
 * entries that were refused: unsafe paths (see `isUnsafeTreePath`),
 * symlinks and submodules. A tree entry with an unsafe name is not
 * descended into, so everything below it is covered by its rejection.
 *
 * @param {{ gitdir: string, commitOid: string | null }} args
 * @returns {Promise<{ files: Map<string, TreeFile>, rejected: Map<string, TreeFile> }>}
 */
export async function readCommitEntries({ gitdir, commitOid }) {
    /** @type {Map<string, TreeFile>} */
    const files = new Map();
    /** @type {Map<string, TreeFile>} */
    const rejected = new Map();
    if (!commitOid) return { files, rejected };

    const nativeGit = getNativeGit();
    const readRawObject = async (oid) => {
        if (nativeGit) {
            const obj = nativeGit.readObject(gitdir, oid);
            if (!obj) {
                throw Object.assign(new Error(`Could not find ${oid}`), { code: 'NotFoundError' });
            }
            return { object: obj.body, type: obj.type };
        }
        return git.readObject({ fs: atomicFs, gitdir, oid, format: 'content' });
    };

    let rootTreeOid;
    if (nativeGit) {
        const commitObj = await readRawObject(commitOid);
        if (commitObj.type !== 'commit') {
            throw new Error(`Expected git commit object for ${commitOid}, received ${commitObj.type}`);
        }
        rootTreeOid = parseCommitTreeOid(commitObj.object);
    } else {
        const { commit } = await git.readCommit({ fs: atomicFs, gitdir, oid: commitOid });
        rootTreeOid = commit.tree;
    }

    const collect = async (treeOid, prefix) => {
        const { object, type } = await readRawObject(treeOid);
        if (type !== 'tree') {
            throw new Error(`Expected git tree object for ${treeOid}, received ${type}`);
        }
        const tree = parseRawGitTree(/** @type {Uint8Array} */ (object));
        for (const entry of tree) {
            const relPath = prefix ? `${prefix}/${entry.path}` : entry.path;
            const entryUnsafe = entry.path.includes('/') || isUnsafeTreePath(relPath);
            if (entry.type === 'tree' && !entryUnsafe) await collect(entry.oid, relPath);
            else if (entry.type === 'blob' && entry.mode !== SYMLINK_MODE && !entryUnsafe) files.set(relPath, { oid: entry.oid, mode: entry.mode });
            else rejected.set(relPath, { oid: entry.oid, mode: entry.mode });
        }
    };
    await collect(rootTreeOid, '');
    return { files, rejected };
}

/**
 * True when `relPath` or one of its parent paths is a rejected entry.
 *
 * @param {Map<string, TreeFile>} rejected
 * @param {string} relPath
 * @returns {boolean}
 */
export function isRejectedPath(rejected, relPath) {
    if (rejected.size === 0) return false;
    const parts = relPath.split('/');
    for (let depth = 1; depth <= parts.length; depth++) {
        if (rejected.has(parts.slice(0, depth).join('/'))) return true;
    }
    return false;
}

/**
 * The regular files of `readCommitEntries`; when `unsafe` is given the
 * rejected paths are appended to it so callers can report them.
 *
 * @param {{ gitdir: string, commitOid: string | null, unsafe?: string[] }} args
 * @returns {Promise<Map<string, TreeFile>>}
 */
export async function readCommitFiles({ gitdir, commitOid, unsafe }) {
    const { files, rejected } = await readCommitEntries({ gitdir, commitOid });
    if (unsafe) unsafe.push(...rejected.keys());
    return files;
}

/**
 * Resolve a safe tree path under `root` and refuse anything that would
 * land outside it.
 *
 * @param {string} root
 * @param {string} relPath
 * @returns {string}
 */
export function resolveTreePathUnder(root, relPath) {
    if (isUnsafeTreePath(relPath)) throw new Error(`unsafe tree path ${JSON.stringify(relPath)}`);
    const resolvedRoot = path.resolve(root);
    const absPath = path.resolve(resolvedRoot, ...relPath.split('/'));
    if (!absPath.startsWith(resolvedRoot + path.sep)) throw new Error(`tree path ${JSON.stringify(relPath)} escapes ${resolvedRoot}`);
    return absPath;
}

/**
 * Write nested tree objects for a flat path map and return the root oid.
 * isomorphic-git sorts entries into git order when it serializes a tree.
 *
 * @param {{ gitdir: string, files: Map<string, TreeFile> }} args
 * @returns {Promise<string>}
 */
export async function writeTreeFromFiles({ gitdir, files }) {
    const root = { files: new Map(), dirs: new Map() };
    for (const [relPath, file] of files) {
        const parts = relPath.split('/');
        let node = root;
        for (const part of parts.slice(0, -1)) {
            if (!node.dirs.has(part)) node.dirs.set(part, { files: new Map(), dirs: new Map() });
            node = node.dirs.get(part);
        }
        node.files.set(parts[parts.length - 1], file);
    }
    const write = async (node) => {
        const tree = [];
        for (const [name, child] of node.dirs) tree.push({ mode: '040000', path: name, oid: await write(child), type: 'tree' });
        for (const [name, file] of node.files) tree.push({ mode: file.mode, path: name, oid: file.oid, type: 'blob' });
        return git.writeTree({ fs: atomicFs, gitdir, tree });
    };
    return write(root);
}

/**
 * @param {{ gitdir: string, oid: string }} args
 * @returns {Promise<Buffer>}
 */
export async function readBlobBytes({ gitdir, oid }) {
    const nativeGit = getNativeGit();
    if (nativeGit) {
        const obj = nativeGit.readObject(gitdir, oid);
        if (!obj) {
            throw Object.assign(new Error(`Could not find ${oid}`), { code: 'NotFoundError' });
        }
        if (obj.type !== 'blob') {
            throw new Error(`Expected git blob object for ${oid}, received ${obj.type}`);
        }
        return obj.body;
    }
    const { blob } = await git.readBlob({ fs: atomicFs, gitdir, oid });
    return Buffer.from(blob);
}
