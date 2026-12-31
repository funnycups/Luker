import fs from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import multer from 'multer';

import { UPLOADS_DIRECTORY } from '../constants.js';
import { QuotaExceededError } from '../users/quota-middleware.js';
import { ensureDirectory, getConfigValue } from '../util.js';

const MEGABYTE = 1024 * 1024;
const FILENAME_DECODED = Symbol('lukerMulterFilenameDecoded');
const CLEANUP_REGISTERED = Symbol('lukerRemoveUploadWhenDone');

/**
 * Decodes a file name from Latin1 to UTF-8.
 * @param {string} str Input string
 * @returns {string} Decoded file name
 */
function decodeFileName(str) {
    return Buffer.from(str, 'latin1').toString('utf-8');
}

/**
 * Measures total UTF-8 byte length of parsed multipart non-file fields on `req.body`.
 * @param {unknown} body
 * @returns {number}
 */
function measureMultipartFieldBytes(body) {
    if (!body || typeof body !== 'object') {
        return 0;
    }
    let total = 0;
    for (const [key, val] of Object.entries(body)) {
        total += Buffer.byteLength(key, 'utf8');
        if (typeof val === 'string') {
            total += Buffer.byteLength(val, 'utf8');
        } else if (Array.isArray(val)) {
            for (const item of val) {
                total += Buffer.byteLength(String(item ?? ''), 'utf8');
            }
        } else if (val !== undefined && val !== null) {
            total += Buffer.byteLength(JSON.stringify(val), 'utf8');
        }
    }
    return total;
}

/**
 * Middleware to decode file names from Latin1 to UTF-8 (idempotent per file).
 * See: https://github.com/expressjs/multer/issues/1104
 * @param {import('express').Request} req Request
 * @param {import('express').Response} _res Response
 * @param {import('express').NextFunction} next Next middleware
 */
export default function multerMonkeyPatch(req, _res, next) {
    try {
        if (req.file && typeof req.file.originalname === 'string' && !req.file[FILENAME_DECODED]) {
            req.file.originalname = decodeFileName(req.file.originalname);
            req.file[FILENAME_DECODED] = true;
        }

        next();
    } catch (error) {
        console.error('Error in multerMonkeyPatch:', error);
        next();
    }
}

/**
 * Middleware to remove the temporary file of an upload once the request is over.
 * Resolves `req.file?.path` when the response closes so it covers both global
 * registration (before route-level upload middleware runs) and route-level use.
 * @param {import('express').Request} req Request
 * @param {import('express').Response} res Response
 * @param {import('express').NextFunction} next Next middleware
 */
export function removeUploadWhenDone(req, res, next) {
    if (!res[CLEANUP_REGISTERED]) {
        res[CLEANUP_REGISTERED] = true;
        res.once('close', () => {
            const uploadPath = req.file?.path;
            if (uploadPath) {
                fs.promises.rm(uploadPath, { force: true }).catch(error => {
                    console.warn('Could not remove the temporary upload file', uploadPath, error?.message);
                });
            }
        });
    }

    next();
}

/**
 * Resolves the uploads destination directory from an explicit path, `app.get('uploadsPath')`,
 * or `globalThis.DATA_ROOT/_uploads`. Fails explicitly when none is configured.
 * @param {import('express').Request} req
 * @param {string | null} [explicitUploadsPath]
 * @returns {string}
 */
function resolveUploadsDestination(req, explicitUploadsPath = null) {
    if (typeof explicitUploadsPath === 'string' && explicitUploadsPath.trim().length > 0) {
        return explicitUploadsPath;
    }
    const appUploadsPath = req?.app?.get?.('uploadsPath');
    if (typeof appUploadsPath === 'string' && appUploadsPath.trim().length > 0) {
        return appUploadsPath;
    }
    if (typeof globalThis.DATA_ROOT === 'string' && globalThis.DATA_ROOT.trim().length > 0) {
        return path.join(globalThis.DATA_ROOT, UPLOADS_DIRECTORY);
    }
    throw new Error('Upload destination directory is not configured (missing app uploadsPath and DATA_ROOT).');
}

