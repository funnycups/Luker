// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';

import * as Diff from 'diff';
import mime from 'mime-types';

import { dirnameVfs, normalizeVfsPath, splitVfsPath } from './vfs/path-utils.js';

// downstream-limit(protocol): default wb_read page window (300 lines) keeping single read calls bounded within model context
const DEFAULT_READ_LINE_LIMIT = 300;
// Structural binary-probe prefix window (8 KiB) for NUL-byte inspection prior to UTF-8 decoding
const BINARY_PROBE_WINDOW = 8192;

// Structural snippet context half-window (characters left and right of anchor hit)
const SNIPPET_HALF_WINDOW = 80;
// Structural prefix probe length for long-anchor divergence diagnostics
const PROBE_PREFIX_LEN = 40;

function extractSnippet(text, at) {
    const start = Math.max(0, at - SNIPPET_HALF_WINDOW);
    const end = text.length < at + SNIPPET_HALF_WINDOW ? text.length : at + SNIPPET_HALF_WINDOW;
    return { at, current: text.slice(start, end) };
}

function tryTrimTrailingMatch(current, oldString) {
    const rtrim = (s) => s.split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n');
    const currentTrimmed = rtrim(current);
    const oldTrimmed = rtrim(oldString);
    if (currentTrimmed === current && oldTrimmed === oldString) {
        return null;
    }
    const idx = currentTrimmed.indexOf(oldTrimmed);
    return idx === -1 ? null : idx;
}

function tryDedentMatch(current, oldString) {
    const oldLines = oldString.split('\n');
    if (oldLines.length < 2) return null;
    const candidates = ['\t', ' ', '  ', '    ', '      ', '        '];
    for (const prefix of candidates) {
        const prepended = oldLines.map((l) => prefix + l).join('\n');
        const idx = current.indexOf(prepended);
        if (idx !== -1) {
            return { at: idx, prefix };
        }
    }
    return null;
}

function tryNormalizedWhitespaceMatch(current, oldString) {
    const normalize = (s) => s.replace(/\s+/g, ' ').trim();
    const currentNorm = normalize(current);
    const oldNorm = normalize(oldString);
    if (!oldNorm) return null;
    const idx = currentNorm.indexOf(oldNorm);
    if (idx === -1) return null;
    return currentNorm.length > 0
        ? Math.floor((idx / currentNorm.length) * current.length)
        : 0;
}

/**
 * Diagnose why an exact-match anchor failed to match without mutating state.
 *
 * @param {string} current
 * @param {string} oldString
 * @returns {{ kind: string, note: string, snippets: Array<{ at: number, current: string }> }}
 */
export function diagnoseAnchorMiss(current, oldString) {
    if (!oldString) {
        return {
            kind: 'no_similar',
            note: 'Empty old_string cannot be diagnosed.',
            snippets: [],
        };
    }

    const trimIdx = tryTrimTrailingMatch(current, oldString);
    if (trimIdx !== null) {
        return {
            kind: 'whitespace_drift',
            note: 'Trailing whitespace differs between old_string and the live file; re-read to see exact trailing spaces per line.',
            snippets: [extractSnippet(current, trimIdx)],
        };
    }

    const dedent = tryDedentMatch(current, oldString);
    if (dedent) {
        const prefixDesc = dedent.prefix === '\t' ? '1 tab' : `${dedent.prefix.length} space(s)`;
        return {
            kind: 'whitespace_drift',
            note: `old_string appears dedented by ${prefixDesc} relative to the live file at char ${dedent.at}. Re-read the target lines to get exact indentation.`,
            snippets: [extractSnippet(current, dedent.at)],
        };
    }

    const normAt = tryNormalizedWhitespaceMatch(current, oldString);
    if (normAt !== null) {
        return {
            kind: 'similar_snippet',
            note: `A whitespace-normalized substring matched near char ${normAt}; spacing or punctuation differs from old_string.`,
            snippets: [extractSnippet(current, normAt)],
        };
    }

    if (oldString.length >= PROBE_PREFIX_LEN) {
        const probe = oldString.slice(0, PROBE_PREFIX_LEN);
        const hits = [];
        let from = 0;
        while (true) {
            const idx = current.indexOf(probe, from);
            if (idx === -1) break;
            hits.push(extractSnippet(current, idx));
            from = idx + probe.length;
        }
        if (hits.length > 0) {
            return {
                kind: 'similar_snippet',
                note: `The first ${PROBE_PREFIX_LEN} characters of old_string matched ${hits.length} time(s); the remaining text diverges. Re-read the target file.`,
                snippets: hits,
            };
        }
    }

    return {
        kind: 'no_similar',
        note: 'No recognizable overlap between old_string and the live file. Re-read the file via wb_read.',
        snippets: [],
    };
}

