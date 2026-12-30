import fs from 'node:fs';
import path from 'node:path';

import express from 'express';

import { PUBLIC_DIRECTORIES } from '../constants.js';
import {
    PRIVATE_REVALIDATE_CACHE_CONTROL,
    buildPrivateFileEtag,
    getRequestAccountScope,
} from '../http-resource-cache.js';
import { tryServeImageVariant } from '../media/image-variants.js';
import { extensionsEnabledFeatureGuard } from '../middleware/extensions-enabled-guard.js';
import { isPathUnderParent, resolveExtensionFile, setUserFileHeaders } from '../util.js';

/**
 * Creates a route handler for serving files from a specific directory.
 * @param {(req: import('express').Request) => string} directoryFn A function that returns the directory path to serve files from
 * @param {object} [options]
 * @param {string | null} [options.imageVariantScope=null] Route scope for transparent WebP/width variant negotiation (`null` bypasses negotiation)
 * @returns {import('express').RequestHandler}
 */
function createRouteHandler(directoryFn, { imageVariantScope = null } = {}) {
    return async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            return res.sendStatus(405);
        }
        try {
            const directory = directoryFn(req);
            const filePath = decodeURIComponent(req.params[0]);
            const fullPath = path.join(directory, filePath);
            if (!isPathUnderParent(directory, path.resolve(fullPath))) {
                return res.sendStatus(403);
            }
            let stat;
            try {
                stat = await fs.promises.stat(fullPath);
            } catch {
                return res.sendStatus(404);
            }
            if (!stat.isFile()) {
                return res.sendStatus(404);
            }

            if (imageVariantScope) {
                const served = await tryServeImageVariant(req, res, {
                    fullPath,
                    relPath: filePath,
                    scope: imageVariantScope,
                });
                if (served) {
                    return;
                }
            }

            if (!res.getHeader('Cache-Control')) {
                res.setHeader('Cache-Control', PRIVATE_REVALIDATE_CACHE_CONTROL);
            }
            if (!res.getHeader('ETag')) {
                res.setHeader('ETag', buildPrivateFileEtag({
                    accountScope: getRequestAccountScope(req),
                    mtimeMs: stat.mtimeMs,
                    size: stat.size,
                    discriminator: 'static',
                }));
            }
            setUserFileHeaders(filePath, res);
            return res.sendFile(filePath, { root: directory });
        } catch (error) {
            return res.sendStatus(500);
        }
    };
}

/**
 * Creates a route handler for serving extensions.
 * @param {(req: import('express').Request) => string} directoryFn A function that returns the directory path to serve files from
 * @returns {import('express').RequestHandler}
 */
function createExtensionsRouteHandler(directoryFn) {
    return async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            return res.sendStatus(405);
        }
        try {
            const directory = directoryFn(req);
            let filePath;
            try {
                filePath = decodeURIComponent(req.params[0]);
            } catch {
                return res.sendStatus(400);
            }
            for (const root of [directory, PUBLIC_DIRECTORIES.globalExtensions]) {
                const result = resolveExtensionFile(root, filePath);
                if (result.status === 'ok') {
                    return res.sendFile(path.basename(result.path), {
                        root: path.dirname(result.path),
                        dotfiles: 'deny',
                    });
                }
                if (result.status === 'forbidden') {
                    return res.sendStatus(403);
                }
            }

            return res.sendStatus(404);
        } catch (error) {
            return res.sendStatus(500);
        }
    };
}

/**
 * Express router for serving files from the user's directories.
 */
export const router = express.Router();
router.use('/backgrounds/*', createRouteHandler(req => req.user.directories.backgrounds, { imageVariantScope: 'backgrounds' }));
router.use('/characters/*', createRouteHandler(req => req.user.directories.characters));
router.use('/User%20Avatars/*', createRouteHandler(req => req.user.directories.avatars, { imageVariantScope: 'avatars' }));
router.use('/assets/*', createRouteHandler(req => req.user.directories.assets, { imageVariantScope: 'assets' }));
router.use('/user/images/*', createRouteHandler(req => req.user.directories.userImages, { imageVariantScope: 'userImages' }));
router.use('/user/files/*', createRouteHandler(req => req.user.directories.files));
router.use('/user/fonts/*', createRouteHandler(req => req.user.directories.fonts));
router.use('/scripts/extensions/third-party/*', extensionsEnabledFeatureGuard, createExtensionsRouteHandler(req => req.user.directories.extensions));
