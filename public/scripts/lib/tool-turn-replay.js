// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure helpers for preserving and replaying provider-native reasoning/replay
 * envelopes across main-chat tool-calling turns.
 *
 * No DOM, no SillyTavern globals — import-safe for Jest unit tests.
 */

export const NATIVE_REPLAY_ARRAY_KEYS = Object.freeze([
    'reasoning_blocks',
    'reasoning_details',
    'native_parts',
    'native_content_blocks',
    'responses_output_items',
]);

function pickNonEmptyString(...candidates) {
    for (const value of candidates) {
        if (typeof value === 'string' && value.length > 0) {
            return value;
        }
    }
    return null;
}

function pickNonEmptyArray(...candidates) {
    for (const value of candidates) {
        if (Array.isArray(value) && value.length > 0) {
            return structuredClone(value);
        }
    }
    return null;
}

/**
 * Collects all 6 provider-native reasoning/replay fields plus plaintext
 * reasoning metadata from a streaming processor, non-streaming extracted
 * fields, and/or the message's `extra` object before a pure-tool-round
 * placeholder message is deleted.
 *
 * @param {object} [sources]
 * @param {object|null} [sources.streamProcessor]
 * @param {object|null} [sources.extracted]
 * @param {object|null} [sources.messageExtra]
 * @returns {Record<string, any>} Plain object containing only present non-empty replay fields
 */
export function extractToolRoundReplayExtra({ streamProcessor = null, extracted = null, messageExtra = null } = {}) {
    const out = {};

    const reasoning = pickNonEmptyString(
        streamProcessor?.reasoningHandler?.reasoning,
        extracted?.reasoning,
        messageExtra?.reasoning,
    );
    if (reasoning) {
        out.reasoning = reasoning;
    }

    const reasoningType = pickNonEmptyString(
        extracted?.reasoningType,
        extracted?.reasoning_type,
        messageExtra?.reasoning_type,
    );
    if (reasoningType) {
        out.reasoning_type = reasoningType;
    }

    const reasoningSignature = pickNonEmptyString(
        streamProcessor?.reasoningSignature,
        extracted?.reasoningSignature,
        extracted?.reasoning_signature,
        messageExtra?.reasoning_signature,
    );
    if (reasoningSignature) {
        out.reasoning_signature = reasoningSignature;
    }

    const arraySources = [
        ['reasoning_blocks', streamProcessor?.reasoningBlocks, extracted?.reasoningBlocks, extracted?.reasoning_blocks, messageExtra?.reasoning_blocks],
        ['reasoning_details', streamProcessor?.reasoningDetails, extracted?.reasoningDetails, extracted?.reasoning_details, messageExtra?.reasoning_details],
        ['native_parts', streamProcessor?.nativeParts, extracted?.nativeParts, extracted?.native_parts, messageExtra?.native_parts],
        ['native_content_blocks', streamProcessor?.nativeContentBlocks, extracted?.nativeContentBlocks, extracted?.native_content_blocks, messageExtra?.native_content_blocks],
        ['responses_output_items', streamProcessor?.responsesOutputItems, extracted?.responsesOutputItems, extracted?.responses_output_items, messageExtra?.responses_output_items],
    ];

    for (const [key, ...candidates] of arraySources) {
        const picked = pickNonEmptyArray(...candidates);
        if (picked) {
            out[key] = picked;
        }
    }

    return out;
}

/**
 * Persists standalone tool-round metadata and provider-native replay fields onto
 * a tool invocation summary message's `extra` object.
 *
 * @param {Record<string, any>} targetExtra
 * @param {object} [options]
 * @param {boolean} [options.standaloneToolTurn]
 * @param {string} [options.originName]
 * @param {Record<string, any>|null} [options.replayExtra]
 * @returns {Record<string, any>}
 */
