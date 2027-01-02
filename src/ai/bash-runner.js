// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

import { serverDirectory } from '../server-directory.js';
import { StorageReadOnlyError } from '../storage/errors.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { isVfsBashPythonAvailable } from './bash-capabilities.js';
import { computeBashExecutionLimits } from './memory-limits.js';
import { normalizeVfsPath } from './vfs/path-utils.js';

const BASH_WORKER_URL = pathToFileURL(path.join(serverDirectory, 'src', 'ai', 'bash-worker.js'));

const ALLOWED_RPC_FS_METHODS = new Set([
    'readFile',
    'readFileBytes',
    'readFileBuffer',
    'writeFile',
    'appendFile',
    'exists',
    'stat',
    'lstat',
    'mkdir',
    'createExclusive',
    'readdir',
    'readdirWithFileTypes',
    'rm',
    'cp',
    'mv',
    'chmod',
    'symlink',
    'link',
    'readlink',
    'realpath',
    'utimes',
]);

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

function createAbortError(reason) {
    if (reason instanceof Error && reason.name === 'AbortError') {
        return reason;
    }
    const message = typeof reason === 'string' && reason
        ? reason
        : (reason instanceof Error && reason.message ? reason.message : 'The operation was aborted');
    const err = new Error(message);
    err.name = 'AbortError';
    err.code = 'ABORT_ERR';
    if (reason !== undefined) {
        err.cause = reason;
    }
    return err;
}

function serializeRpcError(err, rpcErrId) {
    return {
        rpcErrId,
        name: typeof err?.name === 'string' ? err.name : 'Error',
        message: typeof err?.message === 'string' ? err.message : String(err),
        code: err?.code,
        errno: err?.errno,
        path: err?.path,
        syscall: err?.syscall,
        status: err?.status,
        statusCode: err?.statusCode,
    };
}

function deserializeWorkerError(info, rpcErrors) {
    if (info?.rpcErrId !== undefined && rpcErrors.has(info.rpcErrId)) {
        return rpcErrors.get(info.rpcErrId);
    }
    const err = new Error(typeof info?.message === 'string' ? info.message : 'Bash worker execution failed');
    if (typeof info?.name === 'string' && info.name) err.name = info.name;
    if (info?.code !== undefined) err.code = info.code;
    if (info?.errno !== undefined) err.errno = info.errno;
    if (info?.path !== undefined) err.path = info.path;
    if (info?.syscall !== undefined) err.syscall = info.syscall;
    if (info?.status !== undefined) err.status = info.status;
    if (info?.statusCode !== undefined) err.statusCode = info.statusCode;
    return err;
}

const WORKER_MODULE_RESOLUTION_FLAGS = new Set([
    '--preserve-symlinks',
    '--preserve-symlinks-main',
    '--experimental-vm-modules',
]);

function getWorkerOptions() {
    const argv = Array.isArray(process.execArgv) ? process.execArgv : [];
    const hasInputType = argv.some(arg => arg === '--input-type' || arg.startsWith('--input-type='));
    if (!hasInputType) {
        // Omit execArgv so Node inherits host flags natively without re-validating
        // V8 or process-level flags such as --jitless, --no-verify-heap,
        // --report-on-fatalerror, or --max-old-space-size.
        return undefined;
    }
    return {
        execArgv: argv.filter(arg => WORKER_MODULE_RESOLUTION_FLAGS.has(arg)),
    };
}

