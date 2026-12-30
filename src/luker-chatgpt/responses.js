// SPDX-License-Identifier: AGPL-3.0-or-later
// Responses API adapter for ChatGPT plan usage:
// https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference

import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import rawFetch, { Response } from 'node-fetch';

import { guardAbortedFetch } from '../util/node-fetch.js';
import { ChatGPTAuthError, getChatGPTAccessToken } from './runtime.js';

export const CHATGPT_RESPONSES_URL = 'https://api.openai.com/v1/responses';

const JSON_COLLECT_LIMIT_BYTES = 32 * 1024 * 1024;
const ERROR_BODY_LIMIT_BYTES = 256 * 1024;

const PRESERVED_HEADERS = new Set([
    'retry-after',
    'x-request-id',
]);

function pickResponseMetadataHeaders(headers) {
    const out = {};
    if (!headers || typeof headers.forEach !== 'function') return out;
    headers.forEach((value, name) => {
        const lower = String(name).toLowerCase();
        if (PRESERVED_HEADERS.has(lower) || lower.startsWith('ratelimit-') || lower.startsWith('x-ratelimit-')) {
            out[lower] = String(value);
        }
    });
    return out;
}

/**
 * Build a compliant ChatGPT-plan Responses API request body from Luker's
 * normalized Responses body. Explicitly whitelists supported fields and omits
 * unsupported preview parameters (temperature, top_p, max_output_tokens, user,
 * previous_response_id, etc.).
 *
 * @param {Record<string, any>} request
 * @returns {Record<string, any>}
 */
export function toPlanRequest(request) {
    const {
        model,
        input = [],
        instructions,
        reasoning,
        include,
        tools = [],
        tool_choice,
        parallel_tool_calls,
        text,
    } = request || {};

    // Direct ChatGPT plan requests reject `{ role: 'system' }` items inside `input`.
    const normalizedInput = Array.isArray(input)
        ? input.map(item => (
            item && typeof item === 'object' && item.role === 'system'
                ? { ...item, role: 'developer' }
                : item
        ))
        : [];

    /** @type {Record<string, any>} */
    const body = {
        model,
        input: normalizedInput,
        store: false,
        stream: true,
    };

    if (instructions) body.instructions = instructions;
    if (reasoning && typeof reasoning === 'object') body.reasoning = reasoning;
    if (Array.isArray(include) && include.includes('reasoning.encrypted_content')) {
        body.include = ['reasoning.encrypted_content'];
    }
    if (text && typeof text === 'object') {
        const nextText = {};
        if (text.format) nextText.format = text.format;
        if (text.verbosity) nextText.verbosity = text.verbosity;
        if (Object.keys(nextText).length > 0) body.text = nextText;
    }

    const toolList = Array.isArray(tools) ? tools : [];
    const functionTools = toolList.filter(t => t?.type === 'function' || t?.type === 'custom');
    if (functionTools.length > 0) {
        body.input.unshift({
            type: 'additional_tools',
            role: 'developer',
            tools: functionTools,
        });
    }
    const webSearchTools = toolList.filter(t => t?.type === 'web_search');
    if (webSearchTools.length > 0) {
        body.tools = webSearchTools;
    }
    if (tool_choice != null && (functionTools.length > 0 || webSearchTools.length > 0)) {
        body.tool_choice = tool_choice;
    }
    if (typeof parallel_tool_calls === 'boolean' && (functionTools.length > 0 || webSearchTools.length > 0)) {
        body.parallel_tool_calls = parallel_tool_calls;
    }

    return body;
}

function buildPlanErrorResponse(message, status = 502, { code = '', param = '', type = '', extraHeaders = {} } = {}) {
    /** @type {Record<string, any>} */
    const errorObj = { message };
    if (code) errorObj.code = code;
    if (param) errorObj.param = param;
    if (type) errorObj.type = type;
    return new Response(JSON.stringify({ error: errorObj }), {
        status,
        headers: {
            ...extraHeaders,
            'content-type': 'application/json',
        },
    });
}

