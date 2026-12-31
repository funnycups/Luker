import fs from 'node:fs';
import path from 'node:path';

import { isGitMetadataSegment } from '../util.js';
import { isStagingEntryName } from '../sync/staging.js';

const SHA1_HEX_RE = /^[0-9a-f]{40}$/;
const LOOSE_OBJECT_RE = /^objects\/[0-9a-f]{2}\/[0-9a-f]{38}$/;
const PACK_FILE_RE = /^objects\/pack\/pack-[0-9a-f]{40}\.(?:pack|idx|rev)$/;
const ASCII_CONTROL_OR_WHITESPACE_RE = /[\x00-\x20\x7f]/;
const UNSAFE_REF_CHAR_RE = /[\x00-\x20\x7f~^:?*[\\"'`]/;
const PACKED_REFS_HEADER_RE = /^#\s*pack-refs with:[ -~]*$/;

/**
 * Validates a Git branch/ref name segment chain against git-check-ref-format
 * rules and option-injection guards.
 * @param {string} name Ref name suffix (e.g. `main` or `release/v1.0`)
 * @returns {boolean}
 */
export function isSafeGitBranchName(name) {
    if (typeof name !== 'string' || !name) {
        return false;
    }
    if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/')) {
        return false;
    }
    if (name.includes('//') || name.includes('..') || name.includes('@{') || name.endsWith('.')) {
        return false;
    }
    if (UNSAFE_REF_CHAR_RE.test(name)) {
        return false;
    }
    const segments = name.split('/');
    for (const seg of segments) {
        if (!seg || seg === '@' || seg === '.' || seg === '..' || seg.startsWith('.') || seg.endsWith('.lock')) {
            return false;
        }
    }
    return true;
}

/**
 * Validates that a Git remote URL uses HTTP or HTTPS with a valid hostname and
 * no control characters or whitespace.
 * @param {string} rawUrl Candidate remote URL
 * @returns {boolean}
 */
export function isSafeHttpRemoteUrl(rawUrl) {
    if (typeof rawUrl !== 'string') {
        return false;
    }
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.startsWith('-') || ASCII_CONTROL_OR_WHITESPACE_RE.test(trimmed)) {
        return false;
    }
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        return false;
    }
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
}

/**
 * Classifies a relative POSIX path inside an extension root directory
 * (`<extName>/...`).
 *
 * Security model:
 * - Paths with no Git metadata segments are `normal`.
 * - Only canonical lowercase `.git` directly under `<extName>/.git/...` is
 *   eligible; `.git` files (gitdir pointers), nested `.git` directories, case
 *   or trailing dot/space lookalikes (`.GIT`, `.git.`), hooks, modules, info,
 *   alternates, logs, and unknown files are `reject`.
 *
 * @param {string} relPosixPath Path relative to an extensions root directory
 * @returns {{ kind: 'normal' | 'reject' | 'head' | 'config' | 'binary' | 'packed_refs' | 'shallow' | 'ref', gitRelPath?: string }}
 */
export function classifyExtensionGitPath(relPosixPath) {
    if (typeof relPosixPath !== 'string' || !relPosixPath || relPosixPath.includes('\0')) {
        return { kind: 'reject' };
    }
    const normalized = relPosixPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized) {
        return { kind: 'reject' };
    }
    const parts = normalized.split('/');
    if (parts.some(part => !part || part === '.' || part === '..')) {
        return { kind: 'reject' };
    }

    const gitSegmentIndices = [];
    for (let i = 0; i < parts.length; i++) {
        if (isGitMetadataSegment(parts[i])) {
            gitSegmentIndices.push(i);
        }
    }

    if (gitSegmentIndices.length === 0) {
        return { kind: 'normal' };
    }

    // Must be a single canonical `.git` directory directly beneath `<extName>/`
    // and have at least one path segment inside `.git/`.
    if (gitSegmentIndices.length !== 1 || gitSegmentIndices[0] !== 1 || parts[1] !== '.git' || parts.length < 3) {
        return { kind: 'reject' };
    }

    const gitRelPath = parts.slice(2).join('/');
    switch (gitRelPath) {
        case 'HEAD':
            return { kind: 'head', gitRelPath };
        case 'config':
            return { kind: 'config', gitRelPath };
        case 'index':
            return { kind: 'binary', gitRelPath };
        case 'packed-refs':
            return { kind: 'packed_refs', gitRelPath };
        case 'shallow':
            return { kind: 'shallow', gitRelPath };
        default:
            break;
    }

    if (LOOSE_OBJECT_RE.test(gitRelPath) || PACK_FILE_RE.test(gitRelPath)) {
        return { kind: 'binary', gitRelPath };
    }

    if (gitRelPath.startsWith('refs/heads/')) {
        const branchName = gitRelPath.slice('refs/heads/'.length);
        return isSafeGitBranchName(branchName)
            ? { kind: 'ref', gitRelPath }
            : { kind: 'reject' };
    }

    if (gitRelPath.startsWith('refs/remotes/origin/')) {
        const remoteRefName = gitRelPath.slice('refs/remotes/origin/'.length);
        return (remoteRefName === 'HEAD' || isSafeGitBranchName(remoteRefName))
            ? { kind: 'ref', gitRelPath }
            : { kind: 'reject' };
    }

    return { kind: 'reject' };
}

