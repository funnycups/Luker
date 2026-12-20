// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import mime from 'mime-types';

import { isPathUnderParent } from './util.js';

export const ALLOWED_REFERENCE_ROLES = Object.freeze(new Set(['character', 'style', 'outfit', 'source']));

function badRequestError(message) {
    const err = new Error(message);
    err.status = 400;
    return err;
}

function detectImageMimeFromBuffer(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
        return null;
    }
    if (
        buffer.length >= 8
        && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
        && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
    ) {
        return 'image/png';
    }
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        return 'image/jpeg';
    }
    if (
        buffer.length >= 12
        && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
        && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
        return 'image/webp';
    }
    if (buffer.length >= 6) {
        const sig6 = buffer.subarray(0, 6).toString('ascii');
        if (sig6 === 'GIF87a' || sig6 === 'GIF89a') {
            return 'image/gif';
        }
    }
    if (buffer[0] === 0x42 && buffer[1] === 0x4d) {
        return 'image/bmp';
    }
    return null;
}

/**
 * Validates and decodes an inline base64 string or image data URL.
 * @param {string} rawInput
 */
export function loadInlineMediaInput(rawInput) {
    if (typeof rawInput !== 'string') {
        throw badRequestError('Inline media input must be a base64 string or image data URL.');
    }
    const trimmed = rawInput.trim();
    if (!trimmed) {
        throw badRequestError('Inline media input cannot be empty.');
    }

    let payload = trimmed;
    const dataUrlMatch = /^data:(image\/[a-zA-Z0-9+.-]+);base64,([\s\S]+)$/i.exec(trimmed);
    if (dataUrlMatch) {
        payload = dataUrlMatch[2];
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith('//')) {
        throw badRequestError(`External URL is not allowed as an inline media input: ${trimmed}`);
    }

    const normalizedBase64 = payload.replace(/\s+/g, '');
    if (
        !normalizedBase64
        || normalizedBase64.length % 4 !== 0
        || !/^[A-Za-z0-9+/]+={0,2}$/.test(normalizedBase64)
    ) {
        throw badRequestError('Inline media input is not valid base64 data.');
    }

    const buffer = Buffer.from(normalizedBase64, 'base64');
    const detectedMime = detectImageMimeFromBuffer(buffer);
    if (!detectedMime) {
        throw badRequestError('Inline media input is not a supported image format.');
    }

    const base64 = buffer.toString('base64');
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    return {
        diskPath: null,
        buffer,
        base64,
        sha256,
        mimeType: detectedMime,
        dataUrl: `data:${detectedMime};base64,${base64}`,
    };
}

