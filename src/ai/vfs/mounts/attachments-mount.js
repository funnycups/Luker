// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';

import mime from 'mime-types';

import { AI_FILE_ATTACHMENTS_DIRECTORY } from '../../../endpoints/files.js';
import { AI_ATTACHMENTS_DIRECTORY } from '../../../endpoints/images.js';
import { InvalidArgumentError } from '../../../storage/errors.js';
import { isPathUnderParent } from '../../../util/paths.js';
import {
    makeDirStat,
    makeDirent,
    makeFileStat,
    normalizeVfsOwner,
    vfsError,
} from '../path-utils.js';

function normalizeClientRelativePath(rawPath) {
    if (typeof rawPath !== 'string') return '';
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) return '';
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith('//')) return '';
    const withoutQuery = trimmed.split(/[?#]/, 1)[0];
    let decoded;
    try {
        decoded = decodeURIComponent(withoutQuery);
    } catch {
        return '';
    }
    if (!decoded || decoded.includes('\0') || decoded.includes('\\') || decoded.startsWith('//')) {
        return '';
    }
    return decoded.replace(/^\/+/, '');
}

function resolveRealDirSync(dirPath) {
    try {
        return fs.realpathSync(dirPath);
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return path.resolve(dirPath);
        }
        throw err;
    }
}

function sanitizeVirtualFilename(rawName, fallbackBase) {
    const candidate = typeof rawName === 'string' ? rawName : '';
    const normalizedSlashes = candidate.replace(/\\/g, '/');
    const base = path.posix.basename(normalizedSlashes)
        .replace(/[\u0000-\u001f\u007f/]/g, '')
        .trim();
    if (!base || base === '.' || base === '..') {
        return fallbackBase;
    }
    return base;
}

function allocateVirtualName(baseName, usedNamesLower) {
    const lower = baseName.toLowerCase();
    if (!usedNamesLower.has(lower)) {
        usedNamesLower.add(lower);
        return baseName;
    }
    const dotIdx = baseName.lastIndexOf('.');
    const hasExt = dotIdx > 0 && dotIdx < baseName.length - 1;
    const stem = hasExt ? baseName.slice(0, dotIdx) : baseName;
    const ext = hasExt ? baseName.slice(dotIdx) : '';

    let counter = 2;
    while (true) {
        const next = `${stem}-${counter}${ext}`;
        const nextLower = next.toLowerCase();
        if (!usedNamesLower.has(nextLower)) {
            usedNamesLower.add(nextLower);
            return next;
        }
        counter += 1;
    }
}

function resolveAttachmentRoots(owner) {
    const resolvedOwner = normalizeVfsOwner(owner);
    const userRoot = resolvedOwner?.directories?.root
        ? path.resolve(resolvedOwner.directories.root)
        : '';
    if (!userRoot) {
        throw new InvalidArgumentError('attachments: owner.directories.root is required');
    }
    const filesDir = resolvedOwner?.directories?.files
        ? path.resolve(resolvedOwner.directories.files)
        : path.join(userRoot, 'user', 'files');
    const userImagesDir = resolvedOwner?.directories?.userImages
        ? path.resolve(resolvedOwner.directories.userImages)
        : path.join(userRoot, 'user', 'images');

    const filesAttDir = path.resolve(filesDir, AI_FILE_ATTACHMENTS_DIRECTORY);
    const imagesAttDir = path.resolve(userImagesDir, AI_ATTACHMENTS_DIRECTORY);
    return {
        userRoot,
        filesAttDir,
        imagesAttDir,
        realFilesAttDir: resolveRealDirSync(filesAttDir),
        realImagesAttDir: resolveRealDirSync(imagesAttDir),
    };
}

/**
 * Project internal mounted attachment records to public client-safe descriptors
 * (never exposing host filesystem paths).
 *
 * @param {Array<{ path: string, vfsPath: string, name: string, mime: string, size: number, kind: 'image' | 'file' }>} entries
 */