/**
 * Extracts an unquoted Git config value from the right-hand side of `key = value`,
 * stripping trailing inline comments outside double quotes.
 * @param {string} rawValue Raw value text after `=`
 * @returns {string}
 */
function parseGitConfigValue(rawValue) {
    let out = '';
    let inQuotes = false;
    for (let i = 0; i < rawValue.length; i++) {
        const ch = rawValue[i];
        if (ch === '\\' && inQuotes && i + 1 < rawValue.length) {
            out += rawValue[++i];
            continue;
        }
        if (ch === '"') {
            inQuotes = !inQuotes;
            continue;
        }
        if (!inQuotes && (ch === '#' || ch === ';')) {
            break;
        }
        out += ch;
    }
    return out.trim();
}

/**
 * Parses a Git config file read-only, retains ONLY a validated `http(s)`
 * `remote.origin.url` and safe `[branch "<name>"]` tracking entries for
 * `origin`, and synthesizes a minimal safe `.git/config`.
 *
 * Returns `null` if no valid HTTP(S) `origin` URL is found or if any
 * `remote.origin.url` entry uses a disallowed protocol.
 *
 * @param {string} rawText Raw `.git/config` content
 * @returns {string | null}
 */
export function sanitizeGitConfig(rawText) {
    if (typeof rawText !== 'string' || !rawText || rawText.includes('\0')) {
        return null;
    }

    /** @type {{ type: 'remote_origin' } | { type: 'branch', name: string } | { type: 'other' }} */
    let currentSection = { type: 'other' };
    /** @type {string | null} */
    let originUrl = null;
    let sawInvalidOriginUrl = false;
    /** @type {Map<string, { remote?: string, merge?: string }>} */
    const branches = new Map();

    const lines = rawText.split(/\r?\n/);
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || line.startsWith(';')) {
            continue;
        }

        if (line.startsWith('[')) {
            const remoteOriginMatch = /^\[remote\s+"origin"\]\s*(?:[#;].*)?$/i.exec(line);
            if (remoteOriginMatch) {
                currentSection = { type: 'remote_origin' };
                continue;
            }
            const branchMatch = /^\[branch\s+"([^"\\\r\n]+)"\]\s*(?:[#;].*)?$/i.exec(line);
            if (branchMatch && isSafeGitBranchName(branchMatch[1])) {
                currentSection = { type: 'branch', name: branchMatch[1] };
                if (!branches.has(branchMatch[1])) {
                    branches.set(branchMatch[1], {});
                }
                continue;
            }
            currentSection = { type: 'other' };
            continue;
        }

        const eqIndex = line.indexOf('=');
        if (eqIndex <= 0) {
            continue;
        }
        const key = line.slice(0, eqIndex).trim().toLowerCase();
        const value = parseGitConfigValue(line.slice(eqIndex + 1));

        if (currentSection.type === 'remote_origin') {
            if (key === 'url') {
                if (!isSafeHttpRemoteUrl(value)) {
                    sawInvalidOriginUrl = true;
                } else {
                    originUrl = value;
                }
            }
        } else if (currentSection.type === 'branch') {
            const entry = branches.get(currentSection.name);
            if (!entry) {
                continue;
            }
            if (key === 'remote') {
                entry.remote = value === 'origin' ? 'origin' : undefined;
            } else if (key === 'merge') {
                if (value.startsWith('refs/heads/') && isSafeGitBranchName(value.slice('refs/heads/'.length))) {
                    entry.merge = value;
                } else {
                    entry.merge = undefined;
                }
            }
        }
    }

    if (sawInvalidOriginUrl || !originUrl) {
        return null;
    }

    const out = [
        '[core]',
        '\trepositoryformatversion = 0',
        '\tfilemode = false',
        '\tbare = false',
        '\tlogallrefupdates = false',
        '\tsymlinks = false',
        '[remote "origin"]',
        `\turl = ${originUrl}`,
        '\tfetch = +refs/heads/*:refs/remotes/origin/*',
    ];

    for (const [branchName, entry] of branches.entries()) {
        if (entry.remote === 'origin' && entry.merge) {
            out.push(`[branch "${branchName}"]`);
            out.push('\tremote = origin');
            out.push(`\tmerge = ${entry.merge}`);
        }
    }

    return `${out.join('\n')}\n`;
}

