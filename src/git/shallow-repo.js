import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
    buildCloneUrlCandidates,
    gitHttpClient as http,
    shouldRetryWithoutDepth,
    shouldTryNextRemoteCandidate,
} from './http-client.js';
import { noSymlinkFs } from './client.js';
import { isGitMetadataSegment } from '../util.js';

const FULL_SHA_RE = /^[a-f0-9]{40}$/i;
const OBJECT_FANOUT_DIR_RE = /^[0-9a-f]{2}$/i;

/**
 * Parses the first valid 40-char SHA from `git ls-remote` output.
 * @param {string} output
 * @returns {string}
 */
export function parseLsRemoteSha(output) {
    const text = String(output || '').trim();
    if (!text) return '';
    const firstLine = text.split('\n')[0].trim();
    const sha = firstLine.split(/\s+/)[0];
    return FULL_SHA_RE.test(sha) ? sha : '';
}

/**
 * Parses `git ls-remote --heads` output into remote branch entries.
 * @param {string} output
 * @returns {Array<{ name: string, oid: string }>}
 */
export function parseLsRemoteHeads(output) {
    const lines = String(output || '').split(/\r?\n/);
    /** @type {Array<{ name: string, oid: string }>} */
    const heads = [];
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const [oid, ref] = line.split(/\s+/);
        if (!FULL_SHA_RE.test(oid) || !ref || !ref.startsWith('refs/heads/') || ref.endsWith('^{}')) {
            continue;
        }
        const name = ref.slice('refs/heads/'.length);
        if (name) {
            heads.push({ name, oid });
        }
    }
    return heads;
}

/**
 * Creates a standardized Git update conflict error.
 * @param {string} message
 * @param {string} [code='UPDATE_CONFLICT']
 * @returns {Error & { code: string }}
 */
export function createGitUpdateConflictError(message, code = 'UPDATE_CONFLICT') {
    const error = /** @type {Error & { code: string }} */ (new Error(String(message || 'Repository update conflict.')));
    error.code = code;
    return error;
}

/**
 * Whether an error indicates a local edit, untracked overwrite, or diverged branch conflict.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isGitUpdateConflictError(error) {
    const code = String(/** @type {any} */ (error)?.code || '').toUpperCase();
    if ([
        'UPDATE_CONFLICT',
        'MERGENOTSUPPORTEDERROR',
        'FASTFORWARDERROR',
        'CONFLICT',
    ].includes(code)) {
        return true;
    }
    const message = String(/** @type {any} */ (error)?.message || error || '').toLowerCase();
    return message.includes('merge not supported')
        || message.includes('merge conflict')
        || message.includes('conflict')
        || message.includes('non-fast-forward')
        || message.includes('fast-forward')
        || message.includes('would be overwritten by checkout')
        || message.includes('local changes to the following files would be overwritten');
}

/**
 * Lists server refs with URL candidate fallback (e.g. adding `.git` for strict hosts).
 * @param {{
 *   isomorphicGit: typeof import('isomorphic-git'),
 *   remoteUrl: string,
 *   prefix?: string,
 * }} params
 * @returns {Promise<{ refs: Array<{ ref: string, oid: string }>, resolvedUrl: string }>}
 */
export async function listServerRefsWithCandidates({ isomorphicGit, remoteUrl, prefix }) {
    const candidates = buildCloneUrlCandidates(remoteUrl);
    let lastError;

    for (const candidate of candidates) {
        try {
            const refs = await isomorphicGit.listServerRefs({
                http,
                url: candidate,
                ...(prefix ? { prefix } : {}),
            });
            return { refs, resolvedUrl: candidate };
        } catch (error) {
            lastError = error;
            if (!shouldTryNextRemoteCandidate(error)) {
                break;
            }
        }
    }

    throw lastError;
}

/**
 * Clones a repository with isomorphic-git, preferring single-branch depth-1 without tags
 * and retrying across URL candidates / non-shallow fallbacks when remotes require it.
 * @param {{
 *   isomorphicGit: typeof import('isomorphic-git'),
 *   url: string,
 *   targetPath: string,
 *   branch?: string,
 *   noTags?: boolean,
 * }} params
 * @returns {Promise<string>} Resolved URL that succeeded
 */