function runBashInWorker({ vfs, proxy, command, cwd, executionLimits, signal }) {
    if (signal?.aborted) {
        return Promise.reject(createAbortError(signal.reason));
    }

    const capabilities = {
        readFileBytes: typeof vfs.readFileBytes === 'function',
        createExclusive: typeof vfs.createExclusive === 'function',
        readdirWithFileTypes: typeof vfs.readdirWithFileTypes === 'function',
    };
    const initialAllPaths = typeof vfs.getAllPaths === 'function' ? vfs.getAllPaths() : [];
    const execId = 1;

    return new Promise((resolve, reject) => {
        const rpcErrors = new Map();
        let nextRpcErrId = 1;
        let settled = false;
        let terminatePromise = null;

        const worker = new Worker(BASH_WORKER_URL, getWorkerOptions());

        const terminateWorker = () => {
            if (!terminatePromise) {
                terminatePromise = worker.terminate().catch(() => {});
            }
            return terminatePromise;
        };

        const cleanupListeners = () => {
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
            worker.off('message', onMessage);
            worker.off('error', onError);
            worker.off('exit', onExit);
        };

        const settle = (fn, value) => {
            if (settled) return;
            settled = true;
            cleanupListeners();
            terminateWorker().then(
                () => fn(value),
                () => fn(value),
            );
        };

        const onAbort = () => {
            settle(reject, createAbortError(signal.reason));
        };

        const onError = (err) => {
            settle(reject, err);
        };

        const onExit = (code) => {
            if (settled) return;
            settle(reject, new Error(`Bash worker exited unexpectedly with code ${code}`));
        };

        const handleFsCall = async (msg) => {
            try {
                const { id, method, args } = msg;
                if (!ALLOWED_RPC_FS_METHODS.has(method) || typeof proxy[method] !== 'function') {
                    throw new TypeError(`Unsupported VFS RPC method: ${String(method)}`);
                }
                const safeArgs = Array.isArray(args) ? args : [];
                const value = await proxy[method](...safeArgs);
                if (settled) return;
                if (method === 'readFileBuffer' && value instanceof Uint8Array) {
                    const copy = new Uint8Array(value.byteLength);
                    copy.set(value);
                    worker.postMessage({ type: 'fs_result', execId, id, ok: true, value: copy }, [copy.buffer]);
                } else {
                    worker.postMessage({ type: 'fs_result', execId, id, ok: true, value });
                }
            } catch (err) {
                if (settled) return;
                const rpcErrId = nextRpcErrId++;
                rpcErrors.set(rpcErrId, err);
                try {
                    worker.postMessage({
                        type: 'fs_result',
                        execId,
                        id: msg.id,
                        ok: false,
                        error: serializeRpcError(err, rpcErrId),
                    });
                } catch {
                    // Worker terminated concurrently while RPC was in flight.
                }
            }
        };

        const onMessage = (msg) => {
            if (!msg || typeof msg !== 'object' || msg.execId !== execId) return;
            if (msg.type === 'fs_call') {
                if (!settled) {
                    handleFsCall(msg);
                }
                return;
            }
            if (msg.type === 'exec_result') {
                if (msg.ok) {
                    settle(resolve, msg.result);
                } else {
                    settle(reject, deserializeWorkerError(msg.error, rpcErrors));
                }
            }
        };

        worker.on('message', onMessage);
        worker.on('error', onError);
        worker.on('exit', onExit);

        if (signal) {
            if (signal.aborted) {
                onAbort();
                return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
        }

        try {
            worker.postMessage({
                type: 'exec_start',
                execId,
                command,
                cwd,
                executionLimits,
                capabilities,
                initialAllPaths,
                python: isVfsBashPythonAvailable(),
            });
        } catch (err) {
            settle(reject, err);
        }
    });
}

/**
 * Execute a sandboxed Bash command over `LukerVfs` in a dedicated Worker thread
 * with zero host filesystem access and zero network commands (`curl`/`wget`
 * unregistered). Aborting `signal` immediately terminates the Worker thread
 * without blocking the main event loop.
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
 *   spill?: boolean,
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
    spill = true,
} = {}) {
    if (!vfs || typeof vfs.readFile !== 'function') {
        throw new TypeError('executeVfsBash: vfs implementing IFileSystem is required');
    }
    if (typeof command !== 'string') {
        throw new TypeError('executeVfsBash: command must be a string');
    }
    if (signal?.aborted) {
        throw createAbortError(signal.reason);
    }

    const effectiveCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : '/';
    const { proxy, getCapturedReadOnlyError } = wrapVfsForReadOnlyPropagation(vfs);
    const derivedLimits = computeBashExecutionLimits();
    const resolvedExecutionLimits = executionLimits && typeof executionLimits === 'object'
        ? { ...derivedLimits, ...executionLimits }
        : derivedLimits;

    const run = () => runBashInWorker({
        vfs,
        proxy,
        command,
        cwd: effectiveCwd,
        executionLimits: resolvedExecutionLimits,
        signal,
    });

    const execResult = typeof vfs.withReadCacheScope === 'function'
        ? await vfs.withReadCacheScope(run)
        : await run();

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

    if (spill !== false && (totalBytes > SPILL_MAX_BYTES || totalLines > SPILL_MAX_LINES)) {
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
