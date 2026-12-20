import fs from 'node:fs';
import path from 'node:path';

import mime from 'mime-types';
import sanitize from 'sanitize-filename';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

import { isStorageInitialized } from '../storage/index.js';
import { assertWritable } from '../storage/read-only-mode.js';
import {
    hasGitMetadataSegment,
    isGitMetadataSegment,
    resolvePathWithinParent,
} from '../util.js';

function assertCardAppWritable() {
    if (isStorageInitialized()) {
        assertWritable();
    }
}

/**
 * Resolves a CardApp file or directory path strictly inside `charDir` and
 * rejects `.git` metadata segments (both before and after normalization) as
 * well as the `charDir` root itself.
 * @param {string} charDir
 * @param {string} requestedPath
 * @returns {string | null}
 */
export function resolveSafeCardAppPath(charDir, requestedPath) {
    if (typeof requestedPath !== 'string' || !requestedPath || hasGitMetadataSegment(requestedPath)) {
        return null;
    }

    const fullPath = resolvePathWithinParent(charDir, requestedPath);
    if (!fullPath) {
        return null;
    }

    const resolvedCharDir = path.resolve(charDir);
    if (fullPath === resolvedCharDir) {
        return null;
    }

    const relativeToCharDir = path.relative(resolvedCharDir, fullPath);
    if (!relativeToCharDir || hasGitMetadataSegment(relativeToCharDir)) {
        return null;
    }

    return fullPath;
}

/**
 * Extract card_app.files from character data to the card-apps directory.
 * Removes the files content from the character data object (mutates it).
 * @param {object} charData The character data object (parsed JSON)
 * @param {string} charId The character ID (avatar name without .png)
 * @param {string} cardAppsDir The card-apps base directory path
 * @returns {boolean} Whether any files were extracted
 */
export function extractCardAppFiles(charData, charId, cardAppsDir) {
    assertCardAppWritable();

    const cardApp = charData?.data?.extensions?.card_app;
    if (!cardApp?.files || typeof cardApp.files !== 'object') {
        return false;
    }

    const files = cardApp.files;
    const entries = Object.entries(files);
    if (entries.length === 0) {
        return false;
    }

    const safeCharId = sanitize(charId);
    if (!safeCharId) {
        return false;
    }

    const charAppDir = path.join(cardAppsDir, safeCharId);
    const resolvedCharAppDir = path.resolve(charAppDir);

    for (const [filePath, content] of entries) {
        const normalizedPath = String(filePath || '').replace(/\\/g, '/');
        // Reject paths escaping charAppDir or containing `.git` segments both
        // before and after per-segment filename sanitization.
        const resolved = resolveSafeCardAppPath(charAppDir, normalizedPath);
        if (!resolved) {
            console.warn(`[card-app] Skipping file with invalid path: ${filePath}`);
            continue;
        }
        const safeRelative = path.relative(resolvedCharAppDir, resolved).split(path.sep).join('/');
        const sanitizedSegments = safeRelative.split('/').map(segment => sanitize(segment)).filter(Boolean);
        if (sanitizedSegments.length === 0 || sanitizedSegments.some(isGitMetadataSegment)) {
            console.warn(`[card-app] Skipping file with invalid path: ${filePath}`);
            continue;
        }
        const fullPath = resolveSafeCardAppPath(charAppDir, sanitizedSegments.join('/'));
        if (!fullPath) {
            console.warn(`[card-app] Skipping file with invalid path: ${filePath}`);
            continue;
        }

        const dir = path.dirname(fullPath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        if (typeof content === 'string') {
            if (content.startsWith('data:')) {
                const base64Match = content.match(/^data:[^;]+;base64,(.+)$/);
                if (base64Match) {
                    writeFileAtomicSync(fullPath, Buffer.from(base64Match[1], 'base64'));
                } else {
                    writeFileAtomicSync(fullPath, content, 'utf8');
                }
            } else {
                writeFileAtomicSync(fullPath, content, 'utf8');
            }
        }
    }

    delete cardApp.files;
    console.info(`[card-app] Extracted ${entries.length} files for character: ${charId}`);
    return true;
}

/**
 * Pack card-app files back into character data for export.
 * @param {object} charData The character data object (parsed JSON, will be mutated)
 * @param {string} charId The character ID (avatar name without .png)
 * @param {string} cardAppsDir The card-apps base directory path
 * @returns {boolean} Whether any files were packed
 */
export function packCardAppFiles(charData, charId, cardAppsDir) {
    const cardApp = charData?.data?.extensions?.card_app;
    if (!cardApp?.enabled) {
        return false;
    }

    const safeCharId = sanitize(charId);
    if (!safeCharId) {
        return false;
    }

    const charAppDir = path.join(cardAppsDir, safeCharId);
    if (!fs.existsSync(charAppDir)) {
        return false;
    }

    const files = {};
    const textExtensions = new Set(['.js', '.css', '.html', '.htm', '.json', '.txt', '.md', '.svg', '.xml']);

    function walkDir(dir, prefix = '') {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
            if (isGitMetadataSegment(entry.name)) continue;
            const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walkDir(fullPath, relativePath);
            } else if (entry.isFile()) {
                const ext = path.extname(entry.name).toLowerCase();
                if (textExtensions.has(ext)) {
                    files[relativePath] = fs.readFileSync(fullPath, 'utf8');
                } else {
                    const mimeType = mime.lookup(fullPath) || 'application/octet-stream';
                    const base64 = fs.readFileSync(fullPath).toString('base64');
                    files[relativePath] = `data:${mimeType};base64,${base64}`;
                }
            }
        }
    }

    walkDir(charAppDir);

    if (Object.keys(files).length === 0) {
        return false;
    }

    cardApp.files = files;
    console.info(`[card-app] Packed ${Object.keys(files).length} files for character: ${charId}`);
    return true;
}

/**
 * Delete card-app files for a character.
 * @param {string} charId The character ID (avatar name without .png)
 * @param {string} cardAppsDir The card-apps base directory path
 */
export function deleteCardAppFiles(charId, cardAppsDir) {
    assertCardAppWritable();

    const safeCharId = sanitize(charId);
    if (!safeCharId) {
        return;
    }

    const charAppDir = path.join(cardAppsDir, safeCharId);
    if (fs.existsSync(charAppDir)) {
        fs.rmSync(charAppDir, { recursive: true, force: true });
        console.info(`[card-app] Deleted files for character: ${charId}`);
    }
}
