/**
 * prompt-messages.js — pure zero-dependency prompt-message normalization
 * shared by dispatch and unit tests.
 */

export function normalizePromptMessageRole(role) {
    const value = String(role || 'system').trim().toLowerCase();
    if (['system', 'user', 'assistant', 'tool'].includes(value)) {
        return value;
    }
    return 'system';
}

export function normalizePromptMessages(messages) {
    if (!Array.isArray(messages)) {
        return [];
    }
    const result = [];
    for (const message of messages) {
        if (!message || typeof message !== 'object') {
            continue;
        }
        const role = normalizePromptMessageRole(message.role);
        const hasToolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
        const toolCallId = String(message.tool_call_id || '').trim();
        const hasToolPayload = hasToolCalls || (role === 'tool' && toolCallId);
        const hasRawContent = Object.hasOwn(message, 'content') && message.content !== undefined && message.content !== null;
        const content = typeof message.content === 'string'
            ? message.content.trim()
            : message.content;

        if (!hasToolPayload && !hasRawContent) {
            continue;
        }

        if (!hasToolPayload && typeof content === 'string' && !content) {
            continue;
        }

        const normalized = {
            role,
            content: hasRawContent ? content : '',
        };

        const name = String(message.name || '').trim();
        if (name) {
            normalized.name = name;
        }

        if (hasToolCalls) {
            normalized.tool_calls = structuredClone(message.tool_calls);
        }

        if (role === 'tool' && toolCallId) {
            normalized.tool_call_id = toolCallId;
        }

        const signature = String(message.signature || '').trim();
        if (signature) {
            normalized.signature = signature;
        }

        const reasoning = typeof message.reasoning === 'string' ? message.reasoning : '';
        if (reasoning) {
            normalized.reasoning = reasoning;
        }

        if (Array.isArray(message.reasoning_blocks) && message.reasoning_blocks.length > 0) {
            normalized.reasoning_blocks = structuredClone(message.reasoning_blocks);
        }

        if (Array.isArray(message.reasoning_details) && message.reasoning_details.length > 0) {
            normalized.reasoning_details = structuredClone(message.reasoning_details);
        }

        if (Array.isArray(message.native_parts) && message.native_parts.length > 0) {
            normalized.native_parts = structuredClone(message.native_parts);
        }

        if (Array.isArray(message.native_content_blocks) && message.native_content_blocks.length > 0) {
            normalized.native_content_blocks = structuredClone(message.native_content_blocks);
        }

        if (Array.isArray(message.responses_output_items) && message.responses_output_items.length > 0) {
            normalized.responses_output_items = structuredClone(message.responses_output_items);
        }

        // Internal-only floor provenance (see lib/plugin-prompt-regex.js):
        // messages converted from chat floors by floorRecordToTaskMessage
        // carry it so applyPluginLaneRegex skips their already-done regex
        // pass. Stripped again before any network payload leaves.
        if (typeof message.sourceFloorIndex === 'number' && Number.isFinite(message.sourceFloorIndex)) {
            normalized.sourceFloorIndex = message.sourceFloorIndex;
        }

        // Explicit per-message opt-out for plugin-lane regex cooking (see
        // lib/plugin-prompt-regex.js). Preserved strictly when boolean false
        // and stripped again by applyPluginLaneRegex before wire emission.
        if (message.applyPluginRegex === false) {
            normalized.applyPluginRegex = false;
        }

        result.push(normalized);
    }
    return result;
}