export async function cloneWithIsomorphicRetry({ isomorphicGit, url, targetPath, branch, noTags = true }) {
    const candidates = buildCloneUrlCandidates(url);
    let lastError;

    for (const candidate of candidates) {
        const attempts = [
            { singleBranch: true, depth: 1 },
            { singleBranch: true },
            { singleBranch: false },
        ];

        for (const attempt of attempts) {
            try {
                fs.rmSync(targetPath, { recursive: true, force: true });
                /** @type {any} */
                const cloneOptions = {
                    fs: noSymlinkFs,
                    http,
                    dir: targetPath,
                    url: candidate,
                    singleBranch: attempt.singleBranch,
                    noTags,
                };
                if (Number.isInteger(attempt.depth) && attempt.depth > 0) {
                    cloneOptions.depth = attempt.depth;
                }
                if (branch) {
                    cloneOptions.ref = branch;
                }
                await isomorphicGit.clone(cloneOptions);
                return candidate;
            } catch (error) {
                lastError = error;
                if (attempt.depth === 1 && !shouldRetryWithoutDepth(error)) {
                    break;
                }
            }
        }

        if (!shouldTryNextRemoteCandidate(lastError)) {
            break;
        }
    }

    throw lastError;
}

/**
 * Lists relative file paths inside a directory recursively.
 * @param {string} rootDir
 * @param {string} [prefix='']
 * @returns {string[]}
 */
function listRelativeFilesSync(rootDir, prefix = '') {
    let entries;
    try {
        entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
        return [];
    }
    /** @type {string[]} */
    const results = [];
    for (const entry of entries) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            results.push(...listRelativeFilesSync(path.join(rootDir, entry.name), rel));
        } else if (entry.isFile()) {
            results.push(rel);
        }
    }
    return results;
}

/**
 * Checks whether `.git/config` has a wildcard fetch refspec under `[remote "origin"]`.
 * @param {string} gitDir
 * @returns {boolean}
 */
function hasWildcardOriginFetchConfig(gitDir) {
    let text;
    try {
        text = fs.readFileSync(path.join(gitDir, 'config'), 'utf8');
    } catch {
        return false;
    }
    let inOriginSection = false;
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || line.startsWith(';')) continue;
        if (line.startsWith('[')) {
            inOriginSection = /^\[remote\s+"origin"\]$/i.test(line);
            continue;
        }
        if (inOriginSection && /^fetch\s*=/i.test(line) && line.includes('*')) {
            return true;
        }
    }
    return false;
}

/**
 * Pure local filesystem check for `.git` cache bloat:
 * multiple packs, loose objects, tags, extra remote-tracking refs, or wildcard fetch refspecs.
 * @param {string} repoPath
 * @param {string} currentBranch
 * @param {{ checkWildcardFetch?: boolean, remoteBranch?: string }} [options]
 * @returns {boolean}
 */