function describeStructuredCode(code, param, fallbackStatus) {
    switch (code) {
        case 'subscription_sharing_usage_limit_exceeded':
            return {
                status: 429,
                message: 'ChatGPT plan usage limit reached. Check usage and app limits in ChatGPT settings.',
            };
        case 'subscription_sharing_user_not_eligible':
            return {
                status: 403,
                message: 'ChatGPT plan usage is not available for this account or workspace.',
            };
        case 'subscription_sharing_usage_unavailable':
        case 'subscription_sharing_user_unavailable':
            return {
                status: 503,
                message: 'ChatGPT plan usage service is temporarily unavailable. Try again shortly.',
            };
        case 'subscription_sharing_unsupported_capability':
            return {
                status: 400,
                message: param
                    ? `ChatGPT plan rejected unsupported parameter "${param}". Check model and request settings.`
                    : 'ChatGPT plan rejected an unsupported capability or parameter. Check model and request settings.',
            };
        case 'subscription_sharing_route_not_supported':
            return {
                status: 403,
                message: 'This request route is not supported for ChatGPT plan usage.',
            };
        case 'subscription_sharing_invalid_user':
            return {
                status: 401,
                message: 'ChatGPT authorization could not be validated. Sign in again.',
            };
        case 'chatpass_v2_scope_not_authorized':
        case 'chatpass_v2_invalid_authorization_context':
            return {
                status: 403,
                message: 'Luker does not have permission to use your ChatGPT plan. Sign in again to grant access.',
            };
        case 'invalid_request_error':
            return {
                status: 400,
                message: 'ChatGPT rejected the request. Check the model and request parameters.',
            };
        default:
            return {
                status: fallbackStatus,
                message: '',
            };
    }
}

function buildFailureFromEvent(event, extraHeaders = {}) {
    const err = event?.response?.error ?? event?.error ?? event;
    const code = typeof err?.code === 'string' ? err.code : '';
    const param = typeof err?.param === 'string' ? err.param : '';
    const type = typeof err?.type === 'string' ? err.type : '';
    const mapped = describeStructuredCode(code || type, param, 502);
    const message = mapped.message
        || (typeof err?.message === 'string' && err.message.trim()
            ? err.message.trim()
            : 'ChatGPT did not complete the response. Check your plan, model, and request parameters.');
    return buildPlanErrorResponse(message, mapped.status, { code, param, type, extraHeaders });
}