/**
 * Validates and normalizes `.git/HEAD` content.
 * @param {string} rawText Raw `HEAD` content
 * @returns {string | null}
 */
export function sanitizeGitHead(rawText) {
    if (typeof rawText !== 'string' || rawText.includes('\0')) {
        return null;
    }
    const line = rawText.replace(/(?:\r?\n)+$/, '');
    if (!line || /[\r\n]/.test(line)) {
        return null;
    }
    if (SHA1_HEX_RE.test(line)) {
        return `${line}\n`;
    }
    if (line.startsWith('ref: refs/heads/')) {
        const branchName = line.slice('ref: refs/heads/'.length);
        return isSafeGitBranchName(branchName) ? `ref: refs/heads/${branchName}\n` : null;
    }
    return null;
}

/**
 * Validates and normalizes a loose ref file under `refs/heads/` or `refs/remotes/origin/`.
 * @param {string} rawText Raw ref file content
 * @param {string} gitRelPath Relative path inside `.git/`
 * @returns {string | null}
 */
export function sanitizeGitRefFile(rawText, gitRelPath) {
    if (typeof rawText !== 'string' || rawText.includes('\0')) {
        return null;
    }
    const line = rawText.replace(/(?:\r?\n)+$/, '');
    if (!line || /[\r\n]/.test(line)) {
        return null;
    }
    if (SHA1_HEX_RE.test(line)) {
        return `${line}\n`;
    }
    if (gitRelPath === 'refs/remotes/origin/HEAD' && line.startsWith('ref: refs/remotes/origin/')) {
        const branchName = line.slice('ref: refs/remotes/origin/'.length);
        return isSafeGitBranchName(branchName) ? `ref: refs/remotes/origin/${branchName}\n` : null;
    }
    return null;
}

/**
 * Validates and normalizes `.git/packed-refs`.
 * @param {string} rawText Raw `packed-refs` content
 * @returns {string | null}
 */
export function sanitizeGitPackedRefs(rawText) {
    if (typeof rawText !== 'string' || rawText.includes('\0')) {
        return null;
    }
    const lines = rawText.split(/\r?\n/);
    while (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop();
    }
    /** @type {string[]} */
    const out = [];
    for (const rawLine of lines) {
        if (!rawLine) {
            return null;
        }
        if (rawLine.startsWith('#')) {
            const trimmed = rawLine.trimEnd();
            if (!PACKED_REFS_HEADER_RE.test(trimmed)) {
                return null;
            }
            out.push(trimmed);
            continue;
        }
        if (rawLine.startsWith('^')) {
            if (!SHA1_HEX_RE.test(rawLine.slice(1))) {
                return null;
            }
            out.push(rawLine);
            continue;
        }
        const match = /^([0-9a-f]{40}) (refs\/(?:heads|remotes\/origin|tags)\/(.+))$/.exec(rawLine);
        if (!match || !isSafeGitBranchName(match[3])) {
            return null;
        }
        out.push(`${match[1]} ${match[2]}`);
    }
    return out.length > 0 ? `${out.join('\n')}\n` : '';
}

