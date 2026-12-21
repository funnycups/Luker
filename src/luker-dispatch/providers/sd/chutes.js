// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from '../../logging.js';
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure dispatch for Chutes images. Extracted from
// src/endpoints/stable-diffusion.js:1081-1130.
//
// Consumes a DispatchContext and emits chunk/end/error events; never
// touches Express request/response.
//
// Preserved from the legacy handler:
//   • Read API key from SECRET_KEYS.CHUTES; missing key surfaces as an
//     error event (the legacy handler returned HTTP 400).
//   • POST to https://image.chutes.ai/generate with defaulted params
//     (guidance_scale=7, width=1024, height=1024, num_inference_steps=10).
//   • Response body is raw image bytes; emit `{image: <base64>}`.
//
// Fixed vs legacy:
//   • signal:ctx.signal threaded through the upstream POST — the legacy
//     handler ignored aborts.

import { attachDispatchHttpStatus } from '../../context.js';
import { SECRET_KEYS } from '../../../secrets/manager.js';
import { extractImageMeta } from '../../../request-inspector.js';
import { handleSdDispatchError, rejectUnsupportedReferences, resolveSdApiUrl, resolveSdSecret } from './sd-auth.js';

const DEFAULT_API_URL = 'https://image.chutes.ai/generate';

function resolveChutesUrl(rawApiUrl) {
    const trimmed = String(rawApiUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) return DEFAULT_API_URL;
    if (/https?:\/\/llm\.chutes\.ai\b/i.test(trimmed)) {
        return DEFAULT_API_URL;
    }
    return trimmed.endsWith('/generate') ? trimmed : `${trimmed}/generate`;
}

/**
 * @param {object} ctx DispatchContext
 * @returns {Promise<void>}
 */
export async function dispatchSdChutes(ctx) {
    const body = ctx.body || {};
    ctx.inspection.startImage(extractImageMeta('chutes', body));

    try {
        rejectUnsupportedReferences('Chutes', body.references);
    } catch (err) {
        const tagged = attachDispatchHttpStatus(err, 400);
        ctx.inspection.failImage(tagged, tagged.status);
        ctx.emit.error(tagged);
        return;
    }

    const customApiUrl = resolveSdApiUrl(body);
    let key;
    try {
        key = resolveSdSecret(ctx, [SECRET_KEYS.CHUTES], { allowEmpty: Boolean(customApiUrl) });
    } catch (err) {
        console.warn('Chutes key not found.');
        const tagged = attachDispatchHttpStatus(err, 400);
        ctx.inspection.failImage(tagged, tagged.status);
        ctx.emit.error(tagged);
        return;
    }

    try {
        const apiUrl = resolveChutesUrl(resolveSdApiUrl(body));
        const bodyParams = {
            model: body.model,
            prompt: body.prompt,
            negative_prompt: body.negative_prompt,
            guidance_scale: body.guidance_scale || 7.0,
            width: body.width || 1024,
            height: body.height || 1024,
            num_inference_steps: body.steps || 10,
        };

        console.debug('Chutes request:', bodyParams);

        ctx.inspection.attach(apiUrl, key);
        const result = await ctx.fetch(apiUrl, {
            method: 'POST',
            headers: {
                ...(key ? { 'Authorization': `Bearer ${key}` } : {}),
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(bodyParams),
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
            console.warn('Chutes returned an error:', text);
            const err = new Error('Chutes returned an error');
            ctx.inspection.failImage(err, result.status ?? 500);
            // Surface upstream status + body to the client via chunk + end.
            if (text) {
                ctx.emit.chunk(new TextEncoder().encode(text));
            }
            ctx.emit.end();
            return;
        }

        const buffer = await result.arrayBuffer();
        const base64 = Buffer.from(buffer).toString('base64');

        ctx.inspection.completeImage({ format: 'jpg', data: base64 });

        const encoder = new TextEncoder();
        ctx.emit.chunk(encoder.encode(JSON.stringify({ image: base64 })));
        ctx.emit.end();
    } catch (error) {
        handleSdDispatchError(ctx, error);
    }
}
