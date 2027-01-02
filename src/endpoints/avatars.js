import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

import express from 'express';
import mime from 'mime-types';
import sanitize from 'sanitize-filename';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

import { getImages, getUniqueName, isPathUnderParent, resolvePathWithinParent, tryParse } from '../util.js';
import { getFileNameValidationFunction } from '../middleware/validateFileName.js';
import { uploadAvatarMiddleware } from '../middleware/multerMonkeyPatch.js';
import { processAvatarBuffer } from '../characters/avatar.js';
import { stripCharacterMetadata } from '../character-card-parser.js';
import { getNativeImageEngine, sniffNativeImageFormat } from '../native/image.js';
import { assertImageWithinPixelBudget, isImagePixelLimitError } from '../media/image-limits.js';
import { hasPngSignature, isValidPngBuffer } from '../png/extract.js';
import { serverDirectory } from '../server-directory.js';
import { StorageReadOnlyError } from '../storage/errors.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { invalidateThumbnail } from './thumbnails.js';

/** @type {Promise<typeof import('../jimp.js')> | null} */
let jimpModulePromise = null;

async function loadJimp() {
    if (!jimpModulePromise) {
        jimpModulePromise = import('../jimp.js').catch((error) => {
            jimpModulePromise = null;
            throw error;
        });
    }
    return jimpModulePromise;
}

export const router = express.Router();

const ALLOWED_AVATAR_COPY_SOURCE_TYPES = new Set(['avatar', 'character', 'thumbnail', 'default']);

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

async function resolveExistingSourceFile(sourceDir, fileName) {
    if (typeof fileName !== 'string' || !fileName || fileName === '.' || fileName === '..' || /[/\\\x00]/.test(fileName)) {
        return { ok: false, status: 400, error: 'Invalid sourceFileName.' };
    }

    const resolvedSource = resolvePathWithinParent(sourceDir, fileName);
    if (!resolvedSource || resolvedSource === path.resolve(sourceDir)) {
        return { ok: false, status: 403, error: 'Invalid source path.' };
    }

    let lstat;
    try {
        lstat = await fs.promises.lstat(resolvedSource);
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return { ok: false, status: 404, error: 'Source avatar not found.' };
        }
        throw err;
    }

    const resolvedDir = path.resolve(sourceDir);
    const realSourceDir = await resolveRealDir(resolvedDir);

    if (lstat.isSymbolicLink()) {
        const linkTarget = await fs.promises.readlink(resolvedSource);
        const resolvedLinkTarget = path.resolve(path.dirname(resolvedSource), linkTarget);
        if (!isPathUnderParent(resolvedDir, resolvedLinkTarget) || resolvedLinkTarget === resolvedDir) {
            return { ok: false, status: 403, error: 'Symlink target escapes allowed directory.' };
        }
    }

    let realSource;
    try {
        realSource = await fs.promises.realpath(resolvedSource);
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return { ok: false, status: 404, error: 'Source avatar not found.' };
        }
        throw err;
    }

    if (!isPathUnderParent(realSourceDir, realSource) || realSource === realSourceDir) {
        return { ok: false, status: 403, error: 'Source path escapes allowed directory.' };
    }

    const stat = await fs.promises.stat(realSource);
    if (!stat.isFile()) {
        return { ok: false, status: 400, error: 'Source avatar must be a regular file.' };
    }

    return { ok: true, realSource };
}

router.post('/get', function (request, response) {
    const images = getImages(request.user.directories.avatars);
    response.send(images);
});

router.post('/delete', getFileNameValidationFunction('avatar'), function (request, response, next) {
    try {
        assertWritable();
        if (!request.body) return response.sendStatus(400);

        const fileName = resolvePathWithinParent(request.user.directories.avatars, request.body.avatar);
        if (!fileName) {
            console.error('Invalid avatar name prevented');
            return response.sendStatus(403);
        }

        if (fs.existsSync(fileName)) {
            fs.unlinkSync(fileName);
            invalidateThumbnail(request.user.directories, 'persona', request.body.avatar);
            return response.send({ result: 'ok' });
        }

        return response.sendStatus(404);
    } catch (err) {
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        console.error('Error deleting user avatar:', err);
        return response.sendStatus(500);
    }
});

