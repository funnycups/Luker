// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import mime from 'mime-types';
import { encodeMultipartFormData } from '../../../net/multipart.js';

import { createDispatchHttpError } from '../../context.js';
import { isAbortError } from '../../../endpoints/backends/model-list-probe-utils.js';
import { dispatchLog as console } from '../../logging.js';
import { fetchGeneratedMediaResponse } from './download-image.js';
import {
    parseRequestedSecretId,
    parseStrictSecretId,
    resolveRequestSecret,
    SECRET_KEYS,
    SecretResolutionError,
} from '../../../secrets/manager.js';
import { normalizeAuth } from '../../../../public/scripts/custom-connection.js';

export const CHAT_CANDIDATE_SECRET_KEYS = Object.freeze([
    SECRET_KEYS.CUSTOM,
    SECRET_KEYS.OPENAI,
    SECRET_KEYS.OPENAI_RESPONSES,
    SECRET_KEYS.CLAUDE,
    SECRET_KEYS.OPENROUTER,
    SECRET_KEYS.AI21,
    SECRET_KEYS.MAKERSUITE,
    SECRET_KEYS.VERTEXAI,
    SECRET_KEYS.MISTRALAI,
    SECRET_KEYS.COHERE,
    SECRET_KEYS.PERPLEXITY,
    SECRET_KEYS.GROQ,
    SECRET_KEYS.CHUTES,
    SECRET_KEYS.ELECTRONHUB,
    SECRET_KEYS.NANOGPT,
    SECRET_KEYS.DEEPSEEK,
    SECRET_KEYS.AIMLAPI,
    SECRET_KEYS.XAI,
    SECRET_KEYS.FIREWORKS,
    SECRET_KEYS.MINIMAX,
    SECRET_KEYS.MOONSHOT,
    SECRET_KEYS.AZURE_OPENAI,
    SECRET_KEYS.ZAI,
    SECRET_KEYS.SILICONFLOW,
    SECRET_KEYS.POLLINATIONS,
    SECRET_KEYS.WORKERS_AI,
]);

/**
 * Resolves an API key for an SD provider without ever silently falling back to a global key
 * when an explicit `secret_id` was requested by a bound Connection Profile.
 */
export function resolveSdApiUrl(body) {
    return String(body?.reverse_proxy || '').trim()
        || String(body?.api_url || '').trim()
        || String(body?.base_url || '').trim();
}

/**
 * Unified catch-block handler for SD image providers: records user aborts via
 * `ctx.inspection.abort()` with `code: 'aborted'`, and real failures via
 * `ctx.inspection.failImage(error, status)`.
 *
 * @param {object} ctx DispatchContext
 * @param {any} error
 * @param {string} [label='']
 */
export function handleSdDispatchError(ctx, error, label = '') {
    if (isAbortError(error) || ctx.signal?.aborted) {
        try { ctx.inspection.abort?.(); } catch { /* inspection best-effort */ }
        ctx.emit.error(new Error(error?.message || 'Cancelled by user'), { code: 'aborted' });
        return;
    }
    const status = Number.isInteger(error?.status) ? error.status : 500;
    try { ctx.inspection.failImage(error, status); } catch { /* inspection best-effort */ }
    if (label) {
        console.error(`${label}:`, error);
    } else {
        console.error(error);
    }
    ctx.emit.error(error);
}

function resolveSdCustomAuthPolicy(ctxOrBody) {
    const body = ctxOrBody && typeof ctxOrBody === 'object' && 'body' in ctxOrBody
        ? ctxOrBody.body
        : ctxOrBody;
    const raw = body?.custom_auth_policy;
    if (raw === undefined || raw === null) {
        return null;
    }
    try {
        return normalizeAuth(raw);
    } catch (error) {
        throw new SecretResolutionError(400, 'invalid_auth_policy', String(error?.message || error));
    }
}

/**
 * Build upstream authentication headers for an SD provider request.
 * Honors `custom_auth_policy` (`none` | `bearer` | `header`) forwarded from a
 * Custom Connection Profile when present; otherwise falls back to the provider's
 * default auth scheme.
 *
 * @param {object} ctxOrBody DispatchContext or request body
 * @param {string} key Resolved API key
 * @param {{ mode?: 'bearer' | 'header', name?: string }} [defaultAuth]
 * @returns {Record<string, string>}
 */
export function buildSdAuthHeaders(ctxOrBody, key, defaultAuth = { mode: 'bearer' }) {
    const authPolicy = resolveSdCustomAuthPolicy(ctxOrBody);
    if (authPolicy) {
        if (authPolicy.mode === 'none' || !key) {
            return {};
        }
        if (authPolicy.mode === 'header') {
            return { [authPolicy.name]: key };
        }
        return { Authorization: `Bearer ${key}` };
    }
    if (!key) {
        return {};
    }
    if (defaultAuth?.mode === 'header' && defaultAuth.name) {
        return { [defaultAuth.name]: key };
    }
    return { Authorization: `Bearer ${key}` };
}

