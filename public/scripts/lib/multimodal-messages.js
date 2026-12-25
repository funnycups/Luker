// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Shared multimodal user-message encoding, lossless media/document loading, and
// lightweight attachment normalization for Workbench, SD Lens, and Studio AI chats.

import {
    DOCUMENT_EXTENSION_TO_MIME,
    SERVER_DOCUMENT_EXTENSIONS,
} from './media-inlining.js';

export const NATIVE_DOCUMENT_EXTENSIONS = SERVER_DOCUMENT_EXTENSIONS;

export const NATIVE_DOCUMENT_MIME_BY_EXT = DOCUMENT_EXTENSION_TO_MIME;

const NATIVE_DOCUMENT_EXT_SET = new Set(NATIVE_DOCUMENT_EXTENSIONS);
const NATIVE_DOCUMENT_MIME_SET = new Set([
    ...Object.values(NATIVE_DOCUMENT_MIME_BY_EXT),
    'text/rtf',
]);

function extractLowerExt(nameOrPath) {
    const raw = String(nameOrPath || '').trim().split(/[?#]/, 1)[0];
    if (!raw) return '';
    const base = raw.split(/[\\/]/).pop() || '';
    const dotIdx = base.lastIndexOf('.');
    if (dotIdx <= 0 || dotIdx === base.length - 1) return '';
    return base.slice(dotIdx + 1).toLowerCase();
}

function extractBasename(nameOrPath) {
    const raw = String(nameOrPath || '').trim().split(/[?#]/, 1)[0];
    if (!raw) return '';
    return raw.split(/[\\/]/).pop() || '';
}

/**
 * Infers `'image'` or `'file'` for an attachment descriptor while preserving
 * backward compatibility with legacy image descriptors that omitted `kind`.
 *
 * @param {{ path?: string, name?: string, mime?: string, kind?: string } | null | undefined} item
 * @returns {'image' | 'file'}
 */
export function inferAttachmentKind(item) {
    if (!item || typeof item !== 'object') return 'image';
    if (item.kind === 'file' || item.kind === 'image') {
        return item.kind;
    }
    const pathLower = String(item.path || '').trim().toLowerCase();
    if (pathLower.startsWith('/user/files/') || pathLower.startsWith('user/files/')) {
        return 'file';
    }
    const mimeLower = String(item.mime || item.mimeType || '').trim().toLowerCase().split(';')[0];
    if (mimeLower && !mimeLower.startsWith('image/')) {
        return 'file';
    }
    return 'image';
}

/**
 * Returns true if the attachment is a whitelisted native document suitable for
 * canonical `{ type: 'file', file: { filename, file_data } }` inlining.
 *
 * @param {{ path?: string, name?: string, mime?: string, kind?: string } | null | undefined} attachment
 * @returns {boolean}
 */
export function isNativeDocumentAttachment(attachment) {
    if (!attachment || typeof attachment !== 'object') return false;
    if (inferAttachmentKind(attachment) === 'image') return false;
    const mimeLower = String(attachment.mime || attachment.mimeType || '').trim().toLowerCase().split(';')[0];
    if (mimeLower && NATIVE_DOCUMENT_MIME_SET.has(mimeLower)) {
        return true;
    }
    const nameExt = extractLowerExt(attachment.name);
    if (nameExt && NATIVE_DOCUMENT_EXT_SET.has(nameExt)) {
        return true;
    }
    const pathExt = extractLowerExt(attachment.path);
    return Boolean(pathExt && NATIVE_DOCUMENT_EXT_SET.has(pathExt));
}

/**
 * Resolves a concrete MIME type for a native document attachment when the
 * stored descriptor or fetched blob omitted one.
 *
 * @param {{ path?: string, name?: string, mime?: string }} attachment
 * @returns {string}
 */
function resolveNativeDocumentMime(attachment) {
    const rawMime = String(attachment?.mime || '').trim().toLowerCase().split(';')[0];
    if (rawMime && rawMime !== 'application/octet-stream') {
        return rawMime;
    }
    const ext = extractLowerExt(attachment?.name) || extractLowerExt(attachment?.path);
    return (ext && NATIVE_DOCUMENT_MIME_BY_EXT[ext]) || rawMime || 'application/octet-stream';
}

/**
 * Formats a byte size into a compact human-readable label (e.g. `512 B`, `2.0 KB`).
 *
 * @param {unknown} bytes
 * @returns {string}
 */
export function formatAttachmentSize(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '';
    if (n < 1024) return `${Math.floor(n)} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function normalizeAttachmentsInternal(raw, { alwaysIncludeKind = false } = {}) {
    if (!Array.isArray(raw) || raw.length === 0) {
        return [];
    }
    const out = [];
    const byPath = new Map();
    for (const item of raw) {
        let entry = null;
        if (typeof item === 'string') {
            const p = item.trim();
            if (p) {
                const inferredKind = inferAttachmentKind({ path: p });
                entry = {
                    path: p,
                    ...(alwaysIncludeKind || inferredKind === 'file' ? { kind: inferredKind } : {}),
                };
            }
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
            const p = typeof item.path === 'string' ? item.path.trim() : '';
            if (p) {
                const name = typeof item.name === 'string' ? item.name.trim() : '';
                const rawMime = typeof item.mime === 'string' && item.mime.trim()
                    ? item.mime.trim()
                    : (typeof item.mimeType === 'string' ? item.mimeType.trim() : '');
                const rawSize = item.size !== undefined && item.size !== null && item.size !== ''
                    ? Number(item.size)
                    : NaN;
                const size = Number.isFinite(rawSize) && rawSize >= 0 ? Math.floor(rawSize) : undefined;
                const explicitKind = item.kind === 'image' || item.kind === 'file' ? item.kind : '';
                const inferredKind = inferAttachmentKind({ path: p, name, mime: rawMime, kind: explicitKind });
                const includeKind = alwaysIncludeKind || Boolean(explicitKind) || inferredKind === 'file';
                entry = {
                    path: p,
                    ...(name ? { name } : {}),
                    ...(rawMime ? { mime: rawMime } : {}),
                    ...(size !== undefined ? { size } : {}),
                    ...(includeKind ? { kind: inferredKind } : {}),
                };
            }
        }
        if (!entry) continue;
        const existing = byPath.get(entry.path);
        if (existing) {
            if (!existing.name && entry.name) existing.name = entry.name;
            if (!existing.mime && entry.mime) existing.mime = entry.mime;
            if (existing.size === undefined && entry.size !== undefined) existing.size = entry.size;
            if (!existing.kind && entry.kind) existing.kind = entry.kind;
            continue;
        }
        byPath.set(entry.path, entry);
        out.push(entry);
    }
    return out;
}

/**
 * Normalizes a mixed list of image and file attachments into lightweight
 * persisted descriptors: `{ path, name?, mime?, size?, kind: 'image' | 'file' }`,
 * deduplicated by path order.
 *
 * @param {unknown} raw
 * @returns {Array<{ path: string, name?: string, mime?: string, size?: number, kind: 'image' | 'file' }>}
 */
export function normalizeChatAttachments(raw) {
    return normalizeAttachmentsInternal(raw, { alwaysIncludeKind: true });
}

/**
 * Normalizes a list of image (or mixed) attachments into lightweight persisted
 * descriptors: `{ path, name?, mime?, size?, kind? }`, deduplicated by path order.
 * Preserves legacy image descriptor shape (omitting `kind` when absent on images).
 *
 * @param {unknown} raw
 * @returns {Array<{ path: string, name?: string, mime?: string, size?: number, kind?: 'image' | 'file' }>}
 */
export function normalizeImageAttachments(raw) {
    return normalizeAttachmentsInternal(raw, { alwaysIncludeKind: false });
}

/**
 * Extracts plain text from either a string content or an OpenAI multimodal
 * content-part array without losing text or turning arrays into `[object Object]`.
 *
 * @param {unknown} content
 * @returns {string}
 */
export function extractTextContent(content) {
    if (typeof content === 'string') {
        return content;
    }
    if (content == null) {
        return '';
    }
    if (Array.isArray(content)) {
        const parts = [];
        for (const part of content) {
            if (typeof part === 'string') {
                if (part) parts.push(part);
            } else if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
                if (part.text) parts.push(part.text);
            }
        }
        return parts.join('\n');
    }
    return String(content);
}

/**
 * Builds a concise session/turn summary label when a message may contain only
 * images or files.
 *
 * @param {string} text
 * @param {Array<{ path: string, name?: string, kind?: 'image' | 'file' }>} [attachments=[]]
 * @param {string} [fallbackLabel='[Image]']
 * @param {string} [fileFallbackLabel='[File]']
 * @returns {string}
 */
export function buildAttachmentSummaryLabel(text, attachments = [], fallbackLabel = '[Image]', fileFallbackLabel = '[File]') {
    const clean = String(text ?? '').trim();
    if (clean) return clean;
    const list = normalizeChatAttachments(attachments);
    if (!list.length) return '';
    const hasFiles = list.some(att => att.kind === 'file');
    if (!hasFiles) {
        return list.length > 1 ? `${fallbackLabel} (${list.length})` : fallbackLabel;
    }
    if (list.length === 1) {
        return list[0].name || fileFallbackLabel;
    }
    return `${fileFallbackLabel} (${list.length})`;
}

/**
 * Collects deduplicated normalized attachment descriptors from an array of
 * turn/message records, recursively traversing `toolMessages`, `messages`, and `turns`.
 *
 * @param {Array<object>} records
 * @param {{ filter?: (path: string, att: { path: string, name?: string, mime?: string, size?: number, kind: 'image' | 'file' }) => boolean }} [options]
 * @returns {Array<{ path: string, name?: string, mime?: string, size?: number, kind: 'image' | 'file' }>}
 */
export function collectAttachmentsFromRecords(records, { filter = null } = {}) {
    if (!Array.isArray(records) || records.length === 0) {
        return [];
    }
    const out = [];
    const byPath = new Map();
    const visited = new WeakSet();

    const visitRecord = (rec) => {
        if (!rec || typeof rec !== 'object' || visited.has(rec)) return;
        visited.add(rec);
        const list = normalizeChatAttachments(rec.attachments);
        for (const att of list) {
            if (typeof filter === 'function' && !filter(att.path, att)) continue;
            const existing = byPath.get(att.path);
            if (existing) {
                if (!existing.name && att.name) existing.name = att.name;
                if (!existing.mime && att.mime) existing.mime = att.mime;
                if (existing.size === undefined && att.size !== undefined) existing.size = att.size;
                continue;
            }
            const copy = { ...att };
            byPath.set(copy.path, copy);
            out.push(copy);
        }
        if (Array.isArray(rec.toolMessages)) {
            for (const nested of rec.toolMessages) visitRecord(nested);
        }
        if (Array.isArray(rec.messages)) {
            for (const nested of rec.messages) visitRecord(nested);
        }
        if (Array.isArray(rec.turns)) {
            for (const nested of rec.turns) visitRecord(nested);
        }
    };

    for (const rec of records) {
        visitRecord(rec);
    }
    return out;
}

/**
 * Collects deduplicated attachment paths from an array of turn/message records,
 * recursively traversing nested `toolMessages`, `messages`, and `turns` arrays.
 *
 * @param {Array<object>} records
 * @param {{ filter?: (path: string) => boolean }} [options]
 * @returns {string[]}
 */
export function collectAttachmentPathsFromRecords(records, { filter = null } = {}) {
    return collectAttachmentsFromRecords(records, { filter }).map(att => att.path);
}

/**
 * Losslessly converts a Blob into a `data:<mime>;base64,...` URL without
 * canvas re-encoding or resolution scaling.
 *
 * @param {Blob} blob
 * @returns {Promise<string>}
 */
export async function blobToDataUrl(blob) {
    if (typeof FileReader === 'function') {
        return await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error || new Error('Failed to read attachment blob.'));
            reader.readAsDataURL(blob);
        });
    }
    const arrayBuf = await blob.arrayBuffer();
    const mime = blob.type || 'application/octet-stream';
    if (typeof globalThis.Buffer === 'function') {
        return `data:${mime};base64,${globalThis.Buffer.from(arrayBuf).toString('base64')}`;
    }
    const bytes = new Uint8Array(arrayBuf);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return `data:${mime};base64,${btoa(binary)}`;
}

function ensureDataUrlMime(dataUrl, fallbackMime) {
    if (typeof dataUrl !== 'string' || !fallbackMime || fallbackMime === 'application/octet-stream') {
        return dataUrl;
    }
    return dataUrl.replace(/^data:(?:application\/octet-stream)?;base64,/i, `data:${fallbackMime};base64,`);
}

/**
 * Fetches a managed local attachment path (image or native document) and returns
 * its lossless original data URL. Supports request-scoped caching via `cache` so
 * multi-round tool loops do not re-read the same attachment from disk on every round.
 *
 * @param {string} imagePath
 * @param {{
 *   context?: object | null,
 *   headers?: Record<string, string> | null,
 *   signal?: AbortSignal | null,
 *   cache?: Map<string, Promise<string>> | null,
 *   fetchFn?: typeof fetch,
 * }} [options]
 * @returns {Promise<string>}
 */
export async function loadManagedImageDataUrl(imagePath, {
    context = null,
    headers = null,
    signal = null,
    cache = null,
    fetchFn = globalThis.fetch,
} = {}) {
    const cleanPath = String(imagePath || '').trim();
    if (!cleanPath) {
        throw new Error('Attachment path must be a non-empty string.');
    }
    if (cache instanceof Map && cache.has(cleanPath)) {
        return await cache.get(cleanPath);
    }

    const run = (async () => {
        const reqHeaders = {
            ...(typeof context?.getRequestHeaders === 'function' ? context.getRequestHeaders() : {}),
            ...(headers && typeof headers === 'object' ? headers : {}),
        };
        const res = await fetchFn(cleanPath, {
            method: 'GET',
            headers: reqHeaders,
            ...(signal ? { signal } : {}),
        });
        if (!res.ok) {
            throw new Error(`Failed to load attached file ${cleanPath} (HTTP ${res.status}).`);
        }
        const blob = await res.blob();
        const dataUrl = await blobToDataUrl(blob);
        if (!dataUrl.startsWith('data:')) {
            throw new Error(`Attached file ${cleanPath} did not produce a valid data URL.`);
        }
        return dataUrl;
    })();

    if (cache instanceof Map) {
        cache.set(cleanPath, run);
        run.catch(() => {
            if (cache.get(cleanPath) === run) {
                cache.delete(cleanPath);
            }
        });
    }
    return await run;
}

function lookupVfsPath(vfsPathByAttachmentPath, rawPath) {
    if (!vfsPathByAttachmentPath || !rawPath) return '';
    if (vfsPathByAttachmentPath instanceof Map) {
        return String(vfsPathByAttachmentPath.get(rawPath) || '').trim();
    }
    if (typeof vfsPathByAttachmentPath === 'object') {
        return String(vfsPathByAttachmentPath[rawPath] || '').trim();
    }
    return '';
}

function buildFileAnnotation(att, vfsPath) {
    const meta = [];
    if (att.mime) meta.push(att.mime);
    const sizeText = formatAttachmentSize(att.size);
    if (sizeText) meta.push(sizeText);
    const metaSuffix = meta.length ? ` (${meta.join(', ')})` : '';
    if (vfsPath) {
        return `[Attached file: ${vfsPath}${metaSuffix} — inspect with wb_read or wb_bash]`;
    }
    return `[Attached file: ${att.name || att.path}${metaSuffix}]`;
}

/**
 * Expands lightweight `{ role, content, attachments }` messages (including
 * `role: 'user'` and `role: 'tool'` messages) into standard multimodal messages
 * right before sending to the LLM:
 * - Image attachments emit `image_url` parts when `acceptsImages !== false`, or
 *   `[Image omitted: ...]` text notes when `acceptsImages === false`.
 * - File attachments always emit compact VFS path annotations (when mapped via
 *   `vfsPathByAttachmentPath`) so the agent inspects text/JSON/code/logs via
 *   `wb_read` / `wb_bash` without bloating prompt context; whitelisted native
 *   documents also emit canonical `{ type: 'file', file: { filename, file_data } }`
 *   parts when `acceptsFiles === true`.
 * Does not mutate input messages.
 *
 * @param {Array<object>} messages
 * @param {{
 *   context?: object | null,
 *   headers?: Record<string, string> | null,
 *   loadDataUrl?: ((path: string, opts: { signal: AbortSignal | null, cache: Map<string, Promise<string>> }) => Promise<string>) | null,
 *   includePathAnnotations?: boolean,
 *   vfsPathByAttachmentPath?: Map<string, string> | Record<string, string> | null,
 *   acceptsImages?: boolean,
 *   acceptsFiles?: boolean,
 *   signal?: AbortSignal | null,
 *   cache?: Map<string, Promise<string>> | null,
 *   fetchFn?: typeof fetch,
 * }} [options]
 * @returns {Promise<Array<object>>}
 */
export async function hydrateMessagesForLlm(messages, {
    context = null,
    headers = null,
    loadDataUrl = null,
    includePathAnnotations = false,
    vfsPathByAttachmentPath = null,
    acceptsImages = true,
    acceptsFiles = false,
    signal = null,
    cache = null,
    fetchFn = globalThis.fetch,
} = {}) {
    if (!Array.isArray(messages) || messages.length === 0) {
        return [];
    }
    const activeCache = cache instanceof Map ? cache : new Map();
    const allowImages = acceptsImages !== false;
    const allowFiles = acceptsFiles === true;
    const out = [];

    const loadAttachmentUrl = async (attPath) => {
        const url = typeof loadDataUrl === 'function'
            ? await loadDataUrl(attPath, { signal, cache: activeCache })
            : await loadManagedImageDataUrl(attPath, {
                context,
                headers,
                signal,
                cache: activeCache,
                fetchFn,
            });
        if (typeof url !== 'string' || !url.startsWith('data:')) {
            throw new Error(`Attached file ${attPath} did not resolve to a data URL.`);
        }
        return url;
    };

    for (const msg of messages) {
        if (!msg || typeof msg !== 'object') {
            out.push(msg);
            continue;
        }
        const attachments = normalizeChatAttachments(msg.attachments);
        const existingParts = Array.isArray(msg.content) ? msg.content : null;
        const hasInlineImages = Boolean(
            existingParts && existingParts.some(p => p && typeof p === 'object' && (p.type === 'image_url' || p.type === 'image')),
        );

        if (attachments.length === 0) {
            if (!allowImages && hasInlineImages) {
                const { attachments: _stripped, content: rawContent, ...rest } = msg;
                const baseText = extractTextContent(rawContent).trim();
                const survivingNonImageParts = existingParts.filter(
                    p => p && typeof p === 'object' && p.type !== 'text' && p.type !== 'image_url' && p.type !== 'image',
                );
                const combined = [baseText, '[Image omitted]'].filter(Boolean).join('\n');
                if (survivingNonImageParts.length > 0) {
                    out.push({
                        ...rest,
                        content: [
                            ...(combined ? [{ type: 'text', text: combined }] : []),
                            ...survivingNonImageParts,
                        ],
                    });
                } else {
                    out.push({ ...rest, content: combined });
                }
                continue;
            }
            if ('attachments' in msg) {
                const { attachments: _unused, ...rest } = msg;
                out.push(rest);
            } else {
                out.push(msg);
            }
            continue;
        }

        const imageAtts = attachments.filter(att => att.kind === 'image');
        const fileAtts = attachments.filter(att => att.kind === 'file');

        const imageDataUrls = allowImages && imageAtts.length > 0
            ? await Promise.all(imageAtts.map(att => loadAttachmentUrl(att.path)))
            : [];

        const nativeFileParts = [];
        if (allowFiles && fileAtts.length > 0) {
            const nativeDocs = fileAtts.filter(isNativeDocumentAttachment);
            if (nativeDocs.length > 0) {
                const docUrls = await Promise.all(nativeDocs.map(async (att) => {
                    const rawUrl = await loadAttachmentUrl(att.path);
                    return ensureDataUrlMime(rawUrl, resolveNativeDocumentMime(att));
                }));
                for (let i = 0; i < nativeDocs.length; i += 1) {
                    const att = nativeDocs[i];
                    nativeFileParts.push({
                        type: 'file',
                        file: {
                            filename: att.name || extractBasename(att.path) || 'attachment',
                            file_data: docUrls[i],
                        },
                    });
                }
            }
        }

        const { attachments: _stripped, content: rawContent, ...rest } = msg;
        const baseText = existingParts
            ? extractTextContent(existingParts)
            : (typeof rawContent === 'string' ? rawContent : '');

        const annotationLines = [];
        if (!allowImages) {
            for (const att of imageAtts) {
                annotationLines.push(`[Image omitted: ${att.name || att.path}]`);
            }
            if (imageAtts.length === 0 && hasInlineImages) {
                annotationLines.push('[Image omitted]');
            }
        } else if (includePathAnnotations && imageAtts.length > 0) {
            for (let idx = 0; idx < imageAtts.length; idx += 1) {
                annotationLines.push(`[Attached image #${idx + 1}: ${imageAtts[idx].path}]`);
            }
        }

        for (const att of fileAtts) {
            const vfsPath = lookupVfsPath(vfsPathByAttachmentPath, att.path);
            annotationLines.push(buildFileAnnotation(att, vfsPath));
        }

        const annotationText = annotationLines.join('\n');
        const trimmedBase = baseText.trim();
        const separator = (!allowImages && fileAtts.length === 0) ? '\n' : '\n\n';
        const combinedText = [trimmedBase, annotationText].filter(Boolean).join(separator);

        const nonTextParts = [];
        if (existingParts) {
            for (const part of existingParts) {
                if (!part || typeof part !== 'object' || part.type === 'text') continue;
                if (!allowImages && (part.type === 'image_url' || part.type === 'image')) continue;
                nonTextParts.push(part);
            }
        }
        for (const dataUrl of imageDataUrls) {
            nonTextParts.push({
                type: 'image_url',
                image_url: { url: dataUrl },
            });
        }
        for (const filePart of nativeFileParts) {
            nonTextParts.push(filePart);
        }

        if (nonTextParts.length === 0) {
            out.push({
                ...rest,
                content: combinedText,
            });
            continue;
        }

        const parts = [];
        if (combinedText) {
            parts.push({ type: 'text', text: combinedText });
        }
        parts.push(...nonTextParts);

        out.push({
            ...rest,
            content: parts,
        });
    }

    return out;
}

/**
 * Merges two message content values (plain strings or multimodal content-part
 * arrays) without coercing arrays to `"[object Object]"`.
 *
 * When both sides are strings, concatenates them with `separator`. When either
 * side is an array, normalizes both sides to content-part arrays and merges
 * adjacent text parts with `separator` while preserving non-text media parts.
 *
 * @param {string|any[]} baseContent
 * @param {string|any[]} nextContent
 * @param {string} [separator='\n']
 * @returns {string|any[]}
 */
export function mergeMultimodalContent(baseContent, nextContent, separator = '\n') {
    if (typeof baseContent === 'string' && typeof nextContent === 'string') {
        return `${baseContent}${separator}${nextContent}`;
    }

    const toParts = (value) => {
        if (Array.isArray(value)) {
            const parts = [];
            for (const part of value) {
                if (typeof part === 'string') {
                    if (part.length > 0) parts.push({ type: 'text', text: part });
                } else if (part && typeof part === 'object') {
                    parts.push(structuredClone(part));
                }
            }
            return parts;
        }
        if (typeof value === 'string' && value.length > 0) {
            return [{ type: 'text', text: value }];
        }
        return [];
    };

    const merged = toParts(baseContent);
    for (const part of toParts(nextContent)) {
        if (part.type === 'text' && typeof part.text === 'string'
            && merged.length > 0 && merged[merged.length - 1]?.type === 'text' && typeof merged[merged.length - 1].text === 'string') {
            merged[merged.length - 1] = {
                ...merged[merged.length - 1],
                text: `${merged[merged.length - 1].text}${separator}${part.text}`,
            };
        } else {
            merged.push(part);
        }
    }

    return merged;
}
