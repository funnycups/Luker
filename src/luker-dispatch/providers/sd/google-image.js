// SPDX-License-Identifier: AGPL-3.0-or-later

import mime from 'mime-types';

import { createDispatchHttpError } from '../../context.js';
import { SECRET_KEYS, SecretResolutionError } from '../../../secrets/manager.js';
import { getGoogleApiConfig } from '../../../google/api-config.js';
import { loadReferenceInputs } from '../../../media-input-loader.js';
import { extractImageMeta } from '../../../request-inspector.js';
import { getConfigValue, isValidHostLabel } from '../../../util.js';
import { resolveEndpointMode } from '../../../util/upstream-endpoint.js';
import { formatReferenceCaption, handleSdDispatchError } from './sd-auth.js';

export function isGeminiNativeImageModel(model) {
    const m = String(model || '').trim().toLowerCase();
    return Boolean(m) && !/^imagen|^imagegeneration|^veo/i.test(m);
}

function normalizeGoogleDispatchBody(body = {}) {
    const reverseProxy = String(body.reverse_proxy || '').trim();
    const apiUrl = String(body.api_url || '').trim();
    const baseUrl = String(body.base_url || '').trim();
    const effectiveBaseUrl = apiUrl || baseUrl;
    if (!reverseProxy && effectiveBaseUrl && body.base_url !== effectiveBaseUrl) {
        return { ...body, base_url: effectiveBaseUrl };
    }
    return body;
}

async function buildGoogleDispatchTarget(ctx, model, endpoint) {
    const normalizedBody = normalizeGoogleDispatchBody(ctx.body || {});
    const useVertexAi = normalizedBody.api === 'vertexai';

    if (useVertexAi) {
        const region = normalizedBody.vertexai_region || 'us-central1';
        if (!isValidHostLabel(region)) {
            throw createDispatchHttpError('Vertex AI region is not valid.', 400);
        }
    }

    const fakeReq = {
        body: normalizedBody,
        user: { directories: ctx.user?.directories },
    };
    const cfg = await getGoogleApiConfig(fakeReq, model, endpoint, {
        signal: ctx.signal,
        fetchFn: ctx.fetch,
        readSecret: typeof ctx.secrets?.read === 'function'
            ? (secretKey) => ctx.secrets.read(secretKey)
            : undefined,
    });

    const { mode } = resolveEndpointMode(normalizedBody);
    const key = cfg.headers['x-goog-api-key']
        ?? (typeof cfg.headers.Authorization === 'string' ? cfg.headers.Authorization.replace(/^Bearer\s+/i, '') : '');
    if (!useVertexAi && mode === 'official' && !key) {
        throw new SecretResolutionError(
            400,
            'secret_missing',
            `No API key configured for ${SECRET_KEYS.MAKERSUITE}.`,
        );
    }

    return {
        url: cfg.url,
        headers: cfg.headers,
        key,
        isVertex: useVertexAi,
    };
}

