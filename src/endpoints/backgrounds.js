import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import express from 'express';
import mime from 'mime-types';
import sanitize from 'sanitize-filename';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

import { invalidateThumbnail } from './thumbnails.js';
import { thumbnailDimensions, readMetadataIndex, renameMetadata, removeMetadata, getOrGenerateMetadataBatch } from './image-metadata.js';
import { getImages, getUniqueName, isPathUnderParent, resolvePathWithinParent } from '../util.js';
import { getFileNameValidationFunction } from '../middleware/validateFileName.js';
import { StorageReadOnlyError } from '../storage/errors.js';
import { assertWritable } from '../storage/read-only-mode.js';

export const router = express.Router();

async function resolveRealDir(dirPath) {
    try {
        return await fs.promises.realpath(dirPath);
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return path.resolve(dirPath);
        }
        throw err;
    }
}

function normalizeBackgroundSourcePath(rawPath) {
    if (typeof rawPath !== 'string') return { ok: false, error: 'sourcePath must be a string.' };
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) {
        return { ok: false, error: 'Invalid sourcePath.' };
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith('//')) {
        return { ok: false, error: 'External URLs are not supported for server copy.' };
    }
    const withoutQuery = trimmed.split(/[?#]/, 1)[0];
    let decoded;
    try {
        decoded = decodeURIComponent(withoutQuery);
    } catch {
        return { ok: false, error: 'Invalid URL encoding in sourcePath.' };
    }
    if (!decoded || decoded.includes('\0') || decoded.includes('\\') || decoded.startsWith('//')) {
        return { ok: false, error: 'Invalid sourcePath.' };
    }
    return { ok: true, relativePath: decoded.replace(/^\/+/, '') };
}

async function resolveAllowedBackgroundSource(directories, rawSourcePath) {
    const normalized = normalizeBackgroundSourcePath(rawSourcePath);
    if (!normalized.ok) {
        return { ok: false, status: 400, error: normalized.error };
    }

    const rel = normalized.relativePath;
    let allowedDir;
    let subPath;
    if (rel.startsWith('user/images/')) {
        allowedDir = directories.userImages;
        subPath = rel.slice('user/images/'.length);
    } else if (rel.startsWith('backgrounds/')) {
        allowedDir = directories.backgrounds;
        subPath = rel.slice('backgrounds/'.length);
    } else {
        return { ok: false, status: 400, error: 'Source path must be under user/images or backgrounds.' };
    }

    if (!subPath) {
        return { ok: false, status: 400, error: 'Source file path is required.' };
    }

    const resolvedDir = path.resolve(allowedDir);
    const sourceAbs = resolvePathWithinParent(resolvedDir, subPath);
    if (!sourceAbs || sourceAbs === resolvedDir) {
        return { ok: false, status: 403, error: 'Source path escapes allowed directory.' };
    }

    let lstat;
    try {
        lstat = await fs.promises.lstat(sourceAbs);
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return { ok: false, status: 404, error: 'Source background not found.' };
        }
        if (err?.code === 'ENOTDIR') {
            return { ok: false, status: 400, error: 'Invalid source path.' };
        }
        throw err;
    }

    if (lstat.isSymbolicLink()) {
        const linkTarget = await fs.promises.readlink(sourceAbs);
        const resolvedLinkTarget = path.resolve(path.dirname(sourceAbs), linkTarget);
        if (!isPathUnderParent(resolvedDir, resolvedLinkTarget) || resolvedLinkTarget === resolvedDir) {
            return { ok: false, status: 403, error: 'Symlink target escapes allowed directory.' };
        }
    }

    const realAllowedDir = await resolveRealDir(resolvedDir);
    let realSource;
    try {
        realSource = await fs.promises.realpath(sourceAbs);
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return { ok: false, status: 404, error: 'Source background not found.' };
        }
        throw err;
    }

    if (!isPathUnderParent(realAllowedDir, realSource) || realSource === realAllowedDir) {
        return { ok: false, status: 403, error: 'Symlink target escapes allowed directory.' };
    }

    const stat = await fs.promises.stat(realSource);
    if (!stat.isFile()) {
        return { ok: false, status: 400, error: 'Source path must be a regular file.' };
    }

    return { ok: true, realSource };
}

