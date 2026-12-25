// SPDX-License-Identifier: AGPL-3.0-or-later
import { dispatchLog as console } from '../../logging.js';
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure dispatch for AI/ML API images. Extracted from
// src/endpoints/stable-diffusion.js:1593-1632.
//
// Consumes a DispatchContext and emits chunk/end/error events; never
// touches Express request/response.
//
// Preserved from the legacy handler:
//   • Read API key from SECRET_KEYS.AIMLAPI; missing key surfaces as
//     an error event (the legacy handler returned HTTP 400).
//   • Forward request body verbatim to
//     https://api.aimlapi.com/v1/images/generations with AIMLAPI_HEADERS.
//   • Response may return `data.images[0]` OR `data.data[0]`. The image
//     object may contain any of: b64_json, base64, url. When only `url`
//     is present, fetch and base64-encode.
//   • Emit `{format:'png', data:<base64>}` as JSON.
//
// URL note:
//   • The client posts to `/api/sd/aimlapi/generate-image`, NOT `/generate`
//     like the other SD providers. The router mount and PROXY_PATTERNS
//     must reflect this asymmetry.
//
// Fixed vs legacy:
//   • signal:ctx.signal threaded through both upstream POST and the
//     follow-up image fetch — the legacy handler ignored aborts.
//   • Inspection lifecycle (startImage/completeImage/failImage) was
//     absent in the legacy handler and is added here for consistency
//     with the other 11 orphan dispatches.

import { attachDispatchHttpStatus } from '../../context.js';
import { AIMLAPI_HEADERS } from '../../../constants.js';
import { SECRET_KEYS } from '../../../secrets/manager.js';
import { extractImageMeta } from '../../../request-inspector.js';
import { downloadGeneratedImageBuffer } from './download-image.js';
import {
    buildSdAuthHeaders,
    handleSdDispatchError,
    normalizeImagesBaseUrl,
    rejectUnsupportedReferences,
    resolveSdApiUrl,
    resolveSdSecret,
    stripInternalSdDispatchFields,
} from './sd-auth.js';

const DEFAULT_BASE_URL = 'https://api.aimlapi.com/v1';

/**
 * @param {object} ctx DispatchContext
 * @returns {Promise<void>}
 */
export async function dispatchSdAimlapi(ctx) {
    const body = ctx.body || {};
    ctx.inspection.startImage(extractImageMeta('aimlapi', body));

    try {
        rejectUnsupportedReferences('AI/ML API', body.references);
    } catch (err) {
        const tagged = attachDispatchHttpStatus(err, 400);
        ctx.inspection.failImage(tagged, tagged.status);
        ctx.emit.error(tagged);
        return;
    }

    const customApiUrl = resolveSdApiUrl(body);
    let key;
    try {
        key = resolveSdSecret(ctx, [SECRET_KEYS.AIMLAPI], { allowEmpty: Boolean(customApiUrl) });
    } catch (err) {
        console.warn('AI/ML API key not found.');
        const tagged = attachDispatchHttpStatus(err, 400);
        ctx.inspection.failImage(tagged, tagged.status);
        ctx.emit.error(tagged);
        return;
    }

    try {
        const apiUrl = `${normalizeImagesBaseUrl(resolveSdApiUrl(body), DEFAULT_BASE_URL)}/images/generations`;
        const outgoing = stripInternalSdDispatchFields(body);
        console.debug('AI/ML API image request:', outgoing);

        ctx.inspection.attach(apiUrl, key);
        const apiRes = await ctx.fetch(apiUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...buildSdAuthHeaders(ctx, key),
                ...AIMLAPI_HEADERS,
            },
            body: JSON.stringify(outgoing),
            signal: ctx.signal,
        });

        // Architectural contract: every dispatch emits a single head frame
        // immediately after the upstream fetch resolves, regardless of
        // status. The WebSocket delivery layer (ws-delivery) uses head to
        // release the client-side `await headPromise`; without it the
        // client hangs on subscribe races with setImmediate dispatch.
        ctx.emit.head({ status: apiRes.status, headers: apiRes.headers });

        if (!apiRes.ok) {
            const errText = await apiRes.text().catch(() => '');
            const err = new Error('AI/ML API returned an error');
            err.cause = errText;
            ctx.inspection.failImage(err, apiRes.status ?? 500);
            // Surface upstream status + body to the client via chunk + end.
            if (errText) {
                ctx.emit.chunk(new TextEncoder().encode(errText));
            }
            ctx.emit.end();
            return;
        }

        /** @type {any} */
        const data = await apiRes.json();
        const imgObj = Array.isArray(data.images) ? data.images[0] : data.data?.[0];
        if (!imgObj) {
            const err = new Error('No image returned');
            ctx.inspection.failImage(err, 500);
            ctx.emit.error(err);
            return;
        }

        let base64;
        if (imgObj.b64_json || imgObj.base64) {
            base64 = imgObj.b64_json || imgObj.base64;
        } else if (imgObj.url) {
            const buffer = await downloadGeneratedImageBuffer(imgObj.url, apiUrl, ctx);
            base64 = buffer.toString('base64');
        } else {
            throw new Error('Unsupported image format');
        }

        ctx.inspection.completeImage({ format: 'png', data: base64 });

        const encoder = new TextEncoder();
        ctx.emit.chunk(encoder.encode(JSON.stringify({ format: 'png', data: base64 })));
        ctx.emit.end();
    } catch (error) {
        handleSdDispatchError(ctx, error, 'AI/ML API');
    }
}
