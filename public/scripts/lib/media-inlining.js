// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure media inlining support evaluation, relative media URL encoding,
 * and file attachment media classification helpers.
 */

import { chat_completion_sources } from './openai-streaming-reply.js';

const PROXY_SUPPORTED_SOURCES = new Set([
    chat_completion_sources.CLAUDE,
    chat_completion_sources.OPENAI,
    chat_completion_sources.MISTRALAI,
    chat_completion_sources.MAKERSUITE,
    chat_completion_sources.VERTEXAI,
    chat_completion_sources.DEEPSEEK,
    chat_completion_sources.XAI,
    chat_completion_sources.ZAI,
    chat_completion_sources.MOONSHOT,
]);

const AGGREGATOR_METADATA_SOURCES = new Set([
    chat_completion_sources.OPENROUTER,
    chat_completion_sources.AIMLAPI,
    chat_completion_sources.CHUTES,
    chat_completion_sources.ELECTRONHUB,
    chat_completion_sources.POLLINATIONS,
    chat_completion_sources.NANOGPT,
    chat_completion_sources.WORKERS_AI,
    chat_completion_sources.FIREWORKS,
]);

const KNOWN_TEXT_ONLY_PATTERNS = [
    /(?:^|\/)gpt-3\.5(?:$|[.-])/,
    /(?:^|\/)gpt-4(?:$|-(?:0314|0613|32k|0125-preview|1106-preview|turbo-preview|base))/,
    /(?:^|\/)o1-mini(?:$|[.-])/,
    /(?:^|\/)o3-mini(?:$|[.-])/,
    /(?:^|\/)claude-2(?:$|[.-])/,
    /(?:^|\/)claude-instant(?:$|[.-])/,
    /(?:^|\/)gemini-ultra(?:$|[.-])/,
    /(?:^|\/)gemma-2(?:$|[.-])/,
    /(?:^|\/)gemma-3-1b(?:$|[.-])/,
    /(?:^|\/)r1-1776(?:$|[.-])/,
    /(?:^|\/)(?:babbage|davinci)(?:$|[.-])/,
];

const VISION_SUPPORTED_SUBSTRINGS = [
    // OpenAI
    'chatgpt-4o',
    'gpt-4-turbo',
    'gpt-4-vision',
    'gpt-4.1',
    'gpt-4.5',
    'gpt-4o',
    'gpt-5',
    'gpt-6',
    'o1',
    'o3',
    'o4-mini',
    // Claude
    'claude-3',
    'claude-4',
    'claude-5',
    'claude-fable',
    'claude-mythos',
    'claude-opus-4',
    'claude-opus-5',
    'claude-sonnet-4',
    'claude-sonnet-5',
    'claude-haiku-4',
    'claude-haiku-5',
    // Cohere
    'c4ai-aya-vision',
    'command-a-vision',
    // Google AI Studio / Vertex AI
    'gemini-nano-banana',
    'gemini-1.5',
    'gemini-2.0',
    'gemini-2.5',
    'gemini-3',
    'gemini-4',
    'gemini-helium',
    'gemini-5',
    'gemini-exp-1206',
    'gemini-flash-latest',
    'gemini-pro-latest',
    'learnlm',
    'gemini-robotics',
    'gemma-3-27b',
    'gemma-3-12b',
    'gemma-3-4b',
    'gemma-3n',
    'gemma-4',
    // MistralAI
    'mistral-small-2503',
    'mistral-small-2506',
    'mistral-small-latest',
    'mistral-medium-latest',
    'mistral-medium-2505',
    'mistral-medium-2508',
    'mistral-large-2512',
    'ministral-3',
    'pixtral',
    // xAI (Grok)
    'grok-4',
    'grok-5',
    'grok-2-vision',
    // Moonshot
    'moonshot-v1-8k-vision-preview',
    'moonshot-v1-32k-vision-preview',
    'moonshot-v1-128k-vision-preview',
    'kimi-k2.5',
    'kimi-k2.6',
    'kimi-k2.7',
    'kimi-k3',
    'kimi-latest',
    // DeepSeek
    'deepseek-v4-flash-vision',
    'deepseek-flash',
    'deepseek-v4-flash',
    // Z.AI (GLM)
    'glm-5.4',
    'glm-5.3-flash',
    'glm-4v',
    'glm-4.1v',
    'glm-4.5v',
    'glm-4.6v',
    'glm-5v',
    'autoglm-phone',
    // SiliconFlow / Open-weights VL
    'qwen3-vl',
    'qwen2.5-vl',
    'qwen2-vl',
    'internvl',
    'deepseek-vl',
    'qvq',
    // Groq
    'llama-4-scout',
    'llama-4-maverick',
    'llama-3.2-11b-vision',
    'llama-3.2-90b-vision',
    // Perplexity
    'sonar',
    // MiniMax
    'minimax-vl',
    'minimax-01',
    'minimax-m1',
    'minimax-m2',
    'minimax-m3',
];