export function inspectGitDirBloat(repoPath, currentBranch, { checkWildcardFetch = false, remoteBranch = currentBranch } = {}) {
    const gitDir = path.join(repoPath, '.git');
    try {
        if (!fs.statSync(gitDir).isDirectory()) return false;
    } catch {
        return false;
    }

    const packDir = path.join(gitDir, 'objects', 'pack');
    try {
        const packCount = fs.readdirSync(packDir).filter(name => name.endsWith('.pack')).length;
        if (packCount > 1) return true;
    } catch {
        // Pack dir may not exist yet
    }

    const objectsDir = path.join(gitDir, 'objects');
    try {
        for (const entry of fs.readdirSync(objectsDir, { withFileTypes: true })) {
            if (!entry.isDirectory() || !OBJECT_FANOUT_DIR_RE.test(entry.name)) continue;
            const fanoutFiles = fs.readdirSync(path.join(objectsDir, entry.name));
            if (fanoutFiles.length > 0) return true;
        }
    } catch {
        // Ignore unreadable objects dir
    }

    if (listRelativeFilesSync(path.join(gitDir, 'refs', 'tags')).length > 0) {
        return true;
    }

    const expectedRemoteRef = remoteBranch || currentBranch;
    const remoteOriginRefs = listRelativeFilesSync(path.join(gitDir, 'refs', 'remotes', 'origin'));
    if (remoteOriginRefs.some(ref => ref !== 'HEAD' && ref !== expectedRemoteRef)) {
        return true;
    }

    const packedRefsPath = path.join(gitDir, 'packed-refs');
    try {
        const packed = fs.readFileSync(packedRefsPath, 'utf8');
        for (const rawLine of packed.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || line.startsWith('#') || line.startsWith('^')) continue;
            const ref = line.split(/\s+/)[1] || '';
            if (ref.startsWith('refs/tags/')) return true;
            if (ref.startsWith('refs/remotes/origin/')) {
                const name = ref.slice('refs/remotes/origin/'.length);
                if (name !== 'HEAD' && name !== expectedRemoteRef) return true;
            }
        }
    } catch {
        // No packed-refs file
    }

    if (checkWildcardFetch && hasWildcardOriginFetchConfig(gitDir)) {
        return true;
    }

    return false;
}

/**
 * Checks whether a system-git repository has staged or unstaged edits to tracked files.
 * @param {import('simple-git').SimpleGit} git
 * @returns {Promise<boolean>}
 */
export async function hasSystemGitTrackedChanges(git) {
    const output = await git.raw(['status', '--porcelain=v1', '-z', '--untracked-files=no']);
    return Boolean(output);
}

/**
 * Checks whether HEAD has more than one reachable local commit (depth > 1).
 * @param {import('simple-git').SimpleGit} git
 * @returns {Promise<boolean>}
 */
export async function hasSystemGitLocalHistory(git) {
    const countText = String(await git.raw(['rev-list', '--count', '--max-count=2', 'HEAD'])).trim();
    return Number.parseInt(countText, 10) > 1;
}

/**
 * Checks whether local HEAD has commits ahead of `refs/remotes/origin/<remoteBranch>`
 * (or lacks that remote-tracking ref entirely).
 * @param {import('simple-git').SimpleGit} git
 * @param {string} remoteBranch
 * @returns {Promise<boolean>}
 */
export async function hasSystemGitLocalCommitsAhead(git, remoteBranch) {
    if (!remoteBranch) return true;
    const remoteRef = `refs/remotes/origin/${remoteBranch}`;
    const resolved = String(await git.raw(['rev-parse', '--verify', '--quiet', remoteRef]).catch(() => '')).trim();
    if (!resolved) {
        return true;
    }
    const aheadText = String(await git.raw(['rev-list', '--count', `${remoteRef}..HEAD`])).trim();
    const aheadCount = Number.parseInt(aheadText, 10);
    return !Number.isFinite(aheadCount) || aheadCount > 0;
}

/**
 * Checks whether a system-git repository would benefit from automatic shallow compaction.
 * @param {import('simple-git').SimpleGit} git
 * @param {string} repoPath
 * @param {string} currentBranch
 * @param {string} [remoteBranch]
 * @returns {Promise<{ needsCompaction: boolean, hasLocalHistory: boolean }>}
 */
export async function inspectSystemGitCompactionNeed(git, repoPath, currentBranch, remoteBranch = currentBranch) {
    const hasLocalHistory = await hasSystemGitLocalHistory(git);
    if (hasLocalHistory) {
        return { needsCompaction: true, hasLocalHistory: true };
    }
    const dirBloated = inspectGitDirBloat(repoPath, currentBranch, {
        checkWildcardFetch: true,
        remoteBranch,
    });
    return { needsCompaction: dirBloated, hasLocalHistory: false };
}

/**
 * Fetches a single remote branch at depth 1 without tags, falling back to non-shallow
 * only when the remote explicitly rejects shallow fetches.
 * @param {import('simple-git').SimpleGit} remoteGit
 * @param {string} remoteBranch
 * @returns {Promise<void>}
 */