export function applyToolRoundReplayExtra(targetExtra, options = {}) {
    if (!targetExtra || typeof targetExtra !== 'object') {
        return targetExtra;
    }

    if (options?.standaloneToolTurn === true) {
        targetExtra.standalone_tool_turn = true;
    }

    const originName = typeof options?.originName === 'string' ? options.originName.trim() : '';
    if (originName) {
        targetExtra.tool_origin_name = originName;
    }

    const replay = options?.replayExtra;
    if (!replay || typeof replay !== 'object') {
        return targetExtra;
    }

    if (typeof replay.reasoning === 'string' && replay.reasoning.length > 0) {
        targetExtra.reasoning = replay.reasoning;
    }
    if (typeof replay.reasoning_type === 'string' && replay.reasoning_type.length > 0) {
        targetExtra.reasoning_type = replay.reasoning_type;
    }
    if (typeof replay.reasoning_signature === 'string' && replay.reasoning_signature.length > 0) {
        targetExtra.reasoning_signature = replay.reasoning_signature;
    }
    for (const key of NATIVE_REPLAY_ARRAY_KEYS) {
        if (Array.isArray(replay[key]) && replay[key].length > 0) {
            targetExtra[key] = structuredClone(replay[key]);
        }
    }

    return targetExtra;
}

/**
 * Whether a chat item is a persisted compact tool-invocation summary message.
 * @param {any} chatItem
 * @returns {boolean}
 */
export function isInvocationSummaryChatItem(chatItem) {
    return chatItem?.extra?.isSmallSys === true
        && Array.isArray(chatItem.extra.tool_invocations)
        && chatItem.extra.tool_invocations.length > 0;
}

/**
 * Whether a tool-invocation summary should merge into the immediately preceding
 * formatted prompt message.
 *
 * Standalone pure tool rounds (`standalone_tool_turn === true`) and summaries
 * following an assistant message that already owns `invocations` (such as
 * consecutive pure tool rounds `[User, S1, S2]`, including legacy histories
 * without the explicit flag) must remain separate assistant tool turns so
 * serial tool rounds are never collapsed into a fake parallel call.
 *
 * @param {any} chatItem
 * @param {any} previousMessage
 * @returns {boolean}
 */
export function shouldMergeInvocationSummaryInPrompt(chatItem, previousMessage) {
    if (!isInvocationSummaryChatItem(chatItem)) {
        return false;
    }
    if (chatItem.extra?.standalone_tool_turn === true) {
        return false;
    }
    if (previousMessage?.role !== 'assistant') {
        return false;
    }
    if (Array.isArray(previousMessage.invocations) && previousMessage.invocations.length > 0) {
        return false;
    }
    return true;
}

/**
 * Pure core of `setOpenAIMessages`: converts chat items into reverse-ordered
 * prompt message objects with replay metadata, keeping consecutive pure tool
 * rounds separate and preserving all 6 native replay fields on standalone tool
 * summary turns.
 *
 * @param {object[]} chat
 * @param {object} context
 * @returns {object[]}
 */
