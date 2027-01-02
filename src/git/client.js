import fs from 'node:fs';
import path from 'node:path';

import { sync as commandExistsSync } from 'command-exists';
import { simpleGit } from 'simple-git';

/** @type {Promise<typeof import('isomorphic-git').default> | null} */
let isomorphicGitPromise = null;

async function loadIsomorphicGit() {
    if (!isomorphicGitPromise) {
        isomorphicGitPromise = import('isomorphic-git')
            .then((mod) => mod.default ?? mod)
            .catch((error) => {
                isomorphicGitPromise = null;
                throw error;
            });
    }
    return isomorphicGitPromise;
}

import { gitHttpClient as http } from './http-client.js';
import { getNativeGit } from '../native/sync-git.js';
import { buildProxyEnvForUrl } from '../request-proxy.js';
import { IS_MOBILE_RUNTIME } from '../runtime-capabilities.js';
import { isGitMetadataSegment } from '../util.js';

export const GIT_COMMIT_HASH_RE = /^[0-9a-f]{4,40}$/i;

/**
 * Validates that a value is a hexadecimal Git commit hash (short or full SHA-1).
 * Rejects option-like arguments (`--output=...`, `-q`, etc.) and ref expressions.
 * @param {unknown} hash
 * @returns {boolean}
 */
export function isValidGitCommitHash(hash) {
    return typeof hash === 'string' && GIT_COMMIT_HASH_RE.test(hash);
}

/**
 * @param {unknown} hash
 * @returns {string}
 */
function assertValidGitCommitHash(hash) {
    if (!isValidGitCommitHash(hash)) {
        throw new Error('Invalid git commit hash.');
    }
    return /** @type {string} */ (hash);
}

const NULL_DEVICE_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null';

/**
 * CLI-level `-c` overrides applied to every system `git` invocation so any
 * untrusted repository `.git/config` cannot execute hooks, fsmonitor commands,
 * ext transport helpers, or check out symlinks.
 */
export const HARDENED_SYSTEM_GIT_CONFIG = Object.freeze([
    'core.symlinks=false',
    'core.fsmonitor=false',
    `core.hooksPath=${NULL_DEVICE_PATH}`,
    'protocol.ext.allow=never',
]);

/**
 * Pairing overrides for simple-git's `blockUnsafeOperationsPlugin`, scoped
 * strictly to the three defensive `-c` keys above. All other unsafe operation
 * guards (upload-pack, sshCommand, editor, alias, diff.external, filter, etc.)
 * remain enforced.
 */
export const HARDENED_SYSTEM_GIT_UNSAFE_OVERRIDES = Object.freeze({
    allowUnsafeFsMonitor: true,
    allowUnsafeHooksPath: true,
    allowUnsafeProtocolOverride: true,
});

/**
 * Builds `simple-git` options with CLI-level command-execution hardening.
 * @param {Partial<import('simple-git').SimpleGitOptions>} [options]
 * @returns {Partial<import('simple-git').SimpleGitOptions>}
 */
export function createHardenedSimpleGitOptions(options = {}) {
    const extraConfig = Array.isArray(options.config) ? options.config : [];
    return {
        ...options,
        config: [...HARDENED_SYSTEM_GIT_CONFIG, ...extraConfig],
        unsafe: {
            ...HARDENED_SYSTEM_GIT_UNSAFE_OVERRIDES,
            ...(options.unsafe || {}),
        },
    };
}

/** @type {{ AUTO: 'auto', SYSTEM: 'system', BUILTIN: 'builtin' }} */
export const GIT_BACKENDS = {
    AUTO: 'auto',
    SYSTEM: 'system',
    BUILTIN: 'builtin',
};

const GIT_UNAVAILABLE_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOSYS']);

/**
 * @returns {boolean}
 */
