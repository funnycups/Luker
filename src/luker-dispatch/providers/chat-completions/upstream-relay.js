// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import { dispatchLog as console } from '../../logging.js';
import { pipeResponseBodyToEmit } from '../../response-stream.js';
import { getConfigValue } from '../../../util.js';
import { redactError, redactText } from '../../../util/redact.js';
import { isInvalidUrlError, resolveUpstreamEndpoint } from '../../../util/upstream-endpoint.js';
import { isAbortError } from '../../../endpoints/backends/model-list-probe-utils.js';
import { shouldSuppressSavedSecretForCustomHeaders } from '../../../additional-parameters.js';

/**
 * Resolve and validate an endpoint for sources supporting `reverse_proxy` and `base_url`.
 *
 * @param {string} source Provider source identifier.
 * @param {Record<string, any>} body Request body.
 * @param {string} defaultUrl Official endpoint URL.
 * @param {string} secretKey Secret store key.
 * @param {object} ctx DispatchContext.
 * @returns {{ mode: 'reverse_proxy' | 'base_url' | 'official', url: string, rawUrl: string, apiKey: string, hasCustomUrl: boolean }}
 */
export function resolveProxyCapableEndpoint(source, body, defaultUrl, secretKey, ctx) {
    let endpoint;
    try {
        endpoint = resolveUpstreamEndpoint({
            source,
            body,
            defaultUrl,
            readSecret: () => (shouldSuppressSavedSecretForCustomHeaders(body) ? '' : ctx.secrets.read(secretKey)),
        });
        new URL(endpoint.url);
    } catch (parseErr) {
        if (!isInvalidUrlError(parseErr)) {
            throw parseErr;
        }
        const err = /** @type {Error & { status?: number }} */ (
            new Error(`${source} upstream URL invalid: ${parseErr?.message || parseErr}`)
        );
        err.status = 400;
        throw err;
    }
    return endpoint;
}

/**
 * Resolve Anthropic prompt-caching settings from request body overrides with
 * config.yaml defaults.
 * @param {object} body
 * @returns {{ cacheTTL: '1h' | '5m', enableSystemPromptCache: boolean, cachingAtDepth: number }}
 */
export function resolveClaudeCacheConfig(body) {
    const sysFromBody = body?.claude_enable_system_prompt_cache;
    const depthFromBody = body?.claude_caching_at_depth;
    const ttlFromBody = body?.claude_extended_ttl;

    const enableSystemPromptCache = typeof sysFromBody === 'boolean'
        ? sysFromBody
        : getConfigValue('claude.enableSystemPromptCache', false, 'boolean');

    const useExtendedTtl = typeof ttlFromBody === 'boolean'
        ? ttlFromBody
        : getConfigValue('claude.extendedTTL', false, 'boolean');
    const cacheTTL = useExtendedTtl ? '1h' : '5m';

    const depthRaw = typeof depthFromBody === 'number'
        ? depthFromBody
        : getConfigValue('claude.cachingAtDepth', -1, 'number');
    const cachingAtDepth = Number.isInteger(depthRaw) && depthRaw >= 0 ? depthRaw : -1;

    return { cacheTTL, enableSystemPromptCache, cachingAtDepth };
}

/**
 * Emit a structured, non-retryable HTTP 400 capability-conflict response and
 * record it on the request inspector.
 * @param {object} ctx DispatchContext
 * @param {Error & { conflictCode?: string }} conflict
 * @param {string} label
 */
export function emitCapabilityConflict(ctx, conflict, label) {
    console.warn(`${label} request capability conflict: ${conflict.message}`);
    const errBody = JSON.stringify({
        error: {
            type: 'capability_conflict',
            code: conflict.conflictCode,
            message: conflict.message,
            non_retryable: true,
        },
    });
    ctx.emit.head({ status: 400, headers: { 'content-type': 'application/json' } });
    ctx.emit.chunk(new TextEncoder().encode(errBody));
    ctx.emit.end();
    ctx.inspection.fail(conflict, 400);
}

/**
 * Relay an upstream fetch response through the dispatch event bus, preserving
 * native upstream wire bytes and handling non-2xx error bodies uniformly for
 * both streaming and non-streaming requests.
 * @param {object} ctx DispatchContext
 * @param {import('node-fetch').Response} resp
 * @param {{
 *   label: string,
 *   stream?: boolean,
 *   completeInspection?: boolean,
 *   logResponse?: ((parsed: any) => void) | null,
 *   transformErrorText?: ((text: string) => string) | null,
 * }} options
 * @returns {Promise<void>}
 */