// downstream-limit(protocol): single tool-response context window budget (1 MiB) above which full-file replace_all edits omit retaining a duplicate copy for inline unified diff
const INLINE_REPLACE_ALL_DIFF_MAX_BYTES = 1024 * 1024;
// downstream-limit(protocol): bounded Myers edit-distance budget (4000 line ops) preventing quadratic diff stall on massive multi-line edits
const INLINE_DIFF_MAX_EDIT_LENGTH = 4000;

function countMatchOccurrences(haystack, needle) {
    let count = 0;
    let firstIndex = -1;
    let from = 0;
    while (true) {
        const idx = haystack.indexOf(needle, from);
        if (idx === -1) break;
        if (count === 0) firstIndex = idx;
        count += 1;
        from = idx + needle.length;
    }
    return { count, firstIndex };
}

function findMatchLineNumbers(haystack, needle) {
    const lines = [];
    let from = 0;
    let scanPos = 0;
    let line = 1;
    while (true) {
        const idx = haystack.indexOf(needle, from);
        if (idx === -1) break;
        while (scanPos < idx) {
            if (haystack.charCodeAt(scanPos) === 10) line += 1;
            scanPos += 1;
        }
        lines.push(line);
        from = idx + needle.length;
    }
    return lines;
}

function replaceAllOccurrences(haystack, needle, replacement, matchCount) {
    if (needle === replacement || matchCount === 0) {
        return haystack;
    }
    if (typeof haystack.isWellFormed === 'function'
        && haystack.isWellFormed()
        && needle.isWellFormed()
        && replacement.isWellFormed()) {
        const src = Buffer.from(haystack, 'utf8');
        const needleBuf = Buffer.from(needle, 'utf8');
        const replBuf = Buffer.from(replacement, 'utf8');
        const outByteLength = src.length + matchCount * (replBuf.length - needleBuf.length);
        const dst = Buffer.allocUnsafe(outByteLength);

        if (needleBuf.length === 1) {
            const nb = needleBuf[0];
            if (replBuf.length === 1) {
                const rb = replBuf[0];
                for (let i = 0; i < src.length; i += 1) {
                    dst[i] = src[i] === nb ? rb : src[i];
                }
            } else {
                const rLen = replBuf.length;
                let dstPos = 0;
                for (let i = 0; i < src.length; i += 1) {
                    if (src[i] === nb) {
                        for (let j = 0; j < rLen; j += 1) {
                            dst[dstPos++] = replBuf[j];
                        }
                    } else {
                        dst[dstPos++] = src[i];
                    }
                }
            }
        } else {
            let srcPos = 0;
            let dstPos = 0;
            while (true) {
                const idx = src.indexOf(needleBuf, srcPos);
                if (idx === -1) {
                    src.copy(dst, dstPos, srcPos);
                    break;
                }
                if (idx > srcPos) {
                    src.copy(dst, dstPos, srcPos, idx);
                    dstPos += idx - srcPos;
                }
                if (replBuf.length > 0) {
                    replBuf.copy(dst, dstPos);
                    dstPos += replBuf.length;
                }
                srcPos = idx + needleBuf.length;
            }
        }
        return dst.toString('utf8');
    }
    return haystack.replaceAll(needle, () => replacement);
}

function detectUtf16Bom(buf) {
    if (!buf || buf.byteLength < 2) return null;
    if (buf[0] === 0xff && buf[1] === 0xfe) {
        if (buf.byteLength >= 4 && buf[2] === 0x00 && buf[3] === 0x00) {
            return null;
        }
        return 'utf-16le';
    }
    if (buf[0] === 0xfe && buf[1] === 0xff) {
        return 'utf-16be';
    }
    return null;
}

