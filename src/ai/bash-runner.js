// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import { Bash } from 'just-bash';

import { StorageReadOnlyError } from '../storage/errors.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { computeBashExecutionLimits } from './memory-limits.js';
import { normalizeVfsPath } from './vfs/path-utils.js';

// downstream-limit(protocol): model context window single-tool spillover byte ceiling (32 KiB)
const SPILL_MAX_BYTES = 32768;
// downstream-limit(protocol): model context window single-tool spillover line ceiling (400 lines)
const SPILL_MAX_LINES = 400;
// downstream-limit(protocol): head preview lines kept inline when large bash output spills to /scratch
const SPILL_HEAD_LINES = 120;
// downstream-limit(protocol): tail preview lines kept inline when large bash output spills to /scratch
const SPILL_TAIL_LINES = 40;
// downstream-limit(protocol): inline head byte slice within 32 KiB spillover ceiling when wide lines exceed byte budget
const SPILL_WIDE_HEAD_BYTES = 24576;
// downstream-limit(protocol): inline tail byte slice within 32 KiB spillover ceiling when wide lines exceed byte budget
const SPILL_WIDE_TAIL_BYTES = 6144;
const SPILL_WIDE_MARKER = '\n... [wide lines truncated in inline preview] ...\n';

function isStorageReadOnlyError(err) {
    return err instanceof StorageReadOnlyError
        || err?.code === 'storage_read_only'
        || err?.code === 'STORAGE_READ_ONLY';
}

function sanitizeCallId(callId) {
    const raw = typeof callId === 'string' && callId.trim() ? callId.trim() : crypto.randomUUID();
    const safe = raw.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.+/g, '.').replace(/^\.+/, '');
    return safe || crypto.randomUUID();
}

function splitLogicalLines(text) {
    if (!text) return [];
    const normalized = text.endsWith('\n') ? text.slice(0, -1) : text;
    if (!normalized) return [];
    return normalized.split('\n');
}

function combineOutputs(stdout, stderr) {
    if (stdout && stderr) {
        return stdout.endsWith('\n') ? `${stdout}${stderr}` : `${stdout}\n${stderr}`;
    }
    return stdout || stderr || '';
}

function sliceUtf8Head(buf, byteBudget) {
    if (buf.length <= byteBudget) return buf.toString('utf8');
    let end = byteBudget;
    while (end > 0 && (buf[end] & 0xc0) === 0x80) {
        end -= 1;
    }
    return buf.subarray(0, end).toString('utf8');
}

function sliceUtf8Tail(buf, byteBudget) {
    if (buf.length <= byteBudget) return buf.toString('utf8');
    let start = buf.length - byteBudget;
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
        start += 1;
    }
    return buf.subarray(start).toString('utf8');
}

function boundInlinePreviewBytes(previewBody) {
    const buf = Buffer.from(previewBody, 'utf8');
    if (buf.length <= SPILL_MAX_BYTES) {
        return previewBody;
    }
    const head = sliceUtf8Head(buf, SPILL_WIDE_HEAD_BYTES);
    const tail = sliceUtf8Tail(buf, SPILL_WIDE_TAIL_BYTES);
    return `${head}${SPILL_WIDE_MARKER}${tail}`;
}

function isScratchTarget(rawPath) {
    if (typeof rawPath !== 'string') return false;
    try {
        const normalized = normalizeVfsPath(rawPath);
        return normalized === '/scratch'
            || normalized.startsWith('/scratch/')
            || normalized === '/tmp'
            || normalized.startsWith('/tmp/');
    } catch {
        return false;
    }
}

function getMutationTargets(methodName, args) {
    if (methodName === 'cp') return [args[1]];
    if (methodName === 'mv') return [args[0], args[1]];
    return [args[0]];
}

/**
 * Wrap VFS write operations so a `StorageReadOnlyError` raised inside any
 * built-in command (even commands that catch generic I/O errors into stderr)
 * is recorded and rethrown to the caller for HTTP 503 mapping.
 *
 * @param {import('just-bash').IFileSystem} vfs
 */
function wrapVfsForReadOnlyPropagation(vfs) {
    let capturedReadOnlyError = null;
    const writeMethods = new Set(['writeFile', 'appendFile', 'mkdir', 'rm', 'cp', 'mv']);

    const proxy = new Proxy(vfs, {
        get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            if (typeof value !== 'function') return value;
            const methodName = String(prop);
            if (!writeMethods.has(methodName)) {
                return value.bind(target);
            }
            return async (...args) => {
                try {
                    const targets = getMutationTargets(methodName, args);
                    if (targets.some((p) => typeof p === 'string' && !isScratchTarget(p))) {
                        assertWritable();
                    }
                    return await value.apply(target, args);
                } catch (err) {
                    if (isStorageReadOnlyError(err) && !capturedReadOnlyError) {
                        capturedReadOnlyError = err;
                    }
                    throw err;
                }
            };
        },
    });

    return {
        proxy,
        getCapturedReadOnlyError: () => capturedReadOnlyError,
    };
}

