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
