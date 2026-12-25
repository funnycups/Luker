// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure media inlining support evaluation, relative media URL encoding,
 * and file attachment media classification helpers.
 */

import { chat_completion_sources } from './openai-streaming-reply.js';
import { resolveWireProtocol, WIRE_PROTOCOLS } from './protocol-parser/protocol.js';

const IMAGE_INLINING_SOURCES = new Set([
    chat_completion_sources.OPENAI,
    chat_completion_sources.AZURE_OPENAI,
    chat_completion_sources.OPENAI_RESPONSES,
    chat_completion_sources.CLAUDE,
    chat_completion_sources.MAKERSUITE,
    chat_completion_sources.VERTEXAI,
    chat_completion_sources.OPENROUTER,
    chat_completion_sources.MISTRALAI,
    chat_completion_sources.COHERE,
    chat_completion_sources.XAI,
    chat_completion_sources.AIMLAPI,
    chat_completion_sources.CHUTES,
    chat_completion_sources.ELECTRONHUB,
    chat_completion_sources.POLLINATIONS,
    chat_completion_sources.MOONSHOT,
    chat_completion_sources.NANOGPT,
    chat_completion_sources.ZAI,
    chat_completion_sources.SILICONFLOW,
    chat_completion_sources.DEEPSEEK,
    chat_completion_sources.WORKERS_AI,
    chat_completion_sources.FIREWORKS,
    chat_completion_sources.GROQ,
    chat_completion_sources.PERPLEXITY,
    chat_completion_sources.MINIMAX,
    chat_completion_sources.CUSTOM,
]);

const OPENAI_CHAT_AND_GEMINI_MEDIA_SOURCES = new Set(
    Object.values(chat_completion_sources).filter((source) => {
        const protocol = resolveWireProtocol(source);
        return protocol === WIRE_PROTOCOLS.OPENAI_CHAT || protocol === WIRE_PROTOCOLS.GEMINI;
    }),
);

const VIDEO_INLINING_SOURCES = OPENAI_CHAT_AND_GEMINI_MEDIA_SOURCES;

const AUDIO_INLINING_SOURCES = OPENAI_CHAT_AND_GEMINI_MEDIA_SOURCES;

const FILE_INLINING_PROTOCOLS = new Set([
    WIRE_PROTOCOLS.OPENAI_CHAT,
    WIRE_PROTOCOLS.OPENAI_RESPONSES,
    WIRE_PROTOCOLS.CLAUDE,
    WIRE_PROTOCOLS.GEMINI,
]);

export const SERVER_DOCUMENT_EXTENSIONS = Object.freeze([
    'pdf',
    'pptx',
    'ppt',
    'docx',
    'doc',
    'xlsx',
    'xls',
    'odt',
    'odp',
    'ods',
    'rtf',
    'epub',
]);

export const DOCUMENT_EXTENSION_TO_MIME = Object.freeze({
    pdf: 'application/pdf',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ppt: 'application/vnd.ms-powerpoint',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    doc: 'application/msword',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    xls: 'application/vnd.ms-excel',
    odt: 'application/vnd.oasis.opendocument.text',
    odp: 'application/vnd.oasis.opendocument.presentation',
    ods: 'application/vnd.oasis.opendocument.spreadsheet',
    rtf: 'application/rtf',
    epub: 'application/epub+zip',
});

const DOCUMENT_MIME_TO_EXTENSION = Object.freeze({
    'application/pdf': 'pdf',
    'application/x-pdf': 'pdf',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'application/vnd.ms-powerpoint': 'ppt',
    'application/mspowerpoint': 'ppt',
    'application/powerpoint': 'ppt',
    'application/x-mspowerpoint': 'ppt',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/msword': 'doc',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.ms-excel': 'xls',
    'application/excel': 'xls',
    'application/x-excel': 'xls',
    'application/x-msexcel': 'xls',
    'application/vnd.oasis.opendocument.text': 'odt',
    'application/vnd.oasis.opendocument.presentation': 'odp',
    'application/vnd.oasis.opendocument.spreadsheet': 'ods',
    'application/rtf': 'rtf',
    'text/rtf': 'rtf',
    'application/x-rtf': 'rtf',
    'application/epub+zip': 'epub',
});

export const SERVER_IMAGE_EXTENSIONS = Object.freeze([
    'bmp',
    'png',
    'jpg',
    'webp',
    'jpeg',
    'jfif',
    'gif',
]);