export function resolveSdSecret(ctx, primaryKeys, { allowEmpty = false, includeAllChatKeys = false } = {}) {
    const reverseProxy = String(ctx?.body?.reverse_proxy || '').trim();
    if (reverseProxy) {
        return typeof ctx?.body?.proxy_password === 'string' ? ctx.body.proxy_password : '';
    }

    const authPolicy = resolveSdCustomAuthPolicy(ctx);
    if (authPolicy?.mode === 'none') {
        return '';
    }
    const effectiveAllowEmpty = authPolicy ? (allowEmpty && !authPolicy.required) : allowEmpty;

    const keys = [...new Set((Array.isArray(primaryKeys) ? primaryKeys : [primaryKeys]).filter(Boolean))];
    if (keys.length === 0) {
        if (effectiveAllowEmpty) {
            return '';
        }
        throw new SecretResolutionError(400, 'secret_missing', 'No API key configured.');
    }

    const explicitSecretId = parseRequestedSecretId(ctx);
    if (parseStrictSecretId(ctx) && !explicitSecretId) {
        if (effectiveAllowEmpty) {
            return '';
        }
        throw new SecretResolutionError(
            400,
            'secret_missing',
            `API key for the selected connection profile is missing (${keys.join(', ')}).`,
        );
    }

    const requestedSecretKey = explicitSecretId
        && typeof ctx?.body?.secret_key === 'string'
        && CHAT_CANDIDATE_SECRET_KEYS.includes(ctx.body.secret_key.trim())
        ? ctx.body.secret_key.trim()
        : '';
    const orderedKeys = requestedSecretKey
        ? [requestedSecretKey, ...keys.filter(k => k !== requestedSecretKey)]
        : keys;
    const includeChatBuckets = includeAllChatKeys || Boolean(resolveSdApiUrl(ctx?.body));
    const fallbackKeys = [...new Set(
        explicitSecretId
            ? [...orderedKeys.slice(1), SECRET_KEYS.CUSTOM, ...(includeChatBuckets ? CHAT_CANDIDATE_SECRET_KEYS : [])]
            : orderedKeys.slice(1),
    )].filter(k => k && k !== orderedKeys[0]);
    const options = { fallbackKeys, required: !effectiveAllowEmpty };

    if (typeof ctx?.secrets?.read === 'function') {
        const value = ctx.secrets.read(orderedKeys[0], options);
        return String(value || '');
    }

    return resolveRequestSecret(ctx, orderedKeys[0], options);
}

export function formatReferenceCaption(ref) {
    const label = String(ref?.label || '').trim();
    if (ref?.role === 'style') {
        return label ? `[Style reference: ${label}]` : '[Style reference]';
    }
    if (ref?.role === 'outfit') {
        return label ? `[Outfit reference: ${label}]` : '[Outfit reference]';
    }
    if (ref?.role === 'source') {
        return label ? `[Source image to edit: ${label}]` : '[Source image to edit]';
    }
    return label ? `[Character reference: ${label}]` : '[Character reference]';
}

export function normalizeChatCompletionsUrl(rawBaseUrl) {
    const trimmed = String(rawBaseUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) {
        throw createDispatchHttpError('Chat image endpoint URL is empty.', 400);
    }
    if (trimmed.endsWith('/chat/completions')) {
        return trimmed;
    }
    if (/\/v\d+(?:beta\d*)?$/i.test(trimmed)) {
        return `${trimmed}/chat/completions`;
    }
    return `${trimmed}/v1/chat/completions`;
}

export function normalizeModelsUrl(rawBaseUrl) {
    const completionsUrl = normalizeChatCompletionsUrl(rawBaseUrl);
    return completionsUrl.replace(/\/chat\/completions$/, '/models');
}

export function normalizeImagesBaseUrl(rawBaseUrl, defaultBaseUrl) {
    const trimmed = String(rawBaseUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) {
        return String(defaultBaseUrl || '').replace(/\/+$/, '');
    }
    const stripped = trimmed
        .replace(/\/images\/(?:generations|edits)$/i, '')
        .replace(/\/chat\/completions$/i, '');
    if (/\/v\d+(?:beta\d*)?$/i.test(stripped)) {
        return stripped;
    }
    return `${stripped}/v1`;
}

export function rejectUnsupportedReferences(providerLabel, references) {
    if (Array.isArray(references) && references.length > 0) {
        throw createDispatchHttpError(`${providerLabel} image generation does not support reference images.`, 400);
    }
}

export function stripInternalSdDispatchFields(body) {
    if (!body || typeof body !== 'object') {
        return {};
    }
    const clone = { ...body };
    delete clone.secret_id;
    delete clone.secret_key;
    delete clone.custom_auth_policy;
    delete clone.strict_secret_id;
    delete clone.api_url;
    delete clone.base_url;
    delete clone.reverse_proxy;
    delete clone.proxy_password;
    delete clone.network_proxy;
    delete clone.references;
    delete clone.luker_generation;
    return clone;
}