export function isSystemGitAvailable() {
    if (IS_MOBILE_RUNTIME) {
        return false;
    }

    return commandExistsSync('git');
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
export function isGitUnavailableError(error) {
    if (!error) {
        return false;
    }

    const raw = /** @type {any} */ (error);
    const cause = raw.cause && typeof raw.cause === 'object' ? raw.cause : null;
    const syscall = String(raw.syscall || cause?.syscall || '').trim().toLowerCase();
    if (syscall && !syscall.startsWith('spawn')) {
        return false;
    }

    const code = String(raw.code || cause?.code || '').trim().toUpperCase();
    if (GIT_UNAVAILABLE_CODES.has(code)) {
        return true;
    }

    const message = String(raw.message || raw || '').toLowerCase();
    return message.includes('spawn git enoent')
        || message.includes('spawn git eacces')
        || message.includes('spawn git eperm')
        || message.includes('spawn git enosys')
        || message.includes('git is not installed');
}

/**
 * @param {string | undefined | null} preferredBackend
 * @returns {'system' | 'builtin'}
 */
export function resolveGitBackend(preferredBackend) {
    const normalized = typeof preferredBackend === 'string' ? preferredBackend.trim().toLowerCase() : GIT_BACKENDS.AUTO;
    const backend = normalized === GIT_BACKENDS.SYSTEM
        ? GIT_BACKENDS.SYSTEM
        : normalized === GIT_BACKENDS.BUILTIN
            ? GIT_BACKENDS.BUILTIN
            : GIT_BACKENDS.AUTO;

    if (backend === GIT_BACKENDS.BUILTIN) {
        return GIT_BACKENDS.BUILTIN;
    }

    const systemGitAvailable = isSystemGitAvailable();

    if (backend === GIT_BACKENDS.SYSTEM && !systemGitAvailable) {
        throw new Error('System git backend is configured, but no git binary was found in PATH.');
    }

    return systemGitAvailable ? GIT_BACKENDS.SYSTEM : GIT_BACKENDS.BUILTIN;
}

/**
 * @param {string | undefined | null} [preferredBackend]
 * @returns {boolean}
 */
export function shouldUseSystemGit(preferredBackend = GIT_BACKENDS.AUTO) {
    return resolveGitBackend(preferredBackend) === GIT_BACKENDS.SYSTEM;
}

/**
 * @param {string | undefined | null} [preferredBackend]
 * @param {unknown} [error]
 * @returns {boolean}
 */
export function canFallbackToBuiltinGit(preferredBackend = GIT_BACKENDS.AUTO, error = null) {
    const normalized = typeof preferredBackend === 'string' ? preferredBackend.trim().toLowerCase() : GIT_BACKENDS.AUTO;
    if (normalized === GIT_BACKENDS.SYSTEM) {
        return false;
    }

    return isGitUnavailableError(error);
}

/**
 * @typedef {object} GitCloneOptions
 * @property {number} [depth]
 * @property {string} [branch]
 */

const SUPPORTED_CLONE_OPTIONS = new Set(['depth', 'branch']);

/**
 * @param {GitCloneOptions} [options]
 * @returns {{ depth?: number, branch?: string }}
 */
function normalizeCloneOptions(options = {}) {
    for (const key of Object.keys(options)) {
        if (!SUPPORTED_CLONE_OPTIONS.has(key)) {
            throw new Error(`Unsupported clone option: ${key}`);
        }
    }
    return { depth: options.depth, branch: options.branch };
}

/**
 * @typedef {object} GitCommitInfo
 * @property {string} hash - Short hash (7 chars)
 * @property {string} fullHash - Full hash
 * @property {string} message - Commit message
 * @property {string} date - ISO date string
 */

/**
 * @typedef {object} GitClient
 * @property {'system' | 'builtin'} backend
 * @property {(url: string, localPath: string, options?: GitCloneOptions) => Promise<void>} clone
 * @property {(dir: string) => Promise<void>} init
 * @property {(dir: string, key: string, value: string) => Promise<void>} setConfig
 * @property {(dir: string) => Promise<void>} addAll
 * @property {(dir: string, message: string, author?: {name: string, email: string}) => Promise<boolean>} commitIfChanged
 * @property {(dir: string, maxCount?: number) => Promise<GitCommitInfo[]>} log
 * @property {(dir: string, hash: string) => Promise<void>} resetHard
 * @property {(dir: string, hash: string) => Promise<string>} diff
 */

const DEFAULT_AUTHOR = { name: 'CardApp Studio', email: 'studio@luker.local' };

/**
 * Recursively enumerate every regular file inside a working directory, skipping
 * the `.git` directory. Returns POSIX-style paths relative to `dir`, matching
 * how isomorphic-git addresses filepaths.
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function listWorkdirFiles(dir) {
    const out = [];
    async function walk(absDir, relPrefix) {
        const entries = await fs.promises.readdir(absDir, { withFileTypes: true });
        for (const entry of entries) {
            if (isGitMetadataSegment(entry.name)) continue;
            const absChild = path.join(absDir, entry.name);
            const relChild = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                await walk(absChild, relChild);
            } else if (entry.isFile() || entry.isSymbolicLink()) {
                out.push(relChild);
            }
        }
    }
    await walk(dir, '');
    return out;
}

/**
 * @param {string} dir
 * @returns {Promise<string | null>}
 */
async function resolveHeadOidOrNull(dir) {
    const nativeGit = getNativeGit();
    if (nativeGit) {
        return nativeGit.resolveHead(dir).oid ?? null;
    }
    try {
        const git = await loadIsomorphicGit();
        return await git.resolveRef({ fs, dir, ref: 'HEAD' });
    } catch {
        return null;
    }
}

/**
 * @param {{ backend?: string, config?: string[] }} [options] The config values are passed to the system git binary with -c.
 * @returns {GitClient}
 */
export function createGitClient(options = {}) {
    const backend = resolveGitBackend(options.backend);
    if (backend === GIT_BACKENDS.SYSTEM) {
        return new SimpleGitClient(options.config);
    }

    return new IsomorphicGitClient();
}

/**
 * @implements {GitClient}
 */
class SimpleGitClient {
    /**
     * @param {string[]} [config] Values for git's -c option
     */
    constructor(config = []) {
        this.backend = GIT_BACKENDS.SYSTEM;
        this.config = Array.isArray(config) ? config : [];
        this.git = simpleGit(createHardenedSimpleGitOptions({ config: this.config }));
    }

    /**
     * @param {string} dir
     */
    #forDir(dir) {
        return simpleGit(createHardenedSimpleGitOptions({ baseDir: dir, config: this.config }));
    }

    /**
     * @param {string} url
     * @param {string} localPath
     * @param {GitCloneOptions} [options]
     * @returns {Promise<void>}
     */
    async clone(url, localPath, options = {}) {
        if (typeof url !== 'string' || !url.trim() || url.trim().startsWith('-')) {
            throw new Error('Invalid git repository URL.');
        }

        const { depth, branch } = normalizeCloneOptions(options);
        if (branch !== undefined && (typeof branch !== 'string' || branch.trim().startsWith('-'))) {
            throw new Error('Invalid git branch name.');
        }

        /** @type {Record<string, any>} */
        const cloneOptions = {};

        if (depth !== undefined) {
            cloneOptions['--depth'] = depth;
            cloneOptions['--no-tags'] = null;
        }

        if (branch) {
            cloneOptions['--branch'] = branch;
        }

        cloneOptions['--config'] = 'core.symlinks=false';

        const proxyEnv = await buildProxyEnvForUrl(url);
        const gitInstance = proxyEnv ? simpleGit(createHardenedSimpleGitOptions({ config: this.config })).env(proxyEnv) : this.git;
        await gitInstance.clone(url, localPath, cloneOptions);
    }

    /** @param {string} dir */
    async init(dir) {
        await this.#forDir(dir).init();
    }

    /** @param {string} dir @param {string} key @param {string} value */
    async setConfig(dir, key, value) {
        await this.#forDir(dir).addConfig(key, value);
    }

    /** @param {string} dir */
    async addAll(dir) {
        await this.#forDir(dir).add('-A');
    }

    /**
     * Stage all changes and commit if there are any.
     * @param {string} dir
     * @param {string} message
     * @returns {Promise<boolean>} Whether a commit was made
     */
    async commitIfChanged(dir, message) {
        const sg = this.#forDir(dir);
        await sg.add('-A');
        const status = await sg.status();
        if (status.files.length === 0) return false;
        await sg.commit(message);
        return true;
    }

    /**
     * @param {string} dir
     * @param {number} [maxCount=50]
     * @returns {Promise<GitCommitInfo[]>}
     */
    async log(dir, maxCount = 50) {
        const sg = this.#forDir(dir);
        let log;
        try {
            log = await sg.log({ maxCount });
        } catch (err) {
            if (/does not have any commits yet/i.test(String(err?.message || err))) return [];
            throw err;
        }
        return log.all.map(entry => ({
            hash: entry.hash.substring(0, 7),
            fullHash: entry.hash,
            message: entry.message,
            date: entry.date,
        }));
    }

    /** @param {string} dir @param {string} hash */
    async resetHard(dir, hash) {
        const safeHash = assertValidGitCommitHash(hash);
        await this.#forDir(dir).reset(['--hard', safeHash]);
    }

    /**
     * @param {string} dir
     * @param {string} hash
     * @returns {Promise<string>}
     */
    async diff(dir, hash) {
        const safeHash = assertValidGitCommitHash(hash);
        const sg = this.#forDir(dir);
        return await sg.diff(['--no-ext-diff', '--no-textconv', `${safeHash}~1`, safeHash, '--'])
            .catch(() => sg.diff(['--no-ext-diff', '--no-textconv', safeHash, '--']));
    }
}

