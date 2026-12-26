// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from '../../logging.js';
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure dispatch for fal.ai. Extracted from
// src/endpoints/stable-diffusion.js:1388-1486.
//
// Consumes a DispatchContext and emits chunk/end/error events; never
// touches Express request/response.
//
// Preserved from the legacy handler:
//   • Read API key from SECRET_KEYS.FALAI; missing key surfaces as an
//     error event (the legacy handler returned HTTP 400).
//   • POST task to `https://queue.fal.run/fal-ai/${body.model}` with
//     the `Key ${key}` scheme (fal.ai uses this instead of Bearer),
//     enable_safety_checker=false, safety_tolerance=6.
//   • Poll `status_url` every 2500ms up to MAX_ATTEMPTS=100:
//       IN_QUEUE / IN_PROGRESS → continue
//       COMPLETED              → fetch response_url; if resultData.detail
//                                is set throw its first entry; otherwise
//                                fetch images[0].url with the same key
//                                and emit `{image:<b64>}`.
//       other                  → throw with statusData as cause.
//
// Fixed vs legacy:
//   • signal:ctx.signal threaded through all fetch calls — the legacy
//     handler ignored aborts.

import { attachDispatchHttpStatus, createDispatchHttpError } from '../../context.js';
import { trimTrailingSlash } from '../../../util.js';
import { SECRET_KEYS } from '../../../secrets/manager.js';
import { extractImageMeta } from '../../../request-inspector.js';
import { abortableDelay } from '../../../endpoints/backends/model-list-probe-utils.js';
import { downloadGeneratedImageBuffer, fetchGeneratedMediaResponse } from './download-image.js';

function isOfficialFalHost(hostname) {
    return hostname === 'fal.run' || hostname.endsWith('.fal.run');
}

function isTrustedFalQueueHost(targetHostname, endpointHostname) {
    return isOfficialFalHost(endpointHostname) && isOfficialFalHost(targetHostname);
}
import { handleSdDispatchError, resolveSdApiUrl, resolveSdSecret } from './sd-auth.js';

const POLL_INTERVAL_MS = 2500;
const DEFAULT_FALAI_BASE_URL = 'https://queue.fal.run/fal-ai';

/**
 * @param {object} ctx DispatchContext
 * @param {{ pollIntervalMs?: number }} [options]
 * @returns {Promise<void>}
 */
export async function dispatchSdFalai(ctx, { pollIntervalMs = POLL_INTERVAL_MS } = {}) {
    const body = ctx.body || {};
    ctx.inspection.startImage(extractImageMeta('falai', body));

    const customApiUrl = resolveSdApiUrl(body);
    let key = '';
    try {
        key = resolveSdSecret(ctx, [SECRET_KEYS.FALAI], { allowEmpty: Boolean(customApiUrl) });
    } catch (err) {
        console.warn('FAL.AI key not found.');
        const tagged = attachDispatchHttpStatus(err, 400);
        ctx.inspection.failImage(tagged, tagged.status);
        ctx.emit.error(tagged);
        return;
    }
    if (!key && !customApiUrl) {
        console.warn('FAL.AI key not found.');
        const err = createDispatchHttpError('FAL.AI key not found', 400);
        ctx.inspection.failImage(err, 400);
        ctx.emit.error(err);
        return;
    }

    try {
        const requestBody = {
            prompt: body.prompt,
            image_size: { width: body.width, height: body.height },
            num_inference_steps: body.steps,
            seed: body.seed ?? null,
            guidance_scale: body.guidance,
            enable_safety_checker: false,
            safety_tolerance: 6,
        };

        console.debug('FAL.AI request:', requestBody);

        const baseUrl = customApiUrl ? trimTrailingSlash(customApiUrl) : DEFAULT_FALAI_BASE_URL;
        const falaiUrl = `${baseUrl}/${body.model}`;
        const authHeaders = key ? { 'Authorization': `Key ${key}` } : {};
        ctx.inspection.attach(falaiUrl, key);
        const result = await ctx.fetch(falaiUrl, {
            method: 'POST',
            body: JSON.stringify(requestBody),
            headers: {
                'Content-Type': 'application/json',
                ...authHeaders,
            },
            signal: ctx.signal,
        });

        // Architectural contract: every dispatch emits a single head frame
        // immediately after the upstream fetch resolves, regardless of
        // status. The WebSocket delivery layer (ws-delivery) uses head to
        // release the client-side `await headPromise`; without it the
        // client hangs on subscribe races with setImmediate dispatch.
        // Only the initial queue-submit fetch emits head; the status
        // poll, response-URL fetch, and CDN image-download below are
        // internal.
        ctx.emit.head({ status: result.status, headers: result.headers });

        if (!result.ok) {
            const text = await result.text().catch(() => '');
            console.warn('FAL.AI returned an error.', text);
            const err = new Error('FAL.AI returned an error');
            ctx.inspection.failImage(err, result.status ?? 500);
            // Surface upstream status + body to the client via chunk + end.
            if (text) {
                ctx.emit.chunk(new TextEncoder().encode(text));
            }
            ctx.emit.end();
            return;
        }

        /** @type {any} */
        const taskData = await result.json();
        const { status_url } = taskData;

        while (true) {
            await abortableDelay(pollIntervalMs, ctx.signal);

            const statusResult = await fetchGeneratedMediaResponse(status_url, falaiUrl, ctx, {
                sameHostHeaders: authHeaders,
                isTrustedAuthHost: isTrustedFalQueueHost,
            });

            if (!statusResult.ok) {
                const text = await statusResult.text().catch(() => '');
                console.warn('FAL.AI returned an error.', text);
                const err = new Error('FAL.AI returned an error');
                ctx.inspection.failImage(err, 500);
                ctx.emit.error(err);
                return;
            }

            /** @type {any} */
            const statusData = await statusResult.json();

            if (statusData?.status === 'IN_QUEUE' || statusData?.status === 'IN_PROGRESS') continue;

            if (statusData?.status === 'COMPLETED') {
                const resultFetch = await fetchGeneratedMediaResponse(statusData?.response_url, falaiUrl, ctx, {
                    method: 'GET',
                    sameHostHeaders: authHeaders,
                    isTrustedAuthHost: isTrustedFalQueueHost,
                });
                /** @type {any} */
                const resultData = await resultFetch.json();

                if (resultData.detail !== null && resultData.detail !== undefined) {
                    throw new Error('FAL.AI failed to generate image.', {
                        cause: `${resultData.detail[0].loc[1]}: ${resultData.detail[0].msg}`,
                    });
                }

                const imageUrl = resultData?.images?.[0]?.url;
                const buffer = await downloadGeneratedImageBuffer(imageUrl, falaiUrl, ctx, {
                    sameHostHeaders: authHeaders,
                });
                const image = buffer.toString('base64');
                ctx.inspection.completeImage({ format: 'jpg', data: image });

                const encoder = new TextEncoder();
                ctx.emit.chunk(encoder.encode(JSON.stringify({ image })));
                ctx.emit.end();
                return;
            }

            throw new Error('FAL.AI failed to generate image.', { cause: statusData });
        }
    } catch (error) {
        handleSdDispatchError(ctx, error, 'FAL.AI');
    }
}
