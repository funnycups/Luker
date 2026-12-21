// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from '../../logging.js';
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure dispatch for NanoGPT images. Extracted from
// src/endpoints/stable-diffusion.js:1173-1217.
//
// Consumes a DispatchContext and emits chunk/end/error events; never
// touches Express request/response.
//
// Preserved from the legacy handler:
//   • Read API key from SECRET_KEYS.NANOGPT; missing key surfaces as
//     an error event (the legacy handler returned HTTP 400).
//   • Forward the entire request body verbatim to
//     https://nano-gpt.com/api/generate-image, keyed via `x-api-key`.
//   • Response has `data[0].b64_json`; emit `{image}`.
//
// Fixed vs legacy:
//   • signal:ctx.signal threaded through the upstream POST — the legacy
//     handler ignored aborts.

import { Buffer } from 'node:buffer';
import { attachDispatchHttpStatus } from '../../context.js';
import { SECRET_KEYS } from '../../../secrets/manager.js';
import { NANOGPT_HOST } from '../../../nanogpt-host.js';
import { extractImageMeta } from '../../../request-inspector.js';
import {
    handleSdDispatchError,
    rejectUnsupportedReferences,
    resolveSdApiUrl,
    resolveSdSecret,
    stripInternalSdDispatchFields,
} from './sd-auth.js';

const DEFAULT_API_URL = `${NANOGPT_HOST}/api/generate-image`;

function resolveNanoGptUrl(rawApiUrl) {
    const trimmed = String(rawApiUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) return DEFAULT_API_URL;
    if (trimmed.endsWith('/generate-image')) return trimmed;
    const base = trimmed.replace(/\/v1(?:\/chat\/completions)?$/i, '');
    return base.endsWith('/api') ? `${base}/generate-image` : `${base}/api/generate-image`;
}

/**
 * @param {object} ctx DispatchContext
 * @returns {Promise<void>}
 */
export async function dispatchSdNanoGpt(ctx) {
    const body = ctx.body || {};
    ctx.inspection.startImage(extractImageMeta('nanogpt', body));

    try {
        rejectUnsupportedReferences('NanoGPT', body.references);
    } catch (err) {
        const tagged = attachDispatchHttpStatus(err, 400);
        ctx.inspection.failImage(tagged, tagged.status);
        ctx.emit.error(tagged);
        return;
    }

    let key;
    try {
        key = resolveSdSecret(ctx, [SECRET_KEYS.NANOGPT]);
    } catch (err) {
        console.warn('NanoGPT key not found.');
        const tagged = attachDispatchHttpStatus(err, 400);
        ctx.inspection.failImage(tagged, tagged.status);
        ctx.emit.error(tagged);
        return;
    }

    try {
        const apiUrl = resolveNanoGptUrl(resolveSdApiUrl(body));
        const outgoing = stripInternalSdDispatchFields(body);
        console.debug('NanoGPT request:', outgoing);

        ctx.inspection.attach(apiUrl, key);
        const result = await ctx.fetch(apiUrl, {
            method: 'POST',
            body: JSON.stringify(outgoing),
            headers: {
                ...(key ? { 'x-api-key': key } : {}),
                'Content-Type': 'application/json',
            },
            signal: ctx.signal,
        });

        // Architectural contract: every dispatch emits a single head frame
        // immediately after the upstream fetch resolves, regardless of
        // status. The WebSocket delivery layer (ws-delivery) uses head to
        // release the client-side `await headPromise`; without it the
        // client hangs on subscribe races with setImmediate dispatch.
        ctx.emit.head({ status: result.status, headers: result.headers });

        if (!result.ok) {
            const text = await result.text().catch(() => '');
            console.warn('NanoGPT returned an error.', text);
            const err = new Error('NanoGPT returned an error');
            ctx.inspection.failImage(err, result.status ?? 500);
            // Surface upstream status + body to the client via chunk + end.
            if (text) {
                ctx.emit.chunk(new TextEncoder().encode(text));
            }
            ctx.emit.end();
            return;
        }

        /** @type {any} */
        const data = await result.json();
        const choice = data?.data?.[0];
        let image = choice?.b64_json;

        // Large images are returned as a download URL instead of inline base64.
        if (!image && choice?.url) {
            const imageResult = await ctx.fetch(choice.url, { signal: ctx.signal });
            if (!imageResult.ok) {
                console.warn('NanoGPT image download failed.', imageResult.status);
                const err = new Error(`NanoGPT image download failed (${imageResult.status})`);
                ctx.inspection.failImage(err, 500);
                ctx.emit.error(err);
                return;
            }
            image = Buffer.from(await imageResult.arrayBuffer()).toString('base64');
        }

        if (!image) {
            console.warn('NanoGPT returned invalid data.');
            const err = new Error('NanoGPT returned invalid data');
            ctx.inspection.failImage(err, 500);
            ctx.emit.error(err);
            return;
        }

        ctx.inspection.completeImage({ format: 'jpg', data: image });

        const encoder = new TextEncoder();
        ctx.emit.chunk(encoder.encode(JSON.stringify({ image })));
        ctx.emit.end();
    } catch (error) {
        handleSdDispatchError(ctx, error);
    }
}
