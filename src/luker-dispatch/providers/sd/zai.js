// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from '../../logging.js';
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure dispatch for Z.AI images. Extracted from
// src/endpoints/stable-diffusion.js:1636-1717.
//
// Consumes a DispatchContext and emits chunk/end/error events; never
// touches Express request/response.
//
// Preserved from the legacy handler:
//   • Read API key from SECRET_KEYS.ZAI; missing key surfaces as an
//     error event (the legacy handler returned HTTP 400).
//   • POST to https://api.z.ai/api/paas/v4/images/generations with
//     `{prompt, model, quality, size}`.
//   • Response has `data[0].url`. The URL is validated with
//     `isValidUrl()` and its hostname MUST end with `.z.ai` OR
//     `.ufileos.com` — otherwise the response is rejected. This is the
//     Z.AI hostname whitelist and is a security guard, not a bug.
//   • Image is not always immediately available. The legacy handler
//     retries with a 1s delay up to 5 times on HTTP 404 before giving up.
//   • Derive format from URL pathname extension; default to 'png'.
//     Emit `{image, format}`.
//
// Fixed vs legacy:
//   • signal:ctx.signal threaded through all fetch calls — the legacy
//     handler ignored aborts.
//   • Inspection lifecycle added for consistency with other dispatches
//     (the legacy handler didn't call inspection helpers).
//   • Legacy code had a duplicate no-op `imageResponse` fetch outside
//     the retry loop; retained the retry-loop-only fetch for the same
//     wire behaviour without the redundant call.

import { attachDispatchHttpStatus } from '../../context.js';
import path from 'node:path';
import { isValidUrl } from '../../../util.js';
import { SECRET_KEYS } from '../../../secrets/manager.js';
import { extractImageMeta } from '../../../request-inspector.js';
import { abortableDelay } from '../../../endpoints/backends/model-list-probe-utils.js';
import { handleSdDispatchError, rejectUnsupportedReferences, resolveSdApiUrl, resolveSdSecret } from './sd-auth.js';

const DEFAULT_API_URL = 'https://api.z.ai/api/paas/v4/images/generations';
const IMAGE_FETCH_MAX_ATTEMPTS = 5;
const IMAGE_FETCH_RETRY_MS = 1000;

function resolveZaiImageUrl(rawApiUrl) {
    const trimmed = String(rawApiUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) return DEFAULT_API_URL;
    if (trimmed.endsWith('/images/generations')) return trimmed;
    const stripped = trimmed.replace(/\/chat\/completions$/i, '');
    return `${stripped}/images/generations`;
}

/**
 * @param {object} ctx DispatchContext
 * @returns {Promise<void>}
 */
export async function dispatchSdZai(ctx) {
    const body = ctx.body || {};
    ctx.inspection.startImage(extractImageMeta('zai', body));

    try {
        rejectUnsupportedReferences('Z.AI', body.references);
    } catch (err) {
        const tagged = attachDispatchHttpStatus(err, 400);
        ctx.inspection.failImage(tagged, tagged.status);
        ctx.emit.error(tagged);
        return;
    }

    let key;
    try {
        key = resolveSdSecret(ctx, [SECRET_KEYS.ZAI]);
    } catch (err) {
        console.warn('Z.AI key not found.');
        const tagged = attachDispatchHttpStatus(err, 400);
        ctx.inspection.failImage(tagged, tagged.status);
        ctx.emit.error(tagged);
        return;
    }

    try {
        const apiUrl = resolveZaiImageUrl(resolveSdApiUrl(body));
        console.debug('Z.AI image request:', body);

        ctx.inspection.attach(apiUrl, key);
        const generateResponse = await ctx.fetch(apiUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(key ? { 'Authorization': `Bearer ${key}` } : {}),
            },
            body: JSON.stringify({
                prompt: body.prompt,
                model: body.model,
                quality: body.quality,
                size: body.size,
            }),
            signal: ctx.signal,
        });

        // Architectural contract: every dispatch emits a single head frame
        // immediately after the upstream fetch resolves, regardless of
        // status. The WebSocket delivery layer (ws-delivery) uses head to
        // release the client-side `await headPromise`; without it the
        // client hangs on subscribe races with setImmediate dispatch.
        // Only the initial generate fetch emits head; the CDN
        // image-download retries below are internal.
        ctx.emit.head({ status: generateResponse.status, headers: generateResponse.headers });

        if (!generateResponse.ok) {
            const text = await generateResponse.text().catch(() => '');
            console.warn('Z.AI returned an error.', text);
            const err = new Error('Z.AI returned an error');
            ctx.inspection.failImage(err, generateResponse.status ?? 500);
            // Surface upstream status + body to the client via chunk + end.
            if (text) {
                ctx.emit.chunk(new TextEncoder().encode(text));
            }
            ctx.emit.end();
            return;
        }

        /** @type {any} */
        const data = await generateResponse.json();
        console.debug('Z.AI image response:', data);

        const urlString = String(data?.data?.[0]?.url ?? '');
        if (!urlString || !isValidUrl(urlString)) {
            console.warn('Z.AI returned an invalid image URL.');
            const err = new Error('Z.AI returned an invalid image URL');
            ctx.inspection.failImage(err, 500);
            ctx.emit.error(err);
            return;
        }

        const url = new URL(urlString);
        if (!url.hostname.endsWith('.z.ai') && !url.hostname.endsWith('.ufileos.com')) {
            console.warn('Z.AI returned a URL with an unrecognized hostname.');
            const err = new Error('Z.AI returned a URL with an unrecognized hostname');
            ctx.inspection.failImage(err, 500);
            ctx.emit.error(err);
            return;
        }

        for (let attempt = 0; attempt < IMAGE_FETCH_MAX_ATTEMPTS; attempt++) {
            if (ctx.signal.aborted) throw new Error('Aborted');
            const imageResponse = await ctx.fetch(url, { signal: ctx.signal });
            if (!imageResponse.ok) {
                if (imageResponse.status === 404) {
                    console.info('Z.AI image not found yet, retrying...', { attempt: attempt + 1 });
                    await abortableDelay(IMAGE_FETCH_RETRY_MS, ctx.signal);
                    continue;
                }
                console.warn('Z.AI image fetch returned an error. Status:', imageResponse.status, imageResponse.statusText);
                const err = new Error('Z.AI image fetch returned an error');
                ctx.inspection.failImage(err, 500);
                ctx.emit.error(err);
                return;
            }

            const buffer = await imageResponse.arrayBuffer();
            const image = Buffer.from(buffer).toString('base64');
            const format = path.extname(url.pathname).substring(1).toLowerCase() || 'png';

            ctx.inspection.completeImage({ format, data: image });
            const encoder = new TextEncoder();
            ctx.emit.chunk(encoder.encode(JSON.stringify({ image, format })));
            ctx.emit.end();
            return;
        }

        console.warn('Z.AI image was not available after multiple attempts.');
        const err = new Error('Z.AI image was not available after multiple attempts');
        ctx.inspection.failImage(err, 500);
        ctx.emit.error(err);
    } catch (error) {
        handleSdDispatchError(ctx, error);
    }
}