/**
 * Execute a sandboxed Bash command over `LukerVfs` with zero host filesystem
 * access and zero network commands (`curl`/`wget` unregistered).
 *
 * When combined output exceeds 32768 UTF-8 bytes or 400 lines, writes the
 * complete unmodified output to `/scratch/tool-outputs/<callId>.txt` and
 * returns the first 120 lines + last 40 lines + exact path pointer.
 *
 * @param {{
 *   vfs: import('just-bash').IFileSystem,
 *   scratchFs?: import('just-bash').IFileSystem | null,
 *   command: string,
 *   cwd?: string,
 *   callId?: string,
 *   signal?: AbortSignal | null,
 *   executionLimits?: import('just-bash').ExecutionLimits | null,
 * }} options
 * @returns {Promise<{
 *   exitCode: number,
 *   stdout: string,
 *   stderr: string,
 *   spilledPath?: string,
 *   totalBytes: number,
 *   totalLines: number,
 * }>}
 */
export async function executeVfsBash({
    vfs,
    scratchFs = null,
    command,
    cwd = '/',
    callId,
    signal = null,
    executionLimits = null,
} = {}) {
    if (!vfs || typeof vfs.readFile !== 'function') {
        throw new TypeError('executeVfsBash: vfs implementing IFileSystem is required');
    }
    if (typeof command !== 'string') {
        throw new TypeError('executeVfsBash: command must be a string');
    }

    const effectiveCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : '/';
    const { proxy, getCapturedReadOnlyError } = wrapVfsForReadOnlyPropagation(vfs);
    const derivedLimits = computeBashExecutionLimits();
    const resolvedExecutionLimits = executionLimits && typeof executionLimits === 'object'
        ? { ...derivedLimits, ...executionLimits }
        : derivedLimits;

    // Intentionally omit `network`, `fetch`, `python`, and `javascript` so
    // network tools (`curl`, `wget`) and secondary runtimes stay unregistered.
    // Disable `defenseInDepth` global monkey-patching because trusted server-side
    // LukerVfs callbacks execute Node storage services within the same turn.
    const bash = new Bash({
        fs: proxy,
        cwd: effectiveCwd,
        defenseInDepth: false,
        executionLimits: resolvedExecutionLimits,
    });

    const execOptions = { cwd: effectiveCwd };
    if (signal) {
        execOptions.signal = signal;
    }

    const execResult = typeof vfs.withReadCacheScope === 'function'
        ? await vfs.withReadCacheScope(() => bash.exec(command, execOptions))
        : await bash.exec(command, execOptions);

    const readOnlyErr = getCapturedReadOnlyError();
    if (readOnlyErr) {
        throw readOnlyErr;
    }

    const stdout = String(execResult?.stdout ?? '');
    const stderr = String(execResult?.stderr ?? '');
    const exitCode = Number.isInteger(execResult?.exitCode) ? execResult.exitCode : 1;

    const combined = combineOutputs(stdout, stderr);
    const totalBytes = Buffer.byteLength(combined, 'utf8');
    const logicalLines = splitLogicalLines(combined);
    const totalLines = logicalLines.length;

    if (totalBytes > SPILL_MAX_BYTES || totalLines > SPILL_MAX_LINES) {
        const safeId = sanitizeCallId(callId);
        const spilledPath = `/scratch/tool-outputs/${safeId}.txt`;
        if (scratchFs && typeof scratchFs.mkdir === 'function' && typeof scratchFs.writeFile === 'function') {
            await scratchFs.mkdir('/tool-outputs', { recursive: true });
            await scratchFs.writeFile(`/tool-outputs/${safeId}.txt`, combined);
        } else {
            await vfs.mkdir('/scratch/tool-outputs', { recursive: true });
            await vfs.writeFile(spilledPath, combined);
        }

        const head = logicalLines.slice(0, SPILL_HEAD_LINES).join('\n');
        const tail = logicalLines.slice(-SPILL_TAIL_LINES).join('\n');
        const notice = `[Output spilled to ${spilledPath} (total: ${totalBytes} bytes, ${totalLines} lines). Use rg, jq, head, tail, or wb_read on that path to inspect specific sections.]`;
        const rawPreviewBody = totalLines > SPILL_HEAD_LINES + SPILL_TAIL_LINES
            ? `${head}\n...\n${tail}`
            : logicalLines.join('\n');
        const boundedPreviewBody = boundInlinePreviewBytes(rawPreviewBody);
        const preview = `${boundedPreviewBody}\n${notice}`;

        return {
            exitCode,
            stdout: preview,
            stderr: '',
            spilledPath,
            totalBytes,
            totalLines,
        };
    }

    return {
        exitCode,
        stdout,
        stderr,
        totalBytes,
        totalLines,
    };
}