const CONVERTIBLE_IMAGE_EXTENSIONS = Object.freeze([
    'avif',
    'tif',
    'tiff',
    'apng',
    'ico',
    'heic',
    'heif',
]);

export const SERVER_VIDEO_EXTENSIONS = Object.freeze([
    'mp4',
    'avi',
    'mov',
    'wmv',
    'flv',
    'webm',
    '3gp',
    'mkv',
    'mpg',
]);

export const SERVER_AUDIO_EXTENSIONS = Object.freeze([
    'mp3',
    'wav',
    'ogg',
    'flac',
    'aac',
    'm4a',
    'aiff',
]);

const IMAGE_MIME_TO_EXTENSION = Object.freeze({
    'image/bmp': 'bmp',
    'image/x-ms-bmp': 'bmp',
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/pjpeg': 'jpg',
    'image/webp': 'webp',
    'image/jfif': 'jfif',
    'image/gif': 'gif',
});

const VIDEO_MIME_TO_EXTENSION = Object.freeze({
    'video/mp4': 'mp4',
    'video/x-msvideo': 'avi',
    'video/avi': 'avi',
    'video/quicktime': 'mov',
    'video/x-ms-wmv': 'wmv',
    'video/x-flv': 'flv',
    'video/webm': 'webm',
    'video/3gpp': '3gp',
    'video/x-matroska': 'mkv',
    'video/mpeg': 'mpg',
});

const AUDIO_MIME_TO_EXTENSION = Object.freeze({
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/x-mpeg': 'mp3',
    'audio/x-mp3': 'mp3',
    'audio/mpeg3': 'mp3',
    'audio/x-mpeg-3': 'mp3',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/wave': 'wav',
    'audio/vnd.wave': 'wav',
    'audio/x-pn-wav': 'wav',
    'audio/ogg': 'ogg',
    'audio/flac': 'flac',
    'audio/x-flac': 'flac',
    'audio/aac': 'aac',
    'audio/x-aac': 'aac',
    'audio/aacp': 'aac',
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/m4a': 'm4a',
    'audio/aiff': 'aiff',
    'audio/x-aiff': 'aiff',
});

/**
 * Evaluates whether image inlining is allowed for the active API and source.
 * Controlled strictly by the preset `media_inlining` toggle and protocol-level
 * source support rather than model-name or metadata whitelists.
 *
 * @param {object} params
 * @param {string} params.mainApi Active main API identifier
 * @param {Record<string, any>} params.settings Chat completion settings (`oai_settings`)
 * @returns {boolean}
 */
export function isImageInliningAllowed({ mainApi, settings }) {
    if (mainApi !== 'openai' || !settings?.media_inlining) {
        return false;
    }

    return IMAGE_INLINING_SOURCES.has(settings.chat_completion_source);
}

/**
 * Evaluates whether video inlining is allowed for the active API and source.
 *
 * @param {object} params
 * @param {string} params.mainApi Active main API identifier
 * @param {Record<string, any>} params.settings Chat completion settings (`oai_settings`)
 * @returns {boolean}
 */
export function isVideoInliningAllowed({ mainApi, settings }) {
    if (mainApi !== 'openai' || !settings?.media_inlining) {
        return false;
    }

    return VIDEO_INLINING_SOURCES.has(settings.chat_completion_source);
}

/**
 * Evaluates whether audio inlining is allowed for the active API and source.
 *
 * @param {object} params
 * @param {string} params.mainApi Active main API identifier
 * @param {Record<string, any>} params.settings Chat completion settings (`oai_settings`)
 * @returns {boolean}
 */
export function isAudioInliningAllowed({ mainApi, settings }) {
    if (mainApi !== 'openai' || !settings?.media_inlining) {
        return false;
    }

    return AUDIO_INLINING_SOURCES.has(settings.chat_completion_source);
}

/**
 * Evaluates whether native file inlining is allowed for the active API and source.
 * Controlled strictly by the preset `media_inlining` toggle and wire protocol support.
 *
 * @param {object} params
 * @param {string} params.mainApi Active main API identifier
 * @param {Record<string, any>} params.settings Chat completion settings (`oai_settings`)
 * @returns {boolean}
 */
export function isFileInliningAllowed({ mainApi, settings }) {
    if (mainApi !== 'openai' || !settings?.media_inlining) {
        return false;
    }

    const source = settings.chat_completion_source;
    if (!IMAGE_INLINING_SOURCES.has(source)) {
        return false;
    }

    const protocol = resolveWireProtocol(source);
    return protocol !== null && FILE_INLINING_PROTOCOLS.has(protocol);
}

