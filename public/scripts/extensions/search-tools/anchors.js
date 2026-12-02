/**
 * Pure helpers shared between main.js and persistence.js.
 *
 * Search-tools tracks anchors by 0-based `chatIndex` in the live `chat[]`
 * array — the exact coordinate floor-state uses for `commit.floor`, so
 * `/hide` toggling `is_system` on earlier messages never drifts manual
 * edits, in-flight commits, or regenerate reuse. Shared primitives live
 * in `public/scripts/lib/playable-anchor.js`; this module owns the
 * search-tools anchor shape.
 *
 * Pure module: no I/O, no chat-state interaction, no event subscriptions.
 */

import {
    computeLastUserAnchorCore,
    getAnchorMessageAt,
    normalizeAnchorChatIndex,
} from '../../lib/playable-anchor.js';

export { getAnchorMessageAt, normalizeAnchorChatIndex };

/**
 * Build a content-hashed anchor at the last user turn in `messages`.
 * Carries 0-based `chatIndex`, 1-based `floor`, and content `hash`.
 */
export function buildLastUserAnchorFromMessages(messages) {
    const core = computeLastUserAnchorCore(messages);
    if (!core) {
        return null;
    }
    return {
        chatIndex: core.index,
        floor: core.index + 1,
        hash: core.hash,
    };
}

/**
 * Prefer the live `context.chat` over the per-request `payloadMessages`
 * when building the anchor — the request payload is sometimes built off
 * a stale snapshot of the chat array, while `context.chat` always points
 * at the live one.
 */
export function buildLastUserAnchor(context, payloadMessages) {
    const contextMessages = Array.isArray(context?.chat) ? context.chat : [];
    const contextAnchor = buildLastUserAnchorFromMessages(contextMessages);
    if (contextAnchor) {
        return contextAnchor;
    }
    return buildLastUserAnchorFromMessages(payloadMessages);
}
