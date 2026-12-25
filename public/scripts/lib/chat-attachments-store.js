// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Persistent AI chat attachment storage helpers backed by
// `/user/images/_ai_attachments/` and `/user/files/_ai_attachments/`.
// Supports lossless upload with atomic rollback on batch failure, copy-on-fork
// ownership isolation, and idempotent batch deletion.

import { normalizeImageAttachments } from './multimodal-messages.js';

export const AI_ATTACHMENTS_FOLDER = '_ai_attachments';
export const AI_FILE_ATTACHMENTS_FOLDER = '_ai_attachments';

const ALLOWED_IMAGE_FORMATS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'jfif']);

const MIME_TO_FORMAT = Object.freeze({
    'image/png': 'png',
    'image/jpeg': 'jpeg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/bmp': 'bmp',
    'image/x-ms-bmp': 'bmp',
});

/**
 * Single-decode path normalizer matching server path confinement.
 *
 * @param {string} rawPath
 * @returns {string}
 */
export function normalizeAttachmentPath(rawPath) {
    const raw = String(rawPath || '').trim();
    if (!raw) return '';
    if (raw.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return '';
    let decoded;
    try {
        decoded = decodeURIComponent(raw.split(/[?#]/, 1)[0]);
    } catch {
        return '';
    }
    if (decoded.includes('\\') || decoded.includes('\0')) return '';
    const segments = [];
    for (const seg of decoded.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
            if (!segments.length) return '';
            segments.pop();
        } else {
            segments.push(seg);
        }
    }
    return `/${segments.join('/')}`;
}

/**
 * Returns true iff `rawPath` resolves under `/user/images/_ai_attachments/`.
 *
 * @param {string} rawPath
 * @returns {boolean}
 */
export function isAiImageAttachmentPath(rawPath) {
    const normalized = normalizeAttachmentPath(rawPath);
    return normalized.toLowerCase().startsWith(`/user/images/${AI_ATTACHMENTS_FOLDER}/`);
}

/**
 * Returns true iff `rawPath` resolves under `/user/files/_ai_attachments/`.
 *
 * @param {string} rawPath
 * @returns {boolean}
 */
export function isAiFileAttachmentPath(rawPath) {
    const normalized = normalizeAttachmentPath(rawPath);
    return normalized.toLowerCase().startsWith(`/user/files/${AI_FILE_ATTACHMENTS_FOLDER}/`);
}

/**
 * Returns true iff `rawPath` resolves under `/user/images/_ai_attachments/`
 * or `/user/files/_ai_attachments/`.
 *
 * @param {string} rawPath
 * @returns {boolean}
 */
export function isAiAttachmentPath(rawPath) {
    return isAiImageAttachmentPath(rawPath) || isAiFileAttachmentPath(rawPath);
}

/**
 * Losslessly encodes a File/Blob to a base64 string.
 *
 * @param {Blob} file
 * @returns {Promise<string>}
 */
export async function fileToBase64(file) {
    if (typeof file?.arrayBuffer === 'function') {
        const buf = await file.arrayBuffer();
        if (typeof globalThis.Buffer === 'function') {
            return globalThis.Buffer.from(buf).toString('base64');
        }
        const bytes = new Uint8Array(buf);
        let binary = '';
        const chunkSize = 0x8000;
        for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
        }
        return btoa(binary);
    }
    if (typeof FileReader === 'function') {
        const dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error || new Error('Failed to read attachment file.'));
            reader.readAsDataURL(file);
        });
        const match = /^data:[^;,]+;base64,(.*)$/s.exec(dataUrl);
        if (!match) {
            throw new Error('Failed to encode attachment file.');
        }
        return match[1];
    }
    throw new Error('Select a file to attach.');
}

/**
 * Infers an uploadable image extension from the File's MIME type or filename.
 *
 * @param {{ type?: string, name?: string }} file
 * @returns {string}
 */
export function inferImageFormat(file) {
    const mime = String(file?.type || '').trim().toLowerCase().split(';')[0];
    if (mime && MIME_TO_FORMAT[mime]) {
        return MIME_TO_FORMAT[mime];
    }
    const name = String(file?.name || '').trim();
    const ext = name.includes('.') ? name.split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, '') : '';
    if (ext && ALLOWED_IMAGE_FORMATS.has(ext)) {
        return ext;
    }
    return 'png';
}

function isImageUploadFile(file) {
    const mime = String(file?.type || '').trim().toLowerCase().split(';')[0];
    if (mime) {
        return mime.startsWith('image/');
    }
    const name = String(file?.name || '').trim();
    if (!name) return true;
    const dotIdx = name.lastIndexOf('.');
    if (dotIdx <= 0 || dotIdx === name.length - 1) return false;
    const ext = name.slice(dotIdx + 1).toLowerCase();
    return ALLOWED_IMAGE_FORMATS.has(ext);
}

function getHeaders(context) {
    const base = typeof context?.getRequestHeaders === 'function'
        ? context.getRequestHeaders()
        : {};
    return {
        'Content-Type': 'application/json',
        ...base,
    };
}

