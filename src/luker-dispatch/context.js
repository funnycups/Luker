// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from './logging.js';
import rawFetch from 'node-fetch';
import { guardAbortedFetch } from '../util/node-fetch.js';
import { createProxyBoundFetch, createRequestProxyAgent } from '../request-proxy.js';
import { resolveRequestSecret } from '../secrets/manager.js';
import { redactText } from '../util/redact.js';
import {
    startInspection,
    attachInspectionEndpoint,
    completeInspection,
    failInspection,
    findEntry,
    startImageInspection,
    completeImageInspection,
    failImageInspection,
    abortInspection,
} from '../request-inspector.js';

// Whitelist of upstream response headers propagated to the client via
// the `head` frame. Kept small and behaviorally-motivated:
//   • `content-type` — SSE clients branch on it; inspector renders body accordingly.
//   • `retry-after` / `ratelimit-*` / `x-ratelimit-*` — request-retry.js
//     (public/scripts/request-retry.js:63,131) reads Retry-After to
//     compute backoff; inspector UI shows remaining quota.
//   • `anthropic-ratelimit-*` — Claude-specific ratelimit family, same purpose.
//   • `x-request-id` / `x-goog-request-id` — upstream request IDs (support tickets).
//
// Everything else (Set-Cookie, auth echo, provider-internal debug hints)
// is stripped. Match is case-insensitive because node-fetch normalizes to
// lowercase but `Headers` from other transports may not.
const HEAD_HEADER_PREFIXES = [
    'ratelimit-',
    'x-ratelimit-',
    'anthropic-ratelimit-',
];
const HEAD_HEADER_EXACT = new Set([
    'content-type',
    'retry-after',
    'x-request-id',
    'x-goog-request-id',
]);

function isWhitelistedHeader(name) {
    const lower = String(name).toLowerCase();
    if (HEAD_HEADER_EXACT.has(lower)) return true;
    for (const prefix of HEAD_HEADER_PREFIXES) {
        if (lower.startsWith(prefix)) return true;
    }
    return false;
}

/**
 * Pick the whitelisted subset from a headers input. Accepts:
 *   • A plain object (already-picked / caller-controlled) — pass-through
 *     after lowercasing keys and applying the whitelist. Callers passing
 *     `{}` get `{}` back (no-op, back-compat).
 *   • A `Headers` instance (node-fetch / undici / whatwg) — iterate via
 *     `.forEach` and pick whitelisted keys.
 *   • `null` / `undefined` — returns `{}`.
 *
 * Returns a fresh lower-cased plain object suitable for JSON serialization.
 */
function pickWhitelistedHeaders(headers) {
    const out = {};
    if (!headers) return out;
    // Headers-like: forEach(value, name) per whatwg fetch spec.
    if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
        headers.forEach((value, name) => {
            if (isWhitelistedHeader(name)) {
                out[String(name).toLowerCase()] = String(value);
            }
        });
        return out;
    }
    // Plain object.
    if (typeof headers === 'object') {
        for (const [name, value] of Object.entries(headers)) {
            if (value === undefined || value === null) continue;
            if (isWhitelistedHeader(name)) {
                out[String(name).toLowerCase()] = String(value);
            }
        }
    }
    return out;
}

/**
 * Construct an Error tagged with an explicit HTTP status (default 400) so
 * preflight validation errors translate to non-retryable 4xx responses in
 * `runner.js` instead of collapsing into HTTP 502.
 *
 * @param {string} message
 * @param {number} [status=400]
 * @param {string} [code='']
 * @returns {Error & { status: number, code?: string }}
 */
export function createDispatchHttpError(message, status = 400, code = '') {
    const err = new Error(message);
    err.status = status;
    if (code) {
        err.code = code;
    }
    return err;
}

/**
 * Ensure an existing error value carries an HTTP status code when none is set.
 * Preserves any explicit integer `err.status` already attached by lower layers.
 *
 * @param {unknown} err
 * @param {number} [status=400]
 * @param {string} [code='']
 * @returns {Error & { status: number, code?: string }}
 */
export function attachDispatchHttpStatus(err, status = 400, code = '') {
    if (err && typeof err === 'object') {
        if (!Number.isInteger(err.status)) {
            err.status = status;
        }
        if (code && !err.code) {
            err.code = code;
        }
        return err;
    }
    return createDispatchHttpError(String(err || 'Dispatch error'), status, code);
}

