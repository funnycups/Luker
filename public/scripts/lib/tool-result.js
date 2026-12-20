// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Tool-result content parts. A tool action may return a plain string or any
// JSON-serializable value (both keep their existing semantics). Wrapping the
// return value with `toolResult([...])` opts into typed content parts that the
// tool loops and provider adapters can forward as real text / image inputs.

const TOOL_RESULT_BRAND = '__lukerToolResultParts';

/**
 * @typedef {{ type: 'text', text: string }} ToolTextPart
 * @typedef {{ type: 'image', data: string, mimeType: string }} ToolImagePart
 * @typedef {ToolTextPart | ToolImagePart} ToolContentPart
 */

/**
 * Check whether one part matches the canonical `ToolContentPart` shape.
 * @param {unknown} part
 * @returns {boolean}
 */
export function isValidToolContentPart(part) {
    if (!part || typeof part !== 'object') {
        return false;
    }
    if (part.type === 'text') {
        return typeof part.text === 'string';
    }
    if (part.type === 'image') {
        return typeof part.data === 'string'
            && part.data.length > 0
            && typeof part.mimeType === 'string'
            && part.mimeType.startsWith('image/');
    }
    return false;
}

/**
 * Validate one content part at the API boundary.
 * @param {unknown} part
 * @param {number} index
 */
function validatePart(part, index) {
    if (!part || typeof part !== 'object') {
        throw new TypeError(`toolResult(parts): part at index ${index} must be an object`);
    }

    if (part.type === 'text') {
        if (typeof part.text !== 'string') {
            throw new TypeError(`toolResult(parts): text part at index ${index} requires a string "text"`);
        }
        return;
    }

    if (part.type === 'image') {
        if (typeof part.data !== 'string' || part.data.length === 0) {
            throw new TypeError(`toolResult(parts): image part at index ${index} requires non-empty base64 "data"`);
        }
        if (typeof part.mimeType !== 'string' || !part.mimeType.startsWith('image/')) {
            throw new TypeError(`toolResult(parts): image part at index ${index} requires an image/* "mimeType"`);
        }
        return;
    }

    throw new TypeError(`toolResult(parts): unsupported part type "${String(part.type)}" at index ${index}`);
}

/**
 * Build a tool result that carries typed content parts.
 *
 * @param {ToolContentPart[]} parts
 * @returns {{ parts: ToolContentPart[] }}
 */
export function toolResult(parts) {
    if (!Array.isArray(parts) || parts.length === 0) {
        throw new TypeError('toolResult(parts): parts must be a non-empty array');
    }

    const normalized = parts.map((part, index) => {
        validatePart(part, index);
        if (part.type === 'text') {
            return { type: 'text', text: part.text };
        }
        return { type: 'image', data: part.data, mimeType: part.mimeType };
    });

    return Object.freeze({
        [TOOL_RESULT_BRAND]: true,
        parts: Object.freeze(normalized),
    });
}

/**
 * Whether a value was produced by `toolResult()`.
 * The brand is a plain string key so it survives JSON round-trips.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isToolResult(value) {
    return Boolean(
        value
        && typeof value === 'object'
        && value[TOOL_RESULT_BRAND] === true
        && Array.isArray(value.parts)
        && value.parts.length > 0
        && value.parts.every(isValidToolContentPart),
    );
}

/**
 * Normalize a tool action's return value into model-facing message content.
 * Strings pass through, ordinary values keep the historical JSON
 * serialization, and `toolResult()` values keep their typed parts.
 *
 * @param {unknown} value
 * @returns {string | ToolContentPart[]}
 */
export function normalizeToolResultContent(value) {
    if (isToolResult(value)) {
        return value.parts;
    }
    if (typeof value === 'string') {
        return value;
    }
    if (value === null || value === undefined) {
        return '';
    }
    return JSON.stringify(value, null, 2);
}

/**
 * Replace inline base64 payloads inside tool content parts with a compact
 * placeholder for UI panels and debug views.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function redactToolResultImagesForDisplay(value) {
    const target = isToolResult(value) ? value.parts : value;
    if (!Array.isArray(target)) {
        return target;
    }
    return target.map(part => (part?.type === 'image'
        ? { type: 'image', mimeType: part.mimeType, data: '[base64 omitted]' }
        : part));
}

/**
 * Split message content into tokenizer-safe text plus inline image count so
 * image base64 payloads are neither hashed nor sent to text tokenizers.
 *
 * @param {unknown} content
 * @returns {{ content: unknown, imageCount: number }}
 */
export function prepareContentForTokenCount(content) {
    if (!Array.isArray(content)) {
        return { content, imageCount: 0 };
    }
    const texts = [];
    let imageCount = 0;
    for (const part of content) {
        if (typeof part === 'string') {
            if (part) texts.push(part);
        } else if (part && typeof part === 'object') {
            if (part.type === 'text' && typeof part.text === 'string') {
                if (part.text) texts.push(part.text);
            } else if (part.type === 'image' || part.type === 'image_url') {
                imageCount += 1;
            }
        }
    }
    return { content: texts.join('\n\n'), imageCount };
}