const VIDEO_SUPPORTED_SUBSTRINGS = [
    // Gemini
    'gemini-1.5',
    'gemini-2.0',
    'gemini-2.5',
    'gemini-exp-1206',
    'gemini-3',
    'gemini-4',
    'gemini-helium',
    'gemini-5',
    'gemini-flash-latest',
    'gemini-pro-latest',
    'gemma-4',
    // Z.AI (GLM)
    'glm-5.4',
    'glm-5.3-flash',
    'glm-4.5v',
    'glm-4.6v',
    'glm-5v',
];

const AUDIO_SUPPORTED_SUBSTRINGS = [
    'gemini-1.5',
    'gemini-2.0',
    'gemini-2.5',
    'gemini-3',
    'gemini-4',
    'gemini-helium',
    'gemini-5',
    'gemini-exp-1206',
    'gemini-flash-latest',
    'gemini-pro-latest',
    'gpt-4o-audio',
    'gpt-4o-realtime',
    'gpt-4o-mini-audio',
    'gpt-4o-mini-realtime',
    'gpt-audio',
    'gpt-realtime',
];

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
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/wave': 'wav',
    'audio/ogg': 'ogg',
    'audio/flac': 'flac',
    'audio/x-flac': 'flac',
    'audio/aac': 'aac',
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/m4a': 'm4a',
    'audio/aiff': 'aiff',
    'audio/x-aiff': 'aiff',
});

/**
 * Normalizes a model identifier into a trimmed lowercase string.
 * @param {unknown} model
 * @returns {string}
 */
function normalizeModelId(model) {
    return typeof model === 'string' ? model.trim().toLowerCase() : '';
}

/**
 * Returns true if the model ID matches an explicitly known text-only model.
 * @param {string} modelId
 * @returns {boolean}
 */
function isKnownTextOnlyModel(modelId) {
    const normalized = normalizeModelId(modelId);
    if (!normalized) {
        return false;
    }
    return KNOWN_TEXT_ONLY_PATTERNS.some(pattern => pattern.test(normalized));
}

/**
 * Returns true if the source has an active custom reverse proxy or base URL.
 * @param {string} source
 * @param {Record<string, any>} settings
 * @returns {boolean}
 */
function hasCustomProxyEndpoint(source, settings) {
    if (!PROXY_SUPPORTED_SOURCES.has(source)) {
        return false;
    }
    const baseUrl = typeof settings?.base_url === 'string' ? settings.base_url.trim() : '';
    const reverseProxy = typeof settings?.reverse_proxy === 'string' ? settings.reverse_proxy.trim() : '';
    return Boolean(baseUrl || reverseProxy);
}

/**
 * Finds a model metadata record from `model_list` by exact or case-insensitive id match.
 * @param {unknown} modelList
 * @param {string} modelId
 * @returns {Record<string, any>|null}
 */
function findModelRecord(modelList, modelId) {
    if (!Array.isArray(modelList) || !modelId) {
        return null;
    }
    const exact = modelList.find(m => m && m.id === modelId);
    if (exact) {
        return exact;
    }
    const lower = modelId.toLowerCase();
    return modelList.find(m => typeof m?.id === 'string' && m.id.toLowerCase() === lower) || null;
}

/**
 * Reads explicit provider-reported image capability from a model list record.
 * Returns `null` when metadata is missing or the entry is a user-added custom model.
 * @param {string} source
 * @param {Record<string, any>|null} record
 * @returns {boolean|null}
 */