/**
 * Uploads one attachment File into `/user/images/_ai_attachments/` (images) or,
 * when `allowFiles` is true, `/user/files/_ai_attachments/` (non-image files).
 *
 * @param {object | null} context
 * @param {File | Blob} file
 * @param {{ allowFiles?: boolean, signal?: AbortSignal | null, fetchFn?: typeof fetch }} [options]
 * @returns {Promise<{ path: string, name?: string, mime?: string, size?: number, kind: 'image' | 'file' }>}
 */
export async function uploadChatAttachment(context, file, {
    allowFiles = false,
    signal = null,
    fetchFn = globalThis.fetch,
} = {}) {
    if (!file || (typeof file.arrayBuffer !== 'function' && typeof FileReader !== 'function')) {
        throw new Error(allowFiles ? 'Select a file to attach.' : 'Select an image file.');
    }
    const mime = String(file.type || '').trim();
    const name = typeof file.name === 'string' ? file.name.trim() : '';
    const isImg = isImageUploadFile(file);

    if (!isImg) {
        if (!allowFiles) {
            throw new Error(`Unsupported attachment type "${mime || name || 'unknown'}". Select an image file.`);
        }
        const base64 = await fileToBase64(file);
        const uploadName = name || 'attachment';
        const res = await fetchFn('/api/files/upload-attachment', {
            method: 'POST',
            headers: getHeaders(context),
            body: JSON.stringify({
                name: uploadName,
                data: base64,
            }),
            ...(signal ? { signal } : {}),
        });
        if (!res.ok) {
            const detail = await res.text().catch(() => '');
            throw new Error(`Failed to upload attached file (HTTP ${res.status}): ${detail || res.statusText}`);
        }
        const data = await res.json();
        const savedPath = String(data?.path || '').trim();
        if (!savedPath) {
            throw new Error('File upload succeeded without returning a managed path.');
        }
        const size = Number.isFinite(Number(data?.size))
            ? Math.floor(Number(data.size))
            : (Number.isFinite(Number(file.size)) ? Math.floor(Number(file.size)) : undefined);
        return {
            path: savedPath,
            name: uploadName,
            ...(mime ? { mime } : {}),
            ...(size !== undefined ? { size } : {}),
            kind: 'file',
        };
    }

    const base64 = await fileToBase64(file);
    const format = inferImageFormat(file);
    const res = await fetchFn('/api/images/upload', {
        method: 'POST',
        headers: getHeaders(context),
        body: JSON.stringify({
            image: base64,
            format,
            ch_name: AI_ATTACHMENTS_FOLDER,
        }),
        ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`Failed to upload attached image (HTTP ${res.status}): ${detail || res.statusText}`);
    }
    const data = await res.json();
    const savedPath = String(data?.path || '').trim();
    if (!savedPath) {
        throw new Error('Image upload succeeded without returning a managed path.');
    }
    const size = Number.isFinite(Number(file.size)) ? Math.floor(Number(file.size)) : undefined;
    return {
        path: savedPath,
        ...(name ? { name } : {}),
        ...(mime ? { mime } : {}),
        ...(size !== undefined ? { size } : {}),
        kind: 'image',
    };
}

/**
 * Uploads a batch of Files. If any upload fails partway, rolls back all files
 * already uploaded across both image and file stores before rethrowing.
 *
 * @param {object | null} context
 * @param {Array<File | Blob>} files
 * @param {{ allowFiles?: boolean, signal?: AbortSignal | null, fetchFn?: typeof fetch }} [options]
 * @returns {Promise<Array<{ path: string, name?: string, mime?: string, size?: number, kind: 'image' | 'file' }>>}
 */
export async function uploadChatAttachments(context, files, {
    allowFiles = false,
    signal = null,
    fetchFn = globalThis.fetch,
} = {}) {
    const list = Array.isArray(files) ? files.filter(Boolean) : [];
    if (!list.length) return [];

    const uploaded = [];
    try {
        for (const file of list) {
            const item = await uploadChatAttachment(context, file, { allowFiles, signal, fetchFn });
            uploaded.push(item);
        }
        return uploaded;
    } catch (err) {
        if (uploaded.length > 0) {
            try {
                const cleanup = await deleteChatAttachments(context, uploaded.map(item => item.path), { fetchFn });
                if (Array.isArray(cleanup?.failed) && cleanup.failed.length > 0) {
                    console.error('[chat-attachments-store] Partial failure rolling back uploaded attachments:', cleanup.failed);
                }
            } catch (cleanupErr) {
                console.error('[chat-attachments-store] Failed to roll back uploaded attachments:', cleanupErr);
            }
        }
        throw err;
    }
}

/**
 * Copies existing `_ai_attachments` paths (images and files) on the server so
 * a forked session exclusively owns its own attachment files. Rolls back any
 * already-copied store on partial cross-store failure.
 *
 * @param {object | null} context
 * @param {string[]} paths
 * @param {{ fetchFn?: typeof fetch }} [options]
 * @returns {Promise<Map<string, string>>} Map from original path to newly copied path.
 */
