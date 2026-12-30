// SPDX-License-Identifier: AGPL-3.0-or-later
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import fetch, { Response } from 'node-fetch';
import { getChatGPTAccessToken, LoginError } from './runtime.js';

export const CHATGPT_RESPONSES_URL = 'https://api.openai.com/v1/responses';

// Plan usage supports a subset of Responses. Build from the normalized Luker
// messages, never from a preset's raw request / headers / base URL overrides.
export function toPlanRequest(request) {
    const { model, input, instructions, reasoning, include, tools = [], tool_choice, text } = request;
    const body = { model, input: [...input], store: false, stream: true };
    if (instructions) body.instructions = instructions;
    if (reasoning) body.reasoning = reasoning;
    if (include?.includes('reasoning.encrypted_content')) body.include = ['reasoning.encrypted_content'];
    if (text?.format) body.text = { format: text.format };
    // Preserve the function names expected by Luker's tool dispatcher. The
    // subscription endpoint accepts un-namespaced functions as input items.
    const functions = tools.filter(t => t.type === 'function' || t.type === 'custom');
    if (functions.length) body.input.unshift({ type: 'additional_tools', role: 'developer', tools: functions });
    const search = tools.filter(t => t.type === 'web_search');
    if (search.length) body.tools = search;
    if (tool_choice != null && (functions.length || search.length)) body.tool_choice = tool_choice;
    return body;
}

function planError(message, status = 502) {
    return new Response(JSON.stringify({ error: { message } }), {
        status, headers: { 'content-type': 'application/json' },
    });
}

function planFailure(event) {
    const code = event.response?.error?.code ?? event.error?.code ?? event.code;
    if (code === 'subscription_sharing_usage_limit_exceeded') {
        return planError('ChatGPT plan usage limit reached. Check usage in ChatGPT settings.', 429);
    }
    if (event.error?.type === 'invalid_request_error' || code === 'invalid_request_error') {
        return planError('ChatGPT rejected the request. Check the model and request parameters.', 400);
    }
    return planError('ChatGPT did not complete the response. Check your plan, model and request parameters.');
}

// A successful subscription request can carry SSE under a different MIME
// type, or a complete JSON result. Probe just the framing and replay every
// buffered byte without reissuing the request or logging response content.
export async function normalizePlanResponse(response) {
    const mime = (response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
    if (mime === 'text/event-stream') return response;
    const kind = /^(?:text\/(?:plain|html)|application\/(?:json|octet-stream|x-ndjson))$/.test(mime)
        ? mime : mime ? 'other' : 'missing';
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
            // downstream-limit(transport): bound MIME sniffing to the 4 KiB framing probe below, never copy a whole large response just to identify SSE.
            start = Buffer.concat(prefix, Math.min(4096, length)).toString('utf8').trimStart();
            // Wait out partial UTF-8 BOMs and split field names (e.g. "da" + "ta:").
            if (length >= 4096 || start.length >= 6 || start.startsWith('{') || sseField.test(start)) break;
        }
        const sse = sseField.test(start);
        const json = start.startsWith('{');
        console.info(`[ChatGPT] HTTP ${response.status} mime=${kind} format=${sse ? 'sse' : json ? 'json' : start ? 'unknown' : 'empty'}`);
        if (!sse && !json) {
            source.destroy();
            return planError(`Unrecognized ChatGPT response (HTTP ${response.status}, ${kind}). Check your network and proxy settings.`);
        }
        const replay = Readable.from((async function* () {
            try {
                yield* prefix;
                yield* source;
            } finally {
                source.destroy();
            }
        })(), { objectMode: false });
        if (sse) return new Response(replay, { headers: { 'content-type': 'text/event-stream' } });
        const result = await new Response(replay, { size: 32 * 1024 * 1024 }).json();
        const value = result.type === 'response.completed' ? result.response : result;
        if (value?.error || ['failed', 'incomplete', 'cancelled'].includes(value?.status)
            || ['response.failed', 'response.incomplete', 'response.cancelled', 'error'].includes(result.type)) {
            return planFailure(result);
        }
        if (Array.isArray(value?.output) && (!value.status || value.status === 'completed')) {
            return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
        }
        return planError('The ChatGPT JSON response is missing a complete Responses result.');
    } catch (error) {
        source.destroy();
        if (error.name === 'AbortError') throw error;
        return planError('ChatGPT returned incomplete or invalid data.');
    }
}

// Quiet generations and some extensions ask for a single native Responses
// object. Only the terminal event is authoritative, even after text deltas.
export async function collectPlanResponse(response) {
    const lines = createInterface({ input: response.body, crlfDelay: Infinity });
    let data = [];
    function consume() {
        if (!data.length) return null;
        const raw = data.join('\n');
        data = [];
        if (raw === '[DONE]') return null;
        const event = JSON.parse(raw);
        if (event.type === 'response.completed' && event.response && (!event.response.status || event.response.status === 'completed')) {
            return new Response(JSON.stringify(event.response), {
                status: 200, headers: { 'content-type': 'application/json' },
            });
        }
        if (['response.failed', 'response.incomplete', 'response.cancelled', 'error'].includes(event.type)) {
            return planFailure(event);
        }
        return null;
    }
    try {
        for await (const line of lines) {
            if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
            if (!line) {
                const result = consume();
                if (result) return result;
            }
        }
        return consume() ?? planError('The ChatGPT stream ended early. Please try again.');
    } finally {
        lines.close();
        response.body.destroy();
    }
}

export async function requestPlanResponse(ctx, body) {
    // No custom headers, per-profile proxy, API key, or redirect is allowed
    // on this path. The system-wide networking configuration still applies.
    const send = token => fetch(CHATGPT_RESPONSES_URL, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', Authorization: 'Bearer ' + token },
        body: JSON.stringify(body),
        signal: ctx.signal,
    });
    let response;
    try {
        const grant = await getChatGPTAccessToken(ctx.user);
        response = await send(grant.access);
        if (response.status === 401) {
            response.body.destroy();
            const renewed = await getChatGPTAccessToken(ctx.user, grant);
            if (renewed.access === grant.access) return planError('ChatGPT authorization expired. Sign in again.', 401);
            response = await send(renewed.access);
        }
    } catch (err) {
        if (ctx.signal?.aborted) throw err;
        if (err instanceof LoginError && err.status >= 400 && err.status < 600) return planError(err.message, err.status);
        return planError('Could not connect to ChatGPT. Check your network and sign-in status.');
    }
    if (!response.ok) {
        response.body.destroy();
        const reason = {
            400: 'Check the model, tools and request parameters.',
            401: 'Authorization expired. Sign in again.',
            403: 'Check the selected workspace, model access and plan permissions.',
            429: 'Check plan usage and app limits in ChatGPT settings.',
        }[response.status] ?? 'Check your network or try again later.';
        return planError(`ChatGPT request failed (HTTP ${response.status}). ${reason}`, response.status);
    }
    const normalized = await normalizePlanResponse(response);
    if (ctx.body.stream || !normalized.ok || normalized.headers.get('content-type') === 'application/json') return normalized;
    return collectPlanResponse(normalized);
}