/**
 * Validates and normalizes `.git/shallow`.
 * @param {string} rawText Raw `shallow` content
 * @returns {string | null}
 */
export function sanitizeGitShallow(rawText) {
    if (typeof rawText !== 'string' || rawText.includes('\0')) {
        return null;
    }
    const lines = rawText.split(/\r?\n/);
    while (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop();
    }
    if (lines.length === 0) {
        return null;
    }
    for (const line of lines) {
        if (!SHA1_HEX_RE.test(line)) {
            return null;
        }
    }
    return `${lines.join('\n')}\n`;
}

/**
 * Dispatches content sanitization for text Git metadata kinds.
 * @param {'config' | 'head' | 'ref' | 'packed_refs' | 'shallow'} kind Metadata entry kind
 * @param {string} rawText Raw entry text
 * @param {string} [gitRelPath] Relative path inside `.git/`
 * @returns {string | null}
 */
export function sanitizeGitEntryContent(kind, rawText, gitRelPath = '') {
    switch (kind) {
        case 'config':
            return sanitizeGitConfig(rawText);
        case 'head':
            return sanitizeGitHead(rawText);
        case 'ref':
            return sanitizeGitRefFile(rawText, gitRelPath);
        case 'packed_refs':
            return sanitizeGitPackedRefs(rawText);
        case 'shallow':
            return sanitizeGitShallow(rawText);
        default:
            throw new Error(`Unsupported git metadata sanitization kind: ${kind}`);
    }
}

/**
 * Returns true if any segment in `rawPath` is a non-canonical Git metadata
 * lookalike (`.GIT`, `.git.`, `.git `, etc.) rather than exact lowercase `.git`.
 * @param {string} rawPath Raw archive or filesystem path
 * @returns {boolean}
 */
export function hasNonCanonicalGitSegment(rawPath) {
    if (typeof rawPath !== 'string' || !rawPath) {
        return false;
    }
    return rawPath.split(/[\\/]+/).some(segment => isGitMetadataSegment(segment) && segment !== '.git');
}

/**
 * Appends an extensions directory (`extensions` or `globalExtensions`) to an
 * archiver instance, preserving only allowlisted and sanitized `.git/`
 * metadata for extensions that have a valid HTTP(S) `origin` remote.
 * Symlinks and all non-allowlisted Git files (hooks, modules, info, alternates,
 * logs, raw config directives) are excluded.
 *
 * @param {import('archiver').Archiver} archive Archiver instance
 * @param {string} rootDirectory Absolute extensions root directory
 * @param {string} archivePrefix POSIX prefix inside the archive
 */