export function createDispatchContext({ request, abortController, onEmit, onStreamMode, streamingToolReply = null }) {
    let terminal = false;

    function setStreamMode(isStream) {
        const normalized = Boolean(isStream);
        if (typeof onStreamMode === 'function') {
            try { onStreamMode(normalized); } catch (error) { console.error('[Dispatch] onStreamMode threw', error); }
        }
        const entry = findEntry(request);
        if (entry && entry.type === 'chat') {
            entry.stream = normalized;
        }
    }

    function safeEmit(event) {
        if (terminal) return;
        if (event.kind === 'end' || event.kind === 'error') {
            terminal = true;
        }
        try { onEmit(event); } catch (error) { console.error('[Dispatch] onEmit threw', error); }
    }
    return {
        body: request.body,
        streamingToolReply,
        user: {
            handle: request.user?.profile?.handle,
            directories: request.user?.directories,
            profile: request.user?.profile,
        },
        signal: abortController.signal,
        // Explicit abort trigger. Runner owns the AbortController; dispatch
        // code that needs to fire abort as a side effect (comfy /interrupt
        // → stop local polling) goes through this instead of receiving the
        // controller directly. Kept a no-op-safe method call so tests that
        // stub ctx don't need to reproduce the whole abort lifecycle.
        abort() {
            try { abortController.abort(); } catch { /* ignore */ }
        },
        setStreamMode,
        fetch: createProxyBoundFetch(guardAbortedFetch(rawFetch), createRequestProxyAgent(request.body?.network_proxy)),

        secrets: {
            // Strictly resolve via resolveRequestSecret: explicit `body.secret_id`
            // (or `opts.secretId`) throws SecretResolutionError(400) when invalid
            // or not found, never silently falling back to the active secret.
            read(key, opts) {
                return resolveRequestSecret(request, key, {
                    fallbackKeys: opts?.fallbackKeys,
                    required: opts?.required,
                    ...(opts && Object.hasOwn(opts, 'secretId') ? { secretId: opts.secretId } : {}),
                    ...(opts && Object.hasOwn(opts, 'strictSecretId') ? { strictSecretId: opts.strictSecretId } : {}),
                });
            },
        },

        inspection: {
            start() { startInspection(request); },
            attach(url, apiKey, wirePayload) {
                attachInspectionEndpoint(request, url, apiKey, wirePayload);
                if (wirePayload && typeof wirePayload === 'object' && typeof wirePayload.stream === 'boolean') {
                    setStreamMode(wirePayload.stream);
                }
            },
            complete(payload, rawApiResponse) { completeInspection(request, payload, rawApiResponse); },
            fail(err, httpStatus) {
                const msg = err && err.message ? err.message : String(err || '');
                failInspection(request, msg, httpStatus);
            },
            startImage(meta) { startImageInspection(request, meta); },
            completeImage(resultMeta) { completeImageInspection(request, resultMeta); },
            failImage(err, httpStatus) {
                const msg = err && err.message ? err.message : String(err || '');
                failImageInspection(request, msg, httpStatus);
            },
            abort() { abortInspection(request); },
        },

        emit: {
            // Emit a `head` frame with upstream status + a whitelisted
            // projection of upstream response headers. Callers pass:
            //   • `status` — the HTTP status code from `resp.status`
            //   • `headers` — either a plain object (already picked by the
            //      dispatch) OR a `Headers`-like instance with `.get`/`.forEach`
            //      (typically `resp.headers` from `node-fetch`). When a
            //      Headers-like instance is passed, this method pulls only
            //      the whitelisted subset so upstream `ratelimit-*`,
            //      `retry-after`, `x-ratelimit-*`, `anthropic-ratelimit-*`,
            //      `x-request-id`, `x-goog-request-id`, and `content-type`
            //      reach the client via the `head` frame + ws-delivery.
            //
            // Passing plain `{}` remains valid (dispatches that don't yet
            // forward upstream headers), but new dispatches SHOULD pass
            // `resp.headers` so the client-side proxied fetch surfaces
            // `Response.headers.get('retry-after')` etc. — request-retry.js
            // (public/scripts/request-retry.js:63,131) already reads it
            // to compute backoff, and inspector UI can show ratelimit
            // state without dispatch-side manual pickers.
            head({ status, headers }) {
                const picked = pickWhitelistedHeaders(headers);
                safeEmit({ kind: 'head', data: { status, headers: picked } });
            },
            chunk(bytes) { safeEmit({ kind: 'chunk', data: bytes }); },
            end() { safeEmit({ kind: 'end', data: null }); },
            // Serialize both `err.message` AND `err.cause`. Several SD
            // providers throw `new Error('X failed to generate image.',
            // { cause: statusData })` or set `err.cause = errText` after
            // reading an upstream response body — the cause carries the
            // field-level validation detail (fal.ai `${loc[1]}: ${msg}` /
            // Cloudflare Workers AI `{errors:[]}` / aimlapi raw upstream
            // text / sdcpp / webui). Without appending it here, the
            // client-side ws-delivery reads `msg.message` (line 71) which
            // only carries the generic "X returned an error" prefix, so
            // users see a useless generic error and lose the actionable
            // validation detail. Cause is appended after `: ` so the same
            // channel keeps working — no new frame shape required.
            error(err, options = null) {
                const message = String(err?.message || err);
                const cause = err?.cause;
                let full = message;
                if (cause !== undefined && cause !== null) {
                    const causeStr = typeof cause === 'string'
                        ? cause
                        : (cause?.message ? String(cause.message) : (() => {
                            try { return JSON.stringify(cause); } catch { return String(cause); }
                        })());
                    if (causeStr) full = `${message}: ${causeStr}`;
                }
                const resolvedStatus = Number.isInteger(options?.status)
                    ? options.status
                    : (Number.isInteger(err?.status) ? err.status : undefined);
                const resolvedCode = typeof options?.code === 'string' && options.code
                    ? options.code
                    : (typeof err?.code === 'string' && err.code ? err.code : undefined);
                safeEmit({
                    kind: 'error',
                    data: {
                        message: redactText(full),
                        ...(resolvedStatus !== undefined ? { status: resolvedStatus } : {}),
                        ...(resolvedCode ? { code: resolvedCode } : {}),
                    },
                });
            },
            // Emit out-of-band Luker metadata (generation_id, persisted, status,
            // plain-text function-call results) over the dedicated WS `meta`
            // channel instead of injecting synthetic frames into response.body.
            meta(metaObj) {
                if (!metaObj || typeof metaObj !== 'object') return;
                try { onEmit({ kind: 'meta', data: metaObj }); } catch (error) { console.error('[Dispatch] onEmit threw (meta)', error); }
            },
        },
    };
}
