// SPDX-License-Identifier: AGPL-3.0-or-later

import { parentPort } from 'node:worker_threads';
import { Bash, DefenseInDepthBox } from 'just-bash';

import { isVfsBashPythonAvailable } from './bash-capabilities.js';

if (!parentPort) {
    throw new Error('bash-worker must be launched as a Node worker thread');
}

function vfsInvalidArg(message) {
    const err = new Error(`EINVAL: ${message}`);
    err.code = 'EINVAL';
    return err;
}

function normalizeVfsPath(rawPath) {
    if (typeof rawPath !== 'string') {
        throw vfsInvalidArg('Path must be a string');
    }
    if (rawPath.includes('\0')) {
        throw vfsInvalidArg('Path must not contain null bytes');
    }
    const parts = rawPath.split('/');
    const stack = [];
    for (const part of parts) {
        if (!part || part === '.') continue;
        if (part === '..') {
            if (stack.length > 0) stack.pop();
            continue;
        }
        stack.push(part);
    }
    return `/${stack.join('/')}`;
}

function resolveVfsPath(base, target) {
    if (typeof target !== 'string') {
        throw vfsInvalidArg('Target path must be a string');
    }
    if (target.startsWith('/')) {
        return normalizeVfsPath(target);
    }
    const normalizedBase = normalizeVfsPath(base || '/');
    const joined = normalizedBase === '/' ? `/${target}` : `${normalizedBase}/${target}`;
    return normalizeVfsPath(joined);
}

function deserializeRpcError(info) {
    const err = new Error(typeof info?.message === 'string' ? info.message : 'VFS RPC error');
    if (typeof info?.name === 'string' && info.name) err.name = info.name;
    if (info?.code !== undefined) err.code = info.code;
    if (info?.errno !== undefined) err.errno = info.errno;
    if (info?.path !== undefined) err.path = info.path;
    if (info?.syscall !== undefined) err.syscall = info.syscall;
    if (info?.status !== undefined) err.status = info.status;
    if (info?.statusCode !== undefined) err.statusCode = info.statusCode;
    if (info?.rpcErrId !== undefined) err.__rpcErrId = info.rpcErrId;
    return err;
}

function serializeWorkerError(err) {
    return {
        name: typeof err?.name === 'string' ? err.name : 'Error',
        message: typeof err?.message === 'string' ? err.message : String(err),
        code: err?.code,
        errno: err?.errno,
        path: err?.path,
        syscall: err?.syscall,
        status: err?.status,
        statusCode: err?.statusCode,
        rpcErrId: err?.__rpcErrId,
    };
}

let nextRpcId = 1;
const pendingCalls = new Map();

function callHostFs(execId, method, args) {
    return DefenseInDepthBox.runTrustedAsync(() => new Promise((resolve, reject) => {
        const id = nextRpcId++;
        pendingCalls.set(id, { execId, resolve, reject });
        try {
            parentPort.postMessage({ type: 'fs_call', execId, id, method, args });
        } catch (err) {
            pendingCalls.delete(id);
            reject(err);
        }
    }));
}

