// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const NPM_DEV_VERSION_RE = /^(\d+\.\d+\.\d+(?:-(?!0\.dev\.)[0-9A-Za-z.-]+)?)(?:-0)?\.dev\.(\d{8})\.(\d+)\.g([0-9a-f]{7,40})$/i;

/** @type {string | null} */
let cachedCliVersion = null;

/**
 * Read the local `luker-cli` package version from either the standalone
 * `@funnycups/luker-cli` package (`../package.json`) or the Luker repository
 * root (`../../package.json`).
 *
 * @returns {string}
 */
export function readCliPackageVersion() {
    if (cachedCliVersion !== null) {
        return cachedCliVersion;
    }
    const candidates = [
        path.resolve(MODULE_DIR, '..', 'package.json'),
        path.resolve(MODULE_DIR, '..', '..', 'package.json'),
    ];
    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
            if (typeof parsed?.version === 'string' && parsed.version.trim()) {
                cachedCliVersion = parsed.version.trim();
                return cachedCliVersion;
            }
        } catch {
            // Try next candidate
        }
    }
    cachedCliVersion = '0.0.0';
    return cachedCliVersion;
}

/**
 * Locate the built-in `luker-cli` harness `SKILL.md` shipped with this CLI.
 *
 * @returns {string}
 */
export function resolveHarnessSkillPath() {
    const candidates = [
        path.resolve(MODULE_DIR, '..', 'skills', 'luker-cli', 'SKILL.md'),
        path.resolve(MODULE_DIR, '..', '..', 'skills', 'luker-cli', 'SKILL.md'),
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    throw new Error(`Built-in luker-cli SKILL.md not found (checked: ${candidates.join(', ')})`);
}

/**
 * Resolve installation target paths for `luker-cli skill install`.
 *
 * @param {{ target?: string, customDir?: string, homeDir?: string, cwd?: string }} [opts]
 * @returns {Array<{ target: string, path: string }>}
 */
export function resolveSkillInstallTargets({ target = 'agents', customDir = '', homeDir = os.homedir(), cwd = process.cwd() } = {}) {
    if (customDir) {
        const resolved = path.resolve(customDir);
        const destFile = path.basename(resolved) === 'SKILL.md'
            ? resolved
            : path.join(resolved, 'luker-cli', 'SKILL.md');
        return [{ target: 'custom', path: destFile }];
    }
    const map = {
        agents: path.join(homeDir, '.agents', 'skills', 'luker-cli', 'SKILL.md'),
        claude: path.join(homeDir, '.claude', 'skills', 'luker-cli', 'SKILL.md'),
        codex: path.join(homeDir, '.codex', 'skills', 'luker-cli', 'SKILL.md'),
        opencode: path.join(homeDir, '.config', 'opencode', 'skills', 'luker-cli', 'SKILL.md'),
        project: path.join(cwd, '.agents', 'skills', 'luker-cli', 'SKILL.md'),
    };
    if (target === 'all') {
        const targets = [{ target: 'agents', path: map.agents }];
        const probeRoots = [
            { target: 'claude', root: path.join(homeDir, '.claude'), file: map.claude },
            { target: 'codex', root: path.join(homeDir, '.codex'), file: map.codex },
            { target: 'opencode', root: path.join(homeDir, '.config', 'opencode'), file: map.opencode },
        ];
        for (const item of probeRoots) {
            if (fs.existsSync(item.root)) {
                targets.push({ target: item.target, path: item.file });
            }
        }
        return targets;
    }
    if (!map[target]) {
        throw new Error(`Unsupported install target "${target}" (expected agents|claude|codex|opencode|project|all)`);
    }
    return [{ target, path: map[target] }];
}

function parseSemver(raw) {
    const clean = String(raw || '').trim().replace(/^v/i, '');
    const match = clean.match(/^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
    if (!match) return null;
    const core = match[1].split('.').map(Number);
    if (core.some((n) => !Number.isInteger(n) || n < 0)) return null;
    const prerelease = match[2]
        ? match[2]
            .split('.')
            .filter(Boolean)
            .map((id) => (/^\d+$/.test(id) ? Number(id) : id))
        : null;
    return { core, prerelease };
}

/**
 * Compare two SemVer strings (including prerelease tags like `-rc.2`).
 * Returns `-1`, `0`, `1`, or `null` if either version cannot be parsed.
 *
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1 | null}
 */
export function compareSemver(a, b) {
    const pa = parseSemver(a);
    const pb = parseSemver(b);
    if (!pa || !pb) return null;

    const maxCore = Math.max(pa.core.length, pb.core.length);
    for (let i = 0; i < maxCore; i += 1) {
        const av = pa.core[i] ?? 0;
        const bv = pb.core[i] ?? 0;
        if (av !== bv) return av > bv ? 1 : -1;
    }

    const left = pa.prerelease;
    const right = pb.prerelease;
    if (!left?.length && !right?.length) return 0;
    if (!left?.length) return 1;
    if (!right?.length) return -1;

    const maxPre = Math.max(left.length, right.length);
    for (let i = 0; i < maxPre; i += 1) {
        const av = left[i];
        const bv = right[i];
        if (av === undefined) return -1;
        if (bv === undefined) return 1;
        if (av === bv) continue;

        const aNum = typeof av === 'number';
        const bNum = typeof bv === 'number';
        if (aNum && bNum) return av > bv ? 1 : -1;
        if (aNum !== bNum) return aNum ? -1 : 1;

        const cmp = String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: 'base' });
        if (cmp !== 0) return cmp > 0 ? 1 : -1;
    }
    return 0;
}

/**
 * Return true when both versions are valid SemVer and `cliVersion < serverVersion`.
 *
 * @param {string | null | undefined} cliVersion
 * @param {string | null | undefined} serverVersion
 * @returns {boolean}
 */
