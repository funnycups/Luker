import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { sync as commandExistsSync } from 'command-exists';
import isDocker from 'is-docker';
import { CheckRepoActions, default as simpleGit } from 'simple-git';
import { serverDirectory } from './server-directory.js';
import { compareSemver } from './semver.js';
import { getUpdateRing, normalizeUpdateRing } from './update-settings.js';
import { parseNpmDevVersion } from '../public/scripts/util/version-display.js';

const MAX_LOG_ENTRIES = 1000;
const DEFAULT_LOG_LIMIT = 400;
const NPM_EXECUTABLE = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const STRICT_SEMVER_TAG_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
const STRICT_SEMVER_GIT_TAG_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/i;
const DEFAULT_GITHUB_API_BASE = 'https://api.github.com';
const DEFAULT_NPM_REGISTRY_BASE = 'https://registry.npmjs.org';
// Standard 9-char git short SHA width matching getVersion().
const SHORT_REVISION_LENGTH = 9;
// Matches spec fallback query page size for /commits?sha=release&per_page=15.
const DEV_COMMITS_PER_PAGE = 15;

/**
 * @typedef {'idle'|'running'|'succeeded'|'failed'} GitUpdateStatus
 */

/**
 * @typedef {{ id: number; timestamp: number; level: 'info'|'warn'|'error'; message: string }} UpdateLogEntry
 */

const gitUpdateState = {
    runId: 0,
    running: false,
    status: /** @type {GitUpdateStatus} */ ('idle'),
    startedAt: null,
    finishedAt: null,
    updated: false,
    restartRecommended: false,
    lastError: null,
    /** @type {UpdateLogEntry[]} */
    logs: [],
    nextLogId: 1,
};

const require = createRequire(import.meta.url);
const packageJson = require(path.join(serverDirectory, 'package.json'));
const githubRepository = parseGitHubRepository(packageJson?.repository);

function parseGitHubRepository(repositoryField) {
    const raw = typeof repositoryField === 'string'
        ? repositoryField
        : String(repositoryField?.url || '').trim();
    if (!raw) {
        return null;
    }

    const normalized = raw.replace(/^git\+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
    const regexMatch = normalized.match(/github\.com[:/]([^/]+)\/([^/]+)$/i);
    if (regexMatch) {
        return { owner: regexMatch[1], repo: regexMatch[2] };
    }

    try {
        const url = new URL(normalized);
        if (!/github\.com$/i.test(url.hostname)) {
            return null;
        }
        const parts = url.pathname.split('/').filter(Boolean);
        if (parts.length < 2) {
            return null;
        }
        return { owner: parts[0], repo: parts[1] };
    } catch {
        return null;
    }
}

/**
 * The repository whose published releases are queried, parsed once from the
 * package metadata.
 * @returns {{ owner: string, repo: string } | null}
 */
export function getGitHubRepository() {
    return githubRepository;
}

function resetGitUpdateStateForRun() {
    gitUpdateState.runId += 1;
    gitUpdateState.running = true;
    gitUpdateState.status = 'running';
    gitUpdateState.startedAt = Date.now();
    gitUpdateState.finishedAt = null;
    gitUpdateState.updated = false;
    gitUpdateState.restartRecommended = false;
    gitUpdateState.lastError = null;
    gitUpdateState.logs = [];
    gitUpdateState.nextLogId = 1;
}

/**
 * @param {'info'|'warn'|'error'} level
 * @param {string} message
 */
function appendGitUpdateLog(level, message) {
    const lines = String(message ?? '')
        .replace(/\r/g, '\n')
        .split('\n')
        .map(line => line.trimEnd());

    for (const line of lines) {
        if (!line) {
            continue;
        }
        gitUpdateState.logs.push({
            id: gitUpdateState.nextLogId++,
            timestamp: Date.now(),
            level,
            message: line,
        });
    }

    if (gitUpdateState.logs.length > MAX_LOG_ENTRIES) {
        gitUpdateState.logs.splice(0, gitUpdateState.logs.length - MAX_LOG_ENTRIES);
    }
}

/**
 * @param {number | undefined} sinceId
 * @param {number | undefined} limit
 * @returns {UpdateLogEntry[]}
 */
function sliceGitUpdateLogs(sinceId, limit) {
    const normalizedSinceId = Number.isFinite(Number(sinceId)) ? Math.max(0, Math.floor(Number(sinceId))) : 0;
    const normalizedLimit = Number.isFinite(Number(limit))
        ? Math.min(MAX_LOG_ENTRIES, Math.max(1, Math.floor(Number(limit))))
        : DEFAULT_LOG_LIMIT;

    let logs = gitUpdateState.logs;
    if (normalizedSinceId > 0) {
        logs = logs.filter(entry => entry.id > normalizedSinceId);
    }

    if (logs.length > normalizedLimit) {
        logs = logs.slice(logs.length - normalizedLimit);
    }

    return logs.map(entry => ({ ...entry }));
}

/**
 * @param {Error} error
 */
function finishGitUpdateWithError(error) {
    gitUpdateState.running = false;
    gitUpdateState.status = 'failed';
    gitUpdateState.finishedAt = Date.now();
    gitUpdateState.lastError = String(error?.message || error || 'Unknown update error');
    appendGitUpdateLog('error', gitUpdateState.lastError);
}

/**
 * @param {{ updated: boolean; restartRecommended: boolean }} result
 */
function finishGitUpdateWithSuccess(result) {
    gitUpdateState.running = false;
    gitUpdateState.status = 'succeeded';
    gitUpdateState.finishedAt = Date.now();
    gitUpdateState.updated = !!result.updated;
    gitUpdateState.restartRecommended = !!result.restartRecommended;
    gitUpdateState.lastError = null;
}

/**
 * Validates and strips a leading `v` from an npm update target version.
 * Returns null when the input is not a strict SemVer release/prerelease string.
 * @param {unknown} input
 * @returns {string | null}
 */
export function normalizeNpmUpdateTarget(input) {
    if (typeof input !== 'string') {
        return null;
    }
    const match = input.trim().match(STRICT_SEMVER_TAG_RE);
    return match ? match[1] : null;
}

/**
 * Validates a strict SemVer git tag target and normalizes it with a leading `v`.
 * Returns null when the input is not a valid SemVer tag.
 * @param {unknown} input
 * @returns {string | null}
 */
export function normalizeGitTagTarget(input) {
    if (typeof input !== 'string') {
        return null;
    }
    const match = input.trim().match(STRICT_SEMVER_GIT_TAG_RE);
    return match ? `v${match[1]}` : null;
}

/**
 * Infers the global npm `--prefix` when `dir` is installed under
 * `<prefix>/lib/node_modules/<pkg>` (POSIX) or `<prefix>/node_modules/<pkg>`
 * (Windows). Returns null for git checkouts, Docker builds, or ephemeral `_npx` caches.
 * @param {string} [dir]
 * @param {string} [pkgName]
 * @param {{ platform?: string }} [options]
 * @returns {string | null}
 */
export function detectNpmGlobalPrefix(dir = serverDirectory, pkgName = packageJson?.name, { platform = process.platform } = {}) {
    const normalizedPkg = String(pkgName || '').trim();
    if (!dir || !NPM_PACKAGE_NAME_RE.test(normalizedPkg)) {
        return null;
    }

    const pathImpl = platform === 'win32' ? path.win32 : path.posix;
    const normalizedDir = pathImpl.resolve(String(dir));
    const pkgSegments = normalizedPkg.split('/');
    const tail = ['node_modules', ...pkgSegments];
    const parsed = pathImpl.parse(normalizedDir);
    const relativeSegments = normalizedDir.slice(parsed.root.length).split(pathImpl.sep).filter(Boolean);

    if (relativeSegments.includes('_npx') || relativeSegments.length < tail.length) {
        return null;
    }

    const dirTail = relativeSegments.slice(-tail.length);
    for (let i = 0; i < tail.length; i++) {
        const left = platform === 'win32' ? dirTail[i].toLowerCase() : dirTail[i];
        const right = platform === 'win32' ? tail[i].toLowerCase() : tail[i];
        if (left !== right) {
            return null;
        }
    }

    const parentSegments = relativeSegments.slice(0, -tail.length);
    if (parentSegments.length === 0) {
        return null;
    }

    if (platform !== 'win32' && parentSegments[parentSegments.length - 1] === 'lib') {
        parentSegments.pop();
    }

    return parentSegments.length > 0
        ? pathImpl.join(parsed.root, ...parentSegments)
        : parsed.root;
}

/**
 * Builds the `npm` CLI arguments for installing a specific global version.
 * @param {{ packageName: string, targetVersion: string, prefix?: string | null }} params
 * @returns {string[]}
 */
export function buildNpmGlobalUpdateArgs({ packageName, targetVersion, prefix = null }) {
    const normalizedPkg = String(packageName || '').trim();
    if (!NPM_PACKAGE_NAME_RE.test(normalizedPkg)) {
        throw new Error(`Invalid package name for npm update: ${normalizedPkg || '(empty)'}`);
    }

    const normalizedVersion = normalizeNpmUpdateTarget(targetVersion);
    if (!normalizedVersion) {
        throw new Error(`Invalid target version for npm update: ${String(targetVersion)}`);
    }

    const args = ['install', '-g', '--no-audit', '--no-fund'];
    if (prefix) {
        args.push('--prefix', String(prefix));
    }
    args.push(`${normalizedPkg}@${normalizedVersion}`);
    return args;
}

/**
 * @param {((entry: { timestamp: number, level: 'info'|'warn'|'error', message: string }) => void) | undefined} onLog
 * @param {'info'|'warn'|'error'} level
 * @param {string} message
 */
function emitLogLines(onLog, level, message) {
    if (typeof onLog !== 'function') {
        return;
    }

    const lines = String(message ?? '')
        .replace(/\r/g, '\n')
        .split('\n')
        .map(line => line.trimEnd());

    for (const line of lines) {
        if (!line) {
            continue;
        }
        onLog({
            timestamp: Date.now(),
            level,
            message: line,
        });
    }
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, onLog?: (entry: { timestamp: number, level: 'info'|'warn'|'error', message: string }) => void }} [options]
 * @returns {Promise<void>}
 */