export async function relayUpstreamResponse(ctx, resp, {
    label,
    stream = false,
    completeInspection = false,
    logResponse = null,
    transformErrorText = null,
}) {
    // Synchronize the effective upstream streaming mode before emitting head so
    // runner content-type normalization, job accumulation, and Request Inspector
    // match what was actually sent upstream (including proxies that return an
    // HTTP 200 application/json fallback to a stream=true request).
    const respContentType = String(resp.headers?.get?.('content-type') || '').toLowerCase();
    const effectiveStream = Boolean(stream) && !(resp.ok && respContentType.includes('application/json'));
    ctx.setStreamMode?.(effectiveStream);

    // Architectural contract: every dispatch emits a single head frame
    // immediately after the upstream fetch resolves, regardless of status, so
    // WS delivery releases the client's headPromise.
    ctx.emit.head({ status: resp.status, headers: resp.headers });

    if (!resp.ok) {
        let errText = '';
        try {
            errText = await resp.text();
        } catch (readErr) {
            console.error(`${label} failed to read HTTP ${resp.status} error response body:`, readErr);
        }
        const redactedErrText = redactText(errText);
        const safeErrText = typeof transformErrorText === 'function'
            ? transformErrorText(redactedErrText)
            : redactedErrText;
        console.warn(`${label} returned error: ${resp.status} ${resp.statusText} ${safeErrText}`);
        const msg = `${label} upstream ${resp.status}: ${safeErrText}`;
        ctx.inspection.fail(new Error(msg), resp?.status ?? 502);
        if (safeErrText) {
            ctx.emit.chunk(new TextEncoder().encode(safeErrText));
        }
        ctx.emit.end();
        return;
    }

    if (effectiveStream) {
        await pipeResponseBodyToEmit(resp, ctx);
        return;
    }

    if (completeInspection) {
        const rawText = await resp.text();
        let parsed = null;
        let hasParsedJson = false;
        try {
            parsed = JSON.parse(rawText);
            hasParsedJson = true;
        } catch (parseErr) {
            if (!(parseErr instanceof SyntaxError)) {
                throw parseErr;
            }
            // Leave entry running so runner's strict JSON parse-error path
            // records ProtocolParseError + rawDiagnostic.
        }
        if (hasParsedJson) {
            if (typeof logResponse === 'function') {
                logResponse(parsed);
            } else {
                console.debug(`${label} response:`, parsed);
            }
            ctx.inspection.complete(parsed, parsed);
        }
        ctx.emit.chunk(new TextEncoder().encode(rawText));
        ctx.emit.end();
        return;
    }

    const buf = await resp.arrayBuffer();
    let parsed = null;
    let hasParsedJson = false;
    try {
        parsed = JSON.parse(new TextDecoder().decode(buf));
        hasParsedJson = true;
    } catch (parseErr) {
        if (!(parseErr instanceof SyntaxError)) {
            throw parseErr;
        }
    }
    if (hasParsedJson) {
        if (typeof logResponse === 'function') {
            logResponse(parsed);
        } else {
            console.debug(`${label} response:`, parsed);
        }
    }
    ctx.emit.chunk(new Uint8Array(buf));
    ctx.emit.end();
}

/**
 * Standard catch-block handler for chat-completions providers: marks aborted
 * requests as `aborted` instead of `error` in the Request Inspector before
 * forwarding the error event.
 * @param {object} ctx DispatchContext
 * @param {unknown} err
 * @param {string} label
 * @param {{ transformErrorText?: ((text: string) => string) | null, omitExtraProps?: boolean }} [options]
 */
export function handleProviderDispatchError(ctx, err, label, { transformErrorText = null, omitExtraProps = false } = {}) {
    let safeErr = redactError(err);
    if (typeof transformErrorText === 'function') {
        const rawMessage = String(safeErr?.message ?? safeErr ?? '');
        const cleanMessage = transformErrorText(rawMessage);
        const cleanErr = new Error(cleanMessage);
        if (typeof safeErr?.code === 'string' && safeErr.code) {
            cleanErr.code = safeErr.code;
        }
        if (Number.isInteger(safeErr?.status)) {
            cleanErr.status = safeErr.status;
        }
        safeErr = cleanErr;
    }
    const isAbort = isAbortError(err) || isAbortError(safeErr) || Boolean(ctx.signal?.aborted);
    if (isAbort) {
        try {
            ctx.inspection.abort?.();
        } catch (inspectionErr) {
            console.error(`[${label}] Failed to record aborted request inspection state:`, inspectionErr);
        }
        ctx.emit.error(new Error(safeErr?.message || 'Cancelled by user'), { code: 'aborted' });
        return;
    }
    try {
        ctx.inspection.fail(safeErr, Number.isInteger(safeErr?.status) ? safeErr.status : 500);
    } catch (inspectionErr) {
        console.error(`[${label}] Failed to record failed request inspection state:`, inspectionErr);
    }
    if (omitExtraProps) {
        console.error(`Error communicating with ${label}:`, safeErr?.message || '', safeErr?.code ?? '');
    } else {
        console.error(`Error communicating with ${label}:`, safeErr);
    }
    ctx.emit.error(safeErr);
}