/**
 * Percent-encodes each path segment of a local relative media path so characters
 * like `#`, `%`, spaces, and non-ASCII names are fetched and rendered reliably.
 * Passes through `data:`, `blob:`, `http://`, `https://`, and protocol-relative URLs untouched.
 *
 * @param {unknown} url
 * @returns {string}
 */
export function encodeRelativeMediaUrl(url) {
    if (typeof url !== 'string' || !url) {
        return '';
    }
    if (/^(?:data:|blob:|https?:\/\/|\/\/)/i.test(url)) {
        return url;
    }
    return url
        .split('/')
        .map(segment => encodeURIComponent(segment))
        .join('/');
}

/**
 * Extracts a lowercase filename extension without leading dot, or `''` if absent.
 * @param {unknown} filename
 * @returns {string}
 */
function extractLowerExtension(filename) {
    if (typeof filename !== 'string') {
        return '';
    }
    const base = filename.split(/[\\/]/).pop() || '';
    const dotIndex = base.lastIndexOf('.');
    if (dotIndex <= 0 || dotIndex === base.length - 1) {
        return '';
    }
    return base.slice(dotIndex + 1).trim().toLowerCase();
}

/**
 * Classifies an uploaded attachment file into a media type and server-compatible extension.
 * Handles missing or `application/octet-stream` MIME types by falling back to the filename extension,
 * missing extensions by falling back to MIME mapping, and unsupported image formats by marking
 * them for PNG conversion before upload.
 *
 * @param {{ name?: string, type?: string } | null | undefined} file
 * @returns {{ mediaType: 'image' | 'video' | 'audio' | null, extension: string, needsImageConversion: boolean }}
 */
export function resolveAttachmentMedia(file) {
    const mime = typeof file?.type === 'string' ? file.type.trim().toLowerCase() : '';
    const nameExt = extractLowerExtension(file?.name);

    let mediaType = null;
    if (mime.startsWith('image/')) {
        mediaType = 'image';
    } else if (mime.startsWith('video/')) {
        mediaType = 'video';
    } else if (mime.startsWith('audio/')) {
        mediaType = 'audio';
    } else if (!mime || mime === 'application/octet-stream') {
        if (SERVER_IMAGE_EXTENSIONS.includes(nameExt) || CONVERTIBLE_IMAGE_EXTENSIONS.includes(nameExt)) {
            mediaType = 'image';
        } else if (SERVER_VIDEO_EXTENSIONS.includes(nameExt)) {
            mediaType = 'video';
        } else if (SERVER_AUDIO_EXTENSIONS.includes(nameExt)) {
            mediaType = 'audio';
        }
    }

    if (mediaType === 'image') {
        if (SERVER_IMAGE_EXTENSIONS.includes(nameExt)) {
            return { mediaType, extension: nameExt, needsImageConversion: false };
        }
        const mimeExt = IMAGE_MIME_TO_EXTENSION[mime];
        if (mimeExt && SERVER_IMAGE_EXTENSIONS.includes(mimeExt)) {
            return { mediaType, extension: mimeExt, needsImageConversion: false };
        }
        return { mediaType, extension: 'png', needsImageConversion: true };
    }

    if (mediaType === 'video') {
        if (SERVER_VIDEO_EXTENSIONS.includes(nameExt)) {
            return { mediaType, extension: nameExt, needsImageConversion: false };
        }
        return { mediaType, extension: VIDEO_MIME_TO_EXTENSION[mime] || nameExt, needsImageConversion: false };
    }

    if (mediaType === 'audio') {
        if (SERVER_AUDIO_EXTENSIONS.includes(nameExt)) {
            return { mediaType, extension: nameExt, needsImageConversion: false };
        }
        return { mediaType, extension: AUDIO_MIME_TO_EXTENSION[mime] || nameExt, needsImageConversion: false };
    }

    return { mediaType: null, extension: nameExt, needsImageConversion: false };
}

/**
 * Extracts a lowercase extension from a URL path, ignoring query strings and fragments.
 * @param {unknown} url
 * @returns {string}
 */