function createRpcFileSystem({ execId, capabilities = {}, initialAllPaths = [] }) {
    const basePaths = Array.isArray(initialAllPaths) ? initialAllPaths : [];

    /** @type {import('just-bash').IFileSystem} */
    const rpcFs = {
        resolvePath(base, target) {
            return resolveVfsPath(base, target);
        },
        getAllPaths() {
            return basePaths.slice();
        },
        readFile(p, options) {
            return callHostFs(execId, 'readFile', options === undefined ? [p] : [p, options]);
        },
        readFileBuffer(p) {
            return callHostFs(execId, 'readFileBuffer', [p]);
        },
        writeFile(p, content, options) {
            return callHostFs(execId, 'writeFile', options === undefined ? [p, content] : [p, content, options]);
        },
        appendFile(p, content, options) {
            return callHostFs(execId, 'appendFile', options === undefined ? [p, content] : [p, content, options]);
        },
        exists(p) {
            return callHostFs(execId, 'exists', [p]);
        },
        stat(p) {
            return callHostFs(execId, 'stat', [p]);
        },
        lstat(p) {
            return callHostFs(execId, 'lstat', [p]);
        },
        mkdir(p, options) {
            return callHostFs(execId, 'mkdir', options === undefined ? [p] : [p, options]);
        },
        readdir(p) {
            return callHostFs(execId, 'readdir', [p]);
        },
        rm(p, options) {
            return callHostFs(execId, 'rm', options === undefined ? [p] : [p, options]);
        },
        cp(src, dest, options) {
            return callHostFs(execId, 'cp', options === undefined ? [src, dest] : [src, dest, options]);
        },
        mv(src, dest) {
            return callHostFs(execId, 'mv', [src, dest]);
        },
        chmod(p, mode) {
            return callHostFs(execId, 'chmod', [p, mode]);
        },
        symlink(target, linkPath) {
            return callHostFs(execId, 'symlink', [target, linkPath]);
        },
        link(existingPath, newPath) {
            return callHostFs(execId, 'link', [existingPath, newPath]);
        },
        readlink(p) {
            return callHostFs(execId, 'readlink', [p]);
        },
        realpath(p) {
            return callHostFs(execId, 'realpath', [p]);
        },
        utimes(p, atime, mtime) {
            return callHostFs(execId, 'utimes', [p, atime, mtime]);
        },
    };

    if (capabilities.readFileBytes) {
        rpcFs.readFileBytes = (p) => callHostFs(execId, 'readFileBytes', [p]);
    }
    if (capabilities.createExclusive) {
        rpcFs.createExclusive = (p, options) => callHostFs(execId, 'createExclusive', [p, options]);
    }
    if (capabilities.readdirWithFileTypes) {
        rpcFs.readdirWithFileTypes = (p) => callHostFs(execId, 'readdirWithFileTypes', [p]);
    }

    return rpcFs;
}

function clearPendingForExec(execId) {
    for (const [id, entry] of pendingCalls.entries()) {
        if (entry.execId === execId) {
            pendingCalls.delete(id);
        }
    }
}

async function runExecRequest(msg) {
    const {
        execId,
        command,
        cwd = '/',
        executionLimits,
        capabilities = {},
        initialAllPaths = [],
        python,
    } = msg;

    try {
        const rpcFs = createRpcFileSystem({ execId, capabilities, initialAllPaths });
        const enablePython = typeof python === 'boolean' ? python : isVfsBashPythonAvailable();
        // Intentionally omit `network`, `fetch`, and `javascript` so network tools
        // (`curl`, `wget`) stay unregistered, while enabling sandboxed CPython WASM
        // (`python3`) when WebAssembly and the vendor bundle are available and
        // keeping `defenseInDepth` enabled by default.
        const bash = new Bash({
            fs: rpcFs,
            cwd,
            executionLimits,
            ...(enablePython ? { python: true } : {}),
        });

        const execResult = await bash.exec(command, { cwd });
        clearPendingForExec(execId);
        parentPort.postMessage({
            type: 'exec_result',
            execId,
            ok: true,
            result: {
                stdout: String(execResult?.stdout ?? ''),
                stderr: String(execResult?.stderr ?? ''),
                exitCode: Number.isInteger(execResult?.exitCode) ? execResult.exitCode : 1,
            },
        });
    } catch (err) {
        clearPendingForExec(execId);
        parentPort.postMessage({
            type: 'exec_result',
            execId,
            ok: false,
            error: serializeWorkerError(err),
        });
    }
}

parentPort.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'fs_result') {
        const entry = pendingCalls.get(msg.id);
        if (!entry || entry.execId !== msg.execId) return;
        pendingCalls.delete(msg.id);
        if (msg.ok) {
            entry.resolve(msg.value);
        } else {
            entry.reject(deserializeRpcError(msg.error));
        }
        return;
    }
    if (msg.type === 'exec_start') {
        runExecRequest(msg);
    }
});
