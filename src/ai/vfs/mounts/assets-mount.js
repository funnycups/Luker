import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import writeFileAtomic from 'write-file-atomic';

import { USER_DIRECTORY_TEMPLATE } from '../../../constants.js';
import { removeMetadata } from '../../../endpoints/image-metadata.js';
import { deleteFont, listFonts, renameFont, uploadFont } from '../../../fonts/service.js';
import { invalidateThumbnail } from '../../../media/thumbnails.js';
import { isGitMetadataSegment, isPathUnderParent, resolvePathWithinParent } from '../../../util.js';
import {
    cachedVfsRead,
    cloneJson,
    encodeResourceSeg,
    formatJson,
    isPlainObject,
    makeDirStat,
    makeDirent,
    makeFileStat,
    normalizeVfsOwner,
    recordVfsMutation,
    toUint8Array,
    vfsError,
    withVfsPersistentWrite,
} from '../path-utils.js';

const FONT_EXT_RE = /\.(woff2|woff|ttf|otf)$/i;
const ASSET_BUCKETS = new Set(['backgrounds', 'avatars', 'sprites']);

function resolveAssetRoot(owner, bucket) {
    const dirs = normalizeVfsOwner(owner)?.directories || {};
    const userRoot = typeof dirs.root === 'string' && dirs.root.trim() ? dirs.root : '';
    switch (bucket) {
        case 'fonts':
            return (typeof dirs.fonts === 'string' && dirs.fonts.trim())
                ? path.resolve(dirs.fonts)
                : (userRoot ? path.resolve(userRoot, USER_DIRECTORY_TEMPLATE.fonts) : null);
        case 'backgrounds':
            return (typeof dirs.backgrounds === 'string' && dirs.backgrounds.trim())
                ? path.resolve(dirs.backgrounds)
                : (userRoot ? path.resolve(userRoot, USER_DIRECTORY_TEMPLATE.backgrounds) : null);
        case 'avatars':
            return (typeof dirs.avatars === 'string' && dirs.avatars.trim())
                ? path.resolve(dirs.avatars)
                : (userRoot ? path.resolve(userRoot, USER_DIRECTORY_TEMPLATE.avatars) : null);
        case 'sprites':
            return (typeof dirs.characters === 'string' && dirs.characters.trim())
                ? path.resolve(dirs.characters)
                : (userRoot ? path.resolve(userRoot, USER_DIRECTORY_TEMPLATE.characters) : null);
        default:
            return null;
    }
}

function assertSafeRelSegments(segs, vfsPath) {
    if (!Array.isArray(segs) || segs.length === 0) {
        throw vfsError('EINVAL', `Invalid asset path: ${vfsPath}`);
    }
    for (const seg of segs) {
        if (typeof seg !== 'string' || !seg || seg === '.' || seg === '..' || seg.includes('\0') || /[/\\]/.test(seg) || isGitMetadataSegment(seg)) {
            throw vfsError('EINVAL', `Invalid asset path segment "${seg}" in ${vfsPath}`);
        }
    }
}

function resolveBucketDiskPath(owner, bucket, segs, vfsPath) {
    if (!ASSET_BUCKETS.has(bucket)) {
        throw vfsError('ENOENT', `Unknown asset bucket: ${bucket}`);
    }
    assertSafeRelSegments(segs, vfsPath);
    if (bucket === 'avatars' && segs.length !== 1) {
        throw vfsError('EINVAL', `User avatars do not support nested subdirectories: ${vfsPath}`);
    }
    const rootDir = resolveAssetRoot(owner, bucket);
    if (!rootDir) {
        throw vfsError('EINVAL', `Asset directory unavailable for ${bucket}`);
    }
    const relPath = segs.join('/');
    const fullPath = resolvePathWithinParent(rootDir, relPath);
    if (!fullPath || fullPath === rootDir) {
        throw vfsError('EINVAL', `Asset path escapes bucket root: ${vfsPath}`);
    }
    // Under sprites (= characters dir), never allow reading/writing top-level character PNG files directly.
    if (bucket === 'sprites' && segs.length === 1) {
        return { rootDir, relPath, fullPath, isSpriteCharRoot: true };
    }
    return { rootDir, relPath, fullPath, isSpriteCharRoot: false };
}

