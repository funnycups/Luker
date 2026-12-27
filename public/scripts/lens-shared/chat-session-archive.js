// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Shared lossless chat session export/import for Workbench AI Assistant,
// Image Studio, and CardApp Studio.
//   - Text-only sessions export as a single `.json` archive.
//   - Sessions referencing local attachments or generated gallery images export
//     as a self-contained `.zip` (`sessions.json` + `assets/*`) via lazy JSZip.
//   - Import accepts both `.json` and `.zip`, re-uploads bundled assets to their
//     managed folders with rollback on failure, rewrites all internal references,
//     and never overwrites existing sessions.

import {
    deleteChatAttachments,
    fileToBase64,
    inferImageFormat,
    isAiAttachmentPath,
    isAiFileAttachmentPath,
    isAiImageAttachmentPath,
    normalizeAttachmentPath,
    uploadChatAttachment,
} from '../lib/chat-attachments-store.js';
import { normalizeImageAttachments } from '../lib/multimodal-messages.js';
import { sanitizeZipEntryName } from '../zip-export.js';

export const CHAT_ARCHIVE_FORMAT = 'luker-chat-sessions';
export const CHAT_ARCHIVE_VERSION = 1;

export const CHAT_ARCHIVE_KINDS = Object.freeze({
    WORKBENCH_ASK: 'workbench-ask',
    SD_STUDIO: 'sd-studio',
    CARDAPP_STUDIO: 'cardapp-studio',
});

const VALID_KIND_SET = new Set(Object.values(CHAT_ARCHIVE_KINDS));
const clone = (value) => (value == null ? value : JSON.parse(JSON.stringify(value)));

function isManagedStudioImagePath(rawPath) {
    const normalized = normalizeAttachmentPath(rawPath);
    if (!normalized) return false;
    if (isAiAttachmentPath(normalized)) return false;
    return normalized.toLowerCase().startsWith('/user/images/');
}