export function appendExtensionDirectoryToArchive(archive, rootDirectory, archivePrefix) {
    const normalizedPrefix = String(archivePrefix || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const joinArchiveName = (relPosixPath) => (normalizedPrefix ? `${normalizedPrefix}/${relPosixPath}` : relPosixPath);

    const topEntries = fs.readdirSync(rootDirectory, { withFileTypes: true });
    for (const topEntry of topEntries) {
        if (topEntry.isSymbolicLink() || isGitMetadataSegment(topEntry.name) || isStagingEntryName(topEntry.name)) {
            continue;
        }
        const topFullPath = path.join(rootDirectory, topEntry.name);
        if (topEntry.isFile()) {
            archive.file(topFullPath, { name: joinArchiveName(topEntry.name) });
            continue;
        }
        if (!topEntry.isDirectory()) {
            continue;
        }

        // Pre-validate `<ext>/.git/config` so extensions without a valid HTTP(S)
        // origin do not emit partial or broken `.git/` metadata into the archive.
        let sanitizedConfig = null;
        const gitDirPath = path.join(topFullPath, '.git');
        const gitConfigPath = path.join(gitDirPath, 'config');
        try {
            const gitDirStat = fs.lstatSync(gitDirPath);
            if (gitDirStat.isDirectory() && !gitDirStat.isSymbolicLink()) {
                const configStat = fs.lstatSync(gitConfigPath);
                if (configStat.isFile() && !configStat.isSymbolicLink()) {
                    sanitizedConfig = sanitizeGitConfig(fs.readFileSync(gitConfigPath, 'utf8'));
                }
            }
        } catch (err) {
            if (err?.code !== 'ENOENT') {
                throw err;
            }
        }

        const walkExtension = (currentDir, relPrefix) => {
            const entries = fs.readdirSync(currentDir, { withFileTypes: true });
            for (const entry of entries) {
                if (entry.isSymbolicLink()) {
                    continue;
                }
                const fullPath = path.join(currentDir, entry.name);
                const relPosixPath = `${relPrefix}/${entry.name}`;
                if (entry.isDirectory()) {
                    if (isGitMetadataSegment(entry.name)) {
                        // Only descend into `<ext>/.git` at depth 1 when its config validated.
                        if (relPrefix === topEntry.name && entry.name === '.git' && sanitizedConfig) {
                            walkExtension(fullPath, relPosixPath);
                        }
                        continue;
                    }
                    walkExtension(fullPath, relPosixPath);
                    continue;
                }
                if (!entry.isFile()) {
                    continue;
                }

                const classification = classifyExtensionGitPath(relPosixPath);
                if (classification.kind === 'normal') {
                    archive.file(fullPath, { name: joinArchiveName(relPosixPath) });
                } else if (classification.kind === 'reject' || !sanitizedConfig) {
                    continue;
                } else if (classification.kind === 'config') {
                    archive.append(Buffer.from(sanitizedConfig, 'utf8'), { name: joinArchiveName(relPosixPath) });
                } else if (classification.kind === 'binary') {
                    archive.file(fullPath, { name: joinArchiveName(relPosixPath) });
                } else {
                    const rawText = fs.readFileSync(fullPath, 'utf8');
                    const sanitized = sanitizeGitEntryContent(classification.kind, rawText, classification.gitRelPath);
                    if (sanitized !== null) {
                        archive.append(Buffer.from(sanitized, 'utf8'), { name: joinArchiveName(relPosixPath) });
                    }
                }
            }
        };

        walkExtension(topFullPath, topEntry.name);
    }
}

// downstream-limit(storage): Git text metadata entries (HEAD, config, refs, packed-refs, shallow) are buffered into a single UTF-8 string for sanitization
export const GIT_METADATA_TEXT_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Reads a readable stream into a UTF-8 string while enforcing a streaming byte ceiling.
 * Destroys the stream immediately and rejects with a 413 error when the ceiling is exceeded.
 * @param {import('node:stream').Readable} stream Source stream
 * @param {number | { maxBytes?: number | null }} [options] Optional byte limit (defaults to `GIT_METADATA_TEXT_MAX_BYTES`; pass `Infinity` or `null` to disable)
 * @returns {Promise<string>}
 */
export function readStreamUtf8(stream, options = {}) {
    const rawLimit = typeof options === 'number' ? options : options?.maxBytes;
    let maxBytes;
    if (rawLimit === undefined) {
        maxBytes = GIT_METADATA_TEXT_MAX_BYTES;
    } else if (rawLimit === null || rawLimit === Infinity) {
        maxBytes = Infinity;
    } else if (typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 0) {
        maxBytes = rawLimit;
    } else {
        return Promise.reject(new RangeError(`Invalid maxBytes limit: ${rawLimit}`));
    }

    return new Promise((resolve, reject) => {
        let settled = false;
        let totalBytes = 0;
        /** @type {Buffer[]} */
        const chunks = [];

        const finishReject = (err) => {
            if (settled) return;
            settled = true;
            if (!stream.destroyed) {
                stream.destroy();
            }
            reject(err instanceof Error ? err : new Error(String(err)));
        };

        stream.on('data', (chunk) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > maxBytes) {
                const limitErr = Object.assign(
                    new Error(`Stream size exceeded limit of ${maxBytes} bytes`),
                    { code: 'STREAM_SIZE_LIMIT_EXCEEDED', status: 413, statusCode: 413 },
                );
                finishReject(limitErr);
                return;
            }
            chunks.push(buf);
        });
        stream.on('error', (err) => {
            finishReject(err);
        });
        stream.on('end', () => {
            if (settled) return;
            settled = true;
            resolve(Buffer.concat(chunks).toString('utf8'));
        });
    });
}