export function toPublicAttachmentManifest(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return [];
    return entries.map(entry => ({
        path: entry.path,
        vfsPath: entry.vfsPath,
        name: entry.name,
        mime: entry.mime,
        size: entry.size,
        kind: entry.kind,
    }));
}

/**
 * Validate, deduplicate, and deterministically assign `/attachments/<virtualName>`
 * paths for a session's active attachment manifest. Every entry must reside strictly
 * inside the user's managed `_ai_attachments` directories on disk (with symlink
 * escape rejection).
 *
 * @param {{ handle: string, directories?: Record<string, string> }} owner
 * @param {unknown} rawAttachments
 * @returns {Array<{ path: string, virtualName: string, vfsPath: string, name: string, mime: string, size: number, kind: 'image' | 'file', realTarget: string }>}
 */
export function normalizeSessionAttachments(owner, rawAttachments) {
    if (rawAttachments === undefined || rawAttachments === null) {
        return [];
    }
    if (!Array.isArray(rawAttachments)) {
        throw new InvalidArgumentError('attachments must be an array');
    }
    if (rawAttachments.length === 0) {
        return [];
    }

    const roots = resolveAttachmentRoots(owner);
    const seenCandidates = new Set();
    const usedNamesLower = new Set();
    const resolved = [];

    for (const rawItem of rawAttachments) {
        let itemPath = '';
        let itemName = '';
        let itemMime = '';
        let itemKind = '';
        if (typeof rawItem === 'string') {
            itemPath = rawItem.trim();
        } else if (rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)) {
            itemPath = typeof rawItem.path === 'string' ? rawItem.path.trim() : '';
            itemName = typeof rawItem.name === 'string' ? rawItem.name.trim() : '';
            itemMime = typeof rawItem.mime === 'string' ? rawItem.mime.trim() : '';
            itemKind = rawItem.kind === 'image' || rawItem.kind === 'file' ? rawItem.kind : '';
        } else {
            throw new InvalidArgumentError('Each attachment must be an object with a non-empty path');
        }

        if (!itemPath) {
            throw new InvalidArgumentError('Each attachment must specify a non-empty path');
        }
        const rel = normalizeClientRelativePath(itemPath);
        if (!rel) {
            throw new InvalidArgumentError(`Invalid attachment path: ${itemPath}`);
        }
        const candidate = path.resolve(roots.userRoot, rel);
        const inFiles = candidate !== roots.filesAttDir && isPathUnderParent(roots.filesAttDir, candidate);
        const inImages = candidate !== roots.imagesAttDir && isPathUnderParent(roots.imagesAttDir, candidate);
        if (!inFiles && !inImages) {
            throw new InvalidArgumentError(`Attachment path is outside managed attachment directories: ${itemPath}`);
        }

        if (seenCandidates.has(candidate)) {
            continue;
        }
        seenCandidates.add(candidate);

        let lstat;
        try {
            lstat = fs.lstatSync(candidate);
        } catch (err) {
            if (err?.code === 'ENOENT') {
                continue;
            }
            if (err?.code === 'ENOTDIR') {
                throw new InvalidArgumentError(`Invalid attachment path: ${itemPath}`);
            }
            throw err;
        }
        if (lstat.isSymbolicLink()) {
            throw new InvalidArgumentError(`Attachment path cannot be a symbolic link: ${itemPath}`);
        }
        if (!lstat.isFile()) {
            throw new InvalidArgumentError(`Attachment path must be a regular file: ${itemPath}`);
        }

        const realTarget = fs.realpathSync(candidate);
        const allowedRealRoot = inFiles ? roots.realFilesAttDir : roots.realImagesAttDir;
        if (realTarget === allowedRealRoot || !isPathUnderParent(allowedRealRoot, realTarget)) {
            throw new InvalidArgumentError(`Attachment target escapes managed directory: ${itemPath}`);
        }

        const diskBase = path.basename(realTarget);
        const preferredName = sanitizeVirtualFilename(itemName, diskBase);
        const virtualName = allocateVirtualName(preferredName, usedNamesLower);
        const kind = itemKind || (inImages ? 'image' : 'file');
        const resolvedMime = itemMime
            || String(mime.lookup(virtualName) || mime.lookup(realTarget) || 'application/octet-stream');

        resolved.push({
            path: itemPath,
            virtualName,
            vfsPath: `/attachments/${virtualName}`,
            name: itemName || virtualName,
            mime: resolvedMime,
            size: lstat.size,
            kind,
            realTarget,
        });
    }

    return resolved;
}

