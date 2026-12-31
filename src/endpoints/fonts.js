import path from 'node:path';

import express from 'express';

import {
    FontDomainError,
} from '../fonts/errors.js';
import {
    deleteFont,
    importRemoteFont,
    listFonts,
    renameFont,
    uploadFont,
} from '../fonts/service.js';
import { StorageReadOnlyError } from '../storage/errors.js';
import { uploadAvatarMiddleware } from '../middleware/multerMonkeyPatch.js';
import { isGatedPath } from '../sync/in-progress-gate.js';

export const router = express.Router();

function ownerFromRequest(request) {
    return {
        handle: request.user.profile.handle,
        directories: request.user.directories,
    };
}

function sendFontError(response, error, fallbackMessage) {
    if (error instanceof StorageReadOnlyError) {
        return response.status(503).json({
            error: 'storage_read_only',
            message: error.message,
        });
    }
    if (error instanceof FontDomainError) {
        return response.status(error.status || 400).json({
            error: error.code || 'font_error',
            message: error.message,
        });
    }
    if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
        return response.status(499).json({
            error: 'aborted',
            message: 'Font import request was aborted.',
        });
    }
    console.error(`[Fonts] ${fallbackMessage}:`, error);
    return response.status(500).json({
        error: 'internal_error',
        message: fallbackMessage,
    });
}

router.get('/list', async (request, response) => {
    try {
        const fonts = await listFonts(ownerFromRequest(request));
        response.set('Cache-Control', 'private, no-cache');
        return response.json({ fonts });
    } catch (error) {
        console.error('[Fonts] Failed to list custom fonts:', error);
        return response.status(500).json({
            error: 'read_failed',
            message: 'Failed to read the custom fonts directory.',
        });
    }
});

router.post('/upload', uploadAvatarMiddleware, async (request, response) => {
    try {
        if (!request.file) {
            return response.status(400).json({
                error: 'missing_file',
                message: 'No font file was uploaded.',
            });
        }
        const tempPath = path.join(request.file.destination, request.file.filename);
        const font = await uploadFont(
            ownerFromRequest(request),
            {
                filePath: tempPath,
                originalName: request.file.originalname,
                name: typeof request.body?.name === 'string' ? request.body.name : undefined,
            },
            { syncGate: !isGatedPath(request.originalUrl) },
        );
        return response.status(201).json({ font });
    } catch (error) {
        return sendFontError(response, error, 'Failed to upload custom font.');
    }
});

router.post('/import-url', async (request, response) => {
    const controller = new AbortController();
    const onClose = () => {
        if (!response.writableEnded) {
            controller.abort();
        }
    };
    response.once('close', onClose);
    try {
        const body = request.body && typeof request.body === 'object' ? request.body : {};
        const result = await importRemoteFont(
            ownerFromRequest(request),
            {
                url: body.url,
                name: typeof body.name === 'string' ? body.name : undefined,
                signal: controller.signal,
            },
            { syncGate: !isGatedPath(request.originalUrl) },
        );
        return response.status(201).json(result);
    } catch (error) {
        return sendFontError(response, error, 'Failed to import online font.');
    } finally {
        request.off('close', onClose);
    }
});

router.post('/rename', async (request, response) => {
    try {
        const body = request.body && typeof request.body === 'object' ? request.body : {};
        const font = await renameFont(
            ownerFromRequest(request),
            body.id,
            body.name,
            { syncGate: !isGatedPath(request.originalUrl) },
        );
        return response.json({ font });
    } catch (error) {
        return sendFontError(response, error, 'Failed to rename custom font.');
    }
});

router.post('/delete', async (request, response) => {
    try {
        const body = request.body && typeof request.body === 'object' ? request.body : {};
        const result = await deleteFont(
            ownerFromRequest(request),
            body.id,
            { syncGate: !isGatedPath(request.originalUrl) },
        );
        return response.json(result);
    } catch (error) {
        return sendFontError(response, error, 'Failed to delete custom font.');
    }
});
