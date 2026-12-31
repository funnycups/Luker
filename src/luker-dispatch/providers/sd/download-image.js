// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import rawFetch from '../../../net/fetch.js';

import { isValidUrl } from '../../../util.js';
import { guardAbortedFetch } from '../../../net/abort.js';
import { getUntrustedRequestAgent } from '../../../private-request-filter.js';
import { wrapUntrustedAgentWithRequestProxy } from '../../../request-proxy.js';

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
 * Fetches a generated media URL returned by an upstream provider.
 * Links pointing to a different hostname than the configured endpoint always
 * enforce `privateAddressWhitelist` via `getUntrustedRequestAgent()` (wrapped
 * with the validated per-request proxy when `network_proxy` is set).
 *
 * @param {string} mediaUrl Returned media URL
 * @param {string} endpointUrl Configured upstream endpoint URL
 * @param {object} [ctx] DispatchContext
 * @param {{ fetchFn?: Function, signal?: AbortSignal, networkProxy?: string, untrustedFetch?: Function, sameHostHeaders?: Record<string, string>, method?: string, isTrustedAuthHost?: (targetHost: string, endpointHost: string) => boolean }} [options]
 * @returns {Promise<Response>}
 */
export async function fetchGeneratedMediaResponse(mediaUrl, endpointUrl, ctx = null, options = {}) {
    if (!isWebUrl(mediaUrl)) {
        throw new Error('The endpoint returned a media link that is not a web address.');
    }

    const fetchFn = options.fetchFn || ctx?.fetch || guardedRawFetch;
    const untrustedFetch = options.untrustedFetch
        || (typeof ctx?.untrustedFetch === 'function' ? ctx.untrustedFetch : guardedRawFetch);
    const signal = options.signal ?? ctx?.signal;
    const networkProxy = options.networkProxy ?? ctx?.body?.network_proxy;
    const method = options.method ? String(options.method) : undefined;

    const targetParsed = new URL(mediaUrl);
    const endpointParsed = isWebUrl(endpointUrl) ? new URL(endpointUrl) : null;
    const isSameHost = Boolean(endpointParsed && targetParsed.host === endpointParsed.host);
    const isSameHostname = Boolean(
        endpointParsed
        && targetParsed.hostname.toLowerCase() === endpointParsed.hostname.toLowerCase(),
    );
    const isTrustedCrossHostAuth = Boolean(
        endpointParsed
        && typeof options.isTrustedAuthHost === 'function'
        && options.isTrustedAuthHost(targetParsed.hostname.toLowerCase(), endpointParsed.hostname.toLowerCase()),
    );
    const hasExplicitProfileProxy = Boolean(String(networkProxy || '').trim());
    const effectiveHeaders = (isSameHost || isTrustedCrossHostAuth)
        && options.sameHostHeaders
        && Object.keys(options.sameHostHeaders).length > 0
        ? options.sameHostHeaders
        : undefined;

    if (isSameHostname) {
        return await fetchFn(mediaUrl, {
            ...(method ? { method } : {}),
            ...(effectiveHeaders ? { headers: effectiveHeaders } : {}),
            signal,
        });
    }

    const untrustedAgent = getUntrustedRequestAgent();
    const effectiveAgent = hasExplicitProfileProxy
        ? wrapUntrustedAgentWithRequestProxy(untrustedAgent, networkProxy)
        : untrustedAgent;

    return await untrustedFetch(mediaUrl, {
        ...(method ? { method } : {}),
        ...(effectiveHeaders ? { headers: effectiveHeaders } : {}),
        agent: effectiveAgent,
        signal,
    });
}

/**
 * Downloads a generated image URL into a Buffer using SSRF-safe cross-host protection.
 * @param {string} imageUrl Returned image URL
 * @param {string} endpointUrl Configured upstream endpoint URL
 * @param {object} [ctx] DispatchContext
 * @param {object} [options]
 * @returns {Promise<Buffer>}
 */
export async function downloadGeneratedImageBuffer(imageUrl, endpointUrl, ctx = null, options = {}) {
    const response = await fetchGeneratedMediaResponse(imageUrl, endpointUrl, ctx, options);
    if (!response.ok) {
        throw new Error(`Failed to fetch generated image (${response.status}).`);
    }
    return Buffer.from(await response.arrayBuffer());
}
