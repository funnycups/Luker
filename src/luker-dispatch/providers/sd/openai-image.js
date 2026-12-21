// SPDX-License-Identifier: AGPL-3.0-or-later

import { createDispatchHttpError } from '../../context.js';
import { parseRequestedSecretId, SECRET_KEYS } from '../../../secrets/manager.js';
import { loadReferenceInputs } from '../../../media-input-loader.js';
import { extractImageMeta } from '../../../request-inspector.js';
import { downloadGeneratedImageBuffer } from './download-image.js';
import {
    buildMultipartImageEditsPayload,
    handleSdDispatchError,
    normalizeImagesBaseUrl,
    resolveSdApiUrl,
    resolveSdSecret,
    stripInternalSdDispatchFields,
} from './sd-auth.js';

const DEFAULT_OPENAI_BASE = 'https://api.openai.com/v1';

export async function dispatchSdOpenaiImage(ctx) {
    const body = ctx.body || {};
    ctx.inspection.startImage(extractImageMeta('openai', body));

    try {
        const customApiUrl = resolveSdApiUrl(body);
        const primaryKeys = parseRequestedSecretId(ctx)
            ? [SECRET_KEYS.OPENAI, SECRET_KEYS.OPENAI_RESPONSES]
            : [SECRET_KEYS.OPENAI];
        const key = resolveSdSecret(ctx, primaryKeys, { allowEmpty: Boolean(customApiUrl) });
        const loadedRefs = await loadReferenceInputs(ctx.user?.directories, body.references);
        const baseUrl = normalizeImagesBaseUrl(customApiUrl, DEFAULT_OPENAI_BASE);
        const model = String(body.model || '').trim();

        let targetUrl;
        let fetchOptions;

        if (loadedRefs.length > 0) {
            if (/dall-e-3/i.test(model)) {
                throw createDispatchHttpError(`OpenAI model "${model}" does not support reference image edits. Select gpt-image-1 or gpt-image-2.`, 400);
            }
            targetUrl = `${baseUrl}/images/edits`;
            const isDalle2 = /dall-e-2/i.test(model);
            if (isDalle2 && loadedRefs.length > 1) {
                throw createDispatchHttpError(`OpenAI model "${model}" supports at most 1 reference image.`, 400);
            }
            const multipart = buildMultipartImageEditsPayload({
                fields: {
                    model,
                    prompt: body.prompt,
                    size: body.size,
                    n: body.n ?? 1,
                    quality: body.quality,
                    response_format: body.response_format,
                },
                loadedRefs,
                singleField: isDalle2,
            });
            fetchOptions = {
                method: 'POST',
                headers: {
                    ...multipart.headers,
                    ...(key ? { 'Authorization': `Bearer ${key}` } : {}),
                },
                body: multipart.body,
                signal: ctx.signal,
            };
        } else {
            targetUrl = `${baseUrl}/images/generations`;
            const cleanBody = stripInternalSdDispatchFields(body);
            fetchOptions = {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(key ? { 'Authorization': `Bearer ${key}` } : {}),
                },
                body: JSON.stringify(cleanBody),
                signal: ctx.signal,
            };
        }

        ctx.inspection.attach(targetUrl, key);
        const result = await ctx.fetch(targetUrl, fetchOptions);
        ctx.emit.head({ status: result.status, headers: result.headers });

        if (!result.ok) {
            const text = await result.text().catch(() => '');
            const err = new Error(`OpenAI image generation failed (${result.status})`);
            ctx.inspection.failImage(err, result.status || 500);
            if (text) {
                ctx.emit.chunk(new TextEncoder().encode(text));
            }
            ctx.emit.end();
            return;
        }

        const data = await result.json();
        const firstItem = data?.data?.[0];
        if (firstItem && !firstItem.b64_json && typeof firstItem.url === 'string') {
            const imgBuffer = await downloadGeneratedImageBuffer(firstItem.url, targetUrl, ctx);
            firstItem.b64_json = imgBuffer.toString('base64');
        }

        const b64 = String(firstItem?.b64_json || '');
        if (!b64) {
            throw new Error('OpenAI image response did not include b64_json data.');
        }

        ctx.inspection.completeImage({ format: 'png', data: b64 });
        ctx.emit.chunk(new TextEncoder().encode(JSON.stringify(data)));
        ctx.emit.end();
    } catch (error) {
        handleSdDispatchError(ctx, error);
    }
}