export async function copyChatAttachments(context, paths, {
    fetchFn = globalThis.fetch,
} = {}) {
    const eligible = [...new Set((Array.isArray(paths) ? paths : []).map(p => String(p || '').trim()).filter(isAiAttachmentPath))];
    if (!eligible.length) {
        return new Map();
    }

    const imagePaths = eligible.filter(isAiImageAttachmentPath);
    const filePaths = eligible.filter(isAiFileAttachmentPath);
    const map = new Map();
    const createdPaths = [];

    const copyBucket = async (url, bucketPaths, label) => {
        if (!bucketPaths.length) return;
        const res = await fetchFn(url, {
            method: 'POST',
            headers: getHeaders(context),
            body: JSON.stringify({ paths: bucketPaths }),
        });
        if (!res.ok) {
            const detail = await res.text().catch(() => '');
            throw new Error(`Failed to copy attached ${label} (HTTP ${res.status}): ${detail || res.statusText}`);
        }
        const data = await res.json();
        if (data?.copies && typeof data.copies === 'object') {
            for (const [src, dst] of Object.entries(data.copies)) {
                if (typeof dst === 'string' && dst.trim()) {
                    const cleanDst = dst.trim();
                    map.set(src, cleanDst);
                    createdPaths.push(cleanDst);
                }
            }
        }
    };

    try {
        await copyBucket('/api/images/copy', imagePaths, 'images');
        await copyBucket('/api/files/copy', filePaths, 'files');
    } catch (err) {
        if (createdPaths.length > 0) {
            try {
                const cleanup = await deleteChatAttachments(context, createdPaths, { fetchFn });
                if (Array.isArray(cleanup?.failed) && cleanup.failed.length > 0) {
                    console.error('[chat-attachments-store] Partial failure rolling back copied attachments:', cleanup.failed);
                }
            } catch (cleanupErr) {
                console.error('[chat-attachments-store] Failed to roll back copied attachments:', cleanupErr);
            }
        }
        throw err;
    }

    return map;
}

/**
 * Deletes a batch of `_ai_attachments` files (images and ordinary files) on the
 * server. Non-attachment paths are ignored client-side (and rejected server-side).
 *
 * @param {object | null} context
 * @param {string[]} paths
 * @param {{ fetchFn?: typeof fetch }} [options]
 * @returns {Promise<{ deleted: string[], missing: string[], failed: Array<{ path: string, error: string }> }>}
 */
export async function deleteChatAttachments(context, paths, {
    fetchFn = globalThis.fetch,
} = {}) {
    const eligible = [...new Set((Array.isArray(paths) ? paths : []).map(p => String(p || '').trim()).filter(isAiAttachmentPath))];
    if (!eligible.length) {
        return { deleted: [], missing: [], failed: [] };
    }

    const imagePaths = eligible.filter(isAiImageAttachmentPath);
    const filePaths = eligible.filter(isAiFileAttachmentPath);
    const deleted = [];
    const missing = [];
    const failed = [];

    if (imagePaths.length > 0) {
        const res = await fetchFn('/api/images/delete-batch', {
            method: 'POST',
            headers: getHeaders(context),
            body: JSON.stringify({ paths: imagePaths }),
        });
        if (!res.ok) {
            const detail = await res.text().catch(() => '');
            throw new Error(`Failed to delete attached images (HTTP ${res.status}): ${detail || res.statusText}`);
        }
        const data = await res.json();
        if (Array.isArray(data?.deleted)) deleted.push(...data.deleted);
        if (Array.isArray(data?.missing)) missing.push(...data.missing);
        if (Array.isArray(data?.failed)) failed.push(...data.failed);
    }

    if (filePaths.length > 0) {
        const res = await fetchFn('/api/files/delete-batch', {
            method: 'POST',
            headers: getHeaders(context),
            body: JSON.stringify({ paths: filePaths }),
        });
        if (!res.ok) {
            const detail = await res.text().catch(() => '');
            throw new Error(`Failed to delete attached files (HTTP ${res.status}): ${detail || res.statusText}`);
        }
        const data = await res.json();
        if (Array.isArray(data?.deleted)) deleted.push(...data.deleted);
        if (Array.isArray(data?.missing)) missing.push(...data.missing);
        if (Array.isArray(data?.failed)) {
            for (const item of data.failed) {
                if (item && item.code === 'not_found' && typeof item.path === 'string') {
                    missing.push(item.path);
                } else if (item) {
                    failed.push(item);
                }
            }
        }
    }

    return { deleted, missing, failed };
}

/**
 * Rewrites an attachment descriptor array using a copy map from `copyChatAttachments`.
 *
 * @param {Array<{ path: string, name?: string, mime?: string, size?: number, kind?: 'image' | 'file' }>} attachments
 * @param {Map<string, string>} copyMap
 * @returns {Array<{ path: string, name?: string, mime?: string, size?: number, kind?: 'image' | 'file' }>}
 */
export function rewriteAttachmentsWithCopyMap(attachments, copyMap) {
    const list = normalizeImageAttachments(attachments);
    if (!list.length || !(copyMap instanceof Map) || copyMap.size === 0) {
        return list;
    }
    return list.map(att => {
        const nextPath = copyMap.get(att.path);
        return nextPath ? { ...att, path: nextPath } : { ...att };
    });
}