function hasBinaryMagicHeader(buf) {
    if (buf.byteLength >= 5 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46 && buf[4] === 0x2d) {
        return true; // %PDF-
    }
    if (buf.byteLength >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
        && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
        return true; // PNG
    }
    if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        return true; // JPEG
    }
    if (buf.byteLength >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)) {
        return true; // ZIP / OOXML / ODF / EPUB
    }
    if (buf.byteLength >= 8 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0
        && buf[4] === 0xa1 && buf[5] === 0xb1 && buf[6] === 0x1a && buf[7] === 0xe1) {
        return true; // OLE2 Office container
    }
    return false;
}

function isBinaryBuffer(buf) {
    if (!buf || buf.byteLength === 0) return false;
    if (detectUtf16Bom(buf)) return false;
    if (hasBinaryMagicHeader(buf)) return true;
    const probe = buf.byteLength > BINARY_PROBE_WINDOW ? buf.subarray(0, BINARY_PROBE_WINDOW) : buf;
    for (let i = 0; i < probe.byteLength; i += 1) {
        if (probe[i] === 0x00) {
            return true;
        }
    }
    return false;
}

/**
 * Read a slice of a VFS file formatted with 1-based line numbers (`123 | line`).
 * Binary files return structured metadata instead of garbled UTF-8 text.
 *
 * @param {import('just-bash').IFileSystem} vfs
 * @param {{ path: string, offset?: number, limit?: number }} options
 * @returns {Promise<{ path: string, offset: number, limit: number, totalLines: number, content: string, binary?: boolean, bytes?: number, mime?: string }>}
 */
export async function readVfsLines(vfs, { path: rawPath, offset = 1, limit = DEFAULT_READ_LINE_LIMIT } = {}) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
        throw new TypeError('readVfsLines: path must be a non-empty string');
    }
    const normalizedPath = normalizeVfsPath(rawPath);
    const safeOffset = Math.max(1, Math.floor(Number(offset) || 1));
    const safeLimit = Math.max(1, Math.floor(Number(limit) || DEFAULT_READ_LINE_LIMIT));

    let raw;
    if (typeof vfs.readFileBuffer === 'function') {
        const buf = await vfs.readFileBuffer(normalizedPath);
        if (isBinaryBuffer(buf)) {
            const detectedMime = String(mime.lookup(normalizedPath) || 'application/octet-stream');
            return {
                path: normalizedPath,
                binary: true,
                bytes: buf.byteLength,
                mime: detectedMime,
                offset: safeOffset,
                limit: safeLimit,
                totalLines: 0,
                content: `[Binary file: ${normalizedPath} (${buf.byteLength} bytes, ${detectedMime}). Cannot be displayed as UTF-8 text lines.]`,
            };
        }
        const utf16Encoding = detectUtf16Bom(buf);
        if (utf16Encoding) {
            raw = new TextDecoder(utf16Encoding).decode(buf.subarray(2));
        } else {
            raw = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString('utf8');
        }
    } else {
        raw = await vfs.readFile(normalizedPath, 'utf8');
    }

    if (raw.length === 0) {
        return {
            path: normalizedPath,
            offset: safeOffset,
            limit: safeLimit,
            totalLines: 0,
            content: '',
        };
    }

    const body = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
    const lines = body.split('\n');
    const totalLines = lines.length;
    const startIdx = safeOffset - 1;
    const slice = lines.slice(startIdx, startIdx + safeLimit);
    const content = slice.map((line, i) => `${safeOffset + i} | ${line}`).join('\n');

    return {
        path: normalizedPath,
        offset: safeOffset,
        limit: safeLimit,
        totalLines,
        content,
    };
}

/**
 * Perform exact-anchor replacement(s) on a VFS file with atomic batch validation,
 * structured anchor-miss diagnostics, and unified snippet diff output.
 *
 * @param {import('just-bash').IFileSystem} vfs
 * @param {{
 *   path: string,
 *   old_string?: string,
 *   new_string?: string,
 *   replace_all?: boolean,
 *   edits?: Array<{ old_string: string, new_string: string, replace_all?: boolean }>,
 * }} options
 * @returns {Promise<{
 *   ok: boolean,
 *   path: string,
 *   replacements?: number,
 *   snippetDiff?: string,
 *   error?: string,
 *   diagnosis?: object,
 * }>}
 */