async function invalidateAssetSideEffects(owner, bucket, relPath, { deleted = false } = {}) {
    const dirs = normalizeVfsOwner(owner)?.directories;
    if (!dirs) return;
    if (bucket === 'backgrounds') {
        if (typeof dirs.thumbnailsBg === 'string' && dirs.thumbnailsBg) {
            invalidateThumbnail(dirs, 'bg', relPath);
        }
        if (deleted && typeof dirs.root === 'string' && dirs.root) {
            try {
                await removeMetadata(dirs.root, path.join('backgrounds', relPath));
            } catch {
                // Metadata index entry may not exist for newly written files
            }
        }
    } else if (bucket === 'avatars') {
        if (typeof dirs.thumbnailsPersona === 'string' && dirs.thumbnailsPersona) {
            invalidateThumbnail(dirs, 'persona', relPath);
        }
    }
}

// ────────────────────────── Fonts Direct Helpers ──────────────────────────

async function findFontBySelector(owner, selector) {
    const fonts = await listFonts(owner);
    const trimmed = String(selector || '').trim();
    if (!trimmed) return null;
    const withoutJson = trimmed.endsWith('.json') ? trimmed.slice(0, -'.json'.length) : trimmed;
    return fonts.find(f =>
        f.file === trimmed
        || f.id === trimmed
        || f.id === withoutJson
        || (f.valid && f.name === trimmed),
    ) || null;
}

export async function readAssetFontSnapshot(owner, fontId) {
    const fontsDir = resolveAssetRoot(owner, 'fonts');
    if (!fontsDir) return { existed: false, kind: 'json', value: null };
    const manifestPath = path.join(fontsDir, `${fontId}.json`);
    if (!isPathUnderParent(fontsDir, manifestPath)) {
        return { existed: false, kind: 'json', value: null };
    }
    let rawManifest;
    try {
        rawManifest = await fsPromises.readFile(manifestPath, 'utf8');
    } catch (err) {
        if (err?.code === 'ENOENT') return { existed: false, kind: 'json', value: null };
        throw err;
    }
    let manifest;
    try {
        manifest = JSON.parse(rawManifest);
    } catch {
        return { existed: false, kind: 'json', value: null };
    }
    let base64 = null;
    if (manifest?.source === 'local' && typeof manifest.file === 'string' && manifest.file) {
        const binPath = path.resolve(fontsDir, path.basename(manifest.file));
        if (isPathUnderParent(fontsDir, binPath)) {
            try {
                const buf = await fsPromises.readFile(binPath);
                base64 = buf.toString('base64');
            } catch (err) {
                if (err?.code !== 'ENOENT') throw err;
            }
        }
    }
    return {
        existed: true,
        kind: 'json',
        value: {
            id: fontId,
            manifest: cloneJson(manifest),
            ...(base64 !== null ? { base64 } : {}),
        },
    };
}