function runCommandWithLogs(command, args, { cwd = serverDirectory, onLog = undefined } = {}) {
    return new Promise((resolve, reject) => {
        const processHandle = spawn(command, args, {
            cwd,
            env: process.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: process.platform === 'win32',
        });

        processHandle.stdout?.on('data', data => {
            emitLogLines(onLog, 'info', String(data));
        });
        processHandle.stderr?.on('data', data => {
            emitLogLines(onLog, 'warn', String(data));
        });

        processHandle.on('error', error => reject(error));
        processHandle.on('close', code => {
            if (code === 0) {
                resolve();
                return;
            }
            reject(new Error(`${command} exited with code ${code}`));
        });
    });
}

function readPackageManifest(dir) {
    if (!dir || path.resolve(dir) === path.resolve(serverDirectory)) {
        return packageJson;
    }
    const manifestPath = path.join(dir, 'package.json');
    if (!fs.existsSync(manifestPath)) {
        return null;
    }
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

function selectHighestSemverTag(rawTagList) {
    const candidates = String(rawTagList || '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(tag => STRICT_SEMVER_TAG_RE.test(tag));
    if (candidates.length === 0) {
        return null;
    }
    candidates.sort((a, b) => compareSemver(b, a));
    return candidates[0];
}

async function resolveUpdateRingForExecution(ring) {
    if (ring !== undefined && ring !== null) {
        const normalized = normalizeUpdateRing(ring);
        if (!normalized) {
            throw new Error(`Invalid update ring: ${String(ring)}`);
        }
        return normalized;
    }
    const savedRing = await getUpdateRing();
    if (!savedRing) {
        throw new Error('Update ring is not configured. Select release, prerelease, or dev first.');
    }
    return savedRing;
}

async function resolveCurrentBranch(repo) {
    try {
        const ref = (await repo.raw(['symbolic-ref', 'HEAD'])).trim();
        if (ref.startsWith('refs/heads/')) {
            return ref.slice('refs/heads/'.length) || 'HEAD';
        }
        return ref || 'HEAD';
    } catch {
        return 'HEAD';
    }
}

async function getBranchRemote(repo, branchName) {
    if (!branchName || branchName === 'HEAD') {
        return '';
    }
    try {
        return (await repo.raw(['config', '--get', `branch.${branchName}.remote`])).trim();
    } catch {
        return '';
    }
}

function remoteMatchesRepository(remote, rawUrl, repository) {
    if (!repository) {
        return false;
    }
    const candidates = [rawUrl, remote?.refs?.fetch, remote?.refs?.push].filter(Boolean);
    return candidates.some((url) => {
        const parsed = parseGitHubRepository(url);
        return Boolean(
            parsed
            && parsed.owner.toLowerCase() === repository.owner.toLowerCase()
            && parsed.repo.toLowerCase() === repository.repo.toLowerCase(),
        );
    });
}

async function getRawRemoteUrls(repo) {
    const map = new Map();
    try {
        const raw = await repo.raw(['config', '--get-regexp', '^remote\\..*\\.url$']);
        for (const line of String(raw || '').split(/\r?\n/)) {
            const match = line.match(/^remote\.(.+)\.url\s+(.+)$/);
            if (match) {
                map.set(match[1], match[2].trim());
            }
        }
    } catch {
        // No remotes configured.
    }
    return map;
}

async function gitRefExists(repo, refPath) {
    try {
        const out = await repo.raw(['show-ref', '--verify', refPath]);
        return Boolean(String(out || '').trim());
    } catch {
        return false;
    }
}

async function resolveUpdateRemote(repo, { currentBranch = null, repository = githubRepository } = {}) {
    let remotes = [];
    try {
        remotes = await repo.getRemotes(true);
    } catch {
        remotes = [];
    }
    const rawUrls = await getRawRemoteUrls(repo);
    const remoteNames = new Set(remotes.map(r => r.name));
    const branchRemote = await getBranchRemote(repo, currentBranch);

    if (branchRemote && remoteNames.has(branchRemote)) {
        const entry = remotes.find(r => r.name === branchRemote);
        if (remoteMatchesRepository(entry, rawUrls.get(branchRemote), repository)) {
            return branchRemote;
        }
    }

    const repoMatches = remotes.filter(r => remoteMatchesRepository(r, rawUrls.get(r.name), repository));
    if (repoMatches.length > 0) {
        const originMatch = repoMatches.find(r => r.name === 'origin');
        return originMatch ? originMatch.name : repoMatches[0].name;
    }

    if (branchRemote && remoteNames.has(branchRemote)) {
        return branchRemote;
    }
    if (remoteNames.has('origin')) {
        return 'origin';
    }
    if (remotes.length > 0) {
        return remotes[0].name;
    }
    return 'origin';
}

async function resolveDefaultBranch(repo, remoteName = 'origin') {
    try {
        const rawSymRef = await repo.raw(['symbolic-ref', `refs/remotes/${remoteName}/HEAD`]);
        const prefix = `refs/remotes/${remoteName}/`;
        const trimmed = String(rawSymRef || '').trim();
        const candidate = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
        if (candidate && await gitRefExists(repo, `refs/remotes/${remoteName}/${candidate}`)) {
            return candidate;
        }
    } catch {
        // Remote HEAD symref unset; fall back to 'release'.
    }
    return 'release';
}

/**
 * Resolves the target git remote and its default branch for a local checkout.
 * @param {import('simple-git').SimpleGit} repo
 * @param {{ currentBranch?: string | null, repositoryField?: unknown }} [options]
 * @returns {Promise<{ remoteName: string, defaultBranch: string }>}
 */
export async function resolveGitRemoteAndDefaultBranch(repo, { currentBranch = null, repositoryField = undefined } = {}) {
    const repository = parseGitHubRepository(repositoryField) ?? githubRepository;
    const effectiveBranch = currentBranch ?? await resolveCurrentBranch(repo);
    const remoteName = await resolveUpdateRemote(repo, { currentBranch: effectiveBranch, repository });
    const defaultBranch = await resolveDefaultBranch(repo, remoteName);
    return { remoteName, defaultBranch };
}

async function getTopStashSha(repo) {
    try {
        return (await repo.raw(['rev-parse', '--verify', '-q', 'refs/stash'])).trim();
    } catch {
        return '';
    }
}

async function clearInterruptedMergeOrRebase(repo, onLog) {
    let status = await repo.status();
    if (status.conflicted.length === 0) {
        return status;
    }

    emitLogLines(onLog, 'warn', `Detected ${status.conflicted.length} unmerged file(s) from a previous interrupted operation; clearing before continuing.`);

    let cleared = false;
    try {
        await repo.raw(['rebase', '--abort']);
        emitLogLines(onLog, 'info', 'Aborted in-progress rebase.');
        cleared = true;
    } catch {
        /* no rebase in progress */
    }
    if (!cleared) {
        try {
            await repo.raw(['merge', '--abort']);
            emitLogLines(onLog, 'info', 'Aborted in-progress merge.');
            cleared = true;
        } catch {
            /* no merge in progress */
        }
    }
    if (!cleared) {
        try {
            await repo.raw(['reset', 'HEAD', '--', ...status.conflicted]);
            emitLogLines(onLog, 'info', 'Cleared conflicted index entries.');
        } catch (resetErr) {
            emitLogLines(onLog, 'warn', `Could not clear conflicted entries: ${resetErr?.message || resetErr}`);
        }
    }

    status = await repo.status();
    if (status.conflicted.length > 0) {
        throw new Error(`Could not clear ${status.conflicted.length} unmerged file(s); please resolve them manually before retrying the update.`);
    }
    return status;
}

async function restoreStashedChanges(repo, expectedStashSha, onLog) {
    emitLogLines(onLog, 'info', 'Restoring stashed local changes...');
    try {
        const popOutput = await repo.raw(['stash', 'pop']);
        const conflictStatus = await repo.status();
        const conflictedFiles = Array.isArray(conflictStatus?.conflicted) ? conflictStatus.conflicted : [];
        const topStashAfter = expectedStashSha ? await getTopStashSha(repo) : '';
        const stashKept = Boolean(expectedStashSha && topStashAfter === expectedStashSha);
        const outputText = String(popOutput || '').trim();

        if (conflictedFiles.length > 0 || stashKept || /CONFLICT\b|The stash entry is kept/i.test(outputText)) {
            const detail = outputText || 'Merge conflict while applying stashed local changes.';
            const err = new Error(detail);
            err.conflictedFiles = conflictedFiles;
            throw err;
        }

        emitLogLines(onLog, 'info', 'Restored stashed local changes.');
    } catch (stashError) {
        const rawMsg = String(stashError?.message || stashError || 'git stash pop failed').trim();
        emitLogLines(onLog, 'error', `Failed to restore stashed local changes: ${rawMsg}`);
        let conflictedFiles = Array.isArray(stashError?.conflictedFiles) ? stashError.conflictedFiles : [];
        if (conflictedFiles.length === 0) {
            try {
                const conflictStatus = await repo.status();
                conflictedFiles = Array.isArray(conflictStatus?.conflicted) ? conflictStatus.conflicted : [];
            } catch {
                conflictedFiles = [];
            }
        }
        if (conflictedFiles.length > 0) {
            emitLogLines(onLog, 'error', `Conflicted file(s) during stash pop: ${conflictedFiles.join(', ')}`);
        }
        const fileNote = conflictedFiles.length > 0
            ? ` Conflicted file(s): ${conflictedFiles.join(', ')}.`
            : '';
        throw new Error(
            `Could not restore stashed local changes cleanly (${rawMsg}).${fileNote} Local changes remain safely preserved in git stash list.`,
        );
    }
}

async function ensureLocalTagRef(repo, remoteName, targetTag, onLog) {
    const tagRef = `refs/tags/${targetTag}`;
    if (!await gitRefExists(repo, tagRef)) {
        emitLogLines(onLog, 'info', `Fetching tag ${targetTag} from ${remoteName}...`);
        await repo.raw(['fetch', remoteName, 'tag', targetTag, '--no-tags']);
    }
    return tagRef;
}

async function ensureRemoteBranchRef(repo, remoteName, defaultBranch, onLog) {
    const remoteTrackingRef = `${remoteName}/${defaultBranch}`;
    const remoteRefPath = `refs/remotes/${remoteTrackingRef}`;
    if (!await gitRefExists(repo, remoteRefPath)) {
        emitLogLines(onLog, 'info', `Fetching branch ${defaultBranch} from ${remoteName}...`);
        await repo.raw(['fetch', remoteName, `+refs/heads/${defaultBranch}:${remoteRefPath}`]);
    }
    return remoteTrackingRef;
}

async function ensureBranchUpstream(repo, branchName, remoteName, remoteTrackingRef) {
    let currentUpstreamRef = '';
    try {
        currentUpstreamRef = (await repo.revparse(['--symbolic-full-name', '@{u}'])).trim();
    } catch {
        currentUpstreamRef = '';
    }
    if (currentUpstreamRef) {
        const upstreamRemote = await getBranchRemote(repo, branchName);
        if (upstreamRemote === remoteName && await gitRefExists(repo, currentUpstreamRef)) {
            return remoteTrackingRef;
        }
    }
    await repo.raw(['branch', '--set-upstream-to', remoteTrackingRef, branchName]);
    return remoteTrackingRef;
}

async function resolveDevReattachBranch(repo, remoteName, defaultBranch, remoteTrackingRef) {
    let localEntries = [];
    try {
        const raw = await repo.raw(['for-each-ref', '--format=%(refname:lstrip=2)\t%(upstream:lstrip=2)', 'refs/heads']);
        localEntries = String(raw || '')
            .split(/\r?\n/)
            .map(line => line.trimEnd())
            .filter(Boolean)
            .map((line) => {
                const tabIndex = line.indexOf('\t');
                return tabIndex >= 0
                    ? { branch: line.slice(0, tabIndex), upstream: line.slice(tabIndex + 1) }
                    : { branch: line, upstream: '' };
            });
    } catch {
        localEntries = [];
    }

    const trackingMatches = localEntries.filter(entry => entry.upstream === remoteTrackingRef);
    if (trackingMatches.length > 0) {
        const exact = trackingMatches.find(entry => entry.branch === defaultBranch);
        return { branch: exact ? exact.branch : trackingMatches[0].branch, exists: true };
    }

    if (!await gitRefExists(repo, `refs/heads/${defaultBranch}`)) {
        return { branch: defaultBranch, exists: false };
    }

    const defaultBranchRemote = await getBranchRemote(repo, defaultBranch);
    if (!defaultBranchRemote || defaultBranchRemote === remoteName) {
        return { branch: defaultBranch, exists: true };
    }

    const candidates = [remoteName, `${remoteName}-${defaultBranch}`];
    for (const candidate of candidates) {
        if (!await gitRefExists(repo, `refs/heads/${candidate}`)) {
            return { branch: candidate, exists: false };
        }
        const candidateRemote = await getBranchRemote(repo, candidate);
        if (!candidateRemote || candidateRemote === remoteName) {
            return { branch: candidate, exists: true };
        }
    }

    return { branch: `${remoteName}-${defaultBranch}`, exists: false };
}

async function getAheadBehindCounts(repo, targetRef) {
    const divergenceRaw = (await repo.raw(['rev-list', '--left-right', '--count', `HEAD...${targetRef}`])).trim();
    const divergenceMatch = divergenceRaw.match(/(\d+)\s+(\d+)/);
    return {
        aheadCount: Number(divergenceMatch?.[1] ?? 0),
        behindCount: Number(divergenceMatch?.[2] ?? 0),
    };
}

async function syncBranchWithUpstream(repo, defaultBranch, targetRef, { onLog, onMutate = undefined }) {
    const { aheadCount, behindCount } = await getAheadBehindCounts(repo, targetRef);
    emitLogLines(onLog, 'info', `Ahead: ${aheadCount}, behind: ${behindCount}`);
    if (behindCount === 0) {
        return false;
    }

    onMutate?.();
    if (aheadCount === 0) {
        emitLogLines(onLog, 'info', `Fast-forwarding ${defaultBranch} to ${targetRef}...`);
        await repo.raw(['merge', '--ff-only', targetRef]);
    } else {
        emitLogLines(onLog, 'info', `Rebasing ${defaultBranch} onto ${targetRef}...`);
        await repo.raw(['rebase', targetRef]);
    }
    return true;
}

/**
 * Updates a globally installed npm package deployment for the active ring.
 * @param {{ ring: 'release'|'prerelease'|'dev', targetTag?: string | null, targetVersion?: string | null, repoDir?: string, apiBase?: string, npmRegistryBase?: string, fetchImpl?: typeof fetch, onLog?: (entry: { timestamp: number, level: 'info'|'warn'|'error', message: string }) => void }} options
 */
async function executeNpmUpdate({
    ring,
    targetTag = null,
    targetVersion = null,
    repoDir = serverDirectory,
    apiBase = undefined,
    npmRegistryBase = undefined,
    fetchImpl = globalThis.fetch,
    onLog = undefined,
}) {
    if (!commandExistsSync(NPM_EXECUTABLE) && !commandExistsSync('npm')) {
        throw new Error('npm is not installed on this server.');
    }

    const manifest = readPackageManifest(repoDir);
    const packageName = String(manifest?.name || '').trim();
    if (!NPM_PACKAGE_NAME_RE.test(packageName)) {
        throw new Error(`Invalid package name for npm update: ${packageName || '(empty)'}`);
    }

    const rawExplicitTarget = (targetVersion !== null && targetVersion !== undefined && String(targetVersion).trim() !== '')
        ? targetVersion
        : ((targetTag !== null && targetTag !== undefined && String(targetTag).trim() !== '') ? targetTag : null);

    let normalizedVersion = null;
    if (rawExplicitTarget !== null) {
        normalizedVersion = normalizeNpmUpdateTarget(String(rawExplicitTarget));
        if (!normalizedVersion) {
            throw new Error(`Invalid target version: ${String(rawExplicitTarget)}`);
        }
    } else if (ring === 'dev') {
        emitLogLines(onLog, 'info', 'Checking latest npm dev snapshot...');
        const devPkg = await fetchLatestNpmDevVersion({
            packageName,
            registryBase: npmRegistryBase,
            fetchImpl,
        });
        if (!devPkg?.version) {
            throw new Error('The npm package has no published dev dist-tag.');
        }
        normalizedVersion = normalizeNpmUpdateTarget(devPkg.version);
        if (!normalizedVersion) {
            throw new Error(`Latest dev version is not valid: ${devPkg.version}`);
        }
    } else {
        emitLogLines(onLog, 'info', 'Checking latest published release...');
        const release = await fetchLatestRelease({
            apiBase,
            fetchImpl,
            includePrerelease: ring === 'prerelease',
        });
        if (!release?.tagName) {
            throw new Error('The repository has no published release.');
        }
        normalizedVersion = normalizeNpmUpdateTarget(release.tagName);
        if (!normalizedVersion) {
            throw new Error(`Latest release tag is not a valid version: ${release.tagName}`);
        }
    }

    const currentVersion = String(manifest?.version || '').trim();
    emitLogLines(onLog, 'info', `Package: ${packageName}`);
    emitLogLines(onLog, 'info', `Current version: ${currentVersion || 'unknown'}`);
    emitLogLines(onLog, 'info', `Target version: ${normalizedVersion}`);

    if (currentVersion && compareSemver(currentVersion, normalizedVersion) === 0) {
        emitLogLines(onLog, 'info', 'Package is already at the target version.');
        return {
            updated: false,
            restartRecommended: false,
            targetVersion: normalizedVersion,
        };
    }

    const prefix = detectNpmGlobalPrefix(repoDir, packageName);
    const args = buildNpmGlobalUpdateArgs({
        packageName,
        targetVersion: normalizedVersion,
        prefix,
    });
    const manualCommand = `npm install -g ${packageName}@${normalizedVersion}`;
    emitLogLines(onLog, 'info', `Running: npm ${args.join(' ')}`);

    try {
        await runCommandWithLogs(NPM_EXECUTABLE, args, { cwd: os.tmpdir(), onLog });
    } catch (error) {
        emitLogLines(onLog, 'warn', `If this failed due to permissions, run manually: ${manualCommand}`);
        throw error;
    }

    emitLogLines(onLog, 'info', `Updated ${packageName} to ${normalizedVersion}. Restart Luker to run the new version.`);
    return {
        updated: true,
        restartRecommended: true,
        targetVersion: normalizedVersion,
    };
}

/**
 * Executes a ring-aware git self-update (detached tag checkout for `release` /
 * `prerelease`, branch attach & fast-forward/rebase for `dev`).
 * @param {{ repo: import('simple-git').SimpleGit, ring: 'release'|'prerelease'|'dev', targetTag?: string | null, targetVersion?: string | null, repoDir: string, apiBase?: string, fetchImpl?: typeof fetch, skipDependencyInstall?: boolean, onLog?: (entry: { timestamp: number, level: 'info'|'warn'|'error', message: string }) => void }} options
 */
async function executeGitUpdate({
    repo,
    ring,
    targetTag = null,
    targetVersion = null,
    repoDir,
    apiBase = undefined,
    fetchImpl = globalThis.fetch,
    skipDependencyInstall = false,
    onLog = undefined,
}) {
    let explicitTargetTag = null;
    if (targetTag !== null && targetTag !== undefined && String(targetTag).trim() !== '') {
        explicitTargetTag = normalizeGitTagTarget(targetTag);
        if (!explicitTargetTag) {
            throw new Error(`Invalid target tag: ${String(targetTag)}`);
        }
    }
    if (targetVersion !== null && targetVersion !== undefined && String(targetVersion).trim() !== '') {
        if (!normalizeNpmUpdateTarget(targetVersion)) {
            throw new Error(`Invalid target version: ${String(targetVersion)}`);
        }
    }

    const manifest = readPackageManifest(repoDir);
    const repository = parseGitHubRepository(manifest?.repository) ?? githubRepository;
    const currentBranch = await resolveCurrentBranch(repo);
    const previousHead = (await repo.revparse(['HEAD'])).trim();
    const remoteName = await resolveUpdateRemote(repo, { currentBranch, repository });

    let currentTag = null;
    if (currentBranch === 'HEAD') {
        try {
            const rawTags = await repo.raw(['tag', '--points-at', 'HEAD']);
            currentTag = selectHighestSemverTag(rawTags);
        } catch {
            currentTag = null;
        }
    }

    emitLogLines(onLog, 'info', `Ring: ${ring}`);
    emitLogLines(onLog, 'info', `Remote: ${remoteName}`);
    emitLogLines(onLog, 'info', currentTag ? `Branch: ${currentBranch} (${currentTag})` : `Branch: ${currentBranch}`);
    emitLogLines(onLog, 'info', `Current commit: ${previousHead.slice(0, 12)}`);

    const status = await clearInterruptedMergeOrRebase(repo, onLog);

    let stashedSha = '';
    if (status.files.length > 0) {
        emitLogLines(onLog, 'warn', `Working tree has ${status.files.length} local change(s); will auto-stash during update.`);
        const preview = status.files.slice(0, 20);
        for (const file of preview) {
            const flags = `${file.index || ' '}${file.working_dir || ' '}`;
            emitLogLines(onLog, 'warn', `  [${flags}] ${file.path}`);
        }
        if (status.files.length > preview.length) {
            emitLogLines(onLog, 'warn', `  ... and ${status.files.length - preview.length} more file(s)`);
        }

        const stashBefore = await getTopStashSha(repo);
        await repo.raw(['stash', 'push', '--include-untracked', '-m', `luker-update-${Date.now()}`]);
        const stashAfter = await getTopStashSha(repo);
        if (stashAfter && stashAfter !== stashBefore) {
            stashedSha = stashAfter;
        }
    }

    let treeMutated = false;
    let resolvedTargetTag = null;

    try {
        emitLogLines(onLog, 'info', `Fetching remote updates from ${remoteName}...`);
        await repo.raw(['fetch', remoteName, '--tags', '--prune']);

        if (ring === 'release' || ring === 'prerelease') {
            if (explicitTargetTag) {
                resolvedTargetTag = explicitTargetTag;
            } else {
                emitLogLines(onLog, 'info', 'Resolving target release tag...');
                const release = await fetchLatestRelease({
                    apiBase,
                    fetchImpl,
                    includePrerelease: ring === 'prerelease',
                });
                if (!release?.tagName) {
                    throw new Error('The repository has no published release.');
                }
                resolvedTargetTag = normalizeGitTagTarget(release.tagName);
                if (!resolvedTargetTag) {
                    throw new Error(`Latest release tag is not a valid SemVer tag: ${release.tagName}`);
                }
            }

            const tagRef = await ensureLocalTagRef(repo, remoteName, resolvedTargetTag, onLog);
            const targetCommit = (await repo.revparse([`${tagRef}^{commit}`])).trim();
            emitLogLines(onLog, 'info', `Target tag: ${resolvedTargetTag} (${targetCommit.slice(0, 12)})`);

            if (previousHead === targetCommit && currentBranch === 'HEAD') {
                emitLogLines(onLog, 'info', `Already on target tag ${resolvedTargetTag}.`);
            } else {
                emitLogLines(onLog, 'info', `Checking out ${resolvedTargetTag}...`);
                treeMutated = true;
                await repo.raw(['checkout', '--detach', tagRef]);
            }
        } else {
            const defaultBranch = await resolveDefaultBranch(repo, remoteName);
            const remoteTrackingRef = await ensureRemoteBranchRef(repo, remoteName, defaultBranch, onLog);

            if (currentBranch === 'HEAD') {
                const target = await resolveDevReattachBranch(repo, remoteName, defaultBranch, remoteTrackingRef);
                treeMutated = true;
                if (target.exists) {
                    emitLogLines(onLog, 'info', `Switching to branch ${target.branch}...`);
                    await repo.raw(['checkout', target.branch]);
                    await ensureBranchUpstream(repo, target.branch, remoteName, remoteTrackingRef);
                    await syncBranchWithUpstream(repo, target.branch, remoteTrackingRef, { onLog });
                } else {
                    emitLogLines(onLog, 'info', `Creating branch ${target.branch} from ${remoteTrackingRef}...`);
                    await repo.raw(['checkout', '-B', target.branch, remoteTrackingRef]);
                }
            } else {
                const trackingBranch = await ensureBranchUpstream(repo, currentBranch, remoteName, remoteTrackingRef);
                const moved = await syncBranchWithUpstream(repo, currentBranch, trackingBranch, {
                    onLog,
                    onMutate: () => {
                        treeMutated = true;
                    },
                });
                if (!moved) {
                    emitLogLines(onLog, 'info', 'Repository is already up to date.');
                }
            }
        }
    } catch (error) {
        if (stashedSha) {
            if (!treeMutated) {
                try {
                    await restoreStashedChanges(repo, stashedSha, onLog);
                } catch (rollbackError) {
                    const baseMsg = String(error?.message || error);
                    const stashMsg = String(rollbackError?.message || rollbackError);
                    throw new Error(`${baseMsg} (${stashMsg})`);
                }
            } else {
                const baseMsg = String(error?.message || error);
                emitLogLines(onLog, 'warn', 'Local changes remain safely preserved in git stash list.');
                throw new Error(`${baseMsg}. Local changes remain safely preserved in git stash list.`);
            }
        }
        throw error;
    }

    if (stashedSha) {
        await restoreStashedChanges(repo, stashedSha, onLog);
    }

    const currentHead = (await repo.revparse(['HEAD'])).trim();
    const finalBranch = await resolveCurrentBranch(repo);
    const headChanged = previousHead !== currentHead;

    if (headChanged) {
        emitLogLines(onLog, 'info', `Updated commit: ${currentHead.slice(0, 12)}`);
        const changedFiles = (await repo.diff(['--name-only', `${previousHead}..${currentHead}`]))
            .split('\n')
            .map(line => line.trim())
            .filter(Boolean);
        const requiresDependencyInstall = changedFiles.some(file => file === 'package.json' || file === 'package-lock.json');

        if (requiresDependencyInstall) {
            if (skipDependencyInstall) {
                emitLogLines(onLog, 'info', 'Dependency manifest changed; skipping npm install per test option.');
            } else {
                emitLogLines(onLog, 'info', 'Dependency manifest changed. Running npm install...');
                await runCommandWithLogs(NPM_EXECUTABLE, ['install', '--no-audit', '--no-fund', '--omit=dev'], {
                    cwd: repoDir,
                    onLog,
                });
            }
        }
    }

    const updated = headChanged || currentBranch !== finalBranch;
    const restartRecommended = headChanged;
    emitLogLines(onLog, 'info', updated ? 'Update completed successfully.' : 'No update was applied.');

    return {
        updated,
        restartRecommended,
        previousHead,
        currentHead,
        ...(resolvedTargetTag ? { targetVersion: normalizeNpmUpdateTarget(resolvedTargetTag) || resolvedTargetTag } : {}),
    };
}

/**
 * Shared self-update engine used by both background `startGitUpdate` and the CLI
 * updater (`scripts/update-cli.mjs`). Supports git checkouts (tag checkout for
 * `release`/`prerelease`, branch fast-forward/rebase for `dev`) and global npm
 * package deployments.
 * @param {{
 *   ring?: 'release' | 'prerelease' | 'dev' | null,
 *   targetTag?: string | null,
 *   targetVersion?: string | null,
 *   repoDir?: string,
 *   apiBase?: string,
 *   npmRegistryBase?: string,
 *   fetchImpl?: typeof fetch,
 *   skipDependencyInstall?: boolean,
 *   onLog?: (entry: { timestamp: number, level: 'info'|'warn'|'error', message: string }) => void,
 * }} [options]
 * @returns {Promise<{ updated: boolean, restartRecommended: boolean, previousHead?: string, currentHead?: string, targetVersion?: string }>}
 */
export async function executeServerUpdate({
    ring = undefined,
    targetTag = null,
    targetVersion = null,
    repoDir = serverDirectory,
    apiBase = undefined,
    npmRegistryBase = undefined,
    fetchImpl = globalThis.fetch,
    skipDependencyInstall = false,
    onLog = undefined,
} = {}) {
    const effectiveRepoDir = repoDir || serverDirectory;
    const activeRing = await resolveUpdateRingForExecution(ring);

    let isRepoRoot = false;
    let repo = null;
    if (commandExistsSync('git')) {
        repo = simpleGit({ baseDir: effectiveRepoDir });
        try {
            isRepoRoot = await repo.checkIsRepo(CheckRepoActions.IS_REPO_ROOT);
            if (!isRepoRoot && await repo.checkIsRepo(CheckRepoActions.TREE)) {
                const toplevel = String(await repo.revparse(['--show-toplevel']) || '').trim();
                if (toplevel && fs.realpathSync(toplevel) === fs.realpathSync(effectiveRepoDir)) {
                    isRepoRoot = true;
                }
            }
        } catch {
            isRepoRoot = false;
        }
    }

    if (isRepoRoot && repo) {
        return await executeGitUpdate({
            repo,
            ring: activeRing,
            targetTag,
            targetVersion,
            repoDir: effectiveRepoDir,
            apiBase,
            fetchImpl,
            skipDependencyInstall,
            onLog,
        });
    }

    const manifest = readPackageManifest(effectiveRepoDir);
    const packageName = manifest?.name ?? packageJson?.name;
    const isNpmInstall = !isDocker()
        && (Boolean(detectNpmGlobalPrefix(effectiveRepoDir, packageName)) || globalThis.FORCE_GLOBAL_MODE === true);

    if (isNpmInstall) {
        return await executeNpmUpdate({
            ring: activeRing,
            targetTag,
            targetVersion,
            repoDir: effectiveRepoDir,
            apiBase,
            npmRegistryBase,
            fetchImpl,
            onLog,
        });
    }

    if (!commandExistsSync('git')) {
        throw new Error('Git is not installed on this server.');
    }
    throw new Error('Current deployment is not a git repository.');
}

/**
 * @param {number} runId
 * @param {{ ring?: 'release' | 'prerelease' | 'dev' | null, targetTag?: string | null, targetVersion?: string | null, repoDir?: string, apiBase?: string, npmRegistryBase?: string, fetchImpl?: typeof fetch, skipDependencyInstall?: boolean }} [options]
 */
async function runGitUpdateFlow(runId, options = {}) {
    try {
        const result = await executeServerUpdate({
            ...options,
            onLog: entry => {
                if (runId !== gitUpdateState.runId) {
                    return;
                }
                appendGitUpdateLog(entry.level, entry.message);
            },
        });

        if (runId !== gitUpdateState.runId) {
            return;
        }

        finishGitUpdateWithSuccess(result);
    } catch (error) {
        if (runId !== gitUpdateState.runId) {
            return;
        }
        finishGitUpdateWithError(error instanceof Error ? error : new Error(String(error)));
    }
}

/**
 * @param {{ sinceId?: number; limit?: number }} [options]
 */
export function getGitUpdateStatus(options = {}) {
    const logs = sliceGitUpdateLogs(options.sinceId, options.limit);
    return {
        runId: gitUpdateState.runId,
        running: gitUpdateState.running,
        status: gitUpdateState.status,
        startedAt: gitUpdateState.startedAt,
        finishedAt: gitUpdateState.finishedAt,
        updated: gitUpdateState.updated,
        restartRecommended: gitUpdateState.restartRecommended,
        lastError: gitUpdateState.lastError,
        logs,
        latestLogId: gitUpdateState.logs.length > 0 ? gitUpdateState.logs[gitUpdateState.logs.length - 1].id : 0,
    };
}

/**
 * Starts a server update flow (ring-aware git checkout/pull for git checkouts,
 * or global `npm install` for npm package installations).
 * @param {{ ring?: 'release' | 'prerelease' | 'dev' | null, targetTag?: string | null, targetVersion?: string | null, repoDir?: string, apiBase?: string, npmRegistryBase?: string, fetchImpl?: typeof fetch, skipDependencyInstall?: boolean }} [options]
 */
export function startGitUpdate(options = {}) {
    if (gitUpdateState.running) {
        return {
            started: false,
            reason: 'already_running',
            runId: gitUpdateState.runId,
        };
    }

    resetGitUpdateStateForRun();
    appendGitUpdateLog('info', 'Update requested.');

    const runId = gitUpdateState.runId;
    void runGitUpdateFlow(runId, options);

    return {
        started: true,
        runId,
    };
}

function resolveGithubApiBase(apiBase) {
    const raw = apiBase || process.env.LUKER_GITHUB_API_BASE || DEFAULT_GITHUB_API_BASE;
    return String(raw).replace(/\/+$/, '');
}

function buildGithubHeaders() {
    return {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Luker-Updater',
    };
}

function normalizeShortRevision(raw) {
    const trimmed = typeof raw === 'string' ? raw.trim() : String(raw || '').trim();
    if (!trimmed) {
        return null;
    }
    return /^[0-9a-f]{7,40}$/i.test(trimmed)
        ? trimmed.slice(0, SHORT_REVISION_LENGTH).toLowerCase()
        : trimmed;
}

function normalizeTagName(tag) {
    return String(tag || '').trim().replace(/^v/i, '');
}

function revisionsMatch(a, b) {
    const left = String(a || '').trim().toLowerCase();
    const right = String(b || '').trim().toLowerCase();
    if (!left || !right) {
        return false;
    }
    return Math.min(left.length, right.length) >= 4
        && (left.startsWith(right) || right.startsWith(left));
}

function normalizeGitHubCommit(entry) {
    const fullSha = String(entry?.sha || '').trim();
    const message = String(entry?.commit?.message || '')
        .split(/\r?\n/)[0]
        .trim();
    const date = entry?.commit?.committer?.date || entry?.commit?.author?.date || null;
    const url = entry?.html_url ? String(entry.html_url) : null;

    return {
        sha: normalizeShortRevision(fullSha) || '',
        message,
        date: date ? String(date) : null,
        url,
        fullSha,
    };
}

/**
 * Converts a GitHub release payload into the shape the update checks consume.
 * @param {any} payload
 * @returns {{ tagName: string, name: string, htmlUrl: string, publishedAt: string | null, body: string, assets: Array<{ name: string, url: string, size: number }> }}
 */
function mapReleasePayload(payload) {
    const assets = Array.isArray(payload?.assets) ? payload.assets : [];

    return {
        tagName: String(payload?.tag_name || ''),
        name: String(payload?.name || ''),
        htmlUrl: String(payload?.html_url || ''),
        publishedAt: payload?.published_at || null,
        body: String(payload?.body || ''),
        assets: assets.map(asset => ({
            name: String(asset?.name || ''),
            url: String(asset?.browser_download_url || ''),
            size: Number(asset?.size) || 0,
        })),
    };
}

/**
 * Fetches the newest published release of the configured repository.
 * Resolves to null when the repository has no published release at all, and
 * throws for every other unsuccessful response. When `includePrerelease` is
 * true, every published release is considered and the highest semantic version
 * wins, so a prerelease published after the latest stable one is returned.
 * @param {{ apiBase?: string, fetchImpl?: typeof fetch, includePrerelease?: boolean }} [options]
 * @returns {Promise<{ tagName: string, name: string, htmlUrl: string, publishedAt: string | null, body: string, assets: Array<{ name: string, url: string, size: number }> } | null>}
 */
export async function fetchLatestRelease({ apiBase = process.env.LUKER_GITHUB_API_BASE || DEFAULT_GITHUB_API_BASE, fetchImpl = globalThis.fetch, includePrerelease = false } = {}) {
    const repository = getGitHubRepository();
    if (!repository) {
        throw new Error('GitHub repository metadata is unavailable.');
    }

    const base = resolveGithubApiBase(apiBase);
    const releasesApiUrl = `${base}/repos/${repository.owner}/${repository.repo}/releases`;
    const releaseApiUrl = includePrerelease
        ? `${releasesApiUrl}?per_page=100`
        : `${releasesApiUrl}/latest`;
    const response = await fetchImpl(releaseApiUrl, {
        method: 'GET',
        headers: buildGithubHeaders(),
    });

    if (response.status === 404) {
        return null;
    }

    if (!response.ok) {
        throw new Error(`Failed to query GitHub releases (${response.status}).`);
    }

    const payload = await response.json();

    if (!includePrerelease) {
        return mapReleasePayload(payload);
    }

    const releases = payload.filter(release => release?.draft !== true);
    if (releases.length === 0) {
        return null;
    }

    let latest = null;
    for (const release of releases) {
        const candidate = mapReleasePayload(release);
        if (!candidate.tagName) {
            continue;
        }
        if (!latest || compareSemver(candidate.tagName, latest.tagName) > 0) {
            latest = candidate;
        }
    }

    return latest;
}

const DESKTOP_OS_NAMES = { darwin: 'mac', win32: 'win', linux: 'linux' };
const DESKTOP_INSTALLER_EXTENSIONS = ['.dmg', '.exe', '.zip'];
const LINUX_FLAVOUR_EXTENSIONS = { appimage: ['.appimage'], deb: ['.deb'], rpm: ['.rpm'] };
const LINUX_ARCH_ALIASES = { x64: ['x64', 'x86_64', 'amd64'], arm64: ['arm64', 'aarch64'] };

/**
 * Picks the release asset built for the requested desktop platform and
 * architecture, preferring an installer over an archive. A Linux build ships
 * one asset per install flavour, so the requested flavour names the extension
 * the asset must carry and the architecture matches any of its aliases.
 * Resolves to null when the release carries no asset for that platform,
 * architecture and flavour.
 * @param {Array<{ name: string, url: string, size: number }>} assets
 * @param {string} platform
 * @param {string} arch
 * @param {string} [flavour] Install flavour of the running Linux app.
 * @returns {{ name: string, url: string, size: number } | null}
 */
export function selectDesktopAsset(assets, platform, arch, flavour = '') {
    const osName = DESKTOP_OS_NAMES[platform];
    if (!osName) {
        return null;
    }

    if (platform === 'linux') {
        const extensions = LINUX_FLAVOUR_EXTENSIONS[flavour];
        if (!extensions) {
            return null;
        }

        const archAliases = LINUX_ARCH_ALIASES[arch] || [];
        for (const extension of extensions) {
            for (const archAlias of archAliases) {
                const asset = assets.find(candidate =>
                    candidate.name.toLowerCase().endsWith(`-${osName}-${archAlias}${extension}`));
                if (asset) {
                    return { name: asset.name, url: asset.url, size: asset.size };
                }
            }
        }

        return null;
    }

    const suffix = `-${osName}-${arch}`;
    for (const extension of DESKTOP_INSTALLER_EXTENSIONS) {
        const asset = assets.find(candidate =>
            candidate.name.toLowerCase().endsWith(`${suffix}${extension}`));
        if (asset) {
            return { name: asset.name, url: asset.url, size: asset.size };
        }
    }

    return null;
}

const ANDROID_ABI_TOKENS = ['arm64-v8a', 'armeabi-v7a', 'x86_64', 'x86'];
const LITE_APK_TOKEN_RE = /(?:^|[-_.])lite(?=$|[-_.])/;

/**
 * Returns true when an APK filename marks a Lite remote-client build.
 * @param {string} fileName
 * @returns {boolean}
 */
export function isLiteApkAsset(fileName) {
    return LITE_APK_TOKEN_RE.test(String(fileName || '').toLowerCase());
}

function normalizeApkFlavor(flavor) {
    if (flavor === undefined || flavor === null) {
        return 'full';
    }
    const normalized = String(flavor).trim().toLowerCase();
    if (!normalized) {
        return 'full';
    }
    if (normalized === 'full' || normalized === 'lite') {
        return normalized;
    }
    return null;
}

/**
 * Classifies an APK asset filename by its target Android ABI, or `'universal'`
 * when the filename marks a universal package or omits an ABI token.
 * @param {string} fileName
 * @returns {string}
 */
function classifyApkAbi(fileName) {
    const lower = String(fileName || '').toLowerCase();
    for (const abi of ANDROID_ABI_TOKENS) {
        const escaped = abi.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(?:^|[-_.])${escaped}(?=$|[-_.])`).test(lower)) {
            return abi;
        }
    }
    return 'universal';
}

/**
 * Picks the APK release asset matching the requested flavor and device ABIs,
 * falling back to a universal APK of that same flavor when no ABI-specific
 * asset matches.
 * @param {Array<{ name: string, url: string, size: number }>} assets
 * @param {string[]} [supportedAbis] Device ABIs ordered by preference (e.g. `Build.SUPPORTED_ABIS`).
 * @param {{ flavor?: 'full' | 'lite' }} [options]
 * @returns {{ name: string, url: string, size: number } | null}
 */
export function selectApkAsset(assets, supportedAbis = [], { flavor = 'full' } = {}) {
    const normalizedFlavor = normalizeApkFlavor(flavor);
    if (!normalizedFlavor) {
        return null;
    }
    const wantLite = normalizedFlavor === 'lite';
    const apkAssets = (Array.isArray(assets) ? assets : []).filter(asset =>
        asset?.url
        && String(asset.name || '').toLowerCase().endsWith('.apk')
        && isLiteApkAsset(asset.name) === wantLite);
    if (apkAssets.length === 0) {
        return null;
    }

    const classified = apkAssets.map(asset => ({
        asset: { name: asset.name, url: asset.url, size: asset.size },
        abi: classifyApkAbi(asset.name),
    }));
    const normalizedAbis = (Array.isArray(supportedAbis) ? supportedAbis : [])
        .map(abi => String(abi || '').trim().toLowerCase())
        .filter(Boolean);

    if (normalizedAbis.length > 0) {
        for (const abi of normalizedAbis) {
            const match = classified.find(entry => entry.abi === abi);
            if (match) {
                return match.asset;
            }
        }
        const universal = classified.find(entry => entry.abi === 'universal');
        return universal ? universal.asset : null;
    }

    const universal = classified.find(entry => entry.abi === 'universal');
    return universal ? universal.asset : classified[0].asset;
}

export async function fetchLatestApkReleaseInfo({ includePrerelease = false, abis = [], flavor = 'full' } = {}) {
    const normalizedFlavor = normalizeApkFlavor(flavor);
    if (!normalizedFlavor) {
        throw new Error('Invalid APK flavor. Expected full or lite.');
    }

    const release = await fetchLatestRelease({ includePrerelease });
    if (!release) {
        throw new Error('The repository has no published release.');
    }

    const apkAsset = selectApkAsset(release.assets, abis, { flavor: normalizedFlavor });

    if (!apkAsset) {
        throw new Error('Latest release does not contain a compatible APK asset.');
    }

    return {
        tagName: release.tagName,
        name: release.name,
        htmlUrl: release.htmlUrl,
        publishedAt: release.publishedAt,
        apk: {
            name: apkAsset.name,
            url: apkAsset.url,
            size: apkAsset.size,
        },
    };
}

/**
 * Queries the npm registry packument for a package's `dist-tags.dev` snapshot.
 * Returns null when the package or `dist-tags.dev` does not exist.
 * @param {{ packageName?: string | null, registryBase?: string, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<{ version: string, revision: string | null } | null>}
 */
export async function fetchLatestNpmDevVersion({
    packageName = packageJson?.name,
    registryBase = process.env.LUKER_NPM_REGISTRY_BASE || DEFAULT_NPM_REGISTRY_BASE,
    fetchImpl = globalThis.fetch,
} = {}) {
    const normalizedPkg = String(packageName || '').trim();
    if (!NPM_PACKAGE_NAME_RE.test(normalizedPkg)) {
        throw new Error(`Invalid package name for npm lookup: ${normalizedPkg || '(empty)'}`);
    }

    const base = String(registryBase || process.env.LUKER_NPM_REGISTRY_BASE || DEFAULT_NPM_REGISTRY_BASE).replace(/\/+$/, '');
    const encodedPkg = encodeURIComponent(normalizedPkg).replace(/^%40/, '@');
    const url = `${base}/${encodedPkg}`;

    const response = await fetchImpl(url, {
        method: 'GET',
        headers: {
            Accept: 'application/json',
            'User-Agent': 'Luker-Updater',
        },
    });

    if (response.status === 404) {
        return null;
    }

    if (!response.ok) {
        throw new Error(`Failed to query npm registry (${response.status}).`);
    }

    const payload = await response.json();
    const rawDevVersion = payload?.['dist-tags']?.dev;
    if (typeof rawDevVersion !== 'string' || !rawDevVersion.trim()) {
        return null;
    }

    const version = normalizeNpmUpdateTarget(rawDevVersion);
    if (!version) {
        throw new Error(`Invalid dev version returned by npm registry: ${rawDevVersion}`);
    }

    const parsedDev = parseNpmDevVersion(version);
    const gitHead = payload?.versions?.[rawDevVersion]?.gitHead || payload?.versions?.[version]?.gitHead || null;
    const revision = parsedDev?.sha
        ? normalizeShortRevision(parsedDev.sha)
        : normalizeShortRevision(gitHead);

    return {
        version,
        revision,
    };
}

function parseOptionalFiniteNumber(value, fallback) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
        return fallback;
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

async function fetchGithubCompare({ repository, baseRevision, headRef, apiBase, fetchImpl }) {
    const baseUrl = resolveGithubApiBase(apiBase);
    const compareApiUrl = `${baseUrl}/repos/${repository.owner}/${repository.repo}/compare/${encodeURIComponent(baseRevision)}...${encodeURIComponent(headRef)}`;
    const response = await fetchImpl(compareApiUrl, {
        method: 'GET',
        headers: buildGithubHeaders(),
    });

    if (response.status === 404) {
        return null;
    }

    if (!response.ok) {
        throw new Error(`Failed to compare GitHub revisions (${response.status}).`);
    }

    const payload = await response.json();
    const rawCommits = Array.isArray(payload?.commits) ? payload.commits : [];
    // GitHub Compare returns commits oldest-first; reverse so newest commit leads, matching /commits.
    const normalizedNewestFirst = [...rawCommits].reverse().map(normalizeGitHubCommit);
    const tipCommit = normalizedNewestFirst[0] || null;
    const aheadBy = parseOptionalFiniteNumber(payload?.ahead_by, rawCommits.length);
    const behindBy = parseOptionalFiniteNumber(payload?.behind_by, 0);

    let targetRevision = tipCommit?.sha || null;
    if (!targetRevision && payload?.merge_base_commit?.sha) {
        targetRevision = normalizeShortRevision(payload.merge_base_commit.sha);
    } else if (!targetRevision && aheadBy === 0 && behindBy === 0) {
        targetRevision = normalizeShortRevision(baseRevision);
    }

    const publishedAt = tipCommit?.date
        || payload?.merge_base_commit?.commit?.committer?.date
        || payload?.merge_base_commit?.commit?.author?.date
        || null;

    return {
        aheadBy,
        targetRevision,
        publishedAt: publishedAt ? String(publishedAt) : null,
        compareUrl: payload?.html_url ? String(payload.html_url) : null,
        commits: normalizedNewestFirst.map(({ fullSha: _fullSha, ...commit }) => commit),
    };
}

async function resolveLocalMergeBase(repoDir, targetBranch) {
    if (!repoDir || !commandExistsSync('git')) {
        return null;
    }
    try {
        const repo = simpleGit({ baseDir: repoDir });
        const manifest = readPackageManifest(repoDir);
        const repository = parseGitHubRepository(manifest?.repository) ?? githubRepository;
        const remoteName = await resolveUpdateRemote(repo, { repository });
        const raw = await repo.raw(['merge-base', 'HEAD', `${remoteName}/${targetBranch}`]);
        const sha = String(raw || '').trim();
        return sha || null;
    } catch {
        return null;
    }
}

function buildCompareBranchStatus(compare, targetBranch, repoCommitsUrl) {
    return {
        source: 'compare',
        branch: targetBranch,
        revisionKnown: true,
        matchedCurrent: null,
        aheadBy: compare.aheadBy,
        targetRevision: compare.targetRevision,
        publishedAt: compare.publishedAt,
        htmlUrl: repoCommitsUrl,
        compareUrl: compare.compareUrl,
        commits: compare.commits,
    };
}

/**
 * Inspects the upstream `dev` (`release`) branch via read-only GitHub HTTP calls,
 * falling back to local `git merge-base HEAD origin/<defaultBranch>` on Compare 404
 * (for unpushed local commits) or the GitHub commits list when revision/tracking refs
 * are unavailable.
 * @param {{ currentRevision?: string | null, defaultBranch?: string | null, isGitRepo?: boolean, repoDir?: string, apiBase?: string, fetchImpl?: typeof fetch }} [options]
 */
export async function fetchDevBranchStatus({
    currentRevision = null,
    defaultBranch = 'release',
    isGitRepo = false,
    repoDir = serverDirectory,
    apiBase = process.env.LUKER_GITHUB_API_BASE || DEFAULT_GITHUB_API_BASE,
    fetchImpl = globalThis.fetch,
} = {}) {
    const repository = getGitHubRepository();
    if (!repository) {
        throw new Error('GitHub repository metadata is unavailable.');
    }

    const targetBranch = String(defaultBranch || 'release').trim() || 'release';
    const normalizedCurrentRev = currentRevision ? String(currentRevision).trim() : null;
    const repoCommitsUrl = `https://github.com/${repository.owner}/${repository.repo}/commits/${encodeURIComponent(targetBranch)}`;

    if (normalizedCurrentRev) {
        const directCompare = await fetchGithubCompare({
            repository,
            baseRevision: normalizedCurrentRev,
            headRef: targetBranch,
            apiBase,
            fetchImpl,
        });
        if (directCompare) {
            return buildCompareBranchStatus(directCompare, targetBranch, repoCommitsUrl);
        }

        if (isGitRepo) {
            const mergeBaseSha = await resolveLocalMergeBase(repoDir, targetBranch);
            if (mergeBaseSha && mergeBaseSha.toLowerCase() !== normalizedCurrentRev.toLowerCase()) {
                const mergeBaseCompare = await fetchGithubCompare({
                    repository,
                    baseRevision: mergeBaseSha,
                    headRef: targetBranch,
                    apiBase,
                    fetchImpl,
                });
                if (mergeBaseCompare) {
                    return buildCompareBranchStatus(mergeBaseCompare, targetBranch, repoCommitsUrl);
                }
            }
        }
    }

    const baseUrl = resolveGithubApiBase(apiBase);
    const commitsApiUrl = `${baseUrl}/repos/${repository.owner}/${repository.repo}/commits?sha=${encodeURIComponent(targetBranch)}&per_page=${DEV_COMMITS_PER_PAGE}`;
    const response = await fetchImpl(commitsApiUrl, {
        method: 'GET',
        headers: buildGithubHeaders(),
    });
    if (!response.ok) {
        throw new Error(`Failed to query GitHub commits (${response.status}).`);
    }

    const payload = await response.json();
    const rawCommits = Array.isArray(payload) ? payload : [];
    const normalizedCommits = rawCommits.map(normalizeGitHubCommit);
    const headCommit = normalizedCommits[0] || null;
    const matchedCurrent = normalizedCurrentRev && headCommit
        ? revisionsMatch(normalizedCurrentRev, headCommit.fullSha || headCommit.sha)
        : null;

    return {
        source: 'commits',
        branch: targetBranch,
        revisionKnown: Boolean(normalizedCurrentRev),
        matchedCurrent,
        aheadBy: null,
        targetRevision: headCommit?.sha || null,
        publishedAt: headCommit?.date || null,
        htmlUrl: repoCommitsUrl,
        compareUrl: null,
        commits: normalizedCommits.map(({ fullSha: _fullSha, ...commit }) => commit),
    };
}

function resolveEffectiveShell(client) {
    const rawShell = typeof client?.shell === 'string' ? client.shell.trim().toLowerCase() : 'web';
    if (!['desktop', 'android', 'ios', 'harmony'].includes(rawShell)) {
        return 'web';
    }
    if (client?.isLocalBackend === false) {
        return 'web';
    }
    return rawShell;
}

const ACTIONABLE_UPDATE_STATUSES = new Set(['update_available', 'can_switch_target', 'revision_unknown']);
const DEV_WORKFLOW_FILES = {
    desktop: 'desktop-release.yml',
    android: 'android-apk.yml',
    ios: 'ios-ipa.yml',
};

function buildWorkflowAction(repoBaseUrl, shell) {
    const workflowUrl = `${repoBaseUrl}/actions/workflows/${DEV_WORKFLOW_FILES[shell]}`;
    return {
        kind: 'external-actions',
        url: workflowUrl,
        workflowUrl,
    };
}

/**
 * Resolves the platform-specific update action for a completed update check.
 * Remote mobile clients (`isLocalBackend: false`) resolve against the remote
 * server deployment kind rather than triggering a local APK/IPA flow.
 * @param {{
 *   status: string,
 *   ring: 'release' | 'prerelease' | 'dev' | null,
 *   client?: { shell?: string, isLocalBackend?: boolean, desktop?: { platform?: string, arch?: string, flavour?: string }, android?: { abis?: string[], flavor?: 'full' | 'lite' } } | null,
 *   current?: { deploymentKind?: string, gitManageable?: boolean, defaultBranch?: string | null },
 *   target?: { version?: string | null, tagName?: string | null, htmlUrl?: string | null, compareUrl?: string | null } | null,
 *   releaseAssets?: Array<{ name: string, url: string, size: number }>,
 *   repository?: { owner: string, repo: string } | null,
 * }} params
 */
export function resolveUpdateAction({
    status,
    ring,
    client = null,
    current = {},
    target = null,
    releaseAssets = [],
    repository = getGitHubRepository(),
} = {}) {
    if (!ACTIONABLE_UPDATE_STATUSES.has(status) || !ring) {
        return { kind: 'none' };
    }

    const repoSlug = repository ? `${repository.owner}/${repository.repo}` : 'funnycups/Luker';
    const repoBaseUrl = `https://github.com/${repoSlug}`;
    const targetBranch = String(current?.defaultBranch || 'release').trim() || 'release';
    const commitsUrl = `${repoBaseUrl}/commits/${encodeURIComponent(targetBranch)}`;
    const releaseUrl = target?.htmlUrl || `${repoBaseUrl}/releases`;
    const effectiveShell = resolveEffectiveShell(client);

    if (ring === 'dev' && DEV_WORKFLOW_FILES[effectiveShell]) {
        return buildWorkflowAction(repoBaseUrl, effectiveShell);
    }

    if (effectiveShell === 'desktop') {
        const asset = selectDesktopAsset(
            Array.isArray(releaseAssets) ? releaseAssets : [],
            client?.desktop?.platform,
            client?.desktop?.arch,
            client?.desktop?.flavour,
        );
        if (asset) {
            const flavour = String(client?.desktop?.flavour || '').trim();
            return {
                kind: 'desktop-install',
                url: releaseUrl,
                asset,
                ...(flavour ? { flavour } : {}),
            };
        }
        return {
            kind: 'external-release',
            url: releaseUrl,
            asset: null,
        };
    }

    if (effectiveShell === 'android') {
        const asset = selectApkAsset(
            Array.isArray(releaseAssets) ? releaseAssets : [],
            client?.android?.abis,
            { flavor: client?.android?.flavor },
        );
        if (asset) {
            return {
                kind: 'android-install',
                url: releaseUrl,
                asset,
            };
        }
        return {
            kind: 'external-release',
            url: releaseUrl,
            asset: null,
        };
    }

    if (effectiveShell === 'ios') {
        return {
            kind: 'external-release',
            url: releaseUrl,
        };
    }

    if (effectiveShell === 'harmony') {
        return {
            kind: ring === 'dev' ? 'external-repo' : 'external-release',
            url: ring === 'dev' ? commitsUrl : releaseUrl,
        };
    }

    const deploymentKind = current?.deploymentKind || 'packaged';

    if (deploymentKind === 'docker') {
        const dockerTag = ring === 'dev'
            ? 'dev'
            : (target?.tagName || (target?.version ? `v${target.version}` : 'latest'));
        const dockerImage = `ghcr.io/${repoSlug.toLowerCase()}:${dockerTag}`;
        return {
            kind: 'docker-instructions',
            url: ring === 'dev' ? commitsUrl : releaseUrl,
            dockerImage,
            dockerCommands: [`docker pull ${dockerImage}`],
        };
    }

    if (deploymentKind === 'git') {
        return {
            kind: 'self-update-git',
            url: ring === 'dev' ? (target?.compareUrl || commitsUrl) : releaseUrl,
        };
    }

    if (deploymentKind === 'npm') {
        return {
            kind: 'self-update-npm',
            url: ring === 'dev' ? (target?.htmlUrl || commitsUrl) : releaseUrl,
        };
    }

    return {
        kind: ring === 'dev' ? 'external-repo' : 'external-release',
        url: ring === 'dev' ? commitsUrl : releaseUrl,
    };
}

function buildCurrentIdentity(versionInfo) {
    const deploymentKind = versionInfo?.deploymentKind || (
        versionInfo?.isDocker
            ? 'docker'
            : versionInfo?.isGitRepo
                ? 'git'
                : versionInfo?.isNpmPackage
                    ? 'npm'
                    : 'packaged'
    );
    const gitManageable = deploymentKind === 'git';
    const gitBranch = versionInfo?.gitBranch ?? null;
    const gitRevision = versionInfo?.gitRevision ?? null;
    const gitTag = versionInfo?.gitTag ?? null;

    return {
        version: String(versionInfo?.lukerVersion || 'UNKNOWN'),
        revision: gitRevision,
        branch: gitBranch,
        tag: gitTag,
        deploymentKind,
        gitManageable,
        packageName: versionInfo?.packageName ?? null,
    };
}

async function fetchOptionalNpmDevCompare({ baseRevision, headRevision, repository, apiBase, fetchImpl }) {
    try {
        return await fetchGithubCompare({
            repository,
            baseRevision,
            headRef: headRevision,
            apiBase,
            fetchImpl,
        });
    } catch {
        // Opportunistic commit preview only; failures leave commits empty without failing the npm check.
        return null;
    }
}

async function evaluateReleaseRingCheck({ activeRing, current, effectiveShell, apiBase, fetchImpl }) {
    const release = await fetchLatestRelease({
        apiBase,
        fetchImpl,
        includePrerelease: activeRing === 'prerelease',
    });

    if (!release?.tagName) {
        return {
            status: 'up_to_date',
            reason: null,
            isLatest: true,
            target: null,
            releaseAssets: [],
        };
    }

    const target = {
        version: normalizeNpmUpdateTarget(release.tagName) || normalizeTagName(release.tagName),
        tagName: release.tagName,
        revision: null,
        publishedAt: release.publishedAt || null,
        htmlUrl: release.htmlUrl || null,
        compareUrl: null,
        releaseNotes: release.body ? release.body : null,
        commitsBehind: null,
        commits: [],
    };

    const cmp = compareSemver(current.version, release.tagName);
    const isSelfUpdatingServer = effectiveShell === 'web'
        && (current.deploymentKind === 'git' || current.deploymentKind === 'npm');

    if (cmp < 0) {
        return { status: 'update_available', reason: 'upgrade', isLatest: false, target, releaseAssets: release.assets };
    }

    if (
        cmp === 0
        && effectiveShell === 'web'
        && current.deploymentKind === 'git'
        && (!current.tag || normalizeTagName(current.tag) !== normalizeTagName(release.tagName))
    ) {
        return { status: 'can_switch_target', reason: 'align_to_tag', isLatest: true, target, releaseAssets: release.assets };
    }

    if (cmp > 0) {
        return {
            status: isSelfUpdatingServer ? 'can_switch_target' : 'up_to_date',
            reason: 'ahead_of_ring',
            isLatest: true,
            target,
            releaseAssets: release.assets,
        };
    }

    return { status: 'up_to_date', reason: null, isLatest: true, target, releaseAssets: release.assets };
}

async function evaluateNpmDevRingCheck({ current, repository, apiBase, npmRegistryBase, fetchImpl }) {
    const npmPackageName = current.packageName || packageJson?.name;
    const devPkg = await fetchLatestNpmDevVersion({
        packageName: npmPackageName,
        registryBase: npmRegistryBase,
        fetchImpl,
    });

    if (!devPkg) {
        return { status: 'up_to_date', reason: null, isLatest: true, target: null, releaseAssets: [] };
    }

    let compareDetails = null;
    if (current.revision && devPkg.revision && !revisionsMatch(current.revision, devPkg.revision) && repository) {
        compareDetails = await fetchOptionalNpmDevCompare({
            baseRevision: current.revision,
            headRevision: devPkg.revision,
            repository,
            apiBase,
            fetchImpl,
        });
    }

    const target = {
        version: devPkg.version,
        tagName: null,
        revision: devPkg.revision,
        publishedAt: compareDetails?.publishedAt ?? null,
        htmlUrl: `https://www.npmjs.com/package/${npmPackageName}/v/${devPkg.version}`,
        compareUrl: compareDetails?.compareUrl ?? null,
        releaseNotes: null,
        commitsBehind: compareDetails?.aheadBy ?? null,
        commits: compareDetails?.commits ?? [],
    };

    if (compareSemver(current.version, devPkg.version) < 0) {
        return { status: 'update_available', reason: 'upgrade', isLatest: false, target, releaseAssets: [] };
    }

    return { status: 'up_to_date', reason: null, isLatest: true, target, releaseAssets: [] };
}

async function evaluateBranchDevRingCheck({ current, effectiveShell, defaultBranch, repoDir, apiBase, fetchImpl }) {
    const devStatus = await fetchDevBranchStatus({
        currentRevision: current.revision,
        defaultBranch,
        isGitRepo: current.deploymentKind === 'git',
        repoDir,
        apiBase,
        fetchImpl,
    });

    const target = {
        version: null,
        tagName: null,
        revision: devStatus.targetRevision,
        publishedAt: devStatus.publishedAt,
        htmlUrl: devStatus.htmlUrl,
        compareUrl: devStatus.compareUrl,
        releaseNotes: null,
        commitsBehind: devStatus.aheadBy,
        commits: devStatus.commits,
    };

    if (!devStatus.revisionKnown) {
        return { status: 'revision_unknown', reason: 'missing_build_metadata', isLatest: true, target, releaseAssets: [] };
    }

    if (devStatus.source === 'compare') {
        if ((devStatus.aheadBy ?? 0) > 0) {
            return { status: 'update_available', reason: 'upgrade', isLatest: false, target, releaseAssets: [] };
        }
        if (
            effectiveShell === 'web'
            && current.deploymentKind === 'git'
            && current.branch === 'HEAD'
        ) {
            return { status: 'can_switch_target', reason: 'reattach_branch', isLatest: true, target, releaseAssets: [] };
        }
        return { status: 'up_to_date', reason: null, isLatest: true, target, releaseAssets: [] };
    }

    if (Boolean(devStatus.targetRevision) && devStatus.matchedCurrent === false) {
        return { status: 'update_available', reason: 'upgrade', isLatest: false, target, releaseAssets: [] };
    }

    return { status: 'up_to_date', reason: null, isLatest: true, target, releaseAssets: [] };
}

/**
 * Runs a unified ring-aware upstream update check across all supported rings
 * (`release`, `prerelease`, `dev`) and deployment targets.
 * @param {{
 *   ring?: 'release' | 'prerelease' | 'dev' | null,
 *   client?: { shell?: string, isLocalBackend?: boolean, desktop?: { platform?: string, arch?: string, flavour?: string }, android?: { abis?: string[], flavor?: 'full' | 'lite' } } | null,
 *   manual?: boolean,
 *   versionInfo?: any,
 *   updateCheckDisabled?: boolean,
 *   savedRing?: 'release' | 'prerelease' | 'dev' | null,
 *   repoDir?: string,
 *   apiBase?: string,
 *   npmRegistryBase?: string,
 *   fetchImpl?: typeof fetch,
 * }} [options]
 */
export async function checkForUpdates({
    ring = undefined,
    client = null,
    manual = false,
    versionInfo = undefined,
    updateCheckDisabled = undefined,
    savedRing = undefined,
    repoDir = undefined,
    apiBase = undefined,
    npmRegistryBase = undefined,
    fetchImpl = globalThis.fetch,
} = {}) {
    let loadedUtil = null;
    const getUtil = async () => {
        if (!loadedUtil) {
            loadedUtil = await import('./util.js');
        }
        return loadedUtil;
    };

    const disabled = updateCheckDisabled !== undefined
        ? Boolean(updateCheckDisabled)
        : (await getUtil()).isUpdateCheckDisabled();

    if (disabled) {
        return {
            ringConfigured: false,
            ring: null,
            updateCheckDisabled: true,
            isLatest: true,
            autoPromptSuppressed: true,
            status: 'up_to_date',
            reason: null,
            current: null,
            target: null,
            action: { kind: 'none' },
        };
    }

    const resolvedVersionInfo = versionInfo ?? await (await getUtil()).getVersion();
    const effectiveShell = resolveEffectiveShell(client);
    const current = buildCurrentIdentity(resolvedVersionInfo);
    const defaultBranch = resolvedVersionInfo?.defaultBranch || 'release';
    const effectiveRepoDir = repoDir ?? resolvedVersionInfo?.repoDir ?? serverDirectory;

    let activeRing = null;
    if (ring !== undefined && ring !== null && ring !== '') {
        activeRing = normalizeUpdateRing(ring);
        if (activeRing === null) {
            throw new Error(`Invalid update ring: ${String(ring)}`);
        }
    } else {
        activeRing = savedRing !== undefined ? normalizeUpdateRing(savedRing) : await getUpdateRing();
    }

    if (activeRing === null) {
        return {
            ringConfigured: false,
            ring: null,
            isLatest: true,
            autoPromptSuppressed: true,
            status: 'up_to_date',
            reason: null,
            current,
            target: null,
            action: { kind: 'none' },
        };
    }

    const repository = getGitHubRepository();

    try {
        let evaluation;
        if (activeRing === 'release' || activeRing === 'prerelease') {
            evaluation = await evaluateReleaseRingCheck({
                activeRing,
                current,
                effectiveShell,
                apiBase,
                fetchImpl,
            });
        } else if (effectiveShell === 'web' && current.deploymentKind === 'npm') {
            evaluation = await evaluateNpmDevRingCheck({
                current,
                repository,
                apiBase,
                npmRegistryBase,
                fetchImpl,
            });
        } else {
            evaluation = await evaluateBranchDevRingCheck({
                current,
                effectiveShell,
                defaultBranch,
                repoDir: effectiveRepoDir,
                apiBase,
                fetchImpl,
            });
        }

        const action = resolveUpdateAction({
            status: evaluation.status,
            ring: activeRing,
            client,
            current: { ...current, defaultBranch },
            target: evaluation.target,
            releaseAssets: evaluation.releaseAssets,
            repository,
        });

        return {
            ringConfigured: true,
            ring: activeRing,
            isLatest: evaluation.isLatest,
            autoPromptSuppressed: false,
            status: evaluation.status,
            reason: evaluation.reason,
            current,
            target: evaluation.target,
            action,
        };
    } catch (error) {
        const message = String(error?.message || error || 'Unknown update check error');
        if (!manual) {
            console.warn('Update check failed:', message);
        }
        return {
            ringConfigured: true,
            ring: activeRing,
            updateCheckFailed: true,
            updateCheckError: message,
            isLatest: true,
            autoPromptSuppressed: true,
            status: 'error',
            reason: null,
            current,
            target: null,
            action: { kind: 'none' },
        };
    }
}
