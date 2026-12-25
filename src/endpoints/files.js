import path from 'node:path';
import fs from 'node:fs';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import express from 'express';
import sanitize from 'sanitize-filename';
import writeFileAtomic, { sync as writeFileSyncAtomic } from 'write-file-atomic';

import { UNSAFE_EXTENSIONS } from '../constants.js';
import { SERVER_DOCUMENT_EXTENSIONS } from '../../public/scripts/lib/media-inlining.js';
import { StorageReadOnlyError } from '../storage/errors.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { clientRelativePath, isPathUnderParent } from '../util.js';

export const AI_FILE_ATTACHMENTS_DIRECTORY = '_ai_attachments';

// Safe document and plain-text source extensions permitted in managed AI
// attachments despite appearing in the legacy static-asset UNSAFE_EXTENSIONS list.
const ALLOWED_AI_ATTACHMENT_EXTENSIONS = new Set([
    ...SERVER_DOCUMENT_EXTENSIONS.map(ext => `.${ext}`),
    '.js',
    '.py',
    '.sh',
    '.sql',
    '.html',
    '.htm',
]);

const UNSAFE_AI_ATTACHMENT_EXTENSIONS = new Set(
    UNSAFE_EXTENSIONS.filter(ext => !ALLOWED_AI_ATTACHMENT_EXTENSIONS.has(ext)),
);

export const router = express.Router();

/**
 * Validates an uploaded chat file name under `/user/files/`.
 * Enforces the same filename safety rules as asset uploads while allowing
 * whitelisted native document extensions (PDF, Office, OpenDocument, RTF, EPUB)
 * and continuing to reject executables, scripts, and macro-enabled office files.
 *
 * @param {unknown} inputFilename
 * @returns {{ error: boolean, message?: string }}
 */
export function validateFileUploadName(inputFilename) {
    if (typeof inputFilename !== 'string') {
        return {
            error: true,
            message: 'Filename is required.',
        };
    }

    if (!/^[a-zA-Z0-9_\-.]+$/.test(inputFilename)) {
        return {
            error: true,
            message: 'Illegal character in filename; only alphanumeric, \'_\', \'-\' are accepted.',
        };
    }

    if (inputFilename.startsWith('.')) {
        return {
            error: true,
            message: 'Filename cannot start with \'.\'',
        };
    }

    if (sanitize(inputFilename) !== inputFilename) {
        return {
            error: true,
            message: 'Reserved or long filename.',
        };
    }

    const inputExtension = path.extname(inputFilename).toLowerCase();
    const extensionWithoutDot = inputExtension.startsWith('.') ? inputExtension.slice(1) : '';
    if (!SERVER_DOCUMENT_EXTENSIONS.includes(extensionWithoutDot) && UNSAFE_EXTENSIONS.includes(inputExtension)) {
        return {
            error: true,
            message: 'Forbidden file extension.',
        };
    }

    return { error: false };
}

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

function resolveAttachmentExtension(rawName) {
    if (typeof rawName !== 'string' || !rawName.trim() || rawName.includes('\0')) {
        return { ok: false, error: 'No upload name specified.' };
    }
    const base = path.basename(rawName.trim().replace(/\\/g, '/'));
    if (!base || base === '.' || base === '..') {
        return { ok: false, error: 'Invalid upload filename.' };
    }
    const rawExt = path.extname(base).toLowerCase();
    if (!rawExt && base.startsWith('.') && UNSAFE_AI_ATTACHMENT_EXTENSIONS.has(base.toLowerCase())) {
        return { ok: false, error: `Forbidden file extension: ${base.toLowerCase()}` };
    }
    if (rawExt && UNSAFE_AI_ATTACHMENT_EXTENSIONS.has(rawExt)) {
        return { ok: false, error: `Forbidden file extension: ${rawExt}` };
    }
    const extBody = rawExt ? rawExt.slice(1) : '';
    const safeExt = /^[a-z0-9]+$/.test(extBody) ? extBody : '';
    return { ok: true, safeExt };
}