router.post('/all', async function (request, response) {
    try {
        const images = getImages(request.user.directories.backgrounds);
        const config = { width: thumbnailDimensions.bg[0], height: thumbnailDimensions.bg[1] };

        // Get metadata for all images to provide isAnimated flag to client
        const relativePaths = images.map(img => path.join('backgrounds', img));
        const { results: metadataMap } = await getOrGenerateMetadataBatch(request.user.directories.root, relativePaths, 'bg');

        // Build response with metadata for each image
        const imagesWithMetadata = images.map(img => {
            const relativePath = path.join('backgrounds', img);
            const metadata = metadataMap[relativePath];
            return {
                filename: img,
                isAnimated: metadata?.isAnimated ?? false,
            };
        });

        response.json({ images: imagesWithMetadata, config });
    } catch (error) {
        console.error('[Backgrounds] Error fetching backgrounds:', error);
        response.status(500).json({ error: 'Failed to fetch backgrounds' });
    }
});

/**
 * POST /api/backgrounds/folders
 * Returns folders and per-image folderIds from the metadata index.
 * Loaded separately from /all to avoid blocking image rendering.
 */
router.post('/folders', async function (request, response) {
    try {
        const index = await readMetadataIndex(request.user.directories.root);
        const folders = index.folders || [];

        // Build a slim map of image → folderIds for the frontend
        /** @type {Object.<string, string[]>} */
        const imageFolderMap = {};
        for (const [relativePath, meta] of Object.entries(index.images)) {
            if (Array.isArray(meta.folderIds) && meta.folderIds.length > 0) {
                // Strip the directory prefix to get just the filename
                const filename = relativePath.split('/').pop() || relativePath;
                imageFolderMap[filename] = meta.folderIds;
            }
        }

        response.json({ folders, imageFolderMap });
    } catch (error) {
        console.error('[Backgrounds] Folders endpoint error:', error);
        response.status(500).json({ error: 'Internal server error.' });
    }
});

router.post('/delete', getFileNameValidationFunction('bg'), async function (request, response, next) {
    try {
        assertWritable();
        if (!request.body) return response.sendStatus(400);

        if (request.body.bg !== sanitize(request.body.bg)) {
            console.error('Malicious bg name prevented');
            return response.sendStatus(403);
        }

        const fileName = path.join(request.user.directories.backgrounds, sanitize(request.body.bg));

        if (!fs.existsSync(fileName)) {
            console.error('BG file not found');
            return response.sendStatus(400);
        }

        fs.unlinkSync(fileName);
        invalidateThumbnail(request.user.directories, 'bg', request.body.bg);

        // Remove metadata for deleted image
        const relativePath = path.join('backgrounds', request.body.bg);
        await removeMetadata(request.user.directories.root, relativePath).catch(err => {
            console.warn('[Backgrounds] Failed to remove metadata:', err.message);
        });

        return response.send('ok');
    } catch (err) {
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        console.error(err);
        response.sendStatus(500);
    }
});

router.post('/rename', async function (request, response, next) {
    try {
        assertWritable();
        if (!request.body) return response.sendStatus(400);

        const rawOldBg = request.body.old_bg;
        const rawNewBg = request.body.new_bg;
        if (typeof rawOldBg !== 'string' || typeof rawNewBg !== 'string') {
            return response.status(400).send('Invalid background filename.');
        }
        const safeOldBg = sanitize(rawOldBg);
        const safeNewBg = sanitize(rawNewBg);
        if (!safeOldBg || !safeNewBg || rawOldBg !== safeOldBg || rawNewBg !== safeNewBg) {
            return response.status(400).send('Invalid background filename.');
        }
        const oldFileName = path.join(request.user.directories.backgrounds, safeOldBg);
        const newFileName = path.join(request.user.directories.backgrounds, safeNewBg);

        if (!fs.existsSync(oldFileName)) {
            console.error('BG file not found');
            return response.sendStatus(400);
        }

        if (fs.existsSync(newFileName)) {
            console.error('New BG file already exists');
            return response.sendStatus(400);
        }

        fs.renameSync(oldFileName, newFileName);
        invalidateThumbnail(request.user.directories, 'bg', safeOldBg);

        // Update metadata for renamed image
        const oldRelativePath = path.join('backgrounds', safeOldBg);
        const newRelativePath = path.join('backgrounds', safeNewBg);
        await renameMetadata(request.user.directories.root, oldRelativePath, newRelativePath).catch(err => {
            console.warn('[Backgrounds] Failed to rename metadata:', err.message);
        });

        return response.send('ok');
    } catch (err) {
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        console.error(err);
        response.sendStatus(500);
    }
});