export async function editVfsFile(vfs, {
    path: rawPath,
    old_string,
    new_string,
    replace_all = false,
    edits,
} = {}) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
        throw new TypeError('editVfsFile: path must be a non-empty string');
    }
    const normalizedPath = normalizeVfsPath(rawPath);

    const ops = Array.isArray(edits) && edits.length > 0
        ? edits
        : [{ old_string, new_string, replace_all }];

    for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        if (!op || typeof op.old_string !== 'string' || op.old_string.length === 0) {
            return {
                ok: false,
                path: normalizedPath,
                error: `invalid_args: edit[${i}].old_string must be a non-empty string`,
            };
        }
        if (typeof op.new_string !== 'string') {
            return {
                ok: false,
                path: normalizedPath,
                error: `invalid_args: edit[${i}].new_string must be a string`,
            };
        }
    }

    const hasReplaceAll = ops.some((op) => Boolean(op.replace_all));

    const runEdit = async () => {
        let working = await vfs.readFile(normalizedPath, 'utf8');
        const originalBytes = Buffer.byteLength(working, 'utf8');
        const retainOriginalForDiff = !(hasReplaceAll && originalBytes > INLINE_REPLACE_ALL_DIFF_MAX_BYTES);
        let originalForDiff = retainOriginalForDiff ? working : null;
        let totalReplacements = 0;

        for (let i = 0; i < ops.length; i++) {
            const { old_string: oldStr, new_string: newStr, replace_all: replaceAll = false } = ops[i];
            const { count, firstIndex } = countMatchOccurrences(working, oldStr);

            if (count === 0) {
                return {
                    ok: false,
                    path: normalizedPath,
                    error: `not_found: edit[${i}] old_string did not match target file`,
                    diagnosis: diagnoseAnchorMiss(working, oldStr),
                };
            }

            if (count > 1 && !replaceAll) {
                const lines = findMatchLineNumbers(working, oldStr);
                return {
                    ok: false,
                    path: normalizedPath,
                    error: `multiple_matches: edit[${i}] old_string matched ${count} times (lines ${lines.join(', ')}); provide more surrounding context or set replace_all: true`,
                    diagnosis: {
                        kind: 'multiple_matches',
                        count,
                        lines,
                    },
                };
            }

            if (replaceAll) {
                working = replaceAllOccurrences(working, oldStr, newStr, count);
                totalReplacements += count;
            } else {
                working = `${working.slice(0, firstIndex)}${newStr}${working.slice(firstIndex + oldStr.length)}`;
                totalReplacements += 1;
            }
        }

        await vfs.writeFile(normalizedPath, working, 'utf8');
        const finalBytes = Buffer.byteLength(working, 'utf8');
        let snippetDiff;
        if (originalForDiff === null) {
            snippetDiff = `[Unified diff omitted for large replace_all edit (${originalBytes} -> ${finalBytes} bytes, ${totalReplacements} replacement(s)). Use wb_read to inspect updated lines.]`;
        } else if (originalForDiff === working) {
            snippetDiff = '';
        } else {
            const computed = Diff.createTwoFilesPatch(
                normalizedPath,
                normalizedPath,
                originalForDiff,
                working,
                '',
                '',
                { context: 3, maxEditLength: INLINE_DIFF_MAX_EDIT_LENGTH },
            );
            originalForDiff = null;
            snippetDiff = computed ?? `[Unified diff omitted for extensive edit (${originalBytes} -> ${finalBytes} bytes, ${totalReplacements} replacement(s)). Use wb_read to inspect updated lines.]`;
        }

        return {
            ok: true,
            path: normalizedPath,
            replacements: totalReplacements,
            snippetDiff,
        };
    };

    return typeof vfs.withPersistentWriteLock === 'function'
        ? await vfs.withPersistentWriteLock(normalizedPath, runEdit)
        : await runEdit();
}

/**
 * Create, overwrite, or delete a file in `LukerVfs`.
 *
 * @param {import('just-bash').IFileSystem} vfs
 * @param {{ path: string, content?: string, delete?: boolean, recursive?: boolean, force?: boolean }} options
 * @returns {Promise<{ ok: boolean, path: string, action: 'written' | 'deleted', canonicalPath?: string, uid?: number }>}
 */