router.post('/upload', uploadAvatarMiddleware, getFileNameValidationFunction('overwrite_name'), async (request, response, next) => {
    const pathToUpload = request.file?.destination && request.file?.filename
        ? path.join(request.file.destination, request.file.filename)
        : null;
    try {
        assertWritable();
        if (!request.file || !pathToUpload) return response.sendStatus(400);

        const crop = tryParse(request.query.crop);
        const uploadedBytes = await fs.promises.readFile(pathToUpload);
        assertImageWithinPixelBudget(uploadedBytes);
        const image = await processAvatarBuffer(uploadedBytes, crop);

        // Remove previous thumbnail and bust cache if overwriting
        if (request.body.overwrite_name) {
            invalidateThumbnail(request.user.directories, 'persona', sanitize(request.body.overwrite_name));
        }

        const filename = sanitize(request.body.overwrite_name || `${Date.now()}.png`);
        const pathToNewFile = path.join(request.user.directories.avatars, filename);
        writeFileAtomicSync(pathToNewFile, image);
        fs.unlinkSync(pathToUpload);
        return response.send({ path: filename });
    } catch (err) {
        if (pathToUpload) {
            await fs.promises.unlink(pathToUpload).catch(() => {});
        }
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        if (isImagePixelLimitError(err)) {
            console.warn('Rejected oversized user avatar upload:', err.message);
            return response.status(413).json({
                error: err.message,
                code: err.code || 'IMAGE_PIXEL_LIMIT_EXCEEDED',
            });
        }
        console.error('Error uploading user avatar:', err);
        return response.status(400).send('Is not a valid image');
    }
});