export { encodeMultipartFormData };

export function buildMultipartImageEditsPayload({ fields = {}, loadedRefs = [], singleField = false }) {
    /** @type {Array<{ name: string, value: string } | { name: string, buffer: Buffer | Uint8Array, filename: string, contentType?: string }>} */
    const parts = [];
    const mappingLines = loadedRefs.map((ref, index) => {
        const detail = String(ref.label || ref.role || 'reference').trim();
        return `Reference image ${index + 1} (${ref.role}): ${detail}`;
    });
    const basePrompt = String(fields.prompt || '').trim();
    const mergedPrompt = mappingLines.length > 0
        ? `${mappingLines.join('\n')}\n\n${basePrompt}`
        : basePrompt;

    const fieldEntries = {
        ...fields,
        prompt: mergedPrompt,
    };

    for (const [key, value] of Object.entries(fieldEntries)) {
        if (value === undefined || value === null || value === '') {
            continue;
        }
        parts.push({ name: key, value: String(value) });
    }

    const imageFieldName = singleField ? 'image' : 'image[]';
    for (let i = 0; i < loadedRefs.length; i++) {
        const ref = loadedRefs[i];
        const ext = mime.extension(ref.mimeType) || 'png';
        parts.push({
            name: imageFieldName,
            buffer: ref.buffer,
            filename: `ref_${i + 1}.${ext === 'jpeg' ? 'jpg' : ext}`,
            contentType: ref.mimeType,
        });
    }

    return encodeMultipartFormData(parts);
}

function parseDataUrl(value) {
    const match = /^data:(image\/[a-zA-Z0-9+.-]+);base64,([\s\S]+)$/.exec(String(value || '').trim());
    if (!match) {
        return null;
    }
    const format = mime.extension(match[1]) || 'png';
    return {
        image: match[2].replace(/\s+/g, ''),
        format: format === 'jpeg' ? 'jpg' : format,
    };
}

function collectCandidateImageStrings(message) {
    const candidates = [];
    if (!message || typeof message !== 'object') {
        return candidates;
    }

    const pushItem = (item) => {
        if (!item) return;
        if (typeof item === 'string') {
            candidates.push(item);
            return;
        }
        if (typeof item?.image_url?.url === 'string') {
            candidates.push(item.image_url.url);
        } else if (typeof item?.url === 'string') {
            candidates.push(item.url);
        } else if (typeof item?.b64_json === 'string') {
            candidates.push(`data:image/png;base64,${item.b64_json}`);
        } else if (typeof item?.data === 'string') {
            const mt = item.mime_type || item.mimeType || 'image/png';
            candidates.push(item.data.startsWith('data:') ? item.data : `data:${mt};base64,${item.data}`);
        }
    };

    if (Array.isArray(message.images)) {
        message.images.forEach(pushItem);
    }
    if (Array.isArray(message.content)) {
        for (const part of message.content) {
            if (part?.type === 'image_url' || part?.image_url || part?.b64_json || part?.data) {
                pushItem(part);
            } else if (part?.type === 'text' && typeof part.text === 'string') {
                extractEmbeddedUrlsFromText(part.text, candidates);
            }
        }
    } else if (typeof message.content === 'string') {
        extractEmbeddedUrlsFromText(message.content, candidates);
    }

    const rd = message.reasoning_details;
    if (Array.isArray(rd)) {
        for (const item of rd) {
            if (Array.isArray(item?.images)) item.images.forEach(pushItem);
            pushItem(item);
        }
    } else if (rd && Array.isArray(rd.images)) {
        rd.images.forEach(pushItem);
    }

    return candidates;
}

function extractEmbeddedUrlsFromText(text, out) {
    const dataMatches = text.match(/data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=\s]+/g);
    if (dataMatches) {
        out.push(...dataMatches);
    }
    const mdMatches = [...text.matchAll(/!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g)];
    for (const m of mdMatches) {
        out.push(m[1]);
    }
}

export async function extractImageFromChatCompletionResponse(data, endpointUrl, ctx = null) {
    const message = data?.choices?.[0]?.message;
    const candidates = collectCandidateImageStrings(message);
    for (const candidate of candidates) {
        const parsed = parseDataUrl(candidate);
        if (parsed) {
            return parsed;
        }
        if (/^https?:\/\//i.test(candidate)) {
            const resp = await fetchGeneratedMediaResponse(candidate, endpointUrl, ctx);
            if (!resp.ok) {
                throw new Error(`Failed to fetch generated image URL (${resp.status}).`);
            }
            const contentType = resp.headers?.get?.('content-type') || 'image/png';
            const ext = mime.extension(contentType) || 'png';
            const buf = Buffer.from(await resp.arrayBuffer());
            return {
                image: buf.toString('base64'),
                format: ext === 'jpeg' ? 'jpg' : ext,
            };
        }
    }
    throw new Error('Upstream chat completion response did not contain any generated image.');
}
