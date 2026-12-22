/*
 * Shared payload shaping for chat completion messages.
 *
 * Both ChatCompletion.getChat() and MessageCollection.getChat() must produce
 * byte-identical {role, name, content, tool_calls, tool_call_id, ...} objects,
 * so the field spread lives here once instead of in two drifting copies.
 */

import { resolveWireProtocol, WIRE_PROTOCOLS } from './lib/protocol-parser/protocol.js';

/**
 * Private WeakMap recording the initial shaped snapshot for every message
 * object emitted by `shapeChatMessagePayload`. Keeps the payload object clean
 * (zero extra enumerable or non-enumerable properties) while enabling
 * deterministic post-hook mutation reconciliation before dispatch.
 *
 * @type {WeakMap<object, { contentKey: string, reasoning: string, hadReasoning: boolean }>}
 */
const shapedMessageSnapshots = new WeakMap();

/**
 * Private WeakSet recording message arrays that have already established a
 * pre-hook baseline snapshot via `snapshotMessagesForHookReconciliation`.
 * Prevents a second pre-hook call (e.g. before `CHAT_COMPLETION_SETTINGS_READY`)
 * from retroactively snapshotting replacement objects injected during an
 * earlier hook (e.g. `CHAT_COMPLETION_PROMPT_READY`).
 *
 * @type {WeakSet<object[]>}
 */
const snapshottedMessageArrays = new WeakSet();

/**
 * Record the pre-hook baseline snapshot for an assistant message payload.
 * @param {Record<string, any>} message
 */
function recordMessageSnapshot(message) {
    const initialReasoning = typeof message.reasoning === 'string' ? message.reasoning : '';
    shapedMessageSnapshots.set(message, {
        contentKey: serializeContentKey(message.content),
        reasoning: initialReasoning,
        hadReasoning: initialReasoning.length > 0,
    });
}

/**
 * Compute a deterministic comparison key for a message `content` value.
 * @param {unknown} content
 * @returns {string}
 */
function serializeContentKey(content) {
    if (typeof content === 'string') {
        return `s:${content}`;
    }
    if (content === null || content === undefined) {
        return 'n:';
    }
    try {
        return `j:${JSON.stringify(content)}`;
    } catch {
        return `o:${String(content)}`;
    }
}

/**
 * Remove native replay envelopes and optionally thinking signatures/details
 * from a mutated assistant message so stale encrypted blocks never desync
 * from hook-edited `content` or `reasoning`.
 *
 * @param {Record<string, any>} message
 * @param {{ stripNativeOnly?: boolean }} [options]
 */
function stripReplayEnvelopes(message, { stripNativeOnly = false } = {}) {
    delete message.native_content_blocks;
    delete message.native_parts;
    delete message.responses_output_items;
    if (stripNativeOnly) {
        return;
    }
    delete message.reasoning_blocks;
    delete message.reasoning_details;
    delete message.signature;
    if (Array.isArray(message.tool_calls)) {
        for (const tc of message.tool_calls) {
            if (tc && typeof tc === 'object') {
                delete tc.signature;
                delete tc.extra_content;
            }
        }
    }
}

/**
 * Shape a Message-like object into the wire payload needed by the target chat
 * completion source. The backend per-channel serializer remains the final
 * outbound boundary according to wire protocol and custom-endpoint mode.
 *
 * @param {object} message Message instance (or plain object with the same fields)
 * @param {string} source Target chat_completion_source identifier
 * @returns {object} Wire-shaped message payload
 */