async function resolveFileTargetInFilesDir(filesDir, userRoot, rawPath) {
    if (typeof rawPath !== 'string') {
        return { ok: false, reason: 'Invalid path' };
    }
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) {
        return { ok: false, reason: 'Invalid path' };
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith('//')) {
        return { ok: false, reason: 'Invalid path' };
    }

    const normalizedRel = trimmed.replace(/^\/+/, '');
    if (!normalizedRel) {
        return { ok: false, reason: 'Invalid path' };
    }

    const resolvedFilesDir = path.resolve(filesDir);
    const resolvedUserRoot = path.resolve(userRoot);
    const candidate = path.resolve(resolvedUserRoot, normalizedRel);

    if (!isPathUnderParent(resolvedFilesDir, candidate) || candidate === resolvedFilesDir) {
        return { ok: false, reason: 'Path escapes files directory' };
    }

    let lstat;
    try {
        lstat = await fs.promises.lstat(candidate);
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return { ok: true, exists: false, candidate };
        }
        if (err?.code === 'ENOTDIR') {
            return { ok: false, reason: 'Invalid path' };
        }
        throw err;
    }

    if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return { ok: false, reason: 'Target must be a regular file' };
    }

    const realFilesDir = await fs.promises.realpath(resolvedFilesDir);
    const realTarget = await fs.promises.realpath(candidate);
    if (!isPathUnderParent(realFilesDir, realTarget) || realTarget === realFilesDir) {
        return { ok: false, reason: 'Path escapes files directory' };
    }

    return { ok: true, exists: true, candidate, realTarget };
}

router.post('/sanitize-filename', async (request, response) => {
    try {
        const fileName = String(request.body.fileName);
        if (!fileName) {
            return response.status(400).send('No fileName specified');
        }

        const sanitizedFilename = sanitize(fileName);
        return response.send({ fileName: sanitizedFilename });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/upload', async (request, response, next) => {
    try {
        assertWritable();
        if (!request.body.name) {
            return response.status(400).send('No upload name specified');
        }

        if (!request.body.data) {
            return response.status(400).send('No upload data specified');
        }

        // Validate filename
        const validation = validateFileUploadName(request.body.name);
        if (validation.error)
            return response.status(400).send(validation.message);

        const pathToUpload = path.join(request.user.directories.files, request.body.name);
        writeFileSyncAtomic(pathToUpload, request.body.data, 'base64');
        const url = clientRelativePath(request.user.directories.root, pathToUpload);
        console.info(`Uploaded file: ${url} from ${request.user.profile.handle}`);
        return response.send({ path: url });
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return next(error);
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/upload-attachment', async (request, response) => {
    try {
        assertWritable();
        if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
            return response.status(400).json({ error: 'No data provided.' });
        }
        const { name, data } = request.body;
        const extCheck = resolveAttachmentExtension(name);
        if (!extCheck.ok) {
            return response.status(400).json({ error: extCheck.error });
        }
        if (typeof data !== 'string') {
            return response.status(400).json({ error: 'No upload data specified.' });
        }

        const targetDir = path.join(request.user.directories.files, AI_FILE_ATTACHMENTS_DIRECTORY);
        await fs.promises.mkdir(targetDir, { recursive: true });

        const filename = extCheck.safeExt ? `${randomUUID()}.${extCheck.safeExt}` : randomUUID();
        const destPath = path.join(targetDir, filename);
        const bytes = Buffer.from(data, 'base64');
        await writeFileAtomic(destPath, bytes);

        const savedPath = clientRelativePath(request.user.directories.root, destPath);
        console.info(`Uploaded file attachment: ${savedPath} from ${request.user.profile.handle}`);
        return response.json({ path: savedPath, size: bytes.length });
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).json({ error: 'storage_read_only', message: error.message });
        }
        console.error('File attachment upload failed:', error);
        return response.status(error?.status || 500).json({ error: error?.message || 'Failed to save the file attachment.' });
    }
});