export async function restoreAssetFontFromSnapshot(ctx, fontId, snapshotDoc, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(snapshotDoc) || !isPlainObject(snapshotDoc.manifest)) {
        throw vfsError('EINVAL', `Invalid font snapshot payload for ${fontId}`);
    }
    const fontsDir = resolveAssetRoot(ctx.owner, 'fonts');
    if (!fontsDir) throw vfsError('EINVAL', 'Fonts directory is unavailable');
    const beforeSnapshot = await readAssetFontSnapshot(ctx.owner, fontId);

    const manifest = cloneJson(snapshotDoc.manifest);
    manifest.id = fontId;
    const manifestPath = path.join(fontsDir, `${fontId}.json`);

    await withVfsPersistentWrite(ctx.owner, async () => {
        await fsPromises.mkdir(fontsDir, { recursive: true });
        if (manifest.source === 'local' && typeof manifest.file === 'string' && typeof snapshotDoc.base64 === 'string') {
            const binPath = path.resolve(fontsDir, path.basename(manifest.file));
            if (!isPathUnderParent(fontsDir, binPath)) {
                throw vfsError('EINVAL', `Invalid font binary filename: ${manifest.file}`);
            }
            await writeFileAtomic(binPath, Buffer.from(snapshotDoc.base64, 'base64'));
        }
        await writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2));
    }, { skipGate });

    const afterSnapshot = await readAssetFontSnapshot(ctx.owner, fontId);
    await recordVfsMutation(ctx, {
        resourceId: `asset_font:${encodeResourceSeg(fontId)}`,
        path: `/assets/fonts/${manifest.file || `${fontId}.json`}`,
        label: `Font ${manifest.name || fontId}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: { domain: 'fonts', target: fontId, action: beforeSnapshot.existed ? 'write' : 'create' },
        skipLedger,
    });
}

export async function uploadAssetFontDirect(ctx, fileName, content, { skipLedger = false, skipGate = false } = {}) {
    const bytes = Buffer.from(toUint8Array(content));
    let created;
    await withVfsPersistentWrite(ctx.owner, async () => {
        created = await uploadFont(ctx.owner, {
            buffer: bytes,
            originalName: fileName,
            name: fileName.replace(FONT_EXT_RE, ''),
        }, { syncGate: false });
    }, { skipGate });

    const afterSnapshot = await readAssetFontSnapshot(ctx.owner, created.id);
    await recordVfsMutation(ctx, {
        resourceId: `asset_font:${encodeResourceSeg(created.id)}`,
        path: `/assets/fonts/${created.file}`,
        label: `Font ${created.name} (${created.file})`,
        kind: 'json',
        beforeSnapshot: { existed: false, kind: 'json', value: null },
        afterSnapshot,
        event: { domain: 'fonts', target: created.id, action: 'create' },
        skipLedger,
    });

    return {
        canonicalPath: `/assets/fonts/${created.file}`,
        id: created.id,
        name: created.name,
        family: created.family,
        file: created.file,
    };
}

export async function renameAssetFontDirect(ctx, selector, nextRawName, { skipLedger = false, skipGate = false } = {}) {
    const target = await findFontBySelector(ctx.owner, selector);
    if (!target) {
        throw vfsError('ENOENT', `Font not found: /assets/fonts/${selector}`);
    }
    const nextName = String(nextRawName || '').replace(FONT_EXT_RE, '').replace(/\.json$/i, '').trim();
    if (!nextName) {
        throw vfsError('EINVAL', 'Font display name cannot be empty');
    }
    const beforeSnapshot = await readAssetFontSnapshot(ctx.owner, target.id);
    await withVfsPersistentWrite(ctx.owner, async () => {
        await renameFont(ctx.owner, target.id, nextName, { syncGate: false });
    }, { skipGate });
    const afterSnapshot = await readAssetFontSnapshot(ctx.owner, target.id);
    await recordVfsMutation(ctx, {
        resourceId: `asset_font:${encodeResourceSeg(target.id)}`,
        path: `/assets/fonts/${target.file || `${target.id}.json`}`,
        label: `Font ${nextName}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: { domain: 'fonts', target: target.id, action: 'write' },
        skipLedger,
    });
}