/**
 * FileSystem adapter for isomorphic-git that writes mode 120000 entries as plain files,
 * matching git's behavior when core.symlinks is false.
 */
export const noSymlinkFs = {
    ...fs,
    symlink: (target, file, typeOrCb, cb) => {
        const callback = typeof typeOrCb === 'function' ? typeOrCb : cb;
        fs.mkdir(path.dirname(file), { recursive: true }, (mkdirErr) => {
            if (mkdirErr) {
                callback(mkdirErr);
                return;
            }
            fs.writeFile(file, target, 'utf8', callback);
        });
    },
    promises: {
        ...fs.promises,
        symlink: async (target, file) => {
            await fs.promises.mkdir(path.dirname(file), { recursive: true });
            await fs.promises.writeFile(file, target, 'utf8');
        },
    },
};

/**
 * @implements {GitClient}
 */
class IsomorphicGitClient {
    constructor() {
        this.backend = GIT_BACKENDS.BUILTIN;
    }

    /**
     * @param {string} url
     * @param {string} localPath
     * @param {GitCloneOptions} [options]
     * @returns {Promise<void>}
     */
    async clone(url, localPath, options = {}) {
        const { depth, branch } = normalizeCloneOptions(options);
        const git = await loadIsomorphicGit();

        await git.clone({
            fs: noSymlinkFs,
            http,
            dir: localPath,
            url,
            depth,
            ref: branch,
            singleBranch: depth !== undefined || Boolean(branch),
            noTags: depth !== undefined,
        });
    }