router.post('/copy', async (request, response) => {
    try {
        assertWritable();
        const rawPaths = request.body?.paths;
        if (!Array.isArray(rawPaths)) {
            return response.status(400).json({ error: 'paths must be an array.' });
        }
        const uniquePaths = [];
        const seenPaths = new Set();
        for (const raw of rawPaths) {
            if (typeof raw !== 'string' || !raw.trim()) {
                return response.status(400).json({ error: 'Each path must be a non-empty string.' });
            }
            const trimmed = raw.trim();
            if (!seenPaths.has(trimmed)) {
                seenPaths.add(trimmed);
                uniquePaths.push(trimmed);
            }
        }
        if (uniquePaths.length === 0) {
            return response.json({ copies: {}, missing: [] });
        }

        const userRoot = path.resolve(request.user.directories.root);
        const attachmentsDir = path.resolve(request.user.directories.files, AI_FILE_ATTACHMENTS_DIRECTORY);
        await fs.promises.mkdir(attachmentsDir, { recursive: true });
        const realAttachmentsDir = await resolveRealDir(attachmentsDir);

        const missing = [];
        const validatedSources = [];
        for (const rawPath of uniquePaths) {
            const rel = normalizeClientRelativePath(rawPath);
            if (!rel) {
                return response.status(400).json({ error: `Invalid attachment path: ${rawPath}` });
            }
            const sourceAbs = path.resolve(userRoot, rel);
            if (!isPathUnderParent(attachmentsDir, sourceAbs) || sourceAbs === attachmentsDir) {
                return response.status(400).json({ error: `Path is outside ${AI_FILE_ATTACHMENTS_DIRECTORY}: ${rawPath}` });
            }

            let lstat;
            try {
                lstat = await fs.promises.lstat(sourceAbs);
            } catch (err) {
                if (err?.code === 'ENOENT') {
                    missing.push(rawPath);
                    continue;
                }
                if (err?.code === 'ENOTDIR') {
                    return response.status(400).json({ error: `Invalid attachment path: ${rawPath}` });
                }
                throw err;
            }
            if (lstat.isSymbolicLink() || !lstat.isFile()) {
                return response.status(400).json({ error: `Attachment path must be a regular file: ${rawPath}` });
            }
            const realSource = await fs.promises.realpath(sourceAbs);
            if (!isPathUnderParent(realAttachmentsDir, realSource) || realSource === realAttachmentsDir) {
                return response.status(400).json({ error: `Symlink target escapes ${AI_FILE_ATTACHMENTS_DIRECTORY}: ${rawPath}` });
            }
            validatedSources.push({ rawPath, realSource });
        }

        const copies = {};
        const createdDestPaths = [];
        const cleanupCreated = async () => {
            if (createdDestPaths.length === 0) return;
            const results = await Promise.allSettled(createdDestPaths.splice(0).map(p => fs.promises.unlink(p)));
            for (const r of results) {
                if (r.status === 'rejected' && r.reason?.code !== 'ENOENT') {
                    console.error('[files/copy] Failed to remove rolled-back attachment:', r.reason);
                }
            }
        };

        try {
            for (const { rawPath, realSource } of validatedSources) {
                const extCheck = resolveAttachmentExtension(path.basename(realSource));
                const safeExt = extCheck.ok ? extCheck.safeExt : '';
                const destName = safeExt ? `${randomUUID()}.${safeExt}` : randomUUID();
                const destPath = path.join(attachmentsDir, destName);
                createdDestPaths.push(destPath);
                const sourceBytes = await fs.promises.readFile(realSource);
                await writeFileAtomic(destPath, sourceBytes);
                copies[rawPath] = clientRelativePath(userRoot, destPath);
            }
        } catch (innerError) {
            await cleanupCreated();
            throw innerError;
        }

        return response.json({ copies, missing });
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).json({ error: 'storage_read_only', message: error.message });
        }
        console.error('File attachment copy failed:', error);
        return response.status(error?.status || 500).json({ error: error?.message || 'Failed to copy file attachments.' });
    }
});

