/*
 * Shared payload shaping for chat completion messages.
 *
 * Both ChatCompletion.getChat() and MessageCollection.getChat() must produce
 * byte-identical {role, name, content, tool_calls, tool_call_id, ...} objects,
 * so the field spread lives here once instead of in two drifting copies.
 */

const GOOGLE_SOURCES = new Set(['makersuite', 'vertexai']);
const REASONING_CONTENT_SOURCES = new Set(['deepseek', 'moonshot', 'zai', 'minimax']);
const TOOL_CALL_REASONING_CONTENT_SOURCES = new Set([
    'custom',
    'siliconflow',
    'chutes',
    'fireworks',
    'electronhub',
    'nanogpt',
    'aimlapi',
    'workers_ai',
]);

/**
 * Shape a Message-like object into the minimal wire payload needed by the
 * target chat completion source. The backend per-channel whitelist serializer
 * remains the final outbound boundary; shaping per source here prevents
 * cross-protocol replay envelopes from being transmitted to unrelated routes.
 *
 * @param {object} message Message instance (or plain object with the same fields)
 * @param {string} source Target chat_completion_source identifier
 * @returns {object} Wire-shaped message payload
 */
export function shapeChatMessagePayload(message, source) {
    const normalizedSource = typeof source === 'string' ? source.trim().toLowerCase() : '';
    const isClaude = normalizedSource === 'claude';
    const isGoogle = GOOGLE_SOURCES.has(normalizedSource);
    const isOpenAIResponses = normalizedSource === 'openai_responses';
    const isOpenRouter = normalizedSource === 'openrouter';
    const usesReasoningContent = REASONING_CONTENT_SOURCES.has(normalizedSource);
    const usesToolCallReasoningContent = TOOL_CALL_REASONING_CONTENT_SOURCES.has(normalizedSource);
    const hasToolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
    const includeSignature = isGoogle || isOpenRouter;
    const includeReasoning = isOpenRouter || usesReasoningContent || (usesToolCallReasoningContent && hasToolCalls);

    return {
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
}