async function buildFailureFromHttpResponse(response) {
    const status = response.status;
    const extraHeaders = pickResponseMetadataHeaders(response.headers);
    let parsed = null;
    try {
        const mime = (response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
        if (mime.includes('json')) {
            const limited = new Response(response.body, { size: ERROR_BODY_LIMIT_BYTES });
            parsed = await limited.json();
        } else {
            response.body?.destroy?.();
        }
    } catch {
        response.body?.destroy?.();
    }

    const upstreamErr = parsed?.error && typeof parsed.error === 'object' ? parsed.error : null;
    const code = typeof upstreamErr?.code === 'string' ? upstreamErr.code : '';
    const param = typeof upstreamErr?.param === 'string' ? upstreamErr.param : '';
    const type = typeof upstreamErr?.type === 'string' ? upstreamErr.type : '';
    const upstreamMessage = typeof upstreamErr?.message === 'string'
        ? upstreamErr.message.trim()
        : (typeof parsed?.detail === 'string' ? parsed.detail.trim() : '');

    const mapped = describeStructuredCode(code || type, param, status);
    if (mapped.message) {
        return buildPlanErrorResponse(mapped.message, status, { code, param, type, extraHeaders });
    }
    if (upstreamMessage) {
        return buildPlanErrorResponse(upstreamMessage, status, { code, param, type, extraHeaders });
    }
    const reason = {
        400: 'Check the model, tools, and request parameters.',
        401: 'Authorization expired. Sign in again.',
        403: 'Check the selected workspace, model access, and plan permissions.',
        429: 'Check plan usage and app limits in ChatGPT settings.',
        503: 'ChatGPT service is temporarily unavailable. Try again shortly.',
    }[status] ?? 'Check your network or try again later.';
    return buildPlanErrorResponse(`ChatGPT request failed (HTTP ${status}). ${reason}`, status, {
        code,
        param,
        type,
        extraHeaders,
    });
}

/**
 * Normalize an upstream 2xx plan response: accept `text/event-stream` directly,
 * sniff mislabeled SSE vs JSON within a bounded 4 KiB framing prefix without
 * reissuing the request, and preserve upstream metadata headers.
 *
 * @param {import('node-fetch').Response} response
 * @returns {Promise<import('node-fetch').Response>}
 */
export async function normalizePlanResponse(response) {
    const extraHeaders = pickResponseMetadataHeaders(response.headers);
    const mime = (response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
    if (mime === 'text/event-stream') return response;

    const kind = /^(?:text\/(?:plain|html)|application\/(?:json|octet-stream|x-ndjson))$/.test(mime)
        ? mime : (mime ? 'other' : 'missing');
    const source = response.body;
    const prefix = [];
    const sseField = /^(?:(?:event|data|id|retry):|:)/;
    let start = '';
    let length = 0;

    try {
        for await (const part of source.iterator({ destroyOnReturn: false })) {
            const bytes = Buffer.from(part);
            prefix.push(bytes);
            length += bytes.length;
            // downstream-limit(transport): bound MIME sniffing to the 4 KiB framing probe below so large streaming responses are never buffered in memory.
            start = Buffer.concat(prefix, Math.min(4096, length)).toString('utf8').trimStart();
            if (length >= 4096 || start.length >= 6 || start.startsWith('{') || sseField.test(start)) break;
        }
        const isSse = sseField.test(start);
        const isJson = start.startsWith('{');
        console.info(`[ChatGPT] HTTP ${response.status} mime=${kind} format=${isSse ? 'sse' : isJson ? 'json' : start ? 'unknown' : 'empty'}`);
        if (!isSse && !isJson) {
            source.destroy();
            return buildPlanErrorResponse(
                `Unrecognized ChatGPT response (HTTP ${response.status}, ${kind}). Check your network and proxy settings.`,
                502,
                { extraHeaders },
            );
        }

        const replay = Readable.from((async function* () {
            try {
                yield* prefix;
                yield* source;
            } finally {
                source.destroy();
            }
        })(), { objectMode: false });

        if (isSse) {
            return new Response(replay, {
                status: response.status,
                headers: {
                    ...extraHeaders,
                    'content-type': 'text/event-stream',
                },
            });
        }

        const result = await new Response(replay, { size: JSON_COLLECT_LIMIT_BYTES }).json();
        const value = result?.type === 'response.completed' ? result.response : result;
        if (
            value?.error
            || ['failed', 'incomplete', 'cancelled'].includes(value?.status)
            || ['response.failed', 'response.incomplete', 'response.cancelled', 'error'].includes(result?.type)
        ) {
            return buildFailureFromEvent(result, extraHeaders);
        }
        if (Array.isArray(value?.output) && (!value.status || value.status === 'completed')) {
            return new Response(JSON.stringify(value), {
                status: 200,
                headers: {
                    ...extraHeaders,
                    'content-type': 'application/json',
                },
            });
        }
        return buildPlanErrorResponse('The ChatGPT JSON response is missing a complete Responses result.', 502, { extraHeaders });
    } catch (error) {
        source.destroy();
        if (error?.name === 'AbortError') throw error;
        return buildPlanErrorResponse('ChatGPT returned incomplete or invalid data.', 502, { extraHeaders });
    }
}

/**
 * Consume an SSE plan stream into a single native Responses JSON object for
 * non-streaming callers. Only the terminal `response.completed` event is authoritative.
 *
 * @param {import('node-fetch').Response} response
 * @returns {Promise<import('node-fetch').Response>}
 */
export async function collectPlanResponse(response) {
    const extraHeaders = pickResponseMetadataHeaders(response.headers);
    const lines = createInterface({ input: response.body, crlfDelay: Infinity });
    let dataLines = [];

    function flushEvent() {
        if (!dataLines.length) return null;
        const raw = dataLines.join('\n');
        dataLines = [];
        if (raw === '[DONE]') return null;
        const event = JSON.parse(raw);
        if (
            event?.type === 'response.completed'
            && event.response
            && (!event.response.status || event.response.status === 'completed')
        ) {
            return new Response(JSON.stringify(event.response), {
                status: 200,
                headers: {
                    ...extraHeaders,
                    'content-type': 'application/json',
                },
            });
        }
        if (['response.failed', 'response.incomplete', 'response.cancelled', 'error'].includes(event?.type)) {
            return buildFailureFromEvent(event, extraHeaders);
        }
        return null;
    }

    try {
        for await (const line of lines) {
            if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trimStart());
            } else if (line === '') {
                const terminal = flushEvent();
                if (terminal) return terminal;
            }
        }
        return flushEvent() ?? buildPlanErrorResponse('The ChatGPT stream ended early. Please try again.', 502, { extraHeaders });
    } catch (error) {
        if (error?.name === 'AbortError') throw error;
        return buildPlanErrorResponse('ChatGPT returned malformed streaming data.', 502, { extraHeaders });
    } finally {
        lines.close();
        response.body?.destroy?.();
    }
}