export async function fetchSingleBranchShallowSystemGit(remoteGit, remoteBranch) {
    const refspec = `+refs/heads/${remoteBranch}:refs/remotes/origin/${remoteBranch}`;
    try {
        await remoteGit.raw(['fetch', '--depth', '1', '--no-tags', 'origin', refspec]);
    } catch (error) {
        if (!shouldRetryWithoutDepth(error)) {
            throw error;
        }
        await remoteGit.raw(['fetch', '--no-tags', 'origin', refspec]);
    }
}

/**
 * Narrows origin fetch tracking to the active branch, deletes stale remote-tracking refs
 * and tags, expires reflogs, and runs immediate GC to reclaim obsolete packs and history.
 * @param {import('simple-git').SimpleGit} git
 * @param {import('simple-git').SimpleGit} remoteGit
 * @param {{ currentBranch: string, remoteBranch?: string, fetchShallow?: boolean }} options
 * @returns {Promise<void>}
 */
export async function compactSystemGitRepo(git, remoteGit, { currentBranch, remoteBranch = currentBranch, fetchShallow = false }) {
    if (!currentBranch || !remoteBranch) {
        return;
    }

    if (fetchShallow) {
        await fetchSingleBranchShallowSystemGit(remoteGit, remoteBranch);
    }

    await git.remote(['set-branches', 'origin', remoteBranch]);

    const refOutput = String(await git.raw(['for-each-ref', '--format=%(refname)', 'refs/remotes/origin', 'refs/tags'])).trim();
    const keepRemoteRef = `refs/remotes/origin/${remoteBranch}`;
    for (const ref of refOutput.split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
        if (ref === keepRemoteRef || ref === 'refs/remotes/origin/HEAD') {
            continue;
        }
        await git.raw(['update-ref', '-d', ref]);
    }

    await git.raw(['reflog', 'expire', '--expire=now', '--all']);
    await git.raw(['gc', '--prune=now']);
}

/**
 * Updates a system-git repository to the latest remote commit while keeping history shallow
 * and reclaiming obsolete pack files automatically. Preserves untracked files and refuses
 * to overwrite local tracked changes or unpushed local commits.
 * @param {import('simple-git').SimpleGit} git
 * @param {import('simple-git').SimpleGit} remoteGit
 * @param {{ currentBranch: string, remoteBranch?: string }} options
 * @returns {Promise<void>}
 */
export async function shallowUpdateSystemGitRepo(git, remoteGit, { currentBranch, remoteBranch = currentBranch }) {
    if (await hasSystemGitTrackedChanges(git)) {
        throw createGitUpdateConflictError('Repository has tracked local changes.');
    }

    const hasLocalCommitsAhead = await hasSystemGitLocalCommitsAhead(git, remoteBranch);
    if (hasLocalCommitsAhead) {
        await remoteGit.pull('origin', remoteBranch, { '--ff-only': null });
        return;
    }

    await fetchSingleBranchShallowSystemGit(remoteGit, remoteBranch);

    const targetRef = `refs/remotes/origin/${remoteBranch}`;
    await git.raw(['checkout', '-B', currentBranch, targetRef]);
    await git.remote(['set-branches', 'origin', remoteBranch]);
    await git.raw(['branch', `--set-upstream-to=origin/${remoteBranch}`, currentBranch]);
    await compactSystemGitRepo(git, remoteGit, { currentBranch, remoteBranch, fetchShallow: false });
}

/**
 * Checks whether an isomorphic-git repository has more than one local commit or `.git` bloat.
 * @param {{
 *   isomorphicGit: typeof import('isomorphic-git'),
 *   repoPath: string,
 *   currentBranch: string,
 * }} params
 * @returns {Promise<boolean>}
 */