/**
 * Create the session-scoped read-only `/attachments/` VFS mount.
 *
 * @param {{ attachments?: Array<{ virtualName: string, realTarget: string, size?: number }> }} ctx
 */
export function createAttachmentsMount(ctx) {
    const entries = Array.isArray(ctx?.attachments) ? ctx.attachments : [];
    const byName = new Map();
    for (const entry of entries) {
        if (entry?.virtualName && entry?.realTarget) {
            byName.set(entry.virtualName, entry);
        }
    }

    async function assertLiveAttachmentFile(entry, fullPath) {
        let lstat;
        try {
            lstat = await fs.promises.lstat(entry.realTarget);
        } catch (err) {
            if (err?.code === 'ENOENT') {
                throw vfsError('ENOENT', `Attachment file not found: ${fullPath}`);
            }
            throw err;
        }
        if (lstat.isSymbolicLink() || !lstat.isFile()) {
            throw vfsError('EACCES', `Invalid attachment target: ${fullPath}`);
        }
        return lstat;
    }

    return {
        async lstat(segs) {
            if (segs.length === 0) return makeDirStat(undefined, 0o555);
            const entry = byName.get(segs[0]);
            if (segs.length === 1) {
                if (!entry) throw vfsError('ENOENT', `No such attachment: /attachments/${segs[0]}`);
                const st = await assertLiveAttachmentFile(entry, `/attachments/${segs[0]}`);
                return makeFileStat(st.size, st.mtime, 0o444);
            }
            if (entry) {
                throw vfsError('ENOTDIR', `Not a directory: /attachments/${segs[0]}`);
            }
            throw vfsError('ENOENT', `No such attachment: /attachments/${segs.join('/')}`);
        },

        async readdir(segs) {
            if (segs.length === 0) {
                return [...byName.keys()]
                    .sort((a, b) => a.localeCompare(b))
                    .map(name => makeDirent(name, 'file'));
            }
            if (byName.has(segs[0])) {
                throw vfsError('ENOTDIR', `Not a directory: /attachments/${segs[0]}`);
            }
            throw vfsError('ENOENT', `No such directory: /attachments/${segs.join('/')}`);
        },

        async readFileBuffer(segs) {
            if (segs.length === 0) {
                throw vfsError('EISDIR', 'Is a directory: /attachments');
            }
            if (segs.length !== 1) {
                throw vfsError('ENOENT', `No such attachment: /attachments/${segs.join('/')}`);
            }
            const entry = byName.get(segs[0]);
            if (!entry) {
                throw vfsError('ENOENT', `No such attachment: /attachments/${segs[0]}`);
            }
            const fullPath = `/attachments/${segs[0]}`;
            await assertLiveAttachmentFile(entry, fullPath);
            const buf = await fs.promises.readFile(entry.realTarget);
            return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        },

        async readFile(segs) {
            const uint8 = await this.readFileBuffer(segs);
            return Buffer.from(uint8.buffer, uint8.byteOffset, uint8.byteLength).toString('utf8');
        },

        async writeFile(segs) {
            throw vfsError('EROFS', `Read-only attachment: /attachments/${segs.join('/')}`);
        },

        async rm(segs) {
            throw vfsError('EROFS', `Read-only attachment: /attachments/${segs.join('/')}`);
        },

        async mkdir(segs) {
            throw vfsError('EROFS', `Read-only attachment directory: /attachments/${segs.join('/')}`);
        },
    };
}