function stripQueryAndHash(rawPath) {
    return rawPath.split(/[?#]/, 1)[0];
}

function normalizeRelativeClientPath(clientPath) {
    if (typeof clientPath !== 'string') {
        throw badRequestError('Media input path must be a non-empty relative path string.');
    }
    const trimmed = clientPath.trim();
    if (!trimmed) {
        throw badRequestError('Media input path cannot be empty.');
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith('//')) {
        throw badRequestError(`External URL is not allowed as a managed media input; pass a local relative path instead: ${trimmed}`);
    }
    if (trimmed.includes('\0') || trimmed.includes('\\')) {
        throw badRequestError(`Media input path is not allowed: ${trimmed}`);
    }
    const stripped = stripQueryAndHash(trimmed);
    let decoded = stripped;
    try {
        decoded = decodeURIComponent(stripped);
    } catch {
        throw badRequestError(`Invalid percent-encoding in media input path: ${trimmed}`);
    }
    return decoded.replace(/^\/+/, '');
}

function getAllowedRoots(directories) {
    if (!directories || typeof directories !== 'object' || typeof directories.root !== 'string') {
        throw badRequestError('User directories are required to load managed media inputs.');
    }
    return [
        directories.userImages,
        directories.characters,
        directories.avatars,
    ].filter(dir => typeof dir === 'string' && dir.length > 0).map(dir => path.resolve(dir));
}

/**
 * Loads a managed user media file strictly within userImages, characters, or avatars.
 * @param {import('./users.js').UserDirectoryList} directories
 * @param {string} clientPath
 */
export async function loadManagedMediaInput(directories, clientPath) {
    const allowedRoots = getAllowedRoots(directories);
    const relativeTarget = normalizeRelativeClientPath(clientPath);
    const rootResolved = path.resolve(directories.root);
    const candidatePath = path.resolve(rootResolved, relativeTarget);

    const withinAllowed = allowedRoots.some(allowedDir => isPathUnderParent(allowedDir, candidatePath));
    if (!withinAllowed) {
        throw badRequestError(`Path "${clientPath}" is outside any managed media directory (allowed: /user/images, /characters, /User Avatars).`);
    }

    let stat;
    try {
        stat = await fs.promises.stat(candidatePath);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            throw badRequestError(`Managed media file not found: ${clientPath}`);
        }
        throw error;
    }
    if (!stat.isFile()) {
        throw badRequestError(`Managed media path is not a regular file: ${clientPath}`);
    }

    const realCandidate = await fs.promises.realpath(candidatePath);
    const realAllowedRoots = await Promise.all(
        allowedRoots.map(async dir => {
            try {
                return await fs.promises.realpath(dir);
            } catch {
                return dir;
            }
        }),
    );
    if (!realAllowedRoots.some(realRoot => isPathUnderParent(realRoot, realCandidate))) {
        throw badRequestError(`Symlink target for "${clientPath}" escapes managed media directories.`);
    }

    const buffer = await fs.promises.readFile(realCandidate);
    const detectedMime = mime.lookup(realCandidate) || 'application/octet-stream';
    if (!String(detectedMime).startsWith('image/')) {
        throw badRequestError(`Managed media input "${clientPath}" is not a supported image type (${detectedMime}).`);
    }
    const base64 = buffer.toString('base64');
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    return {
        diskPath: candidatePath,
        buffer,
        base64,
        sha256,
        mimeType: detectedMime,
        dataUrl: `data:${detectedMime};base64,${base64}`,
    };
}

/**
 * Validates and loads an array of structured reference image descriptors.
 * @param {import('./users.js').UserDirectoryList} directories
 * @param {Array<object>} [references]
 */
export async function loadReferenceInputs(directories, references = []) {
    if (references == null) {
        return [];
    }
    if (!Array.isArray(references)) {
        throw badRequestError('references must be an array.');
    }
    const loaded = [];
    for (const [index, entry] of references.entries()) {
        if (!entry || typeof entry !== 'object') {
            throw badRequestError(`references[${index}] must be an object.`);
        }
        const role = String(entry.role || 'character').trim();
        if (!ALLOWED_REFERENCE_ROLES.has(role)) {
            throw badRequestError(`Invalid reference role "${role}" at references[${index}]; expected character, style, outfit, or source.`);
        }
        const imagePath = String(entry.imagePath || '').trim();
        const inlineRaw = entry.image ?? entry.imageBase64 ?? entry.dataUrl;
        const hasInline = typeof inlineRaw === 'string' && inlineRaw.trim().length > 0;
        if (imagePath && hasInline) {
            throw badRequestError(`references[${index}] cannot specify both imagePath and inline image data.`);
        }
        const media = hasInline
            ? loadInlineMediaInput(inlineRaw)
            : await loadManagedMediaInput(directories, imagePath);
        const strength = entry.strength === undefined || entry.strength === null ? undefined : Number(entry.strength);
        if (strength !== undefined && !Number.isFinite(strength)) {
            throw badRequestError(`Invalid reference strength at references[${index}]: ${entry.strength}`);
        }
        const fidelity = entry.fidelity === undefined || entry.fidelity === null ? undefined : Number(entry.fidelity);
        if (fidelity !== undefined && (!Number.isFinite(fidelity) || fidelity < 0 || fidelity > 1)) {
            throw badRequestError(`Invalid reference fidelity at references[${index}]: ${entry.fidelity}`);
        }
        const rawInfoExtracted = entry.informationExtracted ?? entry.information_extracted;
        const informationExtracted = rawInfoExtracted === undefined || rawInfoExtracted === null ? undefined : Number(rawInfoExtracted);
        if (informationExtracted !== undefined && (!Number.isFinite(informationExtracted) || informationExtracted < 0 || informationExtracted > 1)) {
            throw badRequestError(`Invalid reference informationExtracted at references[${index}]: ${rawInfoExtracted}`);
        }
        loaded.push({
            imagePath,
            role,
            label: String(entry.label || '').trim(),
            strength,
            fidelity,
            informationExtracted,
            styleAware: Boolean(entry.styleAware),
            preferSameOutfit: Boolean(entry.preferSameOutfit ?? entry.prefer_same_outfit),
            referenceType: String(entry.referenceType ?? entry.reference_type ?? '').trim(),
            ...media,
        });
    }
    return loaded;
}