    /** @param {string} dir */
    async init(dir) {
        const git = await loadIsomorphicGit();
        await git.init({ fs, dir });
    }

    /** @param {string} dir @param {string} key @param {string} value */
    async setConfig(dir, key, value) {
        const git = await loadIsomorphicGit();
        await git.setConfig({ fs, dir, path: key, value });
    }

    /** @param {string} dir */
    async addAll(dir) {
        const git = await loadIsomorphicGit();
        // git.statusMatrix follows the "racy git" optimization and may report a
        // file as unchanged when its size and second-precision mtime match the
        // index entry, even if the contents differ. Walk the workdir ourselves
        // and stage everything we find through git.add, then sweep the index for
        // entries whose backing file no longer exists.
        const files = await listWorkdirFiles(dir);
        // Every call rewrites the index, so stage in batches. A batch is read into memory at once.
        for (let i = 0; i < files.length; i += 10) {
            await git.add({ fs, dir, filepath: files.slice(i, i + 10) });
        }
        const tracked = new Set(files);
        for (const filepath of await git.listFiles({ fs, dir })) {
            if (!tracked.has(filepath)) {
                await git.remove({ fs, dir, filepath });
            }
        }
    }

    /**
     * @param {string} dir
     * @param {string} message
     * @param {{ name: string, email: string }} [author]
     * @returns {Promise<boolean>}
     */
    async commitIfChanged(dir, message, author = DEFAULT_AUTHOR) {
        const git = await loadIsomorphicGit();
        await this.addAll(dir);

        // statusMatrix is unreliable for change detection (see addAll above) so
        // we go directly to the source of truth — the git object database. Make
        // a real commit, then compare its tree against HEAD's prior tree. If
        // they match the index produced no semantic change; roll the branch
        // pointer back to the previous commit and leave the orphan object for
        // git gc to reclaim.
        const nativeGit = getNativeGit();
        let previousHeadOid = null;
        let previousTreeOid = null;
        if (nativeGit) {
            const inspected = nativeGit.inspectLocalRepo(dir);
            previousHeadOid = inspected.headOid;
            previousTreeOid = inspected.commit?.tree ?? null;
        } else {
            previousHeadOid = await resolveHeadOidOrNull(dir);
            previousTreeOid = previousHeadOid
                ? (await git.readCommit({ fs, dir, oid: previousHeadOid })).commit.tree
                : null;
        }

        const newOid = await git.commit({ fs, dir, message, author });
        const newCommit = await git.readCommit({ fs, dir, oid: newOid });
        if (previousTreeOid !== null && newCommit.commit.tree === previousTreeOid) {
            const branch = await git.currentBranch({ fs, dir, fullname: true });
            if (branch && previousHeadOid) {
                await git.writeRef({ fs, dir, ref: branch, value: previousHeadOid, force: true });
            }
            return false;
        }

        return true;
    }