export async function needsIsomorphicGitCompaction({ isomorphicGit, repoPath, currentBranch }) {
    if (inspectGitDirBloat(repoPath, currentBranch, { checkWildcardFetch: false })) {
        return true;
    }

    try {
        const headOid = await isomorphicGit.resolveRef({ fs, dir: repoPath, ref: 'HEAD' });
        const { commit } = await isomorphicGit.readCommit({ fs, dir: repoPath, oid: headOid });
        if (Array.isArray(commit?.parent) && commit.parent.length > 0) {
            await isomorphicGit.readCommit({ fs, dir: repoPath, oid: commit.parent[0] });
            return true;
        }
    } catch {
        // Parent commit not present locally -> depth is already 1
    }

    return false;
}

/**
 * Checks whether an isomorphic-git repository has local commits ahead of origin/<branch>
 * or any other local branch carrying unpushed commits.
 * @param {{
 *   isomorphicGit: typeof import('isomorphic-git'),
 *   repoPath: string,
 *   currentBranch: string,
 * }} params
 * @returns {Promise<boolean>}
 */
export async function hasIsomorphicGitUnpushedCommits({ isomorphicGit, repoPath, currentBranch }) {
    try {
        const headOid = await isomorphicGit.resolveRef({ fs, dir: repoPath, ref: 'HEAD' });
        const remoteOid = await isomorphicGit.resolveRef({
            fs,
            dir: repoPath,
            ref: `refs/remotes/origin/${currentBranch}`,
        });
        if (headOid !== remoteOid) {
            const isAncestor = await isomorphicGit.isDescendent({
                fs,
                dir: repoPath,
                oid: remoteOid,
                ancestor: headOid,
            });
            if (!isAncestor) {
                return true;
            }
        }
    } catch {
        return true;
    }

    const localBranches = await isomorphicGit.listBranches({ fs, dir: repoPath }).catch(() => []);
    for (const branch of localBranches) {
        if (branch === currentBranch) continue;
        try {
            const localOid = await isomorphicGit.resolveRef({ fs, dir: repoPath, ref: `refs/heads/${branch}` });
            const remoteOid = await isomorphicGit.resolveRef({ fs, dir: repoPath, ref: `refs/remotes/origin/${branch}` });
            if (localOid !== remoteOid) {
                const isAncestor = await isomorphicGit.isDescendent({
                    fs,
                    dir: repoPath,
                    oid: remoteOid,
                    ancestor: localOid,
                });
                if (!isAncestor) {
                    return true;
                }
            }
        } catch {
            return true;
        }
    }

    return false;
}

/**
 * Removes empty parent directories up to (and excluding) `stopRoot`.
 * @param {string} filePath
 * @param {string} stopRoot
 */
function pruneEmptyParents(filePath, stopRoot) {
    const resolvedRoot = path.resolve(stopRoot);
    let current = path.dirname(path.resolve(filePath));
    while (current !== resolvedRoot && current.startsWith(resolvedRoot + path.sep)) {
        try {
            if (fs.readdirSync(current).length > 0) break;
            fs.rmdirSync(current);
        } catch {
            break;
        }
        current = path.dirname(current);
    }
}

/**
 * Moves a file across directories, falling back to copy+unlink across devices.
 * @param {string} src
 * @param {string} dst
 */
function moveFileReplacing(src, dst) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    try {
        fs.renameSync(src, dst);
    } catch (error) {
        if (error?.code !== 'EXDEV') {
            throw error;
        }
        fs.copyFileSync(src, dst);
        fs.unlinkSync(src);
    }
}

/**
 * Swaps `.git` from a freshly cloned staging repo into `repoPath`, rolling back on failure.
 * @param {string} repoPath
 * @param {string} freshGitDir
 */
function swapGitDirectory(repoPath, freshGitDir) {
    const liveGitDir = path.join(repoPath, '.git');
    const backupGitDir = path.join(path.dirname(repoPath), `.luker-staging-git-old-${crypto.randomBytes(6).toString('hex')}`);
    fs.renameSync(liveGitDir, backupGitDir);
    try {
        fs.renameSync(freshGitDir, liveGitDir);
    } catch (error) {
        fs.renameSync(backupGitDir, liveGitDir);
        throw error;
    }
    fs.rmSync(backupGitDir, { recursive: true, force: true });
}

