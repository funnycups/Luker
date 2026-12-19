import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { sync as commandExistsSync } from 'command-exists';
import isDocker from 'is-docker';
import { CheckRepoActions, default as simpleGit } from 'simple-git';

import { serverDirectory } from '../server-directory.js';
import { compareSemver } from '../semver.js';
import { parseNpmDevVersion } from '../../public/scripts/util/version-display.js';
import { detectNpmGlobalPrefix, resolveGitRemoteAndDefaultBranch } from './version-detect.js';

const SEMVER_TAG_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Normalizes a git revision string, shortening full 40-char SHAs to the
 * 9-char short revision length used by git in this repository.
 * @param {unknown} raw
 * @returns {string | null}
 */
function normalizeGitRevision(raw) {
    const trimmed = typeof raw === 'string' ? raw.trim() : String(raw || '').trim();
    if (!trimmed) {
        return null;
    }
    return /^[0-9a-f]{40}$/i.test(trimmed) ? trimmed.slice(0, 9) : trimmed;
}

/**
 * Picks the highest SemVer tag from `git tag --points-at HEAD` output.
 * @param {string} rawTagList
 * @returns {string | null}
 */
function selectHighestSemverTag(rawTagList) {
    const candidates = String(rawTagList || '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(tag => SEMVER_TAG_RE.test(tag));
    if (candidates.length === 0) {
        return null;
    }
    candidates.sort((a, b) => compareSemver(b, a));
    return candidates[0];
}

/**
 * Reads optional git metadata injected at container build time via environment
 * variables when `.git` is unavailable. Full 40-char SHAs are normalized to
 * the 9-char short revision length used by git in this repository.
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @returns {{ gitRevision: string | null, gitBranch: string | null }}
 */
export function resolveEnvGitMetadata(env = process.env) {
    const gitRevision = normalizeGitRevision(env?.LUKER_GIT_REVISION || '');
    const gitBranch = String(env?.LUKER_GIT_BRANCH || '').trim() || null;
    return { gitRevision, gitBranch };
}

/**
 * Reads baked `.luker-build-meta.json` produced by packaged builds when `.git`
 * is unavailable. Full 40-char SHAs are normalized to 9 chars.
 * @param {string} [dir=serverDirectory]
 * @returns {{ gitRevision: string | null, gitBranch: string | null }}
 */
export function resolveBuildMetadata(dir = serverDirectory) {
    if (!dir) {
        return { gitRevision: null, gitBranch: null };
    }
    try {
        const metaPath = path.join(dir, '.luker-build-meta.json');
        if (!fs.existsSync(metaPath)) {
            return { gitRevision: null, gitBranch: null };
        }
        const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        const gitRevision = typeof parsed?.gitRevision === 'string'
            ? normalizeGitRevision(parsed.gitRevision)
            : null;
        const gitBranch = typeof parsed?.gitBranch === 'string'
            ? (parsed.gitBranch.trim() || null)
            : null;
        return { gitRevision, gitBranch };
    } catch {
        return { gitRevision: null, gitBranch: null };
    }
}

/**
 * Returns the version of the running instance. Get the version from package.json and git metadata.
 * Also returns the agent string for the Horde API.
 * `pkgVersion` keeps the SillyTavern contract third-party code reads from /version: it is the
 * SillyTavern compatibility version, not the fork version. The fork version is `lukerVersion`.
 * Performs only local reads; use checkRemoteVersion() for the upstream tag comparison.
 * Does not read config.yaml, so it is safe to call before setConfigFilePath(), e.g. from webpack.config.js.
 * @param {{ baseDir?: string, env?: NodeJS.ProcessEnv, isDockerRuntime?: boolean }} [options]
 * @returns {Promise<{agent: string, compatAgent: string, stCompatVersion: string, pkgVersion: string, lukerVersion: string, packageName: string | null, gitRevision: string | null, gitBranch: string | null, commitDate: string | null, isDocker: boolean, isNpmPackage: boolean, isGitRepo: boolean, gitTag: string | null, defaultBranch: string | null, gitManageable: boolean, deploymentKind: 'docker' | 'git' | 'npm' | 'packaged'}>} Version info object
 */
export async function getVersion({ baseDir = serverDirectory, env = process.env, isDockerRuntime = isDocker() } = {}) {
    let lukerVersion = 'UNKNOWN';
    let packageName = null;
    let gitRevision = null;
    let gitBranch = null;
    let commitDate = null;
    let isGitRepo = false;
    let gitTag = null;
    let defaultBranch = null;

    try {
        const pkgJson = JSON.parse(fs.readFileSync(path.join(baseDir, 'package.json'), 'utf8'));
        lukerVersion = pkgJson.version;
        packageName = typeof pkgJson.name === 'string' ? pkgJson.name : null;
        if (commandExistsSync('git')) {
            const git = simpleGit({ baseDir });
            try {
                isGitRepo = await git.checkIsRepo(CheckRepoActions.IS_REPO_ROOT);
                if (!isGitRepo && await git.checkIsRepo(CheckRepoActions.TREE)) {
                    const toplevel = String(await git.revparse(['--show-toplevel']) || '').trim();
                    if (toplevel && fs.realpathSync(toplevel) === fs.realpathSync(baseDir)) {
                        isGitRepo = true;
                    }
                }
            } catch {
                isGitRepo = false;
            }

            if (isGitRepo) {
                try {
                    gitRevision = (await git.revparse(['--short', 'HEAD'])).trim() || null;
                    try {
                        const headRef = (await git.raw(['symbolic-ref', 'HEAD'])).trim();
                        gitBranch = headRef.startsWith('refs/heads/')
                            ? (headRef.slice('refs/heads/'.length) || 'HEAD')
                            : (headRef || 'HEAD');
                    } catch {
                        gitBranch = gitRevision ? 'HEAD' : null;
                    }
                    commitDate = gitRevision ? await git.show(['-s', '--format=%ci', gitRevision]) : null;
                } catch {
                    // Unborn HEAD or missing commit metadata. Continue with partial git identity.
                }

                try {
                    const rawTags = await git.raw(['tag', '--points-at', 'HEAD']);
                    gitTag = selectHighestSemverTag(rawTags);
                } catch {
                    gitTag = null;
                }

                try {
                    const resolvedGit = await resolveGitRemoteAndDefaultBranch(git, {
                        currentBranch: gitBranch,
                        repositoryField: pkgJson?.repository,
                    });
                    defaultBranch = resolvedGit.defaultBranch;
                } catch {
                    defaultBranch = 'release';
                }
            }
        }
    } catch {
        // suppress exception
    }

    if (!gitRevision || !gitBranch) {
        const envMeta = resolveEnvGitMetadata(env);
        if (!gitRevision) gitRevision = envMeta.gitRevision;
        if (!gitBranch) gitBranch = envMeta.gitBranch;
    }

    if (!isGitRepo && (!gitRevision || !gitBranch)) {
        const buildMeta = resolveBuildMetadata(baseDir);
        if (!gitRevision) gitRevision = buildMeta.gitRevision;
        if (!gitBranch) gitBranch = buildMeta.gitBranch;
    }

    if (!isGitRepo && (!gitRevision || !gitBranch)) {
        const devMeta = parseNpmDevVersion(lukerVersion);
        if (devMeta) {
            if (!gitRevision) gitRevision = normalizeGitRevision(devMeta.sha);
            if (!gitBranch) gitBranch = 'dev';
        }
    }

    const stCompatVersion = String(env?.LUKER_ST_COMPAT_VERSION || '1.19.1').trim() || '1.19.1';
    const agent = `Luker:${lukerVersion}:Cohee#1207`;
    const compatAgent = `Luker:${stCompatVersion}:Cohee#1207`;
    const isNpmPackage = !isDockerRuntime
        && !isGitRepo
        && (Boolean(detectNpmGlobalPrefix(baseDir, packageName)) || globalThis.FORCE_GLOBAL_MODE === true);
    const gitManageable = !isDockerRuntime && isGitRepo;
    const deploymentKind = isDockerRuntime
        ? 'docker'
        : isGitRepo
            ? 'git'
            : isNpmPackage
                ? 'npm'
                : 'packaged';

    return {
        agent,
        compatAgent,
        stCompatVersion,
        pkgVersion: stCompatVersion,
        lukerVersion,
        packageName,
        gitRevision,
        gitBranch,
        commitDate: commitDate?.trim() ?? null,
        isDocker: isDockerRuntime,
        isNpmPackage,
        isGitRepo,
        gitTag,
        defaultBranch,
        gitManageable,
        deploymentKind,
    };
}