/**
 * Send a ChatGPT-plan inference request to the fixed public Responses endpoint.
 * Never attaches per-profile proxy agents, API keys, custom headers, or redirects.
 * Wraps fetch with `guardAbortedFetch` so an already-aborted `ctx.signal` rejects
 * cleanly instead of crashing `node-fetch@3.3.2`.
 *
 * @param {object} ctx
 * @param {Record<string, any>} body
 * @param {{ fetchImpl?: typeof rawFetch, getAccessToken?: typeof getChatGPTAccessToken, endpointUrl?: string }} [deps]
 * @returns {Promise<import('node-fetch').Response>}
 */
export async function requestPlanResponse(ctx, body, deps = {}) {
    const fetchSafe = guardAbortedFetch(deps.fetchImpl ?? rawFetch);
    const getAccessToken = deps.getAccessToken ?? getChatGPTAccessToken;
    const endpointUrl = deps.endpointUrl ?? CHATGPT_RESPONSES_URL;

    const send = token => fetchSafe(endpointUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
        signal: ctx.signal,
    });

    let response;
    try {
        const grant = await getAccessToken(ctx.user);
        response = await send(grant.access);
        if (response.status === 401) {
            response.body?.destroy?.();
            const renewed = await getAccessToken(ctx.user, grant);
            if (renewed.access === grant.access) {
                return buildPlanErrorResponse('ChatGPT authorization expired. Sign in again.', 401);
            }
            response = await send(renewed.access);
        }
    } catch (error) {
        if (ctx.signal?.aborted || error?.name === 'AbortError') throw error;
        if (error instanceof ChatGPTAuthError && error.status >= 400 && error.status < 600) {
            return buildPlanErrorResponse(error.message, error.status, { code: error.code });
        }
        return buildPlanErrorResponse('Could not connect to ChatGPT. Check your network and sign-in status.', 502);
    }

    if (!response.ok) {
        return buildFailureFromHttpResponse(response);
    }

    const normalized = await normalizePlanResponse(response);
    if (ctx.body?.stream || !normalized.ok || normalized.headers.get('content-type') === 'application/json') {
        return normalized;
    }
    return collectPlanResponse(normalized);
}
