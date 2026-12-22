// SPDX-License-Identifier: AGPL-3.0-or-later

import { STATE_ERROR_REASONS, makeStateError, makeStateOk } from './state-errors.js';
import {
    formatHttpErrorHint,
    formatTransportErrorHint,
    formatValidationArgsHint,
    formatValidationTargetHint,
} from './state-errors-format.js';

function makeListError(reason, hint) {
    return { ...makeStateError(reason, hint), namespaces: [] };
}

function normalizeJsonHeaders(rawHeaders) {
    /** @type {Record<string, string>} */
    const headers = {};
    let hasContentType = false;

    if (typeof Headers !== 'undefined' && rawHeaders instanceof Headers) {
        rawHeaders.forEach((value, name) => {
            if (name.toLowerCase() === 'content-type') {
                hasContentType = true;
            }
            headers[name] = value;
        });
    } else if (rawHeaders && typeof rawHeaders === 'object') {
        for (const [name, value] of Object.entries(rawHeaders)) {
            if (value === undefined) {
                continue;
            }
            if (name.toLowerCase() === 'content-type') {
                hasContentType = true;
            }
            headers[name] = String(value);
        }
    }

    if (!hasContentType) {
        headers['Content-Type'] = 'application/json';
    }
    return headers;
}

async function postListNamespaces(url, body, { getHeaders, fetchImpl = globalThis.fetch } = {}) {
    if (typeof fetchImpl !== 'function') {
        return makeListError(STATE_ERROR_REASONS.TRANSPORT_ERROR, formatTransportErrorHint('fetch is unavailable'));
    }

    const baseHeaders = typeof getHeaders === 'function' ? getHeaders() : null;
    const headers = normalizeJsonHeaders(baseHeaders);

    let response;
    try {
        response = await fetchImpl(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(body ?? {}),
        });
    } catch (error) {
        return makeListError(
            STATE_ERROR_REASONS.TRANSPORT_ERROR,
            formatTransportErrorHint(error?.message || error),
        );
    }

    if (!response.ok) {
        let detail = '';
        try {
            detail = await response.text();
        } catch {
            detail = '';
        }
        return makeListError(
            STATE_ERROR_REASONS.HTTP_ERROR,
            formatHttpErrorHint(response.status, response.statusText, detail),
        );
    }

    let payload;
    try {
        payload = await response.json();
    } catch (error) {
        return makeListError(
            STATE_ERROR_REASONS.HTTP_ERROR,
            formatHttpErrorHint(response.status, response.statusText, `invalid JSON: ${error?.message || error}`),
        );
    }

    const namespaces = Array.isArray(payload?.namespaces)
        ? payload.namespaces.map(ns => String(ns)).filter(Boolean)
        : [];
    return makeStateOk({ namespaces });
}

/**
 * List all global state namespaces for the authenticated user.
 * @param {{ getHeaders?: () => Record<string, string>, fetchImpl?: typeof fetch }} [deps]
 * @returns {Promise<{ ok: true, namespaces: string[] } | { ok: false, namespaces: [], reason: string, hint: string }>}
 */
export async function listGlobalStateNamespaces({ getHeaders, fetchImpl = globalThis.fetch } = {}) {
    return postListNamespaces('/api/state/list', {}, { getHeaders, fetchImpl });
}

/**
 * List all character state namespaces for a character avatar.
 * @param {string} avatar
 * @param {{ getHeaders?: () => Record<string, string>, fetchImpl?: typeof fetch }} [deps]
 * @returns {Promise<{ ok: true, namespaces: string[] } | { ok: false, namespaces: [], reason: string, hint: string }>}
 */
export async function listCharacterStateNamespaces(avatar, { getHeaders, fetchImpl = globalThis.fetch } = {}) {
    const safeAvatar = typeof avatar === 'string' ? avatar.trim() : '';
    if (!safeAvatar) {
        return makeListError(
            STATE_ERROR_REASONS.VALIDATION_ARGS,
            formatValidationArgsHint('avatar', 'must be a non-empty string'),
        );
    }
    return postListNamespaces('/api/characters/state/list', { avatar_url: safeAvatar }, { getHeaders, fetchImpl });
}

/**
 * List all chat state namespaces for the active or specified chat target.
 * @param {{ target?: object|null }} [options]
 * @param {{ resolveTarget?: (target: object|null) => object|null, getHeaders?: () => Record<string, string>, fetchImpl?: typeof fetch }} [deps]
 * @returns {Promise<{ ok: true, namespaces: string[] } | { ok: false, namespaces: [], reason: string, hint: string }>}
 */
export async function listChatStateNamespaces(options = {}, { resolveTarget, getHeaders, fetchImpl = globalThis.fetch } = {}) {
    const rawTarget = options?.target ?? null;
    const target = typeof resolveTarget === 'function' ? resolveTarget(rawTarget) : rawTarget;
    if (!target || typeof target !== 'object') {
        return makeListError(
            STATE_ERROR_REASONS.VALIDATION_TARGET,
            formatValidationTargetHint('no active chat target'),
        );
    }
    return postListNamespaces('/api/chats/state/list', target, { getHeaders, fetchImpl });
}

/**
 * List all preset state namespaces for the active or specified preset target.
 * @param {{ target?: any, collection?: string }} [options]
 * @param {{ resolvePresetTarget?: (options: object) => { apiId?: string, name?: string }|null, getHeaders?: () => Record<string, string>, fetchImpl?: typeof fetch }} [deps]
 * @returns {Promise<{ ok: true, namespaces: string[] } | { ok: false, namespaces: [], reason: string, hint: string }>}
 */
export async function listPresetStateNamespaces(options = {}, { resolvePresetTarget, getHeaders, fetchImpl = globalThis.fetch } = {}) {
    const target = typeof resolvePresetTarget === 'function'
        ? resolvePresetTarget(options)
        : (options?.target ?? null);
    const apiId = typeof target?.apiId === 'string' ? target.apiId.trim() : '';
    const name = typeof target?.name === 'string' ? target.name.trim() : '';
    if (!apiId || !name) {
        return makeListError(
            STATE_ERROR_REASONS.VALIDATION_TARGET,
            formatValidationTargetHint('no active preset target'),
        );
    }
    return postListNamespaces('/api/presets/state/list', { apiId, name }, { getHeaders, fetchImpl });
}