router.post('/delete', async (request, response, next) => {
    try {
        assertWritable();
        if (!request.body?.path) {
            return response.status(400).send('No path specified');
        }

        const resolved = await resolveFileTargetInFilesDir(
            request.user.directories.files,
            request.user.directories.root,
            request.body.path,
        );
        if (!resolved.ok) {
            return response.status(400).send('Invalid path');
        }

        if (!resolved.exists) {
            return response.status(404).send('File not found');
        }

        await fs.promises.unlink(resolved.realTarget);
        console.info(`Deleted file: ${request.body.path} from ${request.user.profile.handle}`);
        return response.sendStatus(200);
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return next(error);
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/delete-batch', async (request, response, next) => {
    try {
        assertWritable();
        const body = request.body;
        if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.paths)) {
            return response.status(400).json({ error: 'paths must be an array.' });
        }

        const uniquePaths = [];
        const seenRawPaths = new Set();
        for (const raw of body.paths) {
            if (typeof raw !== 'string' || !raw.trim()) {
                return response.status(400).json({ error: 'Each path must be a non-empty string.' });
            }
            const trimmed = raw.trim();
            if (!seenRawPaths.has(trimmed)) {
                seenRawPaths.add(trimmed);
                uniquePaths.push(trimmed);
            }
        }

        if (uniquePaths.length === 0) {
            return response.json({ ok: true, deleted: [], failed: [] });
        }

        const validatedTargets = [];
        const failed = [];
        const seenRealTargets = new Set();

        for (const rawPath of uniquePaths) {
            const resolved = await resolveFileTargetInFilesDir(
                request.user.directories.files,
                request.user.directories.root,
                rawPath,
            );
            if (!resolved.ok) {
                return response.status(400).json({ error: `Invalid file path: ${rawPath}` });
            }
            if (!resolved.exists) {
                failed.push({ path: rawPath, code: 'not_found', error: 'File not found' });
                continue;
            }
            if (seenRealTargets.has(resolved.realTarget)) {
                continue;
            }
            seenRealTargets.add(resolved.realTarget);
            validatedTargets.push({ rawPath, realTarget: resolved.realTarget });
        }

        const deleted = [];
        for (const { rawPath, realTarget } of validatedTargets) {
            try {
                await fs.promises.unlink(realTarget);
                deleted.push(rawPath);
            } catch (err) {
                if (err?.code === 'ENOENT') {
                    failed.push({ path: rawPath, code: 'not_found', error: 'File not found' });
                } else {
                    failed.push({
                        path: rawPath,
                        code: err?.code || 'delete_failed',
                        error: String(err?.message || err),
                    });
                }
            }
        }

        return response.json({ ok: true, deleted, failed });
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return next(error);
        }
        console.error('Batch file deletion failed:', error);
        return response.status(500).json({ error: 'Failed to delete files.' });
    }
});

router.post('/verify', async (request, response) => {
    try {
        if (!Array.isArray(request.body?.urls)) {
            return response.status(400).send('No URLs specified');
        }

        const verified = {};

        for (const url of request.body.urls) {
            const resolved = await resolveFileTargetInFilesDir(
                request.user.directories.files,
                request.user.directories.root,
                url,
            );
            if (!resolved.ok) {
                console.warn(`File verification: Invalid path: ${url}`);
                continue;
            }
            verified[url] = resolved.exists;
        }

        return response.send(verified);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/list', async (request, response) => {
    try {
        // Only names that start with the prefix are returned. Without a prefix, all files are
        const prefix = String(request.body?.prefix ?? '');
        const entries = await fs.promises.readdir(request.user.directories.files, { withFileTypes: true });
        const fileNames = entries.filter(entry => entry.isFile() && entry.name.startsWith(prefix)).map(entry => entry.name);
        return response.send(fileNames);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return response.send([]);
        }
        console.error('Failed to list user files:', error);
        return response.sendStatus(500);
    }
});