export async function dispatchSdGoogleImage(ctx) {
    const body = ctx.body || {};
    const model = String(body.model || 'imagen-3.0-generate-002').trim();
    ctx.inspection.startImage(extractImageMeta('google', body));

    try {
        const loadedRefs = await loadReferenceInputs(ctx.user?.directories, body.references);
        const isGeminiNative = isGeminiNativeImageModel(model);

        if (!isGeminiNative && loadedRefs.length > 0) {
            throw createDispatchHttpError(`Google model "${model}" (:predict) does not support reference images. Switch to a Gemini native image model such as gemini-2.5-flash-image or gemini-3-pro-image.`, 400);
        }

        if (isGeminiNative) {
            const { url, headers, key } = await buildGoogleDispatchTarget(ctx, model, 'generateContent');
            const parts = [];
            for (const ref of loadedRefs) {
                parts.push({ text: formatReferenceCaption(ref) });
                parts.push({
                    inlineData: {
                        mimeType: ref.mimeType,
                        data: ref.base64,
                    },
                });
            }
            const promptText = body.negative_prompt
                ? `${String(body.prompt || '').trim()}\nAvoid: ${String(body.negative_prompt).trim()}`
                : String(body.prompt || '');
            parts.push({ text: promptText });

            const aspectRatio = String(body.aspect_ratio || '').trim();
            const rawImageSize = String(body.image_size || '').trim().toUpperCase();
            const imageSize = /^(?:1K|2K|4K)$/.test(rawImageSize) ? rawImageSize : '';
            const imageConfig = {};
            if (aspectRatio) imageConfig.aspectRatio = aspectRatio;
            if (imageSize) imageConfig.imageSize = imageSize;
            const requestBody = {
                contents: [{ role: 'user', parts }],
                generationConfig: {
                    responseModalities: ['TEXT', 'IMAGE'],
                    ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
                    ...(Number.isInteger(Number(body.seed)) && Number(body.seed) >= 0 ? { seed: Number(body.seed) } : {}),
                },
            };

            ctx.inspection.attach(url, key);
            const result = await ctx.fetch(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(requestBody),
                signal: ctx.signal,
            });
            ctx.emit.head({ status: result.status, headers: result.headers });

            if (!result.ok) {
                const errText = await result.text().catch(() => '');
                const err = new Error(`Google Gemini image generation failed (${result.status})`);
                ctx.inspection.failImage(err, result.status || 500);
                if (errText) ctx.emit.chunk(new TextEncoder().encode(errText));
                ctx.emit.end();
                return;
            }

            const data = await result.json();
            const candidateParts = data?.candidates?.[0]?.content?.parts || [];
            const inlinePart = candidateParts.find(p => p?.inlineData?.data || p?.inline_data?.data);
            const rawInline = inlinePart?.inlineData || inlinePart?.inline_data;
            if (!rawInline?.data) {
                throw new Error('No image inlineData returned by Gemini generateContent.');
            }
            const ext = mime.extension(rawInline.mimeType || rawInline.mime_type || 'image/png') || 'png';
            const format = ext === 'jpeg' ? 'jpg' : ext;
            ctx.inspection.completeImage({ format, data: rawInline.data });
            ctx.emit.chunk(new TextEncoder().encode(JSON.stringify({ image: rawInline.data, format })));
            ctx.emit.end();
            return;
        }

        const { url, headers, key, isVertex } = await buildGoogleDispatchTarget(ctx, model, 'predict');
        const isDeprecated = model.startsWith('imagegeneration');
        const personGeneration = getConfigValue('gemini.image.personGeneration', 'allow_adult');
        const rawImageSize = String(body.image_size || '').trim().toUpperCase();
        const sampleImageSize = /^imagen-4/i.test(model) && /^(?:1K|2K)$/.test(rawImageSize)
            ? rawImageSize
            : undefined;
        const requestBody = {
            instances: [{ prompt: String(body.prompt || '') }],
            parameters: {
                sampleCount: 1,
                seed: isVertex ? Number(body.seed ?? Math.floor(Math.random() * 1000000)) : undefined,
                enhancePrompt: isVertex ? Boolean(body.enhance ?? false) : undefined,
                negativePrompt: isVertex ? (body.negative_prompt || undefined) : undefined,
                aspectRatio: String(body.aspect_ratio || '1:1'),
                sampleImageSize,
                personGeneration: !isDeprecated && personGeneration ? personGeneration : undefined,
                language: isVertex ? 'auto' : undefined,
                safetySetting: !isDeprecated && isVertex ? 'block_only_high' : undefined,
                addWatermark: isVertex ? false : undefined,
                outputOptions: isVertex
                    ? {
                        mimeType: 'image/jpeg',
                        compressionQuality: 100,
                    }
                    : undefined,
            },
        };

        ctx.inspection.attach(url, key);
        const result = await ctx.fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(requestBody),
            signal: ctx.signal,
        });
        ctx.emit.head({ status: result.status, headers: result.headers });

        if (!result.ok) {
            const errText = await result.text().catch(() => '');
            const err = new Error(`Google Imagen generation failed (${result.status})`);
            ctx.inspection.failImage(err, result.status || 500);
            if (errText) ctx.emit.chunk(new TextEncoder().encode(errText));
            ctx.emit.end();
            return;
        }

        const data = await result.json();
        const prediction = data?.predictions?.[0];
        const imagePart = prediction?.bytesBase64Encoded;
        if (!imagePart) {
            throw new Error('No image data found in Google Imagen response.');
        }
        const rawExt = prediction?.mimeType ? mime.extension(prediction.mimeType) : '';
        const format = rawExt ? (rawExt === 'jpeg' ? 'jpg' : rawExt) : 'jpg';
        ctx.inspection.completeImage({ format, data: imagePart });
        ctx.emit.chunk(new TextEncoder().encode(JSON.stringify({ image: imagePart, format })));
        ctx.emit.end();
    } catch (error) {
        handleSdDispatchError(ctx, error);
    }
}