function readExplicitImageMetadata(source, record) {
    if (!record || record.isCustom) {
        return null;
    }

    switch (source) {
        case chat_completion_sources.OPENROUTER:
            return Array.isArray(record.architecture?.input_modalities)
                ? record.architecture.input_modalities.includes('image')
                : null;
        case chat_completion_sources.MISTRALAI:
        case chat_completion_sources.NANOGPT:
            return typeof record.capabilities?.vision === 'boolean'
                ? record.capabilities.vision
                : null;
        case chat_completion_sources.AIMLAPI:
            return Array.isArray(record.features)
                ? record.features.includes('openai/chat-completion.vision')
                : null;
        case chat_completion_sources.CHUTES:
        case chat_completion_sources.POLLINATIONS:
            return Array.isArray(record.input_modalities)
                ? record.input_modalities.includes('image')
                : null;
        case chat_completion_sources.ELECTRONHUB:
            return typeof record.metadata?.vision === 'boolean'
                ? record.metadata.vision
                : null;
        case chat_completion_sources.MOONSHOT:
            return typeof record.supports_image_in === 'boolean'
                ? record.supports_image_in
                : null;
        case chat_completion_sources.WORKERS_AI:
            return Array.isArray(record.properties)
                ? record.properties.some(p => p?.property_id === 'vision' && p?.value === 'true')
                : null;
        case chat_completion_sources.FIREWORKS:
            return typeof record.supports_image_input === 'boolean'
                ? record.supports_image_input
                : null;
        default:
            return null;
    }
}

/**
 * Gets the selected model ID string for a given chat completion source.
 * @param {string} source
 * @param {Record<string, any>} settings
 * @returns {string}
 */
function getSelectedModelForSource(source, settings) {
    switch (source) {
        case chat_completion_sources.OPENAI: return String(settings?.openai_model || '');
        case chat_completion_sources.AZURE_OPENAI: return String(settings?.azure_openai_model || '');
        case chat_completion_sources.MAKERSUITE: return String(settings?.google_model || '');
        case chat_completion_sources.VERTEXAI: return String(settings?.vertexai_model || '');
        case chat_completion_sources.CLAUDE: return String(settings?.claude_model || '');
        case chat_completion_sources.OPENROUTER: return String(settings?.openrouter_model || '');
        case chat_completion_sources.MISTRALAI: return String(settings?.mistralai_model || '');
        case chat_completion_sources.COHERE: return String(settings?.cohere_model || '');
        case chat_completion_sources.XAI: return String(settings?.xai_model || '');
        case chat_completion_sources.AIMLAPI: return String(settings?.aimlapi_model || '');
        case chat_completion_sources.CHUTES: return String(settings?.chutes_model || '');
        case chat_completion_sources.ELECTRONHUB: return String(settings?.electronhub_model || '');
        case chat_completion_sources.POLLINATIONS: return String(settings?.pollinations_model || '');
        case chat_completion_sources.MOONSHOT: return String(settings?.moonshot_model || '');
        case chat_completion_sources.NANOGPT: return String(settings?.nanogpt_model || '');
        case chat_completion_sources.ZAI: return String(settings?.zai_model || '');
        case chat_completion_sources.SILICONFLOW: return String(settings?.siliconflow_model || '');
        case chat_completion_sources.DEEPSEEK: return String(settings?.deepseek_model || '');
        case chat_completion_sources.WORKERS_AI: return String(settings?.workers_ai_model || '');
        case chat_completion_sources.FIREWORKS: return String(settings?.fireworks_model || '');
        case chat_completion_sources.GROQ: return String(settings?.groq_model || '');
        case chat_completion_sources.PERPLEXITY: return String(settings?.perplexity_model || '');
        case chat_completion_sources.MINIMAX: return String(settings?.minimax_model || '');
        default: return '';
    }
}

/**
 * Checks whether a model name matches a list of lowercase substrings.
 * @param {string} modelId
 * @param {string[]} substrings
 * @returns {boolean}
 */
function matchesAnySubstring(modelId, substrings) {
    const normalized = normalizeModelId(modelId);
    if (!normalized) {
        return false;
    }
    return substrings.some(token => normalized.includes(token));
}

/**
 * Evaluates whether image inlining is supported for the active API/source/model.
 * @param {object} params
 * @param {string} params.mainApi Active main API identifier
 * @param {Record<string, any>} params.settings Chat completion settings (`oai_settings`)
 * @param {Array<Record<string, any>>} [params.modelList] Cached provider model list
 * @returns {boolean}
 */