export async function deleteAssetFontDirect(ctx, selector, { skipLedger = false, skipGate = false } = {}) {
    const target = await findFontBySelector(ctx.owner, selector);
    if (!target) {
        throw vfsError('ENOENT', `Font not found: /assets/fonts/${selector}`);
    }
    const beforeSnapshot = await readAssetFontSnapshot(ctx.owner, target.id);
    await withVfsPersistentWrite(ctx.owner, async () => {
        await deleteFont(ctx.owner, target.id, { syncGate: false });
    }, { skipGate });
    await recordVfsMutation(ctx, {
        resourceId: `asset_font:${encodeResourceSeg(target.id)}`,
        path: `/assets/fonts/${target.file || `${target.id}.json`}`,
        label: `Font ${target.name || target.id}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: { domain: 'fonts', target: target.id, action: 'delete' },
        skipLedger,
    });
}

// ────────────────────────── Binary Asset File Direct Helpers ──────────────────────────

export async function readAssetFileSnapshot(owner, bucket, relPath) {
    if (!ASSET_BUCKETS.has(bucket)) {
        return { existed: false, kind: 'json', value: null };
    }
    const segs = String(relPath || '').split('/').filter(Boolean);
    if (segs.length === 0 || (bucket === 'sprites' && segs.length < 2)) {
        return { existed: false, kind: 'json', value: null };
    }
    let fullPath;
    try {
        ({ fullPath } = resolveBucketDiskPath(owner, bucket, segs, `/assets/${bucket}/${relPath}`));
    } catch {
        return { existed: false, kind: 'json', value: null };
    }
    let buf;
    try {
        buf = await fsPromises.readFile(fullPath);
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR' || err?.code === 'EISDIR') {
            return { existed: false, kind: 'json', value: null };
        }
        throw err;
    }
    return {
        existed: true,
        kind: 'json',
        value: { encoding: 'base64', base64: buf.toString('base64'), size: buf.length },
    };
}

export async function writeAssetFileDirect(ctx, bucket, relPath, content, { skipLedger = false, skipGate = false } = {}) {
    const segs = String(relPath || '').split('/').filter(Boolean);
    const vfsPath = `/assets/${bucket}/${relPath}`;
    const { fullPath, isSpriteCharRoot } = resolveBucketDiskPath(ctx.owner, bucket, segs, vfsPath);
    if (isSpriteCharRoot) {
        throw vfsError('EISDIR', 'Sprites must be placed inside a character folder: /assets/sprites/<character>/<file>');
    }
    const bytes = isPlainObject(content) && typeof content.base64 === 'string'
        ? Buffer.from(content.base64, 'base64')
        : Buffer.from(toUint8Array(content));

    const beforeSnapshot = await readAssetFileSnapshot(ctx.owner, bucket, relPath);
    await withVfsPersistentWrite(ctx.owner, async () => {
        await fsPromises.mkdir(path.dirname(fullPath), { recursive: true });
        await writeFileAtomic(fullPath, bytes);
    }, { skipGate });
    await invalidateAssetSideEffects(ctx.owner, bucket, relPath, { deleted: false });

    const afterSnapshot = await readAssetFileSnapshot(ctx.owner, bucket, relPath);
    await recordVfsMutation(ctx, {
        resourceId: `asset_file:${encodeResourceSeg(bucket)}#${encodeResourceSeg(relPath)}`,
        path: vfsPath,
        label: `Asset ${bucket}/${relPath}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: {
            domain: bucket,
            target: bucket === 'sprites' ? segs[0] : relPath,
            action: beforeSnapshot.existed ? 'write' : 'create',
        },
        skipLedger,
    });
}

export async function deleteAssetFileDirect(ctx, bucket, relPath, { skipLedger = false, skipGate = false } = {}) {
    const segs = String(relPath || '').split('/').filter(Boolean);
    const vfsPath = `/assets/${bucket}/${relPath}`;
    const { fullPath, isSpriteCharRoot } = resolveBucketDiskPath(ctx.owner, bucket, segs, vfsPath);
    if (isSpriteCharRoot) {
        throw vfsError('EISDIR', `Cannot remove sprite character directory as file: ${vfsPath}`);
    }
    const beforeSnapshot = await readAssetFileSnapshot(ctx.owner, bucket, relPath);
    if (!beforeSnapshot.existed) {
        throw vfsError('ENOENT', `Asset not found: ${vfsPath}`);
    }
    await withVfsPersistentWrite(ctx.owner, async () => {
        try {
            await fsPromises.unlink(fullPath);
        } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
        }
    }, { skipGate });
    await invalidateAssetSideEffects(ctx.owner, bucket, relPath, { deleted: true });

    await recordVfsMutation(ctx, {
        resourceId: `asset_file:${encodeResourceSeg(bucket)}#${encodeResourceSeg(relPath)}`,
        path: vfsPath,
        label: `Asset ${bucket}/${relPath}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: {
            domain: bucket,
            target: bucket === 'sprites' ? segs[0] : relPath,
            action: 'delete',
        },
        skipLedger,
    });
}

async function collectAssetRelativeFiles(dirPath, prefix = '') {
    let entries;
    try {
        entries = await fsPromises.readdir(dirPath, { withFileTypes: true });
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return [];
        throw err;
    }
    const files = [];
    for (const entry of entries) {
        if (entry.name.startsWith('.') || isGitMetadataSegment(entry.name)) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
            files.push(...(await collectAssetRelativeFiles(full, rel)));
        } else if (entry.isFile()) {
            files.push(rel);
        }
    }
    return files.sort((a, b) => a.localeCompare(b));
}

// ────────────────────────── Mount Factory (/assets/) ──────────────────────────

export function createAssetsMount(ctx) {
    async function listFontsCached() {
        return await cachedVfsRead(ctx, 'assets:fonts:list', () => listFonts(ctx.owner));
    }

    return {
        async lstat(segs) {
            const fullPath = `/assets/${segs.join('/')}`;
            if (segs.length === 0) return makeDirStat();
            const bucket = segs[0];
            if (bucket === 'fonts') {
                if (segs.length === 1) return makeDirStat();
                if (segs.length === 2) {
                    if (segs[1] === 'catalog.json') {
                        const catalog = await listFontsCached();
                        return makeFileStat(Buffer.byteLength(formatJson(catalog), 'utf8'), undefined, 0o444);
                    }
                    const found = await findFontBySelector(ctx.owner, segs[1]);
                    if (!found || found.source !== 'local' || !found.file) {
                        throw vfsError('ENOENT', `Font file not found: ${fullPath}`);
                    }
                    const fontsDir = resolveAssetRoot(ctx.owner, 'fonts');
                    const binPath = path.resolve(fontsDir, path.basename(found.file));
                    const st = await fsPromises.lstat(binPath).catch(() => null);
                    if (!st || !st.isFile()) throw vfsError('ENOENT', `Font file not found: ${fullPath}`);
                    return makeFileStat(st.size, st.mtime);
                }
                throw vfsError('ENOENT', `Not found: ${fullPath}`);
            }

            if (ASSET_BUCKETS.has(bucket)) {
                if (segs.length === 1) return makeDirStat();
                const subSegs = segs.slice(1);
                const { fullPath: diskPath, isSpriteCharRoot } = resolveBucketDiskPath(ctx.owner, bucket, subSegs, fullPath);
                let st;
                try {
                    st = await fsPromises.lstat(diskPath);
                } catch (err) {
                    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
                        throw vfsError('ENOENT', `Not found: ${fullPath}`);
                    }
                    throw err;
                }
                if (isSpriteCharRoot) {
                    if (!st.isDirectory()) throw vfsError('ENOENT', `Not a sprite directory: ${fullPath}`);
                    return makeDirStat(st.mtime);
                }
                if (st.isDirectory()) return makeDirStat(st.mtime);
                if (st.isFile()) return makeFileStat(st.size, st.mtime);
                throw vfsError('ENOENT', `Not found: ${fullPath}`);
            }

            throw vfsError('ENOENT', `Not found: ${fullPath}`);
        },

        async readdir(segs) {
            const fullPath = `/assets/${segs.join('/')}`;
            if (segs.length === 0) {
                return [
                    makeDirent('fonts', 'directory'),
                    makeDirent('backgrounds', 'directory'),
                    makeDirent('avatars', 'directory'),
                    makeDirent('sprites', 'directory'),
                ];
            }
            const bucket = segs[0];
            if (bucket === 'fonts') {
                if (segs.length !== 1) throw vfsError('ENOTDIR', `Not a directory: ${fullPath}`);
                const fonts = await listFontsCached();
                const entries = [makeDirent('catalog.json', 'file')];
                for (const font of fonts) {
                    if (font.valid && font.source === 'local' && font.file) {
                        entries.push(makeDirent(font.file, 'file'));
                    }
                }
                return entries;
            }

            if (ASSET_BUCKETS.has(bucket)) {
                const rootDir = resolveAssetRoot(ctx.owner, bucket);
                if (!rootDir) return [];
                const targetDir = segs.length === 1
                    ? rootDir
                    : resolveBucketDiskPath(ctx.owner, bucket, segs.slice(1), fullPath).fullPath;
                let entries;
                try {
                    entries = await fsPromises.readdir(targetDir, { withFileTypes: true });
                } catch (err) {
                    if (err?.code === 'ENOENT') {
                        if (segs.length === 1) return [];
                        throw vfsError('ENOENT', `Not found: ${fullPath}`);
                    }
                    if (err?.code === 'ENOTDIR') {
                        throw vfsError('ENOTDIR', `Not a directory: ${fullPath}`);
                    }
                    throw err;
                }
                return entries
                    .filter((e) => {
                        if (e.name.startsWith('.') || isGitMetadataSegment(e.name)) return false;
                        if (bucket === 'sprites' && segs.length === 1) {
                            return e.isDirectory();
                        }
                        if (bucket === 'avatars') {
                            return e.isFile();
                        }
                        return e.isFile() || e.isDirectory();
                    })
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map(e => makeDirent(e.name, e.isDirectory() ? 'directory' : 'file'));
            }

            throw vfsError('ENOENT', `Not found: ${fullPath}`);
        },

        async readFileBuffer(segs) {
            const fullPath = `/assets/${segs.join('/')}`;
            if (segs.length === 0) throw vfsError('EISDIR', 'Is a directory: /assets');
            const bucket = segs[0];
            if (bucket === 'fonts') {
                if (segs.length === 2 && segs[1] === 'catalog.json') {
                    return toUint8Array(formatJson(await listFontsCached()));
                }
                if (segs.length === 2) {
                    const found = await findFontBySelector(ctx.owner, segs[1]);
                    if (!found || found.source !== 'local' || !found.file) {
                        throw vfsError('ENOENT', `Font file not found: ${fullPath}`);
                    }
                    const fontsDir = resolveAssetRoot(ctx.owner, 'fonts');
                    const binPath = path.resolve(fontsDir, path.basename(found.file));
                    return new Uint8Array(await fsPromises.readFile(binPath));
                }
                throw vfsError('ENOENT', `File not found: ${fullPath}`);
            }

            if (ASSET_BUCKETS.has(bucket) && segs.length >= 2) {
                const { fullPath: diskPath, isSpriteCharRoot } = resolveBucketDiskPath(ctx.owner, bucket, segs.slice(1), fullPath);
                if (isSpriteCharRoot) throw vfsError('EISDIR', `Is a directory: ${fullPath}`);
                try {
                    return new Uint8Array(await fsPromises.readFile(diskPath));
                } catch (err) {
                    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
                        throw vfsError('ENOENT', `File not found: ${fullPath}`);
                    }
                    if (err?.code === 'EISDIR') {
                        throw vfsError('EISDIR', `Is a directory: ${fullPath}`);
                    }
                    throw err;
                }
            }

            throw vfsError('ENOENT', `File not found: ${fullPath}`);
        },

        async readFile(segs) {
            const buf = await this.readFileBuffer(segs);
            return Buffer.from(buf).toString('utf8');
        },

        async writeFile(segs, content) {
            const fullPath = `/assets/${segs.join('/')}`;
            if (segs.length < 2) {
                throw vfsError('EROFS', `Cannot write to ${fullPath}`);
            }
            const bucket = segs[0];
            if (bucket === 'fonts') {
                if (segs.length !== 2) {
                    throw vfsError('EINVAL', `Fonts must be placed directly under /assets/fonts/<file>: ${fullPath}`);
                }
                if (segs[1] === 'catalog.json') {
                    throw vfsError('EROFS', `Read-only font catalog: ${fullPath}`);
                }
                return await uploadAssetFontDirect(ctx, segs[1], content);
            }
            if (ASSET_BUCKETS.has(bucket)) {
                const relPath = segs.slice(1).join('/');
                await writeAssetFileDirect(ctx, bucket, relPath, content);
                return;
            }
            throw vfsError('EROFS', `Cannot write to ${fullPath}`);
        },

        async mkdir(segs, options = {}) {
            const fullPath = `/assets/${segs.join('/')}`;
            if (segs.length <= 1) {
                if (options.recursive && (segs.length === 0 || segs[0] === 'fonts' || ASSET_BUCKETS.has(segs[0]))) {
                    return;
                }
                throw vfsError('EEXIST', `Directory already exists: ${fullPath}`);
            }
            const bucket = segs[0];
            if (bucket === 'backgrounds' || bucket === 'sprites') {
                const { fullPath: diskPath } = resolveBucketDiskPath(ctx.owner, bucket, segs.slice(1), fullPath);
                if (!options.recursive && fs.existsSync(diskPath)) {
                    throw vfsError('EEXIST', `Directory already exists: ${fullPath}`);
                }
                await withVfsPersistentWrite(ctx.owner, async () => {
                    await fsPromises.mkdir(diskPath, { recursive: true });
                });
                return;
            }
            throw vfsError('EROFS', `Cannot create directory: ${fullPath}`);
        },

        assertCanRemoveFile(segs) {
            const fullPath = `/assets/${segs.join('/')}`;
            if (segs.length === 2 && segs[0] === 'fonts' && segs[1] !== 'catalog.json') return;
            if (segs.length >= 2 && ASSET_BUCKETS.has(segs[0])) {
                if (segs[0] === 'sprites' && segs.length < 3) {
                    throw vfsError('EISDIR', `Cannot move sprite character directory as file: ${fullPath}`);
                }
                return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },

        async rm(segs, options = {}) {
            const fullPath = `/assets/${segs.join('/')}`;
            if (segs.length < 2) {
                throw vfsError('EROFS', `Cannot remove ${fullPath}`);
            }
            const bucket = segs[0];
            if (bucket === 'fonts') {
                if (segs.length !== 2 || segs[1] === 'catalog.json') {
                    throw vfsError('EROFS', `Cannot remove ${fullPath}`);
                }
                try {
                    await deleteAssetFontDirect(ctx, segs[1]);
                } catch (err) {
                    if (options.force && err?.code === 'ENOENT') return;
                    throw err;
                }
                return;
            }
            if (ASSET_BUCKETS.has(bucket)) {
                const subSegs = segs.slice(1);
                const relPath = subSegs.join('/');
                const { fullPath: diskPath, isSpriteCharRoot } = resolveBucketDiskPath(ctx.owner, bucket, subSegs, fullPath);
                let st;
                try {
                    st = await fsPromises.lstat(diskPath);
                } catch (err) {
                    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
                        if (options.force) return;
                        throw vfsError('ENOENT', `Not found: ${fullPath}`);
                    }
                    throw err;
                }
                if (isSpriteCharRoot && !st.isDirectory()) {
                    throw vfsError('ENOENT', `Not a sprite directory: ${fullPath}`);
                }
                if (st.isDirectory()) {
                    if (!options.recursive) {
                        throw vfsError('EISDIR', `Cannot remove directory without recursive flag: ${fullPath}`);
                    }
                    const childFiles = await collectAssetRelativeFiles(diskPath, relPath);
                    for (const childRel of childFiles) {
                        await deleteAssetFileDirect(ctx, bucket, childRel);
                    }
                    await withVfsPersistentWrite(ctx.owner, async () => {
                        await fsPromises.rm(diskPath, { recursive: true, force: true });
                    });
                    if (childFiles.length === 0 && typeof ctx.onMutated === 'function') {
                        await ctx.onMutated({
                            domain: bucket,
                            target: bucket === 'sprites' ? subSegs[0] : relPath,
                            action: 'delete',
                        });
                    }
                    return;
                }
                await deleteAssetFileDirect(ctx, bucket, relPath);
                return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },

        async mv(srcSegs, dstSegs) {
            if (srcSegs.length < 2 || dstSegs.length < 2 || srcSegs[0] !== dstSegs[0]) {
                return false;
            }
            const bucket = srcSegs[0];
            if (bucket === 'fonts') {
                if (srcSegs.length !== 2 || dstSegs.length !== 2 || srcSegs[1] === 'catalog.json' || dstSegs[1] === 'catalog.json') {
                    throw vfsError('EINVAL', 'Font rename requires /assets/fonts/<id-or-file> -> /assets/fonts/<new-display-name>');
                }
                await renameAssetFontDirect(ctx, srcSegs[1], dstSegs[1]);
                return true;
            }
            if (ASSET_BUCKETS.has(bucket)) {
                const srcRel = srcSegs.slice(1).join('/');
                const dstRel = dstSegs.slice(1).join('/');
                if (srcRel === dstRel) return true;
                const srcInfo = resolveBucketDiskPath(ctx.owner, bucket, srcSegs.slice(1), `/assets/${srcSegs.join('/')}`);
                const dstInfo = resolveBucketDiskPath(ctx.owner, bucket, dstSegs.slice(1), `/assets/${dstSegs.join('/')}`);
                const st = await fsPromises.lstat(srcInfo.fullPath).catch((err) => {
                    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
                        throw vfsError('ENOENT', `Not found: /assets/${srcSegs.join('/')}`);
                    }
                    throw err;
                });
                if (srcInfo.isSpriteCharRoot && !st.isDirectory()) {
                    throw vfsError('ENOENT', `Not a sprite directory: /assets/${srcSegs.join('/')}`);
                }
                if (st.isDirectory()) {
                    if (dstRel.startsWith(`${srcRel}/`)) {
                        throw vfsError('EINVAL', `Cannot move asset directory into itself: ${srcRel} -> ${dstRel}`);
                    }
                    const childFiles = await collectAssetRelativeFiles(srcInfo.fullPath, srcRel);
                    for (const childRel of childFiles) {
                        const tail = childRel.slice(srcRel.length + 1);
                        const nextRel = `${dstRel}/${tail}`;
                        const { fullPath: childDisk } = resolveBucketDiskPath(ctx.owner, bucket, childRel.split('/'), `/assets/${bucket}/${childRel}`);
                        const bytes = new Uint8Array(await fsPromises.readFile(childDisk));
                        await writeAssetFileDirect(ctx, bucket, nextRel, bytes);
                        await deleteAssetFileDirect(ctx, bucket, childRel);
                    }
                    await withVfsPersistentWrite(ctx.owner, async () => {
                        if (childFiles.length === 0) {
                            await fsPromises.mkdir(dstInfo.fullPath, { recursive: true });
                        }
                        await fsPromises.rm(srcInfo.fullPath, { recursive: true, force: true });
                    });
                    if (childFiles.length === 0 && typeof ctx.onMutated === 'function') {
                        await ctx.onMutated({
                            domain: bucket,
                            target: bucket === 'sprites' ? dstSegs[1] : dstRel,
                            action: 'rename',
                        });
                    }
                    return true;
                }
                if (dstInfo.isSpriteCharRoot) {
                    throw vfsError('EISDIR', 'Destination must include filename inside sprite character folder');
                }
                const bytes = new Uint8Array(await fsPromises.readFile(srcInfo.fullPath));
                await writeAssetFileDirect(ctx, bucket, dstRel, bytes);
                await deleteAssetFileDirect(ctx, bucket, srcRel);
                return true;
            }
            return false;
        },
    };
}