export function formatOpenAIChatMessages(chat, {
    currentApi,
    currentModel,
    namesBehavior,
    selectedGroup,
    name1,
    name2,
    characterNamesBehavior,
    systemMessageTypes,
    ignoreSymbol,
    getMediaDisplay,
    getMediaIndex,
}) {
    let j = 0;
    const messages = [];

    for (let i = chat.length - 1; i >= 0; i--) {
        const item = chat[j];
        let role = item.is_user ? 'user' : 'assistant';
        let content = item.mes;

        if (item.extra?.[ignoreSymbol]) {
            j++;
            continue;
        }

        if (item.extra?.type === systemMessageTypes.NARRATOR) {
            role = 'system';
        }

        const invocations = item?.extra?.tool_invocations?.slice();
        const isInvocationSummary = isInvocationSummaryChatItem(item);

        // Tool invocation summaries store display-only HTML in `mes` and clear
        // `content` below; never apply speaker-name prefixes to them, otherwise
        // `force_avatar` would falsely set `namePrefixApplied = true` and strip
        // all native replay envelopes.
        const contentBeforeNamePrefix = content;
        if (!isInvocationSummary) {
            switch (namesBehavior) {
                case characterNamesBehavior.NONE:
                    break;
                case characterNamesBehavior.DEFAULT:
                    if ((selectedGroup && item.name !== name1) || (item.force_avatar && item.name !== name1 && item.extra?.type !== systemMessageTypes.NARRATOR)) {
                        content = `${item.name}: ${content}`;
                    }
                    break;
                case characterNamesBehavior.CONTENT:
                    if (item.extra?.type !== systemMessageTypes.NARRATOR) {
                        content = `${item.name}: ${content}`;
                    }
                    break;
                case characterNamesBehavior.COMPLETION:
                    break;
                default:
                    break;
            }
        }
        const namePrefixApplied = content !== contentBeforeNamePrefix;

        content = String(content ?? '').replace(/\r/gm, '');

        const media = item?.extra?.media;
        const mediaDisplay = getMediaDisplay(item);
        const mediaIndex = getMediaIndex(item);
        const files = Array.isArray(item?.extra?.files) && item.extra.files.length > 0
            ? item.extra.files
            : null;

        const originApi = item?.extra?.api;
        const originModel = item?.extra?.model;
        const isSameModel = originApi === currentApi && originModel === currentModel;
        const isOtherGroupMember = isInvocationSummary
            ? Boolean(selectedGroup && item?.extra?.tool_origin_name && item.extra.tool_origin_name !== name2)
            : Boolean(selectedGroup && item.name !== name2);
        const signature = isSameModel && !isOtherGroupMember ? (item?.extra?.reasoning_signature ?? null) : null;
        const reasoning = isSameModel && !isOtherGroupMember ? String(item?.extra?.reasoning ?? '') : '';
        const reasoningBlocks = isSameModel && !isOtherGroupMember && Array.isArray(item?.extra?.reasoning_blocks)
            ? item.extra.reasoning_blocks
            : null;
        const reasoningDetails = isSameModel && !isOtherGroupMember && Array.isArray(item?.extra?.reasoning_details)
            ? item.extra.reasoning_details
            : null;
        const allowNativeReplay = isSameModel && !isOtherGroupMember && !namePrefixApplied;
        const nativeParts = allowNativeReplay && Array.isArray(item?.extra?.native_parts)
            ? item.extra.native_parts
            : null;
        const nativeContentBlocks = allowNativeReplay && Array.isArray(item?.extra?.native_content_blocks)
            ? item.extra.native_content_blocks
            : null;
        const responsesOutputItems = allowNativeReplay && Array.isArray(item?.extra?.responses_output_items)
            ? item.extra.responses_output_items
            : null;

        if (Array.isArray(invocations) && invocations.length > 0) {
            invocations.forEach((invocation, index) => {
                if (!isSameModel && (invocation.signature || invocation.reasoning || invocation.extra_content)) {
                    const cloneInvocation = structuredClone(invocation);
                    delete cloneInvocation.signature;
                    delete cloneInvocation.reasoning;
                    delete cloneInvocation.extra_content;
                    invocations[index] = cloneInvocation;
                }
            });
        }

        const previousMessage = messages[i + 1];
        if (shouldMergeInvocationSummaryInPrompt(item, previousMessage)) {
            previousMessage.invocations = invocations;
            j++;
            continue;
        }

        let name = item.name;
        if (isInvocationSummary) {
            content = '';
            name = typeof item?.extra?.tool_origin_name === 'string' && item.extra.tool_origin_name.length > 0
                ? item.extra.tool_origin_name
                : undefined;
        }

        messages[i] = {
            role,
            content,
            name,
            media,
            mediaDisplay,
            mediaIndex,
            ...(files ? { files } : {}),
            invocations,
            signature,
            reasoning,
            reasoning_blocks: reasoningBlocks,
            reasoning_details: reasoningDetails,
            native_parts: nativeParts,
            native_content_blocks: nativeContentBlocks,
            responses_output_items: responsesOutputItems,
            finish_reason: item?.extra?.finish_reason ?? null,
        };
        j++;
    }

    return messages.filter(Boolean);
}