export function isImageInliningAllowed({ mainApi, settings, modelList = [] }) {
    if (mainApi !== 'openai' || !settings?.media_inlining) {
        return false;
    }

    const source = settings.chat_completion_source;
    if (
        source === chat_completion_sources.CUSTOM
        || source === chat_completion_sources.OPENAI_RESPONSES
        || source === chat_completion_sources.COMETAPI
    ) {
        return true;
    }

    const modelId = getSelectedModelForSource(source, settings);
    if (isKnownTextOnlyModel(modelId)) {
        return false;
    }

    // Metadata-driven providers: honor explicit provider capability when present,
    // without blocking custom models, OR_WEBSITE, proxied endpoints, or unloaded lists.
    if (
        AGGREGATOR_METADATA_SOURCES.has(source)
        || source === chat_completion_sources.MISTRALAI
        || source === chat_completion_sources.MOONSHOT
    ) {
        const record = findModelRecord(modelList, modelId);
        const explicit = readExplicitImageMetadata(source, record);
        if (explicit !== null) {
            return explicit;
        }
        if (AGGREGATOR_METADATA_SOURCES.has(source)) {
            return true;
        }
        if (record?.isCustom || hasCustomProxyEndpoint(source, settings)) {
            return true;
        }
        return matchesAnySubstring(modelId, VISION_SUPPORTED_SUBSTRINGS);
    }

    switch (source) {
        case chat_completion_sources.OPENAI:
        case chat_completion_sources.AZURE_OPENAI:
        case chat_completion_sources.MAKERSUITE:
        case chat_completion_sources.VERTEXAI:
        case chat_completion_sources.CLAUDE:
        case chat_completion_sources.COHERE:
        case chat_completion_sources.XAI:
        case chat_completion_sources.ZAI:
        case chat_completion_sources.SILICONFLOW:
        case chat_completion_sources.DEEPSEEK:
        case chat_completion_sources.GROQ:
        case chat_completion_sources.PERPLEXITY:
        case chat_completion_sources.MINIMAX:
            if (hasCustomProxyEndpoint(source, settings)) {
                return true;
            }
            return matchesAnySubstring(modelId, VISION_SUPPORTED_SUBSTRINGS);
        default:
            return false;
    }
}

/**
 * Evaluates whether video inlining is supported for the active API/source/model.
 * @param {object} params
 * @param {string} params.mainApi Active main API identifier
 * @param {Record<string, any>} params.settings Chat completion settings (`oai_settings`)
 * @param {Array<Record<string, any>>} [params.modelList] Cached provider model list
 * @returns {boolean}
 */
export function isVideoInliningAllowed({ mainApi, settings, modelList = [] }) {
    if (mainApi !== 'openai' || !settings?.media_inlining) {
        return false;
    }

    const source = settings.chat_completion_source;
    if (source === chat_completion_sources.CUSTOM) {
        return true;
    }

    const modelId = getSelectedModelForSource(source, settings);
    if (source === chat_completion_sources.OPENROUTER) {
        const record = findModelRecord(modelList, modelId);
        if (record && !record.isCustom && Array.isArray(record.architecture?.input_modalities)) {
            return record.architecture.input_modalities.includes('video');
        }
        return matchesAnySubstring(modelId, VIDEO_SUPPORTED_SUBSTRINGS);
    }

    switch (source) {
        case chat_completion_sources.MAKERSUITE:
        case chat_completion_sources.VERTEXAI:
        case chat_completion_sources.ZAI:
            if (hasCustomProxyEndpoint(source, settings)) {
                return !isKnownTextOnlyModel(modelId);
            }
            return matchesAnySubstring(modelId, VIDEO_SUPPORTED_SUBSTRINGS);
        default:
            return false;
    }
}

/**
 * Evaluates whether audio inlining is supported for the active API/source/model.
 * @param {object} params
 * @param {string} params.mainApi Active main API identifier
 * @param {Record<string, any>} params.settings Chat completion settings (`oai_settings`)
 * @param {Array<Record<string, any>>} [params.modelList] Cached provider model list
 * @returns {boolean}
 */
export function isAudioInliningAllowed({ mainApi, settings, modelList = [] }) {
    if (mainApi !== 'openai' || !settings?.media_inlining) {
        return false;
    }

    const source = settings.chat_completion_source;
    if (source === chat_completion_sources.CUSTOM) {
        return true;
    }

    const modelId = getSelectedModelForSource(source, settings);
    if (source === chat_completion_sources.OPENROUTER) {
        const record = findModelRecord(modelList, modelId);
        if (record && !record.isCustom && Array.isArray(record.architecture?.input_modalities)) {
            return record.architecture.input_modalities.includes('audio');
        }
        return matchesAnySubstring(modelId, AUDIO_SUPPORTED_SUBSTRINGS);
    }

    switch (source) {
        case chat_completion_sources.OPENAI:
        case chat_completion_sources.MAKERSUITE:
        case chat_completion_sources.VERTEXAI:
            if (hasCustomProxyEndpoint(source, settings)) {
                return !isKnownTextOnlyModel(modelId);
            }
            return matchesAnySubstring(modelId, AUDIO_SUPPORTED_SUBSTRINGS);
        default:
            return false;
    }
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
