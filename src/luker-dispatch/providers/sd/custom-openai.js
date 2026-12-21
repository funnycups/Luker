// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Pure dispatch for Custom OpenAI-compatible image generation (/v1/images/generations).
// Consumes a DispatchContext and emits head/chunk/end/error events; never
// touches Express request/response.

import { Buffer } from 'node:buffer';
import rawFetch from 'node-fetch';
import urlJoin from 'url-join';

import { dispatchLog as console } from '../../logging.js';
import { attachDispatchHttpStatus, createDispatchHttpError } from '../../context.js';
import { SECRET_KEYS } from '../../../secrets/manager.js';
import { extractImageMeta } from '../../../request-inspector.js';
import { isValidUrl, mergeObjectWithYaml } from '../../../util.js';
import { guardAbortedFetch } from '../../../util/node-fetch.js';
import { getUntrustedRequestAgent } from '../../../private-request-filter.js';
import {
    handleSdDispatchError,
    rejectUnsupportedReferences,
    resolveSdSecret,
    stripInternalSdDispatchFields,
} from './sd-auth.js';

const guardedRawFetch = guardAbortedFetch(rawFetch);

/**
 * Checks that a value is a web address (http or https).
 * @param {unknown} value Value to check
 * @returns {boolean} True if the value is an http(s) URL
 */
export function isWebUrl(value) {
    if (typeof value !== 'string' || !isValidUrl(value)) {
        return false;
    }
    return ['http:', 'https:'].includes(new URL(value).protocol);
}

/**
 * Detects the format of an image from its first bytes.
 * @param {Buffer} buffer Image data
 * @returns {string} File extension of the image, 'png' if not recognized
 */
export function detectImageFormat(buffer) {
    if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
        return 'jpg';
    }
    if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') {
        return 'webp';
    }
    if (buffer.subarray(0, 3).toString('latin1') === 'GIF') {
        return 'gif';
    }
    return 'png';
}

/**
 * Downloads an image that the endpoint answered with as a link.
 * Links to another host than the configured endpoint may not lead to private addresses.
 * @param {string} imageUrl Address of the image
 * @param {string} endpointUrl Configured endpoint URL
 * @param {object} ctx DispatchContext
 * @returns {Promise<Buffer>} Image data
 */
async function downloadCustomImage(imageUrl, endpointUrl, ctx) {
    if (!isWebUrl(imageUrl)) {
        throw new Error('The endpoint returned an image link that is not a web address.');
    }

    const isSameHost = new URL(imageUrl).host === new URL(endpointUrl).host;
    const hasExplicitProfileProxy = Boolean(String(ctx.body?.network_proxy || '').trim());
    const imageResponse = (isSameHost || hasExplicitProfileProxy)
        ? await ctx.fetch(imageUrl, { signal: ctx.signal })
        : await guardedRawFetch(imageUrl, { agent: getUntrustedRequestAgent(), signal: ctx.signal });

    if (!imageResponse.ok) {
        throw new Error('Failed to fetch generated image.');
    }

    return Buffer.from(await imageResponse.arrayBuffer());
}

/**
 * @param {object} ctx DispatchContext
 * @returns {Promise<void>}
 */
export async function dispatchSdCustomOpenai(ctx) {
    const body = ctx.body || {};
    ctx.inspection.startImage(extractImageMeta('custom_openai', body));

    try {
        rejectUnsupportedReferences('Custom OpenAI-compatible', body.references);
    } catch (err) {
        const tagged = attachDispatchHttpStatus(err, 400);
        ctx.inspection.failImage(tagged, tagged.status);
        ctx.emit.error(tagged);
        return;
    }

    const { url, custom_params, ...rest } = body;
    if (!isWebUrl(url)) {
        console.warn('Custom OpenAI-compatible endpoint: invalid URL.');
        const err = createDispatchHttpError('Custom OpenAI-compatible endpoint: invalid URL.', 400);
        ctx.inspection.failImage(err, 400);
        ctx.emit.error(err);
        return;
    }

    let key = '';
    try {
        key = resolveSdSecret(ctx, [SECRET_KEYS.CUSTOM_OPENAI_SD], { allowEmpty: true });
    } catch (err) {
        const tagged = attachDispatchHttpStatus(err, 400);
        ctx.inspection.failImage(tagged, tagged.status);
        ctx.emit.error(tagged);
        return;
    }

    try {
        const outgoing = stripInternalSdDispatchFields(rest);
        mergeObjectWithYaml(outgoing, custom_params);

        const endpointUrl = urlJoin(url, '/images/generations');
        console.debug('Custom OpenAI-compatible image request:', outgoing);

        ctx.inspection.attach(endpointUrl, key);
        const generateResponse = await ctx.fetch(endpointUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(key ? { Authorization: `Bearer ${key}` } : {}),
            },
            body: JSON.stringify(outgoing),
            signal: ctx.signal,
        });

        ctx.emit.head({ status: generateResponse.status, headers: generateResponse.headers });

        if (!generateResponse.ok) {
            const text = await generateResponse.text().catch(() => '');
            console.warn('Custom OpenAI-compatible endpoint returned an error.', text);
            const err = new Error('Custom OpenAI-compatible endpoint returned an error.');
            err.cause = text;
            ctx.inspection.failImage(err, generateResponse.status ?? 500);
            if (text) {
                ctx.emit.chunk(new TextEncoder().encode(text));
            }
            ctx.emit.end();
            return;
        }

        /** @type {any} */
        const data = await generateResponse.json();
        const image = data?.data?.[0];

        if (!image) {
            console.warn('Custom OpenAI-compatible endpoint did not return an image.');
            const err = new Error('Custom OpenAI-compatible endpoint did not return an image.');
            ctx.inspection.failImage(err, 500);
            ctx.emit.error(err);
            return;
        }

        if (!image.b64_json && !image.url) {
            console.warn('Custom OpenAI-compatible endpoint returned an unsupported image format.');
            const err = new Error('Custom OpenAI-compatible endpoint returned an unsupported image format.');
            ctx.inspection.failImage(err, 500);
            ctx.emit.error(err);
            return;
        }

        const buffer = image.b64_json
            ? Buffer.from(image.b64_json, 'base64')
            : await downloadCustomImage(image.url, url, ctx);

        const format = detectImageFormat(buffer);
        const encoded = buffer.toString('base64');
        ctx.inspection.completeImage({ format, data: encoded });

        ctx.emit.chunk(new TextEncoder().encode(JSON.stringify({ format, data: encoded })));
        ctx.emit.end();
    } catch (error) {
        handleSdDispatchError(ctx, error, 'Custom OpenAI-compatible');
    }
}