/**
 * Resolves the plaintext `reasoning` string to attach to a reconstructed
 * `toolCallMessage` in `populateChatHistory`.
 *
 * @param {object} params
 * @param {object} params.chatMessage
 * @param {object[]} params.invocations
 * @param {boolean} params.isToolReasoningProvider
 * @param {boolean} params.reasoningIsEligible
 * @param {boolean} params.includeToolReasoning
 * @returns {string|null}
 */
export function resolveToolCallMessageReasoning({
    chatMessage,
    invocations,
    isToolReasoningProvider,
    reasoningIsEligible,
    includeToolReasoning,
}) {
    const ownReasoning = typeof chatMessage?.reasoning === 'string' && chatMessage.reasoning.length > 0
        ? chatMessage.reasoning
        : null;
    if (!isToolReasoningProvider) {
        return ownReasoning;
    }
    if (!includeToolReasoning || !reasoningIsEligible) {
        return null;
    }
    const invocationReasoning = Array.isArray(invocations)
        ? (invocations.find(i => typeof i?.reasoning === 'string' && i.reasoning.length > 0)?.reasoning ?? null)
        : null;
    return invocationReasoning ?? ownReasoning;
}

/**
 * Copies speaker name, signature (when enabled), and all structured native
 * replay envelopes from a base `chatMessage` onto its reconstructed
 * `toolCallMessage`.
 *
 * @param {object} toolCallMessage
 * @param {object} chatMessage
 * @param {{ includeSignature: boolean }} options
 * @returns {object}
 */
export function applyToolCallReplayFields(toolCallMessage, chatMessage, { includeSignature }) {
    if (chatMessage.name) {
        toolCallMessage.name = chatMessage.name;
    }
    toolCallMessage.signature = includeSignature && chatMessage.signature ? chatMessage.signature : null;
    for (const key of NATIVE_REPLAY_ARRAY_KEYS) {
        toolCallMessage[key] = Array.isArray(chatMessage[key]) && chatMessage[key].length > 0
            ? chatMessage[key]
            : null;
    }
    return toolCallMessage;
}

/**
 * Maps an OpenRouter model identifier to its `reasoning_details` signature
 * format, aligned with backend `addOpenRouterSignatures`.
 *
 * @param {string} model
 * @returns {'google-gemini-v1'|'anthropic-claude-v1'|'openai-responses-v1'|'xai-responses-v1'|'unknown'}
 */
export function getOpenRouterReasoningSignatureFormat(model) {
    const value = String(model ?? '');
    if (/(?:^|\/)gemini/i.test(value)) {
        return 'google-gemini-v1';
    }
    if (/(?:^|\/)claude/i.test(value)) {
        return 'anthropic-claude-v1';
    }
    if (/(?:^|\/)(?:gpt|o\d)/i.test(value)) {
        return 'openai-responses-v1';
    }
    if (/(?:^|\/)grok/i.test(value)) {
        return 'xai-responses-v1';
    }
    return 'unknown';
}

/**
 * Whether an OpenRouter model supports encrypted reasoning signatures.
 * @param {string} model
 * @returns {boolean}
 */
export function isOpenRouterReasoningSignatureModel(model) {
    return getOpenRouterReasoningSignatureFormat(model) !== 'unknown';
}

/**
 * Pure implementation of `isReasoningSignatureSupported`.
 * @param {object} settings
 * @param {object} sources chat_completion_sources map
 * @returns {boolean}
 */
export function isReasoningSignatureSupportedForSettings(settings, sources) {
    const source = settings?.chat_completion_source;
    const isGoogle = source === sources.VERTEXAI || source === sources.MAKERSUITE;
    const isOpenRouterSupported = source === sources.OPENROUTER
        && isOpenRouterReasoningSignatureModel(settings?.openrouter_model);
    return isGoogle || isOpenRouterSupported;
}
