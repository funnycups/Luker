// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

export const VFS_SCHEME = 'vfs:';

/**
 * Parse a `cp` endpoint (`vfs:/...`, `-`, or a local filesystem path).
 *
 * @param {string} raw
 * @returns {{ kind: 'vfs' | 'local' | 'stdio', path: string, trailingSlash: boolean }}
 */
export function parseCpEndpoint(raw) {
    const str = String(raw || '');
    if (str === '-') {
        return { kind: 'stdio', path: '-', trailingSlash: false };
    }
    if (str.startsWith(VFS_SCHEME)) {
        const vfsPath = str.slice(VFS_SCHEME.length);
        const normalized = vfsPath.startsWith('/') ? vfsPath : `/${vfsPath}`;
        return { kind: 'vfs', path: normalized, trailingSlash: normalized.endsWith('/') };
    }
    return {
        kind: 'local',
        path: path.resolve(str),
        trailingSlash: str.endsWith('/') || str.endsWith(path.sep),
    };
}

/**
 * Safely resolve a server-provided relative POSIX path under `destRoot`,
 * blocking path traversal (`..`, backslashes, NUL bytes) and refusing to write
 * through or overwrite any symlink inside `destRoot`.
 *
 * @param {string} destRoot
 * @param {string} rawRel
 * @returns {string}
 */
