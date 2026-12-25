// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// OpenAI Chat Completions `tool` messages carry text only. Tool results built
// with `toolResult()` may contain image parts; this helper moves those image
// parts into a user message placed immediately after the tool-message run,
// keeping the tool text where it belongs.

/**
 * Convert one canonical tool content part into an OpenAI Chat Completions
 * content part. Image parts become data-URL `image_url` parts.
 * @param {any} part
 * @returns {any}
 */
function toOpenAIContentPart(part) {
    if (part?.type === 'text' && typeof part.text === 'string') {
        return { type: 'text', text: part.text };
    }
    if (part?.type === 'image'
        && typeof part.data === 'string' && part.data.length > 0
        && typeof part.mimeType === 'string' && part.mimeType.length > 0) {
        return {
            type: 'image_url',
            image_url: { url: `data:${part.mimeType};base64,${part.data}` },
        };
    }
    return part;
}

/**
 * Move image parts out of `role: 'tool'` messages into a user message that
 * follows the tool-message run. Text-only arrays are flattened back to a
 * string so existing OpenAI-compatible gateways keep receiving the shape they
 * already accept. Messages without image-bearing tool content are returned
 * as-is.
 *
 * @param {Array<object>} messages
 * @returns {Array<object>}
 */
export function hoistToolMediaToUserMessages(messages) {
    if (!Array.isArray(messages)) {
        return [];
    }

    const output = [];
    let pendingMedia = [];

    const flush = () => {
        if (pendingMedia.length === 0) {
            return;
        }
        output.push({ role: 'user', content: pendingMedia });
        pendingMedia = [];
    };

    for (const message of messages) {
        if (message?.role === 'tool') {
            if (!Array.isArray(message.content)) {
                output.push(message);
                continue;
            }
            const textParts = [];
            const mediaParts = [];
            for (const part of message.content) {
                if (part?.type === 'text') {
                    textParts.push({ type: 'text', text: String(part.text ?? '') });
                } else if (part?.type === 'image') {
                    if (typeof part.data !== 'string' || part.data.length === 0
                        || typeof part.mimeType !== 'string' || !part.mimeType.startsWith('image/')) {
                        throw new TypeError('Invalid tool image content part: requires non-empty base64 data and image/* mimeType');
                    }
                    mediaParts.push(toOpenAIContentPart(part));
                } else if (part?.type === 'image_url') {
                    mediaParts.push(part);
                } else if (part?.type === 'file') {
                    if (typeof part.file?.file_data !== 'string' || part.file.file_data.trim().length === 0) {
                        throw new TypeError('Invalid tool file content part: requires non-empty file.file_data');
                    }
                    mediaParts.push(part);
                } else {
                    throw new TypeError(`Unsupported tool message content part type: ${String(part?.type)}`);
                }
            }

            output.push({
                ...message,
                content: textParts.map(part => part.text).join('\n\n'),
            });
            if (mediaParts.length > 0) {
                pendingMedia.push(...mediaParts);
            }
            continue;
        }

        flush();
        output.push(message);
    }

    flush();
    return output;
}