export function shapeChatMessagePayload(message, source) {
    const normalizedSource = typeof source === 'string' ? source.trim().toLowerCase() : '';
    const protocol = resolveWireProtocol(normalizedSource);
    const isClaude = protocol === WIRE_PROTOCOLS.CLAUDE;
    const isGoogle = protocol === WIRE_PROTOCOLS.GEMINI;
    const isOpenAIResponses = protocol === WIRE_PROTOCOLS.OPENAI_RESPONSES;
    const isOpenRouter = normalizedSource === 'openrouter';
    const includeSignature = isGoogle || isOpenRouter;
    const includeReasoning = Boolean(protocol);

    const payload = {
        role: message.role,
        content: message.content,
        ...(message.name && { name: message.name }),
        ...(message.tool_calls && { tool_calls: message.tool_calls }),
        ...(message.role === 'tool' ? { tool_call_id: message.identifier } : {}),
        ...(includeSignature && message.signature && { signature: message.signature }),
        ...(includeReasoning && message.reasoning && { reasoning: message.reasoning }),
        ...(isClaude && Array.isArray(message.reasoning_blocks) && message.reasoning_blocks.length > 0 ? { reasoning_blocks: message.reasoning_blocks } : {}),
        ...(isOpenRouter && Array.isArray(message.reasoning_details) && message.reasoning_details.length > 0 ? { reasoning_details: message.reasoning_details } : {}),
        ...(isClaude && Array.isArray(message.native_content_blocks) && message.native_content_blocks.length > 0 ? { native_content_blocks: message.native_content_blocks } : {}),
        ...(isGoogle && Array.isArray(message.native_parts) && message.native_parts.length > 0 ? { native_parts: message.native_parts } : {}),
        ...(isOpenAIResponses && Array.isArray(message.responses_output_items) && message.responses_output_items.length > 0 ? { responses_output_items: message.responses_output_items } : {}),
    };

    recordMessageSnapshot(payload);

    return payload;
}

/**
 * Establish a pre-hook baseline snapshot for assistant messages in `messages`
 * that were not constructed through `shapeChatMessagePayload` (for example,
 * custom message arrays passed directly to `sendOpenAIRequest`). Calling this
 * a second time on the same array reference is a no-op so objects swapped in
 * by an earlier hook remain untracked and are reconciled as replacements.
 *
 * @param {unknown} messages
 * @returns {void}
 */
export function snapshotMessagesForHookReconciliation(messages) {
    if (!Array.isArray(messages) || snapshottedMessageArrays.has(messages)) {
        return;
    }
    snapshottedMessageArrays.add(messages);
    for (const msg of messages) {
        if (!msg || typeof msg !== 'object' || msg.role !== 'assistant') {
            continue;
        }
        if (!shapedMessageSnapshots.has(msg)) {
            recordMessageSnapshot(msg);
        }
    }
}

/**
 * Reconcile assistant messages after frontend prompt/settings hooks finish and
 * before the request is dispatched to the backend.
 *
 * - If a hook deleted, emptied, or rewrote `msg.reasoning` on a shaped
 *   assistant message that originally carried reasoning, strip all bound
 *   thinking/signature/native replay envelopes so deleted thinking cannot be
 *   re-sent verbatim or trigger upstream signature mismatch errors.
 * - If a hook replaced a message element with a fresh plain object (not
 *   tracked in the WeakMap) or mutated `msg.content`, strip stale native
 *   replay envelopes (and bound thinking signatures when `content` changed).
 *
 * @param {unknown} messages
 * @returns {void}
 */
export function reconcileHookMutatedMessages(messages) {
    if (!Array.isArray(messages)) {
        return;
    }

    for (const msg of messages) {
        if (!msg || typeof msg !== 'object' || msg.role !== 'assistant') {
            continue;
        }

        const snapshot = shapedMessageSnapshots.get(msg);
        if (!snapshot) {
            const hasNonEmptyReasoning = typeof msg.reasoning === 'string' && msg.reasoning.length > 0;
            stripReplayEnvelopes(msg, { stripNativeOnly: hasNonEmptyReasoning });
            continue;
        }

        const currentReasoning = typeof msg.reasoning === 'string' ? msg.reasoning : '';
        const reasoningMutated = snapshot.hadReasoning
            ? (!msg.reasoning || currentReasoning !== snapshot.reasoning)
            : (Object.hasOwn(msg, 'reasoning') && msg.reasoning === '');

        const contentMutated = serializeContentKey(msg.content) !== snapshot.contentKey;

        if (reasoningMutated || contentMutated) {
            stripReplayEnvelopes(msg);
        }
    }
}
