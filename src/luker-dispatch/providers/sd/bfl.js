// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from '../../logging.js';
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure dispatch for Black Forest Labs (Flux). Extracted from
// src/endpoints/stable-diffusion.js:1221-1336.
//
// Consumes a DispatchContext and emits chunk/end/error events; never
// touches Express request/response.
//
// Preserved from the legacy handler:
//   • Read API key from SECRET_KEYS.BFL; missing key surfaces as an
//     error event (the legacy handler returned HTTP 400).
//   • POST task to `https://api.bfl.ai/v1/${body.model}` with the
//     x-key header, safety_tolerance=6, output_format=jpeg.
//   • Model-name suffix rewrites the payload:
//       -ultra    → drops steps/guidance/width/height/prompt_upsampling,
//                   adds aspect_ratio computed from width/height
//                   (clamped to the [9/21, 21/9] range).
//       -pro-1.1  → drops steps/guidance only.
//   • Poll the task's `polling_url` (or `https://api.bfl.ai/v1/get_result?id=${id}`)
//     every 2500ms with the x-key header for up to MAX_ATTEMPTS=100 attempts.
//     status='Pending' → continue; status='Ready' → fetch sample URL
//     and emit `{image:<b64>}`; any other status throws.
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

function isOfficialBflHost(hostname) {
    return hostname === 'bfl.ai' || hostname.endsWith('.bfl.ai');
}

function isTrustedBflPollingHost(targetHostname, endpointHostname) {
    return isOfficialBflHost(endpointHostname) && isOfficialBflHost(targetHostname);
}
import { handleSdDispatchError, resolveSdApiUrl, resolveSdSecret } from './sd-auth.js';

const POLL_INTERVAL_MS = 2500;
const DEFAULT_BFL_BASE_URL = 'https://api.bfl.ai/v1';

function getClosestAspectRatio(width, height) {
    const minAspect = 9 / 21;
    const maxAspect = 21 / 9;
    const currentAspect = width / height;

    const gcd = (a, b) => b === 0 ? a : gcd(b, a % b);
    const simplifyRatio = (w, h) => {
        const divisor = gcd(w, h);
        return `${w / divisor}:${h / divisor}`;
    };

    if (currentAspect < minAspect) {
        const adjustedHeight = Math.round(width / minAspect);
        return simplifyRatio(width, adjustedHeight);
    } else if (currentAspect > maxAspect) {
        const adjustedWidth = Math.round(height * maxAspect);
        return simplifyRatio(adjustedWidth, height);
    } else {
        return simplifyRatio(width, height);
    }
}

/**
 * @param {object} ctx DispatchContext
 * @param {{ pollIntervalMs?: number }} [options]
 * @returns {Promise<void>}
 */
export async function dispatchSdBfl(ctx, { pollIntervalMs = POLL_INTERVAL_MS } = {}) {
    const body = ctx.body || {};
    ctx.inspection.startImage(extractImageMeta('bfl', body));

    const customApiUrl = resolveSdApiUrl(body);
    let key = '';
    try {
        key = resolveSdSecret(ctx, [SECRET_KEYS.BFL], { allowEmpty: Boolean(customApiUrl) });
    } catch (err) {
        console.warn('BFL key not found.');
        const tagged = attachDispatchHttpStatus(err, 400);
        ctx.inspection.failImage(tagged, tagged.status);
        ctx.emit.error(tagged);
        return;
    }
    if (!key && !customApiUrl) {
        console.warn('BFL key not found.');
        const err = createDispatchHttpError('BFL key not found', 400);
        ctx.inspection.failImage(err, 400);
        ctx.emit.error(err);
        return;
    }

    try {
        const requestBody = {
            prompt: body.prompt,
            steps: body.steps,
            guidance: body.guidance,
            width: body.width,
            height: body.height,
            prompt_upsampling: body.prompt_upsampling,
            seed: body.seed ?? null,
            safety_tolerance: 6,
            output_format: 'jpeg',
        };

        if (String(body.model).endsWith('-ultra')) {
            const explicitAspectRatio = String(body.aspect_ratio || '').trim();
            requestBody.aspect_ratio = explicitAspectRatio || getClosestAspectRatio(body.width, body.height);
            delete requestBody.steps;
            delete requestBody.guidance;
            delete requestBody.width;
            delete requestBody.height;
            delete requestBody.prompt_upsampling;
        }

        if (String(body.model).endsWith('-pro-1.1')) {
            delete requestBody.steps;
            delete requestBody.guidance;
        }

        console.debug('BFL request:', requestBody);

        const baseUrl = customApiUrl ? trimTrailingSlash(customApiUrl) : DEFAULT_BFL_BASE_URL;
        const bflUrl = `${baseUrl}/${body.model}`;
        const authHeaders = key ? { 'x-key': key } : {};
        ctx.inspection.attach(bflUrl, key);
        const result = await ctx.fetch(bflUrl, {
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
        // Only the initial task-submit fetch emits head; the subsequent
        // status-poll and image-download fetches are internal.
        ctx.emit.head({ status: result.status, headers: result.headers });

        if (!result.ok) {
            const text = await result.text().catch(() => '');
            console.warn('BFL returned an error.', text);
            const err = new Error('BFL returned an error');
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
        const { id } = taskData;
        const pollingUrl = taskData.polling_url ?? `${baseUrl}/get_result?id=${id}`;

        while (true) {
            await abortableDelay(pollIntervalMs, ctx.signal);

            // The bfl.ai API requires authentication on the polling request as well;
            // scope auth headers to same-host or official *.bfl.ai regional hosts and guard cross-host SSRF.
            const statusResult = await fetchGeneratedMediaResponse(pollingUrl, bflUrl, ctx, {
                sameHostHeaders: authHeaders,
                isTrustedAuthHost: isTrustedBflPollingHost,
            });

            if (!statusResult.ok) {
                const text = await statusResult.text().catch(() => '');
                console.warn('BFL returned an error.', text);
                const err = new Error('BFL returned an error');
                ctx.inspection.failImage(err, 500);
                ctx.emit.error(err);
                return;
            }

            /** @type {any} */
            const statusData = await statusResult.json();

            if (statusData?.status === 'Pending') continue;

            if (statusData?.status === 'Ready') {
                const { sample } = statusData.result;
                const buffer = await downloadGeneratedImageBuffer(sample, bflUrl, ctx);
                const image = buffer.toString('base64');
                ctx.inspection.completeImage({ format: 'jpeg', data: image });

                const encoder = new TextEncoder();
                ctx.emit.chunk(encoder.encode(JSON.stringify({ image })));
                ctx.emit.end();
                return;
            }

            throw new Error('BFL failed to generate image.', { cause: statusData });
        }
    } catch (error) {
        handleSdDispatchError(ctx, error, 'BFL');
    }
}