    /**
     * @param {string} dir
     * @param {number} [maxCount=50]
     * @returns {Promise<GitCommitInfo[]>}
     */
    async log(dir, maxCount = 50) {
        const nativeGit = getNativeGit();
        if (nativeGit) {
            const commits = nativeGit.readLog(dir, maxCount);
            return commits.map(entry => ({
                hash: entry.oid.substring(0, 7),
                fullHash: entry.oid,
                message: entry.message.trim(),
                date: new Date(entry.authorTimestamp * 1000).toISOString(),
            }));
        }
        if (!(await resolveHeadOidOrNull(dir))) return [];
        const git = await loadIsomorphicGit();
        const commits = await git.log({ fs, dir, depth: maxCount });
        return commits.map(entry => ({
            hash: entry.oid.substring(0, 7),
            fullHash: entry.oid,
            message: entry.commit.message.trim(),
            date: new Date(entry.commit.author.timestamp * 1000).toISOString(),
        }));
    }

    /** @param {string} dir @param {string} hash */
    async resetHard(dir, hash) {
        const safeHash = assertValidGitCommitHash(hash);
        const git = await loadIsomorphicGit();
        await git.checkout({ fs: noSymlinkFs, dir, ref: safeHash, force: true });
        await git.writeRef({ fs, dir, ref: 'refs/heads/master', value: safeHash, force: true });
    }

    /**
     * @param {string} dir
     * @param {string} hash
     * @returns {Promise<string>}
     */
    async diff(dir, hash) {
        const safeHash = assertValidGitCommitHash(hash);
        try {
            const git = await loadIsomorphicGit();
            const commit = await git.readCommit({ fs, dir, oid: safeHash });
            const parentOid = commit.commit.parent[0];
            if (!parentOid) return '(initial commit)';
            const currentFiles = await git.listFiles({ fs, dir, ref: safeHash });
            const parentFiles = await git.listFiles({ fs, dir, ref: parentOid });
            const allFiles = new Set([...currentFiles, ...parentFiles]);
            const changes = [];
            for (const filepath of allFiles) {
                const curBlob = currentFiles.includes(filepath)
                    ? await git.readBlob({ fs, dir, oid: safeHash, filepath }).catch(() => null)
                    : null;
                const parBlob = parentFiles.includes(filepath)
                    ? await git.readBlob({ fs, dir, oid: parentOid, filepath }).catch(() => null)
                    : null;
                const curContent = curBlob ? new TextDecoder().decode(curBlob.blob) : '';
                const parContent = parBlob ? new TextDecoder().decode(parBlob.blob) : '';
                if (curContent !== parContent) {
                    if (!parBlob) changes.push(`+++ new file: ${filepath}`);
                    else if (!curBlob) changes.push(`--- deleted: ${filepath}`);
                    else changes.push(`~~~ modified: ${filepath}`);
                }
            }
            return changes.join('\n') || '(no changes)';
        } catch {
            return '(diff unavailable)';
        }
    }
}
