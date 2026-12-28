// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Zero-DOM OpenAI native file-inlining protocol helpers:
// - Protocol support and preset `media_inlining` evaluation
// - Relative URL encoding, filename inference, and canonical `{ type: 'file' }` part assembly
// - Fetch error handling (quiet on dryRun, surfaced otherwise)
// - Latest-user attachment filtering and skipped-file warning decision logic

import {
    encodeRelativeMediaUrl,
    hasBuiltInDocumentExtractor,
    isBinaryDocumentAttachment,
    isFileInliningAllowed,
    resolvePersistedDocumentMime,
} from './media-inlining.js';

const DATA_URL_HEADER_RE = /^data:([a-z]+\/[a-z0-9-+.]+(;[a-z-]+=[a-z0-9-]+)*;?)?(base64)?$/i;
const DATA_URL_BODY_RE = /^[a-z0-9!$&',()*+;=\-_%.~:@/?#]*$/i;

/**
 * Checks whether a string is a syntactically valid data URL without DOM dependencies.
 * @param {unknown} str
 * @returns {boolean}
 */
export function isValidDataUrl(str) {
    if (typeof str !== 'string') {
        return false;
    }
    const commaIdx = str.indexOf(',');
    if (commaIdx === -1) {
        return false;
    }
    const header = str.slice(0, commaIdx);
    const body = str.slice(commaIdx + 1);
    return DATA_URL_HEADER_RE.test(header) && DATA_URL_BODY_RE.test(body);
}

/**
 * Evaluates whether native file inlining is enabled for the active API and preset settings.
 *
 * @param {Record<string, any> | null | undefined} settings
 * @param {{ mainApi?: string }} [options]
 * @returns {boolean}
 */
export function isOpenAIFileInliningEnabled(settings, { mainApi = 'openai' } = {}) {
    return isFileInliningAllowed({ mainApi, settings });
}

/**
 * Converts a Blob into a base64 data URL using standard Web/Node APIs without FileReader.
 * @param {Blob} blob
 * @returns {Promise<string>}
 */
async function defaultBlobToDataUrl(blob) {
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    const base64 = btoa(binary);
    const mime = typeof blob.type === 'string' ? blob.type : '';
    return `data:${mime};base64,${base64}`;
}

/**
 * Infers the attachment filename from explicit metadata (`name` / `filename`)
 * or falls back to the URL path basename for non-data/non-blob URLs.
 *
 * @param {{ name?: string, filename?: string } | null | undefined} meta
 * @param {string} rawUrl
 * @param {boolean} isData
 * @returns {string}
 */
export function inferAttachmentFilename(meta, rawUrl, isData) {
    const explicitName = String(meta?.name || meta?.filename || '').trim();
    if (explicitName) {
        return explicitName;
    }
    if (isData || rawUrl.startsWith('blob:')) {
        return '';
    }
    const pathOnly = rawUrl.split(/[?#]/, 1)[0];
    const lastSegment = pathOnly.split('/').pop() || '';
    try {
        return decodeURIComponent(lastSegment);
    } catch {
        return lastSegment;
    }
}

/**
 * Builds the canonical `{ type: 'file', file: { filename?, file_data } }` part.
 *
 * @param {{ filename?: string, fileDataUrl: string }} params
 * @returns {{ type: 'file', file: { filename?: string, file_data: string } }}
 */
export function buildCanonicalFilePart({ filename, fileDataUrl }) {
    return {
        type: 'file',
        file: {
            ...(filename ? { filename } : {}),
            file_data: fileDataUrl,
        },
    };
}

/**
 * Resolves a binary document attachment into a canonical `{ type: 'file' }` content part.
 * Fetches remote/relative URLs through percent-encoded paths, restores canonical MIME types,
 * suppresses user-facing error callbacks during `dryRun`, and returns `null` on failure.
 *
 * @param {{ url?: string, file_data?: string, name?: string, filename?: string, mimeType?: string } | string} fileMeta
 * @param {object} [options]
 * @param {boolean} [options.dryRun=false]
 * @param {typeof fetch} [options.fetchImpl=globalThis.fetch]
 * @param {(blob: Blob) => Promise<string>} [options.blobToDataUrl]
 * @param {(rawUrl: string, error: unknown) => void} [options.onLogError]
 * @param {(detail: { rawUrl: string, reason: string, error: unknown }) => void} [options.onError]
 * @returns {Promise<{ type: 'file', file: { filename?: string, file_data: string } } | null>}
 */
export async function resolveInlineFilePart(fileMeta, {
    dryRun = false,
    fetchImpl = globalThis.fetch,
    blobToDataUrl = defaultBlobToDataUrl,
    onLogError = null,
    onError = null,
} = {}) {
    const meta = typeof fileMeta === 'string' ? { url: fileMeta } : (fileMeta || {});
    const rawUrl = String(meta.url || meta.file_data || '').trim();
    if (!rawUrl) {
        return null;
    }

    const isData = isValidDataUrl(rawUrl);
    let fileDataUrl = '';
    if (isData) {
        const commaIdx = rawUrl.indexOf(',');
        if (commaIdx === -1) {
            return null;
        }
        const header = rawUrl.slice(0, commaIdx);
        const base64Data = rawUrl.slice(commaIdx + 1).trim();
        if (!base64Data) {
            return null;
        }
        const headerMime = header.match(/data:([^;]+)/i)?.[1]?.trim() || '';
        const resolvedMime = resolvePersistedDocumentMime(meta, headerMime);
        fileDataUrl = `data:${resolvedMime};base64,${base64Data}`;
    } else {
        try {
            const fetchUrl = encodeRelativeMediaUrl(rawUrl);
            const response = await fetchImpl(fetchUrl, { method: 'GET', cache: 'force-cache' });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
            }
            const blob = await response.blob();
            const rawDataUrl = await blobToDataUrl(blob);
            const commaIdx = rawDataUrl.indexOf(',');
            const header = commaIdx !== -1 ? rawDataUrl.slice(0, commaIdx) : '';
            const base64Data = commaIdx !== -1 ? rawDataUrl.slice(commaIdx + 1).trim() : '';
            if (!base64Data) {
                throw new Error('Empty file payload');
            }
            const headerMime = header.match(/data:([^;]+)/i)?.[1]?.trim() || '';
            const resolvedMime = resolvePersistedDocumentMime(meta, blob.type || headerMime);
            fileDataUrl = `data:${resolvedMime};base64,${base64Data}`;
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            onLogError?.(rawUrl, error);
            if (!dryRun) {
                onError?.({ rawUrl, reason, error });
            }
            return null;
        }
    }

    const filename = inferAttachmentFilename(meta, rawUrl, isData);
    return buildCanonicalFilePart({ filename, fileDataUrl });
}

/**
 * Appends a canonical file part to a message's content, promoting plain string
 * content into a `[textPart, filePart]` array without mutating string inputs.
 *
 * @param {string | any[]} content
 * @param {{ type: 'file', file: { filename?: string, file_data: string } }} filePart
 * @returns {any[]}
 */
export function appendFilePartToContent(content, filePart) {
    const parts = Array.isArray(content)
        ? [...content]
        : (typeof content === 'string' ? [{ type: 'text', text: content }] : []);
    parts.push(filePart);
    return parts;
}

/**
 * Filters a message's `files` array down to active binary document attachments with URLs.
 *
 * @param {unknown} files
 * @returns {Array<Record<string, any>>}
 */
export function getActiveBinaryDocumentAttachments(files) {
    if (!Array.isArray(files)) {
        return [];
    }
    return files.filter(file => isBinaryDocumentAttachment(file) && Boolean(file?.url));
}

/**
 * Decides whether skipping native file attachments on a message should surface
 * a user warning, and classifies the reason.
 *
 * Warnings are only raised for the latest user message, outside `dryRun`,
 * when native file inlining is unavailable and at least one binary document
 * lacks a built-in client-side text extractor (e.g. non-PDF / non-EPUB).
 *
 * @param {object} params
 * @param {Array<Record<string, any>>} params.activeFiles
 * @param {boolean} params.fileInlining
 * @param {boolean} params.mediaInlining
 * @param {boolean} params.isLatestUserMessage
 * @param {boolean} [params.dryRun=false]
 * @returns {'media_inlining_disabled' | 'source_unsupported' | null}
 */
export function resolveSkippedFilesWarningReason({
    activeFiles,
    fileInlining,
    mediaInlining,
    isLatestUserMessage,
    dryRun = false,
}) {
    if (!isLatestUserMessage || dryRun || fileInlining) {
        return null;
    }
    const hasUnextractableFile = activeFiles.some(file => !hasBuiltInDocumentExtractor(file));
    if (!hasUnextractableFile) {
        return null;
    }
    return !mediaInlining ? 'media_inlining_disabled' : 'source_unsupported';
}

/**
 * Processes all binary document attachments for one chat message: attaches them
 * when `fileInlining` is enabled, or determines the skipped-file warning reason
 * when disabled/unsupported.
 *
 * @param {object} params
 * @param {unknown} params.files
 * @param {boolean} params.fileInlining
 * @param {boolean} params.mediaInlining
 * @param {boolean} params.isLatestUserMessage
 * @param {boolean} [params.dryRun=false]
 * @param {(file: Record<string, any>) => Promise<boolean>} params.attachFile
 * @returns {Promise<{ attachedCount: number, warningReason: 'media_inlining_disabled' | 'source_unsupported' | null }>}
 */
export async function processMessageFileAttachments({
    files,
    fileInlining,
    mediaInlining,
    isLatestUserMessage,
    dryRun = false,
    attachFile,
}) {
    const activeFiles = getActiveBinaryDocumentAttachments(files);
    let attachedCount = 0;

    if (fileInlining) {
        for (const file of activeFiles) {
            if (await attachFile(file)) {
                attachedCount += 1;
            }
        }
        return { attachedCount, warningReason: null };
    }

    const warningReason = resolveSkippedFilesWarningReason({
        activeFiles,
        fileInlining,
        mediaInlining,
        isLatestUserMessage,
        dryRun,
    });
    return { attachedCount, warningReason };
}