function inferFilenameFromPath(rawPath, fallback = 'asset') {
    const clean = String(rawPath || '').split(/[?#]/, 1)[0];
    const base = clean.split(/[\\/]/).pop() || '';
    const safe = sanitizeZipEntryName(base, fallback);
    return safe || fallback;
}

function classifyAssetBucket(rawPath, { allowStudioImage = false } = {}) {
    if (isAiImageAttachmentPath(rawPath)) return 'ai_image';
    if (isAiFileAttachmentPath(rawPath)) return 'ai_file';
    if (allowStudioImage && isManagedStudioImagePath(rawPath)) return 'studio_image';
    return '';
}

/**
 * Collects deduplicated local asset descriptors referenced by `sessions`.
 *
 * @param {'workbench-ask' | 'sd-studio' | 'cardapp-studio'} kind
 * @param {Array<object>} sessions
 * @returns {Array<{ origPath: string, bucket: 'ai_image' | 'ai_file' | 'studio_image', name: string, mime: string }>}
 */
export function collectArchiveAssetsForSessions(kind, sessions) {
    const list = Array.isArray(sessions) ? sessions : [];
    const seen = new Map();

    const addPath = (rawPath, meta = {}, opts = {}) => {
        const origPath = String(rawPath || '').trim();
        if (!origPath) return;
        const bucket = classifyAssetBucket(origPath, opts);
        if (!bucket) return;
        const existing = seen.get(origPath);
        if (existing) {
            if (!existing.name && meta?.name) existing.name = String(meta.name).trim();
            if (!existing.mime && meta?.mime) existing.mime = String(meta.mime).trim();
            return;
        }
        seen.set(origPath, {
            origPath,
            bucket,
            name: String(meta?.name || '').trim() || inferFilenameFromPath(origPath),
            mime: String(meta?.mime || meta?.mimeType || '').trim(),
        });
    };

    const addAttachments = (rawList) => {
        for (const att of normalizeImageAttachments(rawList)) {
            addPath(att.path, att, { allowStudioImage: false });
        }
    };

    for (const sess of list) {
        if (!sess || typeof sess !== 'object') continue;
        if (kind === CHAT_ARCHIVE_KINDS.WORKBENCH_ASK) {
            for (const turn of Array.isArray(sess.turns) ? sess.turns : []) {
                if (!turn || typeof turn !== 'object') continue;
                addAttachments(turn.attachments);
                if (Array.isArray(turn.toolMessages)) {
                    for (const tm of turn.toolMessages) {
                        addAttachments(tm?.attachments);
                    }
                }
            }
        } else if (kind === CHAT_ARCHIVE_KINDS.SD_STUDIO) {
            for (const msg of Array.isArray(sess.messages) ? sess.messages : []) {
                if (!msg || typeof msg !== 'object') continue;
                addAttachments(msg.attachments);
            }
            for (const ref of Array.isArray(sess.attachedReferences) ? sess.attachedReferences : []) {
                if (ref?.imagePath) {
                    addPath(ref.imagePath, {}, { allowStudioImage: true });
                }
            }
            for (const img of Array.isArray(sess.images) ? sess.images : []) {
                if (!img || typeof img !== 'object') continue;
                if (img.imageUrl) addPath(img.imageUrl, {}, { allowStudioImage: true });
                if (img.sourceImageId) addPath(img.sourceImageId, {}, { allowStudioImage: true });
                if (Array.isArray(img.characterImageIds)) {
                    for (const tok of img.characterImageIds) {
                        addPath(tok, {}, { allowStudioImage: true });
                    }
                }
            }
        } else if (kind === CHAT_ARCHIVE_KINDS.CARDAPP_STUDIO) {
            for (const msg of Array.isArray(sess.messages) ? sess.messages : []) {
                if (!msg || typeof msg !== 'object') continue;
                addAttachments(msg.attachments);
            }
        }
    }

    return [...seen.values()];
}

function rewriteAttachmentsArray(rawList, pathMap) {
    if (!Array.isArray(rawList) || !rawList.length || !(pathMap instanceof Map) || pathMap.size === 0) {
        return rawList;
    }
    return rawList.map((att) => {
        if (typeof att === 'string') {
            return pathMap.get(att.trim()) || att;
        }
        if (att && typeof att === 'object' && typeof att.path === 'string') {
            const mapped = pathMap.get(att.path.trim());
            return mapped ? { ...att, path: mapped } : att;
        }
        return att;
    });
}

/**
 * Rewrites all asset path references inside one session using `pathMap`, and
 * sanitizes cross-environment fields (such as Workbench Ask Undo history IDs).
 *
 * @param {'workbench-ask' | 'sd-studio' | 'cardapp-studio'} kind
 * @param {object} rawSession
 * @param {Map<string, string>} [pathMap]
 * @returns {object}
 */
export function rewriteSessionAssetPaths(kind, rawSession, pathMap = new Map()) {
    const sess = clone(rawSession);
    if (!sess || typeof sess !== 'object') return sess;
    const map = pathMap instanceof Map ? pathMap : new Map();

    if (kind === CHAT_ARCHIVE_KINDS.WORKBENCH_ASK) {
        sess.imported = true;
        if (Array.isArray(sess.turns)) {
            sess.turns = sess.turns.map((turn) => {
                if (!turn || typeof turn !== 'object') return turn;
                const next = { ...turn };
                if (Array.isArray(next.attachments)) {
                    next.attachments = rewriteAttachmentsArray(next.attachments, map);
                }
                if (Array.isArray(next.toolMessages)) {
                    next.toolMessages = next.toolMessages.map((tm) => {
                        if (!tm || typeof tm !== 'object') return tm;
                        if (!Array.isArray(tm.attachments)) return tm;
                        return { ...tm, attachments: rewriteAttachmentsArray(tm.attachments, map) };
                    });
                }
                if (next.role === 'ai') {
                    delete next.historyId;
                    if (next.status === 'in_progress') {
                        next.status = 'interrupted';
                    }
                    if (Array.isArray(next.changes) && next.changes.length > 0) {
                        next.imported = true;
                    }
                }
                return next;
            });
        }
        return sess;
    }

    if (kind === CHAT_ARCHIVE_KINDS.SD_STUDIO) {
        if (Array.isArray(sess.messages)) {
            sess.messages = sess.messages.map((msg) => {
                if (!msg || typeof msg !== 'object') return msg;
                if (!Array.isArray(msg.attachments)) return msg;
                return { ...msg, attachments: rewriteAttachmentsArray(msg.attachments, map) };
            });
        }
        if (Array.isArray(sess.attachedReferences)) {
            sess.attachedReferences = sess.attachedReferences.map((ref) => {
                if (!ref || typeof ref !== 'object' || typeof ref.imagePath !== 'string') return ref;
                const mapped = map.get(ref.imagePath.trim());
                return mapped ? { ...ref, imagePath: mapped } : ref;
            });
        }
        if (Array.isArray(sess.images)) {
            sess.images = sess.images.map((img) => {
                if (!img || typeof img !== 'object') return img;
                const next = { ...img };
                if (typeof next.imageUrl === 'string' && map.has(next.imageUrl.trim())) {
                    next.imageUrl = map.get(next.imageUrl.trim());
                }
                if (typeof next.sourceImageId === 'string' && map.has(next.sourceImageId.trim())) {
                    next.sourceImageId = map.get(next.sourceImageId.trim());
                }
                if (Array.isArray(next.characterImageIds)) {
                    next.characterImageIds = next.characterImageIds.map((tok) => (
                        typeof tok === 'string' && map.has(tok.trim()) ? map.get(tok.trim()) : tok
                    ));
                }
                return next;
            });
        }
        return sess;
    }

    if (kind === CHAT_ARCHIVE_KINDS.CARDAPP_STUDIO) {
        if (Array.isArray(sess.messages)) {
            sess.messages = sess.messages.map((msg) => {
                if (!msg || typeof msg !== 'object') return msg;
                if (!Array.isArray(msg.attachments)) return msg;
                return { ...msg, attachments: rewriteAttachmentsArray(msg.attachments, map) };
            });
        }
        return sess;
    }

    return sess;
}

async function defaultLoadJsZip() {
    if (globalThis.JSZip) return globalThis.JSZip;
    if (typeof window !== 'undefined' && window.JSZip) return window.JSZip;
    await import('../../lib/jszip.min.js');
    const JSZip = globalThis.JSZip || (typeof window !== 'undefined' ? window.JSZip : null);
    if (!JSZip) {
        throw new Error('JSZip failed to load.');
    }
    return JSZip;
}

function getRequestHeaders(context) {
    return typeof context?.getRequestHeaders === 'function' ? context.getRequestHeaders() : {};
}

function makeZipAssetPath(index, name, usedPaths) {
    const safeName = sanitizeZipEntryName(name, `asset-${index + 1}`);
    const prefix = String(index + 1).padStart(3, '0');
    let candidate = `assets/${prefix}_${safeName}`;
    let dup = 2;
    while (usedPaths.has(candidate.toLowerCase())) {
        candidate = `assets/${prefix}_${dup}_${safeName}`;
        dup += 1;
    }
    usedPaths.add(candidate.toLowerCase());
    return candidate;
}

function createUploadBlob(bytes, { name = 'asset', mime = '' } = {}) {
    if (typeof File === 'function') {
        try {
            return new File([bytes], name, { type: mime || 'application/octet-stream' });
        } catch {
            // Fall through to Blob-compatible object in environments where File constructor is restricted.
        }
    }
    const blob = new Blob([bytes], { type: mime || 'application/octet-stream' });
    Object.defineProperty(blob, 'name', { value: name, configurable: true });
    return blob;
}

async function defaultUploadStudioImage(context, file, { fetchFn = globalThis.fetch } = {}) {
    const base64 = await fileToBase64(file);
    const format = inferImageFormat(file);
    const uniqueStem = `studio_import_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const res = await fetchFn('/api/images/upload', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...getRequestHeaders(context),
        },
        body: JSON.stringify({
            image: base64,
            format,
            ch_name: '_studio',
            filename: uniqueStem,
        }),
    });
    if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`Failed to upload imported studio image (HTTP ${res.status}): ${detail || res.statusText}`);
    }
    const data = await res.json();
    const savedPath = String(data?.path || '').trim();
    if (!savedPath) {
        throw new Error('Studio image upload succeeded without returning a managed path.');
    }
    return savedPath;
}

/**
 * Formats a safe filename stem with an ISO-like local timestamp.
 *
 * @param {string} prefix
 * @param {string} [title]
 * @param {number} [now]
 * @returns {string}
 */
export function buildArchiveFilenameStem(prefix, title = '', now = Date.now()) {
    const d = new Date(now);
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const cleanTitle = sanitizeZipEntryName(String(title || '').trim().slice(0, 32), '');
    return cleanTitle ? `${prefix}-${cleanTitle}-${stamp}` : `${prefix}-${stamp}`;
}

/**
 * Exports one or more chat sessions into either a plain `.json` Blob (when no
 * local attachments/images are present) or a self-contained `.zip` Blob
 * (`sessions.json` + `assets/*`).
 *
 * @param {{
 *   kind: 'workbench-ask' | 'sd-studio' | 'cardapp-studio',
 *   sessions: Array<object>,
 *   baseFilename?: string,
 *   context?: object | null,
 *   fetchFn?: typeof fetch,
 *   loadJsZip?: () => Promise<any>,
 *   now?: number,
 * }} options
 * @returns {Promise<{ blob: Blob, filename: string, format: 'json' | 'zip', sessionCount: number, assetCount: number, warnings: string[] }>}
 */
export async function buildChatSessionExport({
    kind,
    sessions,
    baseFilename = '',
    context = null,
    fetchFn = globalThis.fetch,
    loadJsZip = defaultLoadJsZip,
    now = Date.now(),
}) {
    if (!VALID_KIND_SET.has(kind)) {
        throw new Error(`Unsupported chat archive kind: "${String(kind || '')}"`);
    }
    const list = (Array.isArray(sessions) ? sessions : []).filter(s => s && typeof s === 'object');
    if (list.length === 0) {
        throw new Error('No sessions to export.');
    }

    const exportedSessions = list.map(clone);
    const stem = sanitizeZipEntryName(baseFilename, buildArchiveFilenameStem(kind, '', now));
    const assetRefs = collectArchiveAssetsForSessions(kind, exportedSessions);
    const warnings = [];
    const manifestAssets = [];
    const packedPayloads = [];
    const usedZipPaths = new Set();

    if (assetRefs.length > 0 && typeof fetchFn === 'function') {
        const headers = getRequestHeaders(context);
        for (let i = 0; i < assetRefs.length; i += 1) {
            const ref = assetRefs[i];
            const archivePath = makeZipAssetPath(i, ref.name, usedZipPaths);
            try {
                const res = await fetchFn(ref.origPath, { method: 'GET', headers });
                if (!res.ok) {
                    warnings.push(`Missing asset skipped: ${ref.origPath} (HTTP ${res.status})`);
                    manifestAssets.push({ ...ref, archivePath, missing: true });
                    continue;
                }
                const arrayBuf = await res.arrayBuffer();
                const bytes = new Uint8Array(arrayBuf);
                const respMime = String(res.headers?.get?.('content-type') || '').split(';', 1)[0].trim();
                const mime = ref.mime || respMime || 'application/octet-stream';
                manifestAssets.push({ ...ref, mime, archivePath, missing: false });
                packedPayloads.push({ archivePath, bytes });
            } catch (err) {
                warnings.push(`Could not read asset ${ref.origPath}: ${err?.message || err}`);
                manifestAssets.push({ ...ref, archivePath, missing: true });
            }
        }
    }

    const envelope = {
        format: CHAT_ARCHIVE_FORMAT,
        version: CHAT_ARCHIVE_VERSION,
        kind,
        exportedAt: new Date(now).toISOString(),
        sessions: exportedSessions,
        assets: manifestAssets,
    };
    const jsonText = JSON.stringify(envelope, null, 2);

    if (packedPayloads.length === 0) {
        return {
            blob: new Blob([jsonText], { type: 'application/json;charset=utf-8' }),
            filename: `${stem}.json`,
            format: 'json',
            sessionCount: exportedSessions.length,
            assetCount: 0,
            warnings,
        };
    }

    const JSZip = await loadJsZip();
    const zip = new JSZip();
    zip.file('sessions.json', jsonText);
    for (const item of packedPayloads) {
        zip.file(item.archivePath, item.bytes);
    }
    const zipBytes = await zip.generateAsync({ type: 'uint8array' });
    return {
        blob: new Blob([zipBytes], { type: 'application/zip' }),
        filename: `${stem}.zip`,
        format: 'zip',
        sessionCount: exportedSessions.length,
        assetCount: packedPayloads.length,
        warnings,
    };
}

function isZipBytes(bytes, filename = '') {
    if (bytes && bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
        return true;
    }
    return /\.zip$/i.test(String(filename || '').trim());
}

async function readFileBytes(file) {
    if (!file) {
        throw new Error('No file selected.');
    }
    if (file instanceof Uint8Array) return file;
    if (file instanceof ArrayBuffer) return new Uint8Array(file);
    if (typeof file.arrayBuffer === 'function') {
        return new Uint8Array(await file.arrayBuffer());
    }
    if (typeof file.text === 'function') {
        const text = await file.text();
        return new TextEncoder().encode(text);
    }
    throw new Error('Unsupported import file.');
}

/**
 * Validates and imports a `.json` or `.zip` chat session archive.
 * Re-uploads bundled assets to managed storage, rewrites every internal asset
 * reference, and returns a `rollback()` helper in case downstream persistence fails.
 *
 * @param {{
 *   file: File | Blob | Uint8Array | ArrayBuffer,
 *   expectedKind: 'workbench-ask' | 'sd-studio' | 'cardapp-studio',
 *   context?: object | null,
 *   fetchFn?: typeof fetch,
 *   loadJsZip?: () => Promise<any>,
 *   uploadAttachment?: (context: any, file: Blob, opts: object) => Promise<{ path: string }>,
 *   uploadStudioImage?: (context: any, file: Blob, opts: object) => Promise<string>,
 *   deleteAttachments?: (context: any, paths: string[], opts: object) => Promise<any>,
 * }} options
 * @returns {Promise<{ sessions: Array<object>, assetCount: number, warnings: string[], rollback: () => Promise<void> }>}
 */
export async function importChatSessionArchive({
    file,
    expectedKind,
    context = null,
    fetchFn = globalThis.fetch,
    loadJsZip = defaultLoadJsZip,
    uploadAttachment = uploadChatAttachment,
    uploadStudioImage = defaultUploadStudioImage,
    deleteAttachments = deleteChatAttachments,
}) {
    if (!VALID_KIND_SET.has(expectedKind)) {
        throw new Error(`Unsupported chat archive kind: "${String(expectedKind || '')}"`);
    }

    const bytes = await readFileBytes(file);
    const filename = typeof file?.name === 'string' ? file.name : '';
    let zip = null;
    let jsonText = '';

    if (isZipBytes(bytes, filename)) {
        const JSZip = await loadJsZip();
        try {
            zip = await JSZip.loadAsync(bytes);
        } catch (err) {
            throw new Error(`Invalid ZIP archive: ${err?.message || err}`);
        }
        const entry = zip.file('sessions.json');
        if (!entry) {
            throw new Error('Invalid chat archive: missing sessions.json inside ZIP.');
        }
        jsonText = await entry.async('string');
    } else {
        jsonText = new TextDecoder('utf-8').decode(bytes);
    }

    let payload;
    try {
        payload = JSON.parse(jsonText);
    } catch (err) {
        throw new Error(`Invalid JSON in chat archive: ${err?.message || err}`);
    }

    if (!payload || typeof payload !== 'object' || payload.format !== CHAT_ARCHIVE_FORMAT) {
        throw new Error('Unrecognized chat archive format.');
    }
    if (payload.version !== CHAT_ARCHIVE_VERSION) {
        throw new Error(`Unsupported chat archive version: ${String(payload.version ?? 'unknown')}`);
    }
    if (payload.kind !== expectedKind) {
        throw new Error(`Chat archive type mismatch: expected "${expectedKind}", got "${String(payload.kind || 'unknown')}".`);
    }
    if (!Array.isArray(payload.sessions) || payload.sessions.length === 0) {
        throw new Error('Chat archive contains no sessions.');
    }

    const warnings = [];
    const pathMap = new Map();
    const uploadedAiPaths = [];
    let uploadedAssetCount = 0;

    const rollback = async () => {
        if (uploadedAiPaths.length === 0) return;
        try {
            const cleanup = await deleteAttachments(context, uploadedAiPaths, { fetchFn });
            if (Array.isArray(cleanup?.failed) && cleanup.failed.length > 0) {
                console.error('[chat-session-archive] Partial failure rolling back imported attachments:', cleanup.failed);
            }
        } catch (err) {
            console.error('[chat-session-archive] Failed to roll back imported attachments:', err);
        }
    };

    const assetEntries = Array.isArray(payload.assets) ? payload.assets : [];
    if (assetEntries.length > 0) {
        try {
            for (const entry of assetEntries) {
                if (!entry || typeof entry !== 'object') continue;
                const origPath = String(entry.origPath || '').trim();
                const archivePath = String(entry.archivePath || '').trim();
                if (!origPath) continue;
                if (entry.missing || !zip || !archivePath) {
                    warnings.push(`Attachment unavailable in archive: ${entry.name || origPath}`);
                    continue;
                }
                const zipEntry = zip.file(archivePath);
                if (!zipEntry) {
                    warnings.push(`Attachment file missing from ZIP: ${archivePath}`);
                    continue;
                }
                const assetBytes = await zipEntry.async('uint8array');
                const blobFile = createUploadBlob(assetBytes, {
                    name: String(entry.name || inferFilenameFromPath(origPath)),
                    mime: String(entry.mime || 'application/octet-stream'),
                });
                const bucket = String(entry.bucket || '').trim();
                if (bucket === 'studio_image') {
                    const newPath = await uploadStudioImage(context, blobFile, { fetchFn });
                    pathMap.set(origPath, newPath);
                    uploadedAssetCount += 1;
                } else if (bucket === 'ai_file' || bucket === 'ai_image') {
                    const uploaded = await uploadAttachment(context, blobFile, {
                        allowFiles: bucket === 'ai_file',
                        fetchFn,
                    });
                    if (uploaded?.path) {
                        pathMap.set(origPath, uploaded.path);
                        uploadedAiPaths.push(uploaded.path);
                        uploadedAssetCount += 1;
                    }
                }
            }
        } catch (err) {
            await rollback();
            throw err;
        }
    }

    const sessions = payload.sessions
        .filter(s => s && typeof s === 'object')
        .map(s => rewriteSessionAssetPaths(expectedKind, s, pathMap));

    return {
        sessions,
        assetCount: uploadedAssetCount,
        warnings,
        rollback,
    };
}

/**
 * Triggers a browser file download for a Blob.
 *
 * @param {Blob} blob
 * @param {string} filename
 * @returns {boolean}
 */
export function triggerBlobDownload(blob, filename) {
    if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
        return false;
    }
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
}
