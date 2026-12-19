import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

import { serverDirectory } from '../server-directory.js';

export const NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

const require = createRequire(import.meta.url);
export const packageJson = require(path.join(serverDirectory, 'package.json'));
export const githubRepository = parseGitHubRepository(packageJson?.repository);

export function parseGitHubRepository(repositoryField) {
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

export async function resolveCurrentBranch(repo) {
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

export async function getBranchRemote(repo, branchName) {
    if (!branchName || branchName === 'HEAD') {
        return '';
    }
    try {
        return (await repo.raw(['config', '--get', `branch.${branchName}.remote`])).trim();
    } catch {
        return '';
    }
}

export function remoteMatchesRepository(remote, rawUrl, repository) {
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

export async function getRawRemoteUrls(repo) {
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

export async function gitRefExists(repo, refPath) {
    try {
        const out = await repo.raw(['show-ref', '--verify', refPath]);
        return Boolean(String(out || '').trim());
    } catch {
        return false;
    }
}

export async function resolveUpdateRemote(repo, { currentBranch = null, repository = githubRepository } = {}) {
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

export async function resolveDefaultBranch(repo, remoteName = 'origin') {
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
