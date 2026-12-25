// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure dispatch for MiniMax image generation (/v1/image_generation).
// Consumes a DispatchContext and emits head/chunk/end/error events; never
// touches Express request/response.

import { dispatchLog as console } from '../../logging.js';
import { attachDispatchHttpStatus } from '../../context.js';
import { MINIMAX_ENDPOINT } from '../../../constants.js';
import { SECRET_KEYS } from '../../../secrets/manager.js';
import { extractImageMeta } from '../../../request-inspector.js';
import {
    buildSdAuthHeaders,
    handleSdDispatchError,
    rejectUnsupportedReferences,
    resolveSdApiUrl,
    resolveSdSecret,
} from './sd-auth.js';

function resolveMinimaxImageUrl(body) {
    const customUrl = resolveSdApiUrl(body).replace(/\/+$/, '');
    if (customUrl) {
        if (customUrl.endsWith('/image_generation')) return customUrl;
        const stripped = customUrl.replace(/\/chat\/completions$/i, '');
        if (/\/v\d+$/i.test(stripped)) return `${stripped}/image_generation`;
        return `${stripped}/v1/image_generation`;
    }
    const apiHost = body.minimax_endpoint === MINIMAX_ENDPOINT.CN
        ? 'https://api.minimaxi.com'
        : 'https://api.minimax.io';
    return `${apiHost}/v1/image_generation`;
}

/**
 * @param {object} ctx DispatchContext
 * @returns {Promise<void>}
 */
export async function dispatchSdMinimax(ctx) {
    const body = ctx.body || {};
    ctx.inspection.startImage(extractImageMeta('minimax', body));

    try {
        rejectUnsupportedReferences('MiniMax', body.references);
    } catch (err) {
        const tagged = attachDispatchHttpStatus(err, 400);
        ctx.inspection.failImage(tagged, tagged.status);
        ctx.emit.error(tagged);
        return;
    }

    const customApiUrl = resolveSdApiUrl(body);
    let key;
    try {
        key = resolveSdSecret(ctx, [SECRET_KEYS.MINIMAX], { allowEmpty: Boolean(customApiUrl) });
    } catch (err) {
        console.warn('MiniMax key not found.');
        const tagged = attachDispatchHttpStatus(err, 400);
        ctx.inspection.failImage(tagged, tagged.status);
        ctx.emit.error(tagged);
        return;
    }

    try {
        /** @type {Record<string, any>} */
        const outgoing = {
            model: body.model,
            prompt: body.prompt,
            aspect_ratio: body.aspect_ratio,
            response_format: 'base64',
            n: 1,
            prompt_optimizer: !!body.prompt_optimizer,
        };

        if (Number.isInteger(body.seed) && body.seed >= 0) {
            outgoing.seed = body.seed;
        }

        if (body.model === 'image-01-live' && body.style_type) {
            outgoing.style = {
                style_type: body.style_type,
                style_weight: 0.8,
            };
        }

        const apiUrl = resolveMinimaxImageUrl(body);
        console.debug('MiniMax request:', outgoing);

        ctx.inspection.attach(apiUrl, key);
        const result = await ctx.fetch(apiUrl, {
            method: 'POST',
            headers: {
                ...buildSdAuthHeaders(ctx, key),
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(outgoing),
            signal: ctx.signal,
        });

        const rawText = await result.text().catch(() => '');
        /** @type {any} */
        let data = {};
        try {
            data = rawText ? JSON.parse(rawText) : {};
        } catch {
            data = {};
        }

        if (!result.ok || (data?.base_resp && data.base_resp.status_code !== 0)) {
            const message = data?.base_resp?.status_msg
                || data?.message
                || rawText
                || `HTTP ${result.status}`;
            console.error('MiniMax error:', message);
            const status = result.ok ? 500 : result.status;
            ctx.emit.head({ status, headers: { 'content-type': 'application/json' } });
            ctx.inspection.failImage(new Error(String(message)), status);
            ctx.emit.chunk(new TextEncoder().encode(JSON.stringify({ error: message })));
            ctx.emit.end();
            return;
        }

        const image = data?.data?.image_base64?.[0];
        if (!image) {
            const message = 'MiniMax did not return image data.';
            ctx.emit.head({ status: 500, headers: { 'content-type': 'application/json' } });
            ctx.inspection.failImage(new Error(message), 500);
            ctx.emit.chunk(new TextEncoder().encode(JSON.stringify({ error: message })));
            ctx.emit.end();
            return;
        }

        ctx.emit.head({ status: result.status, headers: result.headers });
        ctx.inspection.completeImage({ format: 'jpeg', data: image });
        ctx.emit.chunk(new TextEncoder().encode(JSON.stringify({ image, format: 'jpeg' })));
        ctx.emit.end();
    } catch (error) {
        handleSdDispatchError(ctx, error, 'MiniMax');
    }
}