export function isCliOlderThanServer(cliVersion, serverVersion) {
    if (!cliVersion || !serverVersion) return false;
    const cmp = compareSemver(cliVersion, serverVersion);
    return cmp !== null && cmp < 0;
}

function normalizeTextForCompare(text) {
    return String(text || '').replace(/\r\n/g, '\n');
}

/**
 * Inspect standard local harness directories for already-installed `luker-cli`
 * `SKILL.md` files and identify any whose content differs from the version
 * bundled with this CLI.
 *
 * @param {{ homeDir?: string, cwd?: string, skillPath?: string }} [opts]
 * @returns {{ installed: Array<{ target: string, path: string }>, outdated: Array<{ target: string, path: string }> }}
 */
export function inspectInstalledSkills({ homeDir = os.homedir(), cwd = process.cwd(), skillPath = '' } = {}) {
    const resolvedSkillPath = skillPath || resolveHarnessSkillPath();
    const expectedContent = normalizeTextForCompare(fs.readFileSync(resolvedSkillPath, 'utf8'));

    const candidates = [
        { target: 'agents', path: path.join(homeDir, '.agents', 'skills', 'luker-cli', 'SKILL.md') },
        { target: 'claude', path: path.join(homeDir, '.claude', 'skills', 'luker-cli', 'SKILL.md') },
        { target: 'codex', path: path.join(homeDir, '.codex', 'skills', 'luker-cli', 'SKILL.md') },
        { target: 'opencode', path: path.join(homeDir, '.config', 'opencode', 'skills', 'luker-cli', 'SKILL.md') },
        { target: 'project', path: path.join(cwd, '.agents', 'skills', 'luker-cli', 'SKILL.md') },
    ];

    const seenPaths = new Set();
    const installed = [];
    const outdated = [];

    for (const item of candidates) {
        const canonical = path.resolve(item.path);
        if (seenPaths.has(canonical)) continue;
        seenPaths.add(canonical);

        let existingContent;
        try {
            existingContent = fs.readFileSync(canonical, 'utf8');
        } catch (err) {
            if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
                continue;
            }
            throw err;
        }
        const entry = { target: item.target, path: canonical };
        installed.push(entry);
        if (normalizeTextForCompare(existingContent) !== expectedContent) {
            outdated.push(entry);
        }
    }

    return { installed, outdated };
}

/**
 * Check whether update notices are suppressed via `LUKER_NO_UPDATE_NOTICE`.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function isUpdateNoticeDisabled(env = process.env) {
    const raw = String(env?.LUKER_NO_UPDATE_NOTICE || '').trim().toLowerCase();
    return raw === '1' || raw === 'true' || raw === 'yes';
}

function formatSkillUpdateCommand(outdatedSkills) {
    const globalTargets = outdatedSkills.filter((s) => s.target !== 'project');
    const hasProject = outdatedSkills.some((s) => s.target === 'project');
    const commands = [];
    if (globalTargets.length === 1) {
        commands.push(`luker-cli skill install --target ${globalTargets[0].target}`);
    } else if (globalTargets.length > 1) {
        commands.push('luker-cli skill install --target all');
    }
    if (hasProject) {
        commands.push('luker-cli skill install --target project');
    }
    return commands.join(' && ');
}

/**
 * Resolve the matching npm install command for a target Luker server version
 * so prerelease (`@rc`, `@beta`, ...) and rolling `@dev` snapshot servers do
 * not advise downgrading to `@latest`.
 *
 * @param {string | null | undefined} serverVersion
 * @returns {string}
 */
export function resolveCliInstallCommand(serverVersion) {
    const raw = String(serverVersion || '').trim();
    if (!raw) {
        return 'npm i -g @funnycups/luker-cli';
    }
    if (NPM_DEV_VERSION_RE.test(raw)) {
        return 'npm i -g @funnycups/luker-cli@dev';
    }
    const parsed = parseSemver(raw);
    if (!parsed?.prerelease?.length) {
        return 'npm i -g @funnycups/luker-cli';
    }
    const leading = String(parsed.prerelease[0] ?? '').trim();
    const distTag = (!leading || /^\d+$/.test(leading)) ? 'next' : leading.toLowerCase();
    return `npm i -g @funnycups/luker-cli@${distTag}`;
}

/**
 * Build concise, actionable stderr notice lines when the local CLI is older
 * than the connected server or when installed harness skills are outdated.
 *
 * @param {{
 *   cliVersion?: string | null,
 *   serverVersion?: string | null,
 *   outdatedSkills?: Array<{ target: string, path: string }>,
 *   onError?: boolean,
 * }} [opts]
 * @returns {string[]}
 */
export function formatUpdateNotices({ cliVersion = null, serverVersion = null, outdatedSkills = [], onError = false } = {}) {
    const lines = [];
    if (isCliOlderThanServer(cliVersion, serverVersion)) {
        const installCmd = resolveCliInstallCommand(serverVersion);
        lines.push(
            onError
                ? `Hint: luker-cli ${cliVersion} is older than Luker server ${serverVersion}; updating may resolve this error: ${installCmd}`
                : `Notice: luker-cli ${cliVersion} is older than Luker server ${serverVersion}. Update with: ${installCmd}`,
        );
    }
    if (Array.isArray(outdatedSkills) && outdatedSkills.length > 0) {
        const paths = outdatedSkills.map((s) => s.path).join(', ');
        const cmd = formatSkillUpdateCommand(outdatedSkills);
        lines.push(
            onError
                ? `Hint: Installed luker-cli skill is outdated (${paths}); update with: ${cmd}`
                : `Notice: Installed luker-cli skill is outdated (${paths}). Update with: ${cmd}`,
        );
    }
    return lines;
}