router.post('/upload', async function (request, response, next) {
    const img_path = request.file?.destination && request.file?.filename
        ? path.join(request.file.destination, request.file.filename)
        : '';
    try {
        assertWritable();
        if (!request.body || !request.file) return response.sendStatus(400);

        const rawOriginalName = String(request.file.originalname ?? '');
        const filename = sanitize(rawOriginalName);
        if (!filename || filename !== rawOriginalName) {
            return response.status(400).send('Invalid background filename.');
        }
        const mimeType = String(mime.lookup(filename) || '');
        if (!mimeType.startsWith('image/') || mimeType === 'image/svg+xml') {
            return response.status(400).send('Only raster image files are allowed.');
        }
        const destPath = path.join(request.user.directories.backgrounds, filename);
        writeFileAtomicSync(destPath, fs.readFileSync(img_path));
        invalidateThumbnail(request.user.directories, 'bg', filename);

        // Generate metadata for the new image
        const relativePath = path.join('backgrounds', filename);
        await getOrGenerateMetadataBatch(request.user.directories.root, [relativePath], 'bg').catch(err => {
            console.warn('[Backgrounds] Failed to generate metadata for upload:', err.message);
        });

        response.send(filename);
    } catch (err) {
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        console.error(err);
        response.sendStatus(500);
    } finally {
        if (img_path) {
            fs.rmSync(img_path, { force: true });
        }
    }
});

router.post('/copy', async function (request, response, next) {
    try {
        assertWritable();
        const body = request.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return response.status(400).json({ error: 'Request body must be a JSON object.' });
        }

        const resolvedSource = await resolveAllowedBackgroundSource(request.user.directories, body.sourcePath);
        if (!resolvedSource.ok) {
            return response.status(resolvedSource.status).json({ error: resolvedSource.error });
        }

        const sourceExt = path.extname(resolvedSource.realSource);
        let desiredName;
        if (body.targetName !== undefined && body.targetName !== null) {
            if (typeof body.targetName !== 'string') {
                return response.status(400).json({ error: 'targetName must be a string.' });
            }
            if (/[/\\\x00]/.test(body.targetName)) {
                return response.status(400).json({ error: 'Invalid targetName.' });
            }
            const trimmedTarget = body.targetName.trim();
            if (!trimmedTarget || trimmedTarget === '.' || trimmedTarget === '..') {
                return response.status(400).json({ error: 'Invalid targetName.' });
            }
            const sanitizedTarget = sanitize(trimmedTarget);
            if (!sanitizedTarget || sanitizedTarget === '.' || sanitizedTarget === '..') {
                return response.status(400).json({ error: 'Invalid targetName.' });
            }
            desiredName = !path.extname(sanitizedTarget) && sourceExt
                ? `${sanitizedTarget}${sourceExt}`
                : sanitizedTarget;
        } else {
            desiredName = sanitize(path.basename(resolvedSource.realSource)) || `background${sourceExt}`;
        }

        const desiredMime = mime.lookup(desiredName);
        if (!desiredMime || !desiredMime.startsWith('image/') || desiredMime === 'image/svg+xml') {
            return response.status(400).json({ error: 'Target filename must be a raster image file.' });
        }

        const bgDir = path.resolve(request.user.directories.backgrounds);
        await fs.promises.mkdir(bgDir, { recursive: true });
        const realBgDir = await fs.promises.realpath(bgDir);

        const ext = path.extname(desiredName);
        const stem = desiredName.slice(0, desiredName.length - ext.length) || 'background';
        const finalName = getUniqueName(
            stem,
            candidate => fs.existsSync(path.join(bgDir, candidate)),
            {
                startIndex: 0,
                nameBuilder: (base, i) => (i === 0 ? `${base}${ext}` : `${base} (${i})${ext}`),
            },
        ) || `${stem}-${randomUUID()}${ext}`;

        const destPath = resolvePathWithinParent(bgDir, finalName);
        if (!destPath || !isPathUnderParent(realBgDir, path.resolve(realBgDir, finalName))) {
            return response.status(403).json({ error: 'Invalid target background path.' });
        }

        const buffer = await fs.promises.readFile(resolvedSource.realSource);
        writeFileAtomicSync(destPath, buffer);
        invalidateThumbnail(request.user.directories, 'bg', finalName);

        const relativePath = path.join('backgrounds', finalName);
        await getOrGenerateMetadataBatch(request.user.directories.root, [relativePath], 'bg').catch(err => {
            console.warn('[Backgrounds] Failed to generate metadata for copy:', err.message);
        });

        return response.json({
            ok: true,
            name: finalName,
            url: `backgrounds/${encodeURIComponent(finalName)}`,
        });
    } catch (err) {
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        console.error('[Backgrounds] Copy background failed:', err);
        return response.status(500).json({ error: 'Failed to copy background.' });
    }
});