export async function writeVfsFile(vfs, { path: rawPath, content = '', delete: isDelete = false, recursive = false, force = false } = {}) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
        throw new TypeError('writeVfsFile: path must be a non-empty string');
    }
    const normalizedPath = normalizeVfsPath(rawPath);

    if (isDelete) {
        await vfs.rm(normalizedPath, { recursive: Boolean(recursive), force: Boolean(force) });
        return { ok: true, path: normalizedPath, action: 'deleted' };
    }

    const segs = splitVfsPath(normalizedPath);
    if ((segs[0] === 'scratch' || segs[0] === 'tmp') && segs.length > 2) {
        await vfs.mkdir(dirnameVfs(normalizedPath), { recursive: true });
    }

    const writeMeta = await vfs.writeFile(normalizedPath, String(content ?? ''), 'utf8');
    if (writeMeta && typeof writeMeta === 'object' && typeof writeMeta.canonicalPath === 'string') {
        return {
            ok: true,
            path: normalizedPath,
            action: 'written',
            canonicalPath: writeMeta.canonicalPath,
            ...(writeMeta.uid !== undefined ? { uid: writeMeta.uid } : {}),
        };
    }
    return { ok: true, path: normalizedPath, action: 'written' };
}

function statKind(st) {
    if (st?.isSymbolicLink) return 'symlink';
    if (st?.isDirectory) return 'directory';
    return 'file';
}

/**
 * Inspect metadata for a single VFS path (without following a final symlink).
 *
 * @param {import('just-bash').IFileSystem} vfs
 * @param {{ path: string }} options
 */
export async function statVfsPath(vfs, { path: rawPath } = {}) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
        throw new TypeError('statVfsPath: path must be a non-empty string');
    }
    const normalizedPath = normalizeVfsPath(rawPath);
    const st = await vfs.lstat(normalizedPath);
    const kind = statKind(st);
    let target;
    let targetKind;
    if (kind === 'symlink') {
        if (typeof vfs.readlink === 'function') {
            target = await vfs.readlink(normalizedPath);
        }
        if (typeof vfs.stat === 'function') {
            try {
                const targetStat = await vfs.stat(normalizedPath);
                targetKind = statKind(targetStat);
            } catch {
                targetKind = null;
            }
        }
    }
    return {
        path: normalizedPath,
        kind,
        size: Number(st?.size || 0),
        mtime: st?.mtime instanceof Date ? st.mtime.toISOString() : null,
        ...(target !== undefined ? { target } : {}),
        ...(targetKind !== undefined ? { targetKind } : {}),
    };
}

/**
 * List entries in a VFS directory, optionally recursing into child directories
 * (without traversing symbolic links to prevent cycles).
 *
 * @param {import('just-bash').IFileSystem} vfs
 * @param {{ path?: string, recursive?: boolean }} [options]
 */
export async function listVfsDir(vfs, { path: rawPath = '/', recursive = false } = {}) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
        throw new TypeError('listVfsDir: path must be a non-empty string');
    }
    const rootPath = normalizeVfsPath(rawPath);
    const entries = [];

    async function walk(dirPath) {
        const rawEntries = typeof vfs.readdirWithFileTypes === 'function'
            ? await vfs.readdirWithFileTypes(dirPath)
            : (await vfs.readdir(dirPath)).map((name) => ({ name }));

        for (const item of rawEntries) {
            const name = typeof item === 'string' ? item : String(item?.name || '');
            if (!name) continue;
            const childPath = dirPath === '/' ? `/${name}` : `${dirPath}/${name}`;
            let kind = 'file';
            if (typeof item === 'object' && item !== null && ('isDirectory' in item || 'isSymbolicLink' in item)) {
                kind = item.isSymbolicLink ? 'symlink' : (item.isDirectory ? 'directory' : 'file');
            } else {
                const st = await vfs.lstat(childPath);
                kind = statKind(st);
            }

            let target;
            if (kind === 'symlink' && typeof vfs.readlink === 'function') {
                try {
                    target = await vfs.readlink(childPath);
                } catch {
                    // Best-effort symlink target lookup for directory listing
                }
            }

            entries.push({
                name,
                path: childPath,
                kind,
                ...(target !== undefined ? { target } : {}),
            });

            if (recursive && kind === 'directory') {
                await walk(childPath);
            }
        }
    }

    await walk(rootPath);
    return { path: rootPath, entries };
}

/**
 * Move or rename a VFS file or directory.
 *
 * @param {import('just-bash').IFileSystem} vfs
 * @param {{ src: string, dest: string }} options
 */