router.post('/copy', async (request, response, next) => {
    try {
        assertWritable();
        const body = request.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return response.status(400).json({ error: 'Request body must be a JSON object.' });
        }

        const sourceType = body.sourceType === undefined ? 'avatar' : body.sourceType;
        if (typeof sourceType !== 'string' || !ALLOWED_AVATAR_COPY_SOURCE_TYPES.has(sourceType)) {
            return response.status(400).json({ error: 'Invalid sourceType.' });
        }

        const overwrite = body.overwrite === undefined ? false : body.overwrite;
        if (typeof overwrite !== 'boolean') {
            return response.status(400).json({ error: 'overwrite must be a boolean.' });
        }

        let realSource;
        let sourceExt;
        let defaultBaseName;

        if (sourceType === 'default') {
            const defaultAvatarPath = path.join(serverDirectory, 'public', 'img', 'user-default.png');
            if (!fs.existsSync(defaultAvatarPath)) {
                return response.status(404).json({ error: 'Default avatar not found.' });
            }
            realSource = await fs.promises.realpath(defaultAvatarPath);
            sourceExt = '.png';
            defaultBaseName = 'user-default.png';
        } else {
            const sourceDir = sourceType === 'character'
                ? request.user.directories.characters
                : (sourceType === 'thumbnail'
                    ? request.user.directories.thumbnailsPersona
                    : request.user.directories.avatars);

            const resolved = await resolveExistingSourceFile(sourceDir, body.sourceFileName);
            if (!resolved.ok) {
                return response.status(resolved.status).json({ error: resolved.error });
            }
            realSource = resolved.realSource;
            sourceExt = path.extname(body.sourceFileName) || '.png';
            defaultBaseName = body.sourceFileName;
        }

        let desiredName;
        if (body.targetBaseName !== undefined && body.targetBaseName !== null) {
            if (typeof body.targetBaseName !== 'string') {
                return response.status(400).json({ error: 'targetBaseName must be a string.' });
            }
            if (/[/\\\x00]/.test(body.targetBaseName)) {
                return response.status(400).json({ error: 'Invalid targetBaseName.' });
            }
            const trimmedTarget = body.targetBaseName.trim();
            if (trimmedTarget === '.' || trimmedTarget === '..' || (body.targetBaseName.length > 0 && !trimmedTarget)) {
                return response.status(400).json({ error: 'Invalid targetBaseName.' });
            }
            if (trimmedTarget) {
                let sanitizedTarget = sanitize(trimmedTarget);
                if (!sanitizedTarget || sanitizedTarget === '.' || sanitizedTarget === '..') {
                    return response.status(400).json({ error: 'Invalid targetBaseName.' });
                }
                const lookedUpMime = mime.lookup(sanitizedTarget);
                if (!lookedUpMime || !lookedUpMime.startsWith('image/')) {
                    sanitizedTarget = sanitize(`${sanitizedTarget}${sourceExt}`);
                }
                desiredName = sanitizedTarget;
            } else {
                desiredName = sanitize(defaultBaseName) || `avatar${sourceExt}`;
            }
        } else {
            desiredName = sanitize(defaultBaseName) || `avatar${sourceExt}`;
        }

        if (!desiredName || desiredName === '.' || desiredName === '..' || /[/\\\x00]/.test(desiredName)) {
            return response.status(400).json({ error: 'Invalid target filename.' });
        }

        const avatarsDir = path.resolve(request.user.directories.avatars);
        await fs.promises.mkdir(avatarsDir, { recursive: true });
        const realAvatarsDir = await fs.promises.realpath(avatarsDir);

        const ext = path.extname(desiredName) || sourceExt || '.png';
        const stem = desiredName.slice(0, desiredName.length - ext.length) || 'avatar';
        const finalFileName = overwrite
            ? desiredName
            : (getUniqueName(
                stem,
                candidate => fs.existsSync(path.join(avatarsDir, candidate)),
                {
                    startIndex: 0,
                    nameBuilder: (base, i) => (i === 0 ? `${base}${ext}` : `${base} (${i})${ext}`),
                },
            ) || `${stem}-${randomUUID()}${ext}`);

        const destPath = resolvePathWithinParent(avatarsDir, finalFileName);
        if (!destPath || !isPathUnderParent(realAvatarsDir, path.resolve(realAvatarsDir, finalFileName))) {
            return response.status(403).json({ error: 'Invalid target path.' });
        }

        if (overwrite) {
            try {
                const destLstat = await fs.promises.lstat(destPath);
                if (destLstat.isSymbolicLink()) {
                    return response.status(403).json({ error: 'Target path cannot be a symlink.' });
                }
            } catch (err) {
                if (err?.code !== 'ENOENT') throw err;
            }
        }

        let buffer = await fs.promises.readFile(realSource);
        const nativeImage = getNativeImageEngine();
        const isPng = nativeImage ? nativeImage.isValidPng(buffer) : isValidPngBuffer(buffer);
        if (sourceType === 'character' && isPng) {
            buffer = stripCharacterMetadata(buffer);
        } else if (sourceType === 'thumbnail' && path.extname(finalFileName).toLowerCase() === '.png' && !hasPngSignature(buffer)) {
            assertImageWithinPixelBudget(buffer, { nativeImage });
            if (nativeImage && sniffNativeImageFormat(buffer)) {
                buffer = (await nativeImage.processImageAsync(buffer, { format: 'png' })).buffer;
            } else {
                const { Jimp, JimpMime } = await loadJimp();
                const img = await Jimp.fromBuffer(buffer);
                buffer = await img.getBuffer(JimpMime.png);
            }
        }

        invalidateThumbnail(request.user.directories, 'persona', finalFileName);
        writeFileAtomicSync(destPath, buffer);
        return response.send({ ok: true, fileName: finalFileName });
    } catch (err) {
        if (err instanceof StorageReadOnlyError) {
            return next(err);
        }
        if (isImagePixelLimitError(err)) {
            console.warn('Rejected oversized avatar copy:', err.message);
            return response.status(413).json({
                error: err.message,
                code: err.code || 'IMAGE_PIXEL_LIMIT_EXCEEDED',
            });
        }
        console.error('Error copying user avatar:', err);
        return response.status(500).json({ error: 'Failed to copy avatar.' });
    }
});
