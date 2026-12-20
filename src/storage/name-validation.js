// Name validation for repo-bound endpoint inputs (themes / movingUI /
// quickReplies / worldinfo / presets save+create paths). These names round-trip
// across FS files and DB rows; the WorldInfoRepo `Foo.json` → `Foo.json.json`
// failure happened because the endpoint accepted a filename-shaped name and
// every layer below assumed it was a bare name. Validate at the boundary so
// the rest of the stack can trust the input.
//
// Two entry points with different scopes:
//   - assertSafeRepoNameShape: character / suffix / sanitize-filename checks
//     only. Engine put layer uses this as defense-in-depth: refuse to write a
//     name that would be silently rewritten by sanitize-filename (would corrupt
//     the round-trip) or that looks like a filename. It does NOT enforce the
//     128-byte length limit, because legacy pre-validation data written under
//     older builds may exceed 128 bytes; internal migrations (chat renameCharDir,
//     MigrationRunner.saveRaw, append/patch) must still be able to move that
//     data through the write path.
//   - assertSafeRepoName: shape + 128-byte length. Endpoints use this on
//     fresh user input so both FS and DB engines can store the value (the
//     limit is the MySQL/Postgres VARCHAR(128) PK width).
//
// Endpoints that READ or DELETE existing data should NOT call either — old
// names that fail validation must still be reachable so users can fetch and
// rename them.

import sanitizeFilename from 'sanitize-filename';

import { InvalidArgumentError } from './errors.js';

// downstream-limit(storage): MySQL and Postgres VARCHAR(128) primary key column width limit
export const MAX_NAME_LEN = 128;
const FORBIDDEN_SUFFIXES = ['.json', '.jsonl'];

// Shape-only check: trims, then rejects empty / dot-only / filename-shaped /
// character-unsafe names. Returns the canonical (trimmed) form. Engine put
// paths call this so pre-validation legacy names (which may exceed 128 bytes)
// still migrate/append/patch/rename, while a fresh write of `Foo/Bar` or
// `Foo.json` is still refused before it can silently corrupt storage.
//
// `extension` defaults to `.json` because file-backed repo records are stored
// with an extension (`<name>.json`, `<name>.jsonl`) where trailing dots before
// the extension (e.g. `Story....json`) are valid across Windows/POSIX/SQL.
// Pass `extension: ''` for extensionless directory names (`chat.charDir`) or
// dot-delimited namespaces where trailing dots remain forbidden.
export function assertSafeRepoNameShape(raw, { field = 'name', extension = '.json' } = {}) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) {
        throw new InvalidArgumentError(`${field} is required`);
    }
    if (/^\.+$/.test(trimmed)) {
        throw new InvalidArgumentError(`${field} must not consist solely of dots`);
    }
    for (const suffix of FORBIDDEN_SUFFIXES) {
        if (trimmed.toLowerCase().endsWith(suffix)) {
            throw new InvalidArgumentError(`${field} must not end with "${suffix}" (use the bare name without the extension)`);
        }
    }
    const candidate = extension ? `${trimmed}${extension}` : trimmed;
    const sanitized = sanitizeFilename(candidate);
    if (sanitized !== candidate) {
        const rewritten = extension && sanitized.endsWith(extension)
            ? sanitized.slice(0, -extension.length)
            : sanitized;
        throw new InvalidArgumentError(`${field} contains characters that cannot appear in a stored name (sanitize-filename would rewrite to "${rewritten}")`);
    }
    return trimmed;
}

// Full check: shape + 128-byte length. Endpoint boundary uses this so a fresh
// user-supplied name fits in the MySQL/Postgres VARCHAR(128) PK on both
// engines. Do NOT push this to the engine put layer — legacy data written
// before the length limit existed must still flow through save/append/patch/
// rename without hitting a 400.
export function assertSafeRepoName(raw, { field = 'name', extension = '.json' } = {}) {
    const trimmed = assertSafeRepoNameShape(raw, { field, extension });
    if (Buffer.byteLength(trimmed, 'utf8') > MAX_NAME_LEN) {
        throw new InvalidArgumentError(`${field} exceeds ${MAX_NAME_LEN} bytes`);
    }
    return trimmed;
}

/**
 * Storage key form of a chat file name: no .jsonl extension.
 * ChatRepo's storage layer pins .jsonl on writes via the storage key's `name`
 * field, so endpoints that receive a `file_name` from the frontend must
 * strip the extension before forwarding — otherwise a caller that includes
 * .jsonl produces X.jsonl.jsonl on disk, and the same chat gets two
 * disconnected sidecar tracks (one under base `X`, one under base `X.jsonl`).
 * @param {string} fileName Raw file name from request body.
 * @returns {string} Trimmed name without trailing .jsonl.
 */
export function stripJsonlExt(fileName) {
    let out = String(fileName ?? '').trim();
    while (/\.jsonl$/i.test(out)) {
        out = out.slice(0, -'.jsonl'.length);
    }
    return out;
}