export function resolveSafeLocalChild(destRoot, rawRel) {
    const rel = String(rawRel || '').replace(/^\/+/, '');
    if (!rel || rel.includes('\\') || rel.includes('\0')) {
        throw new Error(`Refusing unsafe relative path from server: "${rawRel}"`);
    }
    const segments = rel.split('/');
    if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
        throw new Error(`Refusing path traversal segment from server: "${rawRel}"`);
    }
    const resolvedRoot = path.resolve(destRoot);
    const target = path.resolve(resolvedRoot, ...segments);
    if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${path.sep}`)) {
        throw new Error(`Refusing path escaping destination directory: "${rawRel}"`);
    }
    let cursor = resolvedRoot;
    for (const seg of segments) {
        cursor = path.join(cursor, seg);
        try {
            const lst = fs.lstatSync(cursor);
            if (lst.isSymbolicLink()) {
                throw new Error(`Refusing to write through or overwrite local symlink: "${cursor}"`);
            }
        } catch (err) {
            if (err?.code === 'ENOENT') break;
            throw err;
        }
    }
    return target;
}

function isVfsDirectoryStat(st) {
    return st?.kind === 'directory' || (st?.kind === 'symlink' && st?.targetKind === 'directory');
}

async function resolveVfsTargetPathForSingleFile(client, dest, sourceFileName, signal) {
    const cleanBase = dest.path.replace(/\/+$/, '');
    if (dest.trailingSlash) {
        return `${cleanBase}/${sourceFileName}`;
    }
    try {
        const destStat = await client.stat(dest.path, { signal });
        if (isVfsDirectoryStat(destStat)) {
            return `${cleanBase}/${sourceFileName}`;
        }
    } catch (err) {
        if (err?.status !== 404) {
            throw err;
        }
    }
    return dest.path;
}

function resolveLocalTargetPathForSingleFile(dest, sourceFileName) {
    let isTargetDir = dest.trailingSlash;
    if (!isTargetDir) {
        try {
            isTargetDir = fs.statSync(dest.path).isDirectory();
        } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
        }
    }
    if (isTargetDir) {
        fs.mkdirSync(dest.path, { recursive: true });
        return resolveSafeLocalChild(dest.path, sourceFileName);
    }
    try {
        const lst = fs.lstatSync(dest.path);
        if (lst.isSymbolicLink()) {
            throw new Error(`Refusing to overwrite local symlink: "${dest.path}"`);
        }
    } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
    }
    fs.mkdirSync(path.dirname(dest.path), { recursive: true });
    return dest.path;
}

async function readStreamToBuffer(stream) {
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}

function compareCopyOrder(aName, aIsDir, bName, bIsDir) {
    if (aIsDir !== bIsDir) return aIsDir ? 1 : -1;
    if (!aIsDir) {
        if (aName === 'SKILL.md' && bName !== 'SKILL.md') return -1;
        if (bName === 'SKILL.md' && aName !== 'SKILL.md') return 1;
    }
    return aName.localeCompare(bName);
}

function collectLocalFiles(localRoot) {
    const out = [];
    function walk(dir, relPrefix) {
        const dirents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
            compareCopyOrder(a.name, a.isDirectory(), b.name, b.isDirectory()),
        );
        for (const dirent of dirents) {
            if (dirent.name === '.git') continue;
            const abs = path.join(dir, dirent.name);
            const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
            if (dirent.isDirectory()) {
                out.push({ kind: 'directory', abs, rel });
                walk(abs, rel);
            } else if (dirent.isFile()) {
                out.push({ kind: 'file', abs, rel });
            }
        }
    }
    walk(localRoot, '');
    return out;
}

function isPersistentVfsTarget(vfsPath) {
    const clean = String(vfsPath || '').replace(/\/+$/, '');
    return clean !== '/scratch'
        && !clean.startsWith('/scratch/')
        && clean !== '/tmp'
        && !clean.startsWith('/tmp/');
}

async function runWithBatchCopyTurn(client, destPath, signal, fn) {
    const useBatchTurn = isPersistentVfsTarget(destPath)
        && typeof client?.beginTurn === 'function'
        && typeof client?.finalizeTurn === 'function';
    if (!useBatchTurn) {
        const copied = await fn(undefined);
        return { copied };
    }
    const begun = await client.beginTurn(undefined, { signal });
    const turnId = begun?.turnId;
    try {
        const copied = await fn(turnId);
        const finalized = turnId ? await client.finalizeTurn(turnId, { signal }) : null;
        const recordedTurnId = Array.isArray(finalized?.changes) && finalized.changes.length > 0 ? turnId : null;
        return {
            copied,
            ...(recordedTurnId ? { turnId: recordedTurnId } : {}),
        };
    } catch (err) {
        if (turnId) {
            await client.finalizeTurn(turnId).catch(() => {});
        }
        throw err;
    }
}

/**
 * Copy files or directories between the local host filesystem (or stdio `-`)
 * and `LukerVfs` (`vfs:/...`).
 *
 * @param {ReturnType<import('./client.js').createLukerClient>} client
 * @param {{ src: string, dest: string, recursive?: boolean, signal?: AbortSignal | null, stdin?: NodeJS.ReadableStream, stdout?: NodeJS.WritableStream }} options
 */
export async function copyEndpoint(client, {
    src: rawSrc,
    dest: rawDest,
    recursive = false,
    signal = null,
    stdin = process.stdin,
    stdout = process.stdout,
} = {}) {
    const src = parseCpEndpoint(rawSrc);
    const dest = parseCpEndpoint(rawDest);

    // stdio -> vfs
    if (src.kind === 'stdio' && dest.kind === 'vfs') {
        const buf = await readStreamToBuffer(stdin);
        const res = await client.writeRaw(dest.path, buf, { signal });
        return {
            copied: [{ src: '-', dest: `vfs:${res.canonicalPath || dest.path}`, bytes: buf.byteLength }],
            ...(res.turnId ? { turnId: res.turnId } : {}),
        };
    }

    // vfs -> stdio
    if (src.kind === 'vfs' && dest.kind === 'stdio') {
        const res = await client.readRaw(src.path, { signal });
        stdout.write(res.buffer);
        return { copied: [{ src: `vfs:${src.path}`, dest: '-', bytes: res.buffer.byteLength }], wroteStdout: true };
    }

    // local -> vfs
    if (src.kind === 'local' && dest.kind === 'vfs') {
        const st = fs.statSync(src.path);
        if (st.isDirectory()) {
            if (!recursive) {
                throw new Error(`Source "${src.path}" is a directory; pass -r / --recursive to copy directories.`);
            }
            const items = collectLocalFiles(src.path);
            return await runWithBatchCopyTurn(client, dest.path, signal, async (turnId) => {
                const scopeOpts = turnId ? { turnId, signal } : { signal };
                await client.mkdir(dest.path, { recursive: true, ...scopeOpts });
                const copied = [];
                for (const item of items) {
                    const targetVfs = `${dest.path.replace(/\/+$/, '')}/${item.rel}`;
                    if (item.kind === 'directory') {
                        await client.mkdir(targetVfs, { recursive: true, ...scopeOpts });
                    } else {
                        const buf = fs.readFileSync(item.abs);
                        const res = await client.writeRaw(targetVfs, buf, scopeOpts);
                        copied.push({ src: item.abs, dest: `vfs:${res.canonicalPath || targetVfs}`, bytes: buf.byteLength });
                    }
                }
                return copied;
            });
        }
        const buf = fs.readFileSync(src.path);
        const targetVfs = await resolveVfsTargetPathForSingleFile(client, dest, path.basename(src.path), signal);
        const res = await client.writeRaw(targetVfs, buf, { signal });
        return {
            copied: [{ src: src.path, dest: `vfs:${res.canonicalPath || targetVfs}`, bytes: buf.byteLength }],
            ...(res.turnId ? { turnId: res.turnId } : {}),
        };
    }

    // vfs -> local
    if (src.kind === 'vfs' && dest.kind === 'local') {
        const st = await client.stat(src.path, { signal });
        if (isVfsDirectoryStat(st)) {
            if (!recursive) {
                throw new Error(`Source "vfs:${src.path}" is a directory; pass -r / --recursive to copy directories.`);
            }
            const listed = await client.list(src.path, { recursive: true, signal });
            fs.mkdirSync(dest.path, { recursive: true });
            const prefix = src.path === '/' ? '/' : `${src.path.replace(/\/+$/, '')}/`;
            const copied = [];
            for (const entry of listed.entries) {
                const rawPath = typeof entry?.path === 'string' ? entry.path : '';
                if (!rawPath.startsWith(prefix)) {
                    throw new Error(`Refusing out-of-prefix entry path from server: "${rawPath || entry?.name || ''}"`);
                }
                const rel = rawPath.slice(prefix.length);
                if (!rel) continue;
                const localTarget = resolveSafeLocalChild(dest.path, rel);
                if (entry.kind === 'directory') {
                    fs.mkdirSync(localTarget, { recursive: true });
                } else if (entry.kind === 'file') {
                    fs.mkdirSync(path.dirname(localTarget), { recursive: true });
                    const fileRes = await client.readRaw(entry.path, { signal });
                    fs.writeFileSync(localTarget, fileRes.buffer);
                    copied.push({ src: `vfs:${entry.path}`, dest: localTarget, bytes: fileRes.buffer.byteLength });
                }
            }
            return { copied };
        }
        const sourceBase = path.posix.basename(src.path.replace(/\/+$/, ''));
        const localTarget = resolveLocalTargetPathForSingleFile(dest, sourceBase);
        const fileRes = await client.readRaw(src.path, { signal });
        fs.writeFileSync(localTarget, fileRes.buffer);
        return { copied: [{ src: `vfs:${src.path}`, dest: localTarget, bytes: fileRes.buffer.byteLength }] };
    }

    // vfs -> vfs
    if (src.kind === 'vfs' && dest.kind === 'vfs') {
        const st = await client.stat(src.path, { signal });
        if (isVfsDirectoryStat(st)) {
            if (!recursive) {
                throw new Error(`Source "vfs:${src.path}" is a directory; pass -r / --recursive to copy directories.`);
            }
            const listed = await client.list(src.path, { recursive: true, signal });
            const prefix = src.path === '/' ? '/' : `${src.path.replace(/\/+$/, '')}/`;
            return await runWithBatchCopyTurn(client, dest.path, signal, async (turnId) => {
                const scopeOpts = turnId ? { turnId, signal } : { signal };
                await client.mkdir(dest.path, { recursive: true, ...scopeOpts });
                const copied = [];
                const sortedEntries = [...(listed.entries || [])].sort((a, b) => {
                    const aRel = a.path.startsWith(prefix) ? a.path.slice(prefix.length) : a.name;
                    const bRel = b.path.startsWith(prefix) ? b.path.slice(prefix.length) : b.name;
                    const aDepth = aRel.split('/').length;
                    const bDepth = bRel.split('/').length;
                    if (aDepth !== bDepth) return aDepth - bDepth;
                    return compareCopyOrder(path.posix.basename(aRel), a.kind === 'directory', path.posix.basename(bRel), b.kind === 'directory');
                });
                for (const entry of sortedEntries) {
                    const rel = entry.path.startsWith(prefix) ? entry.path.slice(prefix.length) : entry.name;
                    if (!rel) continue;
                    const targetVfs = `${dest.path.replace(/\/+$/, '')}/${rel}`;
                    if (entry.kind === 'directory') {
                        await client.mkdir(targetVfs, { recursive: true, ...scopeOpts });
                    } else if (entry.kind === 'file') {
                        const fileRes = await client.readRaw(entry.path, { signal });
                        const written = await client.writeRaw(targetVfs, fileRes.buffer, scopeOpts);
                        copied.push({ src: `vfs:${entry.path}`, dest: `vfs:${written.canonicalPath || targetVfs}`, bytes: fileRes.buffer.byteLength });
                    }
                }
                return copied;
            });
        }
        const sourceBase = path.posix.basename(src.path.replace(/\/+$/, ''));
        const targetVfs = await resolveVfsTargetPathForSingleFile(client, dest, sourceBase, signal);
        const fileRes = await client.readRaw(src.path, { signal });
        const written = await client.writeRaw(targetVfs, fileRes.buffer, { signal });
        return {
            copied: [{ src: `vfs:${src.path}`, dest: `vfs:${written.canonicalPath || targetVfs}`, bytes: fileRes.buffer.byteLength }],
            ...(written.turnId ? { turnId: written.turnId } : {}),
        };
    }

    throw new Error('At least one of src or dest must be a vfs:/... path.');
}
