import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const BUILD_META_FILE = '.luker-build-meta.json';

/**
 * Normalizes a git revision string, shortening full 40-char SHAs to 9 chars.
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizeGitRevision(raw) {
    const trimmed = typeof raw === 'string' ? raw.trim() : String(raw || '').trim();
    if (!trimmed) {
        return null;
    }
    return /^[0-9a-f]{40}$/i.test(trimmed) ? trimmed.slice(0, 9) : trimmed;
}

/**
 * @param {string} repoRoot
 * @param {string[]} args
 * @param {typeof execFileSync} execFileSyncImpl
 * @returns {string | null}
 */
function readGitRevParse(repoRoot, args, execFileSyncImpl) {
    if (!repoRoot) {
        return null;
    }
    try {
        const output = execFileSyncImpl(
            'git',
            ['-C', repoRoot, 'rev-parse', ...args],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
        );
        const trimmed = String(output || '').trim();
        return trimmed || null;
    } catch {
        return null;
    }
}

/**
 * Resolves deterministic git build metadata (`{ gitRevision, gitBranch }`) for
 * packaged builds, honoring `LUKER_GIT_*` and GitHub Actions env variables
 * before falling back to local `git rev-parse`.
 * @param {string} repoRoot
 * @param {NodeJS.ProcessEnv} [env]
 * @param {typeof execFileSync} [execFileSyncImpl]
 * @returns {{ gitRevision: string | null, gitBranch: string | null }}
 */
export function resolveGitBuildMeta(repoRoot, env = process.env, execFileSyncImpl = execFileSync) {
    const envRevision = normalizeGitRevision(env?.LUKER_GIT_REVISION || env?.GITHUB_SHA || '');
    const envBranch = String(env?.LUKER_GIT_BRANCH || env?.GITHUB_REF_NAME || '').trim() || null;

    const gitRevision = envRevision || normalizeGitRevision(readGitRevParse(repoRoot, ['--short=9', 'HEAD'], execFileSyncImpl));
    const gitBranch = envBranch || readGitRevParse(repoRoot, ['--abbrev-ref', 'HEAD'], execFileSyncImpl);

    return {
        gitRevision,
        gitBranch,
    };
}

/**
 * Writes `.luker-build-meta.json` deterministically without timestamp keys.
 * @param {string} targetDir
 * @param {{ gitRevision: string | null, gitBranch: string | null }} meta
 * @returns {string}
 */
export function writeBuildMetaFile(targetDir, meta) {
    const payload = {
        gitRevision: meta?.gitRevision ?? null,
        gitBranch: meta?.gitBranch ?? null,
    };
    const filePath = path.join(targetDir, BUILD_META_FILE);
    fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    return filePath;
}