/**
 * Updates or compacts an isomorphic-git repository by performing a fresh depth-1 clone
 * into a staging sibling and swapping only git-tracked files + `.git`, leaving all
 * untracked and gitignored files (such as `node_modules/` or user caches) intact.
 *
 * @param {{
 *   isomorphicGit: typeof import('isomorphic-git'),
 *   repoPath: string,
 *   remoteUrl: string,
 *   branch: string,
 *   expectedCommitHash?: string,
 *   compactionOnly?: boolean,
 * }} params
 * @returns {Promise<{ resolvedUrl: string, currentCommitHash: string, applied: boolean }>}
 */
export async function rebuildShallowWithIsomorphic({
    isomorphicGit,
    repoPath,
    remoteUrl,
    branch,
    expectedCommitHash = '',
    compactionOnly = false,
}) {
    const parentDir = path.dirname(path.resolve(repoPath));
    const tmpDir = path.join(parentDir, `.luker-staging-git-${crypto.randomBytes(8).toString('hex')}`);

    try {
        const resolvedUrl = await cloneWithIsomorphicRetry({
            isomorphicGit,
            url: remoteUrl,
            targetPath: tmpDir,
            branch,
            noTags: true,
        });

        const freshHead = await isomorphicGit.resolveRef({
            fs,
            dir: tmpDir,
            ref: 'HEAD',
        });

        if (compactionOnly) {
            if (expectedCommitHash && freshHead !== expectedCommitHash) {
                return { resolvedUrl, currentCommitHash: expectedCommitHash, applied: false };
            }
            swapGitDirectory(repoPath, path.join(tmpDir, '.git'));
            return { resolvedUrl, currentCommitHash: freshHead, applied: true };
        }

        const oldTracked = new Set(await isomorphicGit.listFiles({ fs, dir: repoPath, ref: 'HEAD' }));
        const newTracked = new Set(await isomorphicGit.listFiles({ fs, dir: tmpDir, ref: 'HEAD' }));

        // Verify no untracked file collides with a newly added tracked path before mutating.
        for (const rel of newTracked) {
            const segments = rel.split('/');
            for (let i = 0; i < segments.length - 1; i++) {
                const prefixRel = segments.slice(0, i + 1).join('/');
                if (oldTracked.has(prefixRel)) continue;
                const ancestorStat = fs.lstatSync(path.join(repoPath, prefixRel), { throwIfNoEntry: false });
                if (ancestorStat && !ancestorStat.isDirectory()) {
                    throw createGitUpdateConflictError(`Untracked file "${prefixRel}" would be overwritten by update.`);
                }
            }

            if (oldTracked.has(rel)) continue;
            const targetPath = path.join(repoPath, rel);
            const targetStat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
            if (!targetStat) continue;
            if (targetStat.isDirectory()) {
                const existingUnderDir = listRelativeFilesSync(targetPath, rel);
                const hasUntrackedEntry = existingUnderDir.some(childRel => !oldTracked.has(childRel));
                if (hasUntrackedEntry) {
                    throw createGitUpdateConflictError(`Untracked files under "${rel}" would be overwritten by update.`);
                }
                continue;
            }
            throw createGitUpdateConflictError(`Untracked file "${rel}" would be overwritten by update.`);
        }

        for (const rel of oldTracked) {
            if (newTracked.has(rel)) continue;
            if (rel.split('/').some(isGitMetadataSegment)) continue;
            const fullPath = path.join(repoPath, rel);
            fs.rmSync(fullPath, { force: true });
            pruneEmptyParents(fullPath, repoPath);
        }

        for (const rel of newTracked) {
            if (rel.split('/').some(isGitMetadataSegment)) continue;
            const src = path.join(tmpDir, rel);
            const dst = path.join(repoPath, rel);
            moveFileReplacing(src, dst);
        }

        swapGitDirectory(repoPath, path.join(tmpDir, '.git'));
        return { resolvedUrl, currentCommitHash: freshHead, applied: true };
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}
