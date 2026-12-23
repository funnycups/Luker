// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Shared request overrides for every chat-completion provider. The
// Additional Parameters dialog exposes include-body / exclude-body /
// include-headers for all sources; each dispatch calls
// applyAdditionalParameters immediately before the upstream request so the
// overrides behave the same regardless of the provider's wire format.

import { CHAT_COMPLETION_SOURCES } from '../../../constants.js';
import {
    applyAdditionalBodyParameters,
    getAdditionalHeaders,
    getAdditionalParameters,
    mergeHeadersCaseInsensitive,
    mergeHeadersWithYamlCaseInsensitive,
} from '../../../additional-parameters.js';
import { excludeKeysByYaml, mergeNestedObjectWithYaml, mergeObjectWithYaml } from '../../../util.js';

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Merge the user's additional body parameters and headers into an upstream
 * request. Supports both upstream 1.20+ `additional_parameters` (deep merge,
 * dotted-path exclusion, reserved credential header filtering) for native
 * sources and the Custom / legacy `custom_include_*` fields.
 *
 * @param {object} requestBody Request body about to be serialized.
 * @param {object} headers Request headers about to be sent.
 * @param {object} body Frontend request body carrying additional / custom_* fields.
 * @param {{ nestedBodyKey?: string }} [options] Gemini nests generation
 *   parameters under generationConfig; merging that one key keeps the
 *   generated sampling and token fields when the user adds a nested
 *   parameter via legacy `custom_include_body`.
 * @returns {void}
 */
export function applyAdditionalParameters(requestBody, headers, body, { nestedBodyKey = '' } = {}) {
    if (body?.chat_completion_source === CHAT_COMPLETION_SOURCES.CUSTOM) {
        applyAdditionalBodyParameters(requestBody, getAdditionalParameters(body));
        mergeHeadersWithYamlCaseInsensitive(headers, body?.custom_include_headers);
        return;
    }

    if (isPlainObject(body?.additional_parameters)) {
        applyAdditionalBodyParameters(requestBody, body.additional_parameters);
        mergeHeadersCaseInsensitive(headers, getAdditionalHeaders(body.additional_parameters));
        return;
    }

    if (nestedBodyKey) {
        mergeNestedObjectWithYaml(requestBody, body?.custom_include_body, nestedBodyKey);
    } else {
        mergeObjectWithYaml(requestBody, body?.custom_include_body);
    }
    excludeKeysByYaml(requestBody, body?.custom_exclude_body);
    mergeHeadersWithYamlCaseInsensitive(headers, body?.custom_include_headers);
}

/**
 * Re-applies only body exclusions after post-override fields (such as OpenAI
 * Responses `include`) are computed so an explicit exclusion still wins.
 *
 * @param {object} requestBody Request body about to be serialized.
 * @param {object} body Frontend request body carrying additional / custom_* fields.
 * @returns {void}
 */
export function reapplyAdditionalBodyExcludes(requestBody, body) {
    if (body?.chat_completion_source === CHAT_COMPLETION_SOURCES.CUSTOM) {
        applyAdditionalBodyParameters(requestBody, { exclude_body: body?.custom_exclude_body });
        return;
    }

    if (isPlainObject(body?.additional_parameters)) {
        applyAdditionalBodyParameters(requestBody, { exclude_body: body.additional_parameters.exclude_body });
        return;
    }

    excludeKeysByYaml(requestBody, body?.custom_exclude_body);
}