/**
 * Creates a route-level single-file (`avatar`) upload middleware that writes
 * temporary files only for multipart requests hitting routes that consume
 * `req.file`, bounds both file bytes and multipart form fields against
 * `uploads.maxFileSizeMb` and per-user quota transport limits, decodes UTF-8
 * filenames, and registers temporary file cleanup.
 * @param {string | null} [explicitUploadsPath=null]
 * @returns {import('express').RequestHandler}
 */
export function createAvatarUploadMiddleware(explicitUploadsPath = null) {
    const storage = multer.diskStorage({
        destination: (req, _file, cb) => {
            try {
                const dest = resolveUploadsDestination(req, explicitUploadsPath);
                ensureDirectory(dest);
                cb(null, dest);
            } catch (err) {
                cb(err);
            }
        },
    });

    return function uploadAvatarMiddleware(req, res, next) {
        removeUploadWhenDone(req, res, () => {});

        const contentType = String(req.headers?.['content-type'] || '').toLowerCase();
        if (!contentType.startsWith('multipart/form-data')) {
            return next();
        }

        const maxFileSizeMb = Number(getConfigValue('uploads.maxFileSizeMb', 500, 'number'));
        const configuredLimit = maxFileSizeMb > 0 ? maxFileSizeMb * MEGABYTE : Infinity;
        const maxFieldLimit = 500 * MEGABYTE;
        const quota = req._lukerQuotaContext;
        const quotaTransportLimit = quota && Number.isFinite(quota.transportLimitBytes)
            ? quota.transportLimitBytes
            : Infinity;
        const quotaCappedFile = quotaTransportLimit < configuredLimit;
        const quotaCappedField = quotaTransportLimit < maxFieldLimit;
        const fileSize = quotaCappedFile ? quotaTransportLimit : configuredLimit;
        const fieldSize = quotaCappedField ? quotaTransportLimit : maxFieldLimit;

        const upload = multer({
            storage,
            limits: { fieldSize, fileSize },
        }).single('avatar');

        upload(req, res, (error) => {
            const discardUploadedFile = () => {
                if (req.file?.path) {
                    const uploadPath = req.file.path;
                    req.file = undefined;
                    fs.promises.rm(uploadPath, { force: true }).catch(() => {});
                }
            };

            if (error instanceof multer.MulterError && (error.code === 'LIMIT_FILE_SIZE' || error.code === 'LIMIT_FIELD_VALUE')) {
                discardUploadedFile();
                if (quota && ((error.code === 'LIMIT_FILE_SIZE' && quotaCappedFile) || (error.code === 'LIMIT_FIELD_VALUE' && quotaCappedField))) {
                    return res.status(413).json(new QuotaExceededError(quota.usedBytes, quota.quotaBytes).toResponseBody());
                }
                if (error.code === 'LIMIT_FILE_SIZE') {
                    console.warn(`Upload to ${req.originalUrl} rejected: the file is larger than ${maxFileSizeMb} MB. The limit is uploads.maxFileSizeMb in config.yaml.`);
                    return res.status(413).send(`The file is larger than the upload limit of ${maxFileSizeMb} MB.`);
                }
                return res.status(413).json({ error: error.message });
            }

            if (error) {
                return next(error);
            }

            if (quota) {
                const uploadedFileBytes = req.file && Number.isFinite(req.file.size) ? req.file.size : 0;
                const multipartFieldBytes = measureMultipartFieldBytes(req.body);
                if (uploadedFileBytes + multipartFieldBytes > quota.transportLimitBytes) {
                    discardUploadedFile();
                    return res.status(413).json(new QuotaExceededError(quota.usedBytes, quota.quotaBytes).toResponseBody());
                }
            }

            return multerMonkeyPatch(req, res, next);
        });
    };
}

/**
 * Shared route-level upload middleware for routes consuming `req.file` (`avatar`).
 */
export const uploadAvatarMiddleware = createAvatarUploadMiddleware();

/**
 * Creates the middleware that stores the uploaded file of a request in the uploads folder.
 * A file larger than `uploads.maxFileSizeMb` is not stored, and the request is answered with 413.
 * @param {string} uploadsPath Path to the uploads folder
 * @returns {import('express').RequestHandler} Upload middleware
 */
export function getUploadMiddleware(uploadsPath) {
    return createAvatarUploadMiddleware(uploadsPath);
}