export async function moveVfsPath(vfs, { src, dest } = {}) {
    if (typeof src !== 'string' || !src.trim()) {
        throw new TypeError('moveVfsPath: src must be a non-empty string');
    }
    if (typeof dest !== 'string' || !dest.trim()) {
        throw new TypeError('moveVfsPath: dest must be a non-empty string');
    }
    const normalizedSrc = normalizeVfsPath(src);
    const normalizedDest = normalizeVfsPath(dest);
    await vfs.mv(normalizedSrc, normalizedDest);
    return { ok: true, src: normalizedSrc, dest: normalizedDest };
}

/**
 * Create a directory in `LukerVfs`.
 *
 * @param {import('just-bash').IFileSystem} vfs
 * @param {{ path: string, recursive?: boolean }} options
 */
export async function mkdirVfsPath(vfs, { path: rawPath, recursive = false } = {}) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
        throw new TypeError('mkdirVfsPath: path must be a non-empty string');
    }
    const normalizedPath = normalizeVfsPath(rawPath);
    await vfs.mkdir(normalizedPath, { recursive: Boolean(recursive) });
    return { ok: true, path: normalizedPath };
}

/**
 * Remove a file or directory in `LukerVfs`.
 *
 * @param {import('just-bash').IFileSystem} vfs
 * @param {{ path: string, recursive?: boolean, force?: boolean }} options
 */
export async function removeVfsPath(vfs, { path: rawPath, recursive = false, force = false } = {}) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
        throw new TypeError('removeVfsPath: path must be a non-empty string');
    }
    const normalizedPath = normalizeVfsPath(rawPath);
    await vfs.rm(normalizedPath, { recursive: Boolean(recursive), force: Boolean(force) });
    return { ok: true, path: normalizedPath, action: 'deleted' };
}

/**
 * Read raw bytes of a VFS file (supports both binary assets and UTF-8 text files).
 *
 * @param {import('just-bash').IFileSystem} vfs
 * @param {{ path: string }} options
 */
export async function readVfsBinary(vfs, { path: rawPath } = {}) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
        throw new TypeError('readVfsBinary: path must be a non-empty string');
    }
    const normalizedPath = normalizeVfsPath(rawPath);
    let buffer;
    if (typeof vfs.readFileBuffer === 'function') {
        const uint8 = await vfs.readFileBuffer(normalizedPath);
        buffer = Buffer.from(uint8.buffer, uint8.byteOffset, uint8.byteLength);
    } else {
        const text = await vfs.readFile(normalizedPath, 'utf8');
        buffer = Buffer.from(text, 'utf8');
    }
    const detectedMime = String(mime.lookup(normalizedPath) || 'application/octet-stream');
    return {
        path: normalizedPath,
        buffer,
        bytes: buffer.byteLength,
        mime: detectedMime,
    };
}

/**
 * Write raw bytes directly into `LukerVfs` or `/scratch`.
 *
 * @param {import('just-bash').IFileSystem} vfs
 * @param {{ path: string, content: Buffer | Uint8Array }} options
 */
export async function writeVfsBinary(vfs, { path: rawPath, content } = {}) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
        throw new TypeError('writeVfsBinary: path must be a non-empty string');
    }
    if (!Buffer.isBuffer(content) && !(content instanceof Uint8Array)) {
        throw new TypeError('writeVfsBinary: content must be a Buffer or Uint8Array');
    }
    const normalizedPath = normalizeVfsPath(rawPath);
    const segs = splitVfsPath(normalizedPath);
    if ((segs[0] === 'scratch' || segs[0] === 'tmp') && segs.length > 2) {
        await vfs.mkdir(dirnameVfs(normalizedPath), { recursive: true });
    }
    const uint8 = Buffer.isBuffer(content)
        ? new Uint8Array(content.buffer, content.byteOffset, content.byteLength)
        : content;
    const writeMeta = await vfs.writeFile(normalizedPath, uint8);
    if (writeMeta && typeof writeMeta === 'object' && typeof writeMeta.canonicalPath === 'string') {
        return {
            ok: true,
            path: normalizedPath,
            bytes: uint8.byteLength,
            action: 'written',
            canonicalPath: writeMeta.canonicalPath,
            ...(writeMeta.uid !== undefined ? { uid: writeMeta.uid } : {}),
        };
    }
    return {
        ok: true,
        path: normalizedPath,
        bytes: uint8.byteLength,
        action: 'written',
    };
}