function extractUrlExtension(url) {
    if (typeof url !== 'string' || !url) {
        return '';
    }
    const pathOnly = url.split(/[?#]/, 1)[0];
    return extractLowerExtension(pathOnly);
}

/**
 * Normalizes a MIME string by stripping optional parameters such as `; charset=...`.
 * @param {unknown} mimeType
 * @returns {string}
 */
function normalizeMimeType(mimeType) {
    if (typeof mimeType !== 'string') {
        return '';
    }
    return mimeType.split(';', 1)[0].trim().toLowerCase();
}

/**
 * Classifies an uploaded attachment file against the native document whitelist.
 * Checks normalized MIME type first, and falls back to filename extension when the
 * browser reports an empty MIME type or `application/octet-stream`.
 *
 * @param {{ name?: string, type?: string } | null | undefined} file
 * @returns {{ isDocument: boolean, mimeType: string, extension: string }}
 */
export function resolveAttachmentDocument(file) {
    const rawMime = normalizeMimeType(file?.type);
    const nameExt = extractLowerExtension(file?.name);

    const mimeExt = rawMime ? DOCUMENT_MIME_TO_EXTENSION[rawMime] : '';
    if (mimeExt) {
        return {
            isDocument: true,
            mimeType: DOCUMENT_EXTENSION_TO_MIME[mimeExt],
            extension: mimeExt,
        };
    }

    if ((!rawMime || rawMime === 'application/octet-stream') && SERVER_DOCUMENT_EXTENSIONS.includes(nameExt)) {
        return {
            isDocument: true,
            mimeType: DOCUMENT_EXTENSION_TO_MIME[nameExt],
            extension: nameExt,
        };
    }

    return {
        isDocument: false,
        mimeType: rawMime,
        extension: nameExt,
    };
}

/**
 * Determines whether a persisted `message.extra.files` entry represents a binary
 * native document attachment (rather than a plain-text or legacy pre-converted `.txt` file).
 *
 * @param {{ url?: string, name?: string, mimeType?: string, binary?: boolean } | null | undefined} fileMeta
 * @returns {boolean}
 */
export function isBinaryDocumentAttachment(fileMeta) {
    if (!fileMeta || typeof fileMeta !== 'object') {
        return false;
    }
    if (fileMeta.binary === true) {
        return true;
    }
    if (fileMeta.binary === false) {
        return false;
    }

    const urlExt = extractUrlExtension(fileMeta.url);
    if (urlExt === 'txt') {
        return false;
    }
    if (SERVER_DOCUMENT_EXTENSIONS.includes(urlExt)) {
        return true;
    }

    const resolvedMime = normalizeMimeType(fileMeta.mimeType);
    if (resolvedMime && Boolean(DOCUMENT_MIME_TO_EXTENSION[resolvedMime])) {
        return true;
    }

    return false;
}

/**
 * Resolves the canonical MIME type for a persisted document attachment entry,
 * restoring it from stored `mimeType`, URL extension, or original filename when needed.
 *
 * @param {{ url?: string, name?: string, mimeType?: string } | null | undefined} fileMeta
 * @param {string} [fallbackMime='']
 * @returns {string}
 */
export function resolvePersistedDocumentMime(fileMeta, fallbackMime = '') {
    const candidates = [
        { type: fileMeta?.mimeType, name: '' },
        { type: fallbackMime, name: '' },
        { type: '', name: fileMeta?.url ? fileMeta.url.split(/[?#]/, 1)[0] : '' },
        { type: '', name: fileMeta?.name || '' },
    ];
    for (const candidate of candidates) {
        const resolved = resolveAttachmentDocument(candidate);
        if (resolved.isDocument) {
            return resolved.mimeType;
        }
    }
    const normalizedRecorded = normalizeMimeType(fileMeta?.mimeType);
    if (normalizedRecorded && normalizedRecorded !== 'application/octet-stream') {
        return normalizedRecorded;
    }
    const normalizedFallback = normalizeMimeType(fallbackMime);
    if (normalizedFallback && normalizedFallback !== 'application/octet-stream') {
        return normalizedFallback;
    }
    return 'application/octet-stream';
}

export const BUILT_IN_EXTRACTABLE_DOCUMENT_MIMES = Object.freeze([
    'application/pdf',
    'application/epub+zip',
]);

/**
 * Returns true when a persisted binary document attachment has a built-in
 * client-side text extractor (PDF or EPUB) that can run on demand when native
 * file inlining is disabled or unsupported.
 *
 * @param {{ url?: string, name?: string, mimeType?: string, binary?: boolean } | null | undefined} fileMeta
 * @returns {boolean}
 */
export function hasBuiltInDocumentExtractor(fileMeta) {
    if (!isBinaryDocumentAttachment(fileMeta)) {
        return false;
    }
    const mimeType = resolvePersistedDocumentMime(fileMeta);
    return BUILT_IN_EXTRACTABLE_DOCUMENT_MIMES.includes(mimeType);
}
