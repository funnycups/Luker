// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Chat-index anchor primitives shared by plugins that bind a stored
 * result to the last user turn (orchestrator snapshots, search-tools
 * managed entries).
 *
 * An anchor identifies a user turn by its 0-based `chatIndex` in the
 * live `chat[]` array — the same coordinate system `floor-state` uses
 * for `commit.floor` — plus the stringified cyrb53 of the message text.
 *
 * Deliberately ignores `is_system`: `/hide` toggles `is_system` on
 * existing turns in place without shifting `chat[]` indices, while every
 * structural mutation (delete / insert / move / clone) settles
 * `floor-state` from `fromFloor`.
 */

import { getStringHash } from './string-hash.js';

/**
 * Normalize an anchor chat index to a non-negative integer, or `-1` when
 * missing / invalid. Accepts `0` (a user turn may sit at `chat[0]`).
 *
 * @param {*} value
 * @returns {number}
 */
export function normalizeAnchorChatIndex(value) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
        return -1;
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
        return -1;
    }
    return Math.floor(parsed);
}

/**
 * @param {Array} messages
 * @param {number} chatIndex
 * @returns {{ index: number, message: object } | null}
 */
export function getAnchorMessageAt(messages, chatIndex) {
    const source = Array.isArray(messages) ? messages : [];
    const index = normalizeAnchorChatIndex(chatIndex);
    if (index < 0 || index >= source.length) {
        return null;
    }
    const message = source[index];
    if (!message || typeof message !== 'object') {
        return null;
    }
    return { index, message };
}

/**
 * @param {Array} messages
 * @returns {{ index: number, message: object | null }}
 */
export function extractLastUserMessage(messages) {
    const source = Array.isArray(messages) ? messages : [];
    for (let i = source.length - 1; i >= 0; i -= 1) {
        if (source[i]?.is_user) {
            return { index: i, message: source[i] };
        }
    }
    return { index: -1, message: null };
}

export function hashAnchorText(text) {
    return String(getStringHash(String(text ?? '')));
}

/**
 * @param {Array} messages
 * @returns {{ index: number, message: object, hash: string } | null}
 */
export function computeLastUserAnchorCore(messages) {
    const source = Array.isArray(messages) ? messages : [];
    const { index, message } = extractLastUserMessage(source);
    if (index < 0 || !message) {
        return null;
    }
    return { index, message, hash: hashAnchorText(message.mes) };
}

/**
 * True when the message at `chatIndex` is still a user turn whose text
 * hashes to `anchorHash` (trimmed, non-empty). Ignores `is_system` so
 * hiding an earlier turn via `/hide` does not invalidate its anchor.
 */
export function isChatAnchorHashValid(messages, chatIndex, anchorHash) {
    const target = getAnchorMessageAt(messages, chatIndex);
    if (!target?.message || !target.message.is_user) {
        return false;
    }
    const stored = String(anchorHash || '').trim();
    if (!stored) {
        return false;
    }
    return hashAnchorText(target.message.mes) === stored;
}
