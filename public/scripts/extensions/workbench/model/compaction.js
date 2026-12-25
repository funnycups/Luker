// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Context budget calculation, cross-provider context-overflow error detection,
// and history compaction into factual `<context_summary>` checkpoints for the
// unified Workbench Agent. Pure module (no DOM dependencies).

import {
    extractTextContent,
    isNativeDocumentAttachment,
    normalizeChatAttachments,
} from '../../../lib/multimodal-messages.js';

export const DEFAULT_CONTEXT_BUDGET = 1000000;
export const DEFAULT_RESPONSE_RESERVE = 65535;
export const IMAGE_ESTIMATE_TOKENS = 1400;
export const FILE_DOCUMENT_ESTIMATE_TOKENS = 1400;
const MIN_EFFECTIVE_WINDOW = 4096;
const COMPACTION_RATIO = 0.9;

const OVERFLOW_ERROR_CODES = new Set([
    'context_length_exceeded',
    'model_context_window_exceeded',
    'prompt_too_long',
    'context_window_exceeded',
    'tokens_exceed_limit',
]);

// Cross-provider upstream context overflow message matchers (OpenAI, Anthropic,
// Gemini, DeepSeek, OpenRouter, xAI, Bedrock, vLLM, SGLang, llama.cpp).
const OVERFLOW_MESSAGE_PATTERNS = [
    /context_length_exceeded/i,
    /model_context_window_exceeded/i,
    /context_window_exceeded/i,
    /prompt_too_long/i,
    /prompt is too long/i,
    /maximum context length/i,
    /exceeds?\s+(?:the\s+)?(?:model'?s?\s+)?context\s*(?:window|length|size|limit)/i,
    /exceeds?\s+(?:the\s+)?maximum\s+number\s+of\s+tokens/i,
    /input\s+(?:token\s*count|tokens|length)\b.{0,80}\bexceed/i,
    /input\s+is\s+too\s+long/i,
    /token\s+count\s+exceeds/i,
    /maximum\s+(?:number\s+of\s+)?(?:input\s+)?tokens\s+allowed/i,
    /reduce\s+(?:the\s+length\s+of\s+(?:the\s+)?messages|your\s+prompt)/i,
    /request\s+too\s+large.{0,80}tokens/i,
    /exceeds?\s+(?:the\s+)?available\s+context\s+size/i,
    /\bn_ctx\b/i,
    /too\s+many\s+(?:input\s+)?tokens/i,
    /max_prompt_tokens|maximum\s+prompt\s+length/i,
];

export const COMPACTION_SYSTEM_PROMPT = [
    'You are compacting earlier conversation history for Luker\'s Workbench Agent.',
    'Write a concise, factual summary of the exchanges below so the agent can continue seamlessly.',
    '',
    'Include:',
    '- Verified findings and concrete evidence (error messages, request IDs, floor numbers, settings values).',
    '- Virtual filesystem paths inspected (e.g. /worldbooks/..., /preset/..., /character/..., /runtime/..., /scratch/...).',
    '- Mutations already applied and any pending/open user goals or next steps.',
    '- Explicit reminder that live files/state should be re-read before making further edits.',
    '',
    'Avoid speculation, filler, or roleplay. Preserve exact identifiers, paths, and numbers.',
].join('\n');

/**
 * Computes the proactive compaction token threshold from preset context window
 * and max output reserve: `Math.floor(0.9 * Math.max(4096, maxContext - maxTokens))`.
 *
 * @param {{ maxContext?: number, maxTokens?: number }} [options]
 * @returns {number}
 */
export function computeCompactionThreshold({
    maxContext = DEFAULT_CONTEXT_BUDGET,
    maxTokens = DEFAULT_RESPONSE_RESERVE,
} = {}) {
    const rawContext = Number(maxContext);
    const rawTokens = Number(maxTokens);
    const effContext = Number.isFinite(rawContext) && rawContext > 0 ? rawContext : DEFAULT_CONTEXT_BUDGET;
    const effTokens = Number.isFinite(rawTokens) && rawTokens >= 0 ? rawTokens : DEFAULT_RESPONSE_RESERVE;
    return Math.floor(COMPACTION_RATIO * Math.max(MIN_EFFECTIVE_WINDOW, effContext - effTokens));
}

function collectErrorStrings(err, outCodes, outMessages, seen = new WeakSet()) {
    if (err === null || err === undefined) return;
    if (typeof err === 'string') {
        if (err.trim()) outMessages.push(err);
        return;
    }
    if (typeof err !== 'object' || seen.has(err)) return;
    seen.add(err);

    for (const key of ['code', 'type', 'errorCode', 'statusText']) {
        if (typeof err[key] === 'string' && err[key].trim()) {
            outCodes.push(err[key].trim().toLowerCase());
        }
    }
    for (const key of ['message', 'detail', 'details', 'responseText', 'body']) {
        if (typeof err[key] === 'string' && err[key].trim()) {
            outMessages.push(err[key]);
        } else if (err[key] && typeof err[key] === 'object') {
            collectErrorStrings(err[key], outCodes, outMessages, seen);
        }
    }
    if (err.error && typeof err.error === 'object') {
        collectErrorStrings(err.error, outCodes, outMessages, seen);
    }
    if (err.cause && typeof err.cause === 'object') {
        collectErrorStrings(err.cause, outCodes, outMessages, seen);
    }
}

/**
 * Detects upstream LLM context-window / prompt-too-long overflow errors across
 * OpenAI, Anthropic, Gemini, DeepSeek, OpenRouter, xAI, Bedrock, vLLM, SGLang,
 * and llama.cpp without false positives on auth, rate-limit, or 5xx errors.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isContextOverflowError(err) {
    if (!err) return false;
    const codes = [];
    const messages = [];
    collectErrorStrings(err, codes, messages);

    for (const code of codes) {
        if (OVERFLOW_ERROR_CODES.has(code)) {
            return true;
        }
    }
    const combined = messages.join('\n');
    if (!combined) return false;
    return OVERFLOW_MESSAGE_PATTERNS.some((re) => re.test(combined));
}

function estimateTextTokens(text) {
    if (!text) return 0;
    const str = String(text);
    let cjkCount = 0;
    for (let i = 0; i < str.length; i += 1) {
        const code = str.charCodeAt(i);
        if ((code >= 0x3000 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af) || (code >= 0xff00 && code <= 0xffef)) {
            cjkCount += 1;
        }
    }
    const nonCjk = str.length - cjkCount;
    return Math.ceil(cjkCount * 1.15 + nonCjk / 3.5);
}

/**
 * Estimates total tokens across a message array, counting active image parts
 * and unhydrated image attachments at `IMAGE_ESTIMATE_TOKENS` each.
 *
 * @param {Array<object>} messages
 * @returns {number}
 */
export function estimateMessageTokens(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return 0;
    let total = 0;
    for (const msg of messages) {
        if (!msg || typeof msg !== 'object') continue;
        total += 4;
        const text = extractTextContent(msg.content);
        if (text) total += estimateTextTokens(text);
        if (typeof msg.reasoning === 'string' && msg.reasoning) {
            total += estimateTextTokens(msg.reasoning);
        }
        if (Array.isArray(msg.tool_calls)) {
            for (const tc of msg.tool_calls) {
                total += estimateTextTokens(tc?.function?.name || '');
                total += estimateTextTokens(tc?.function?.arguments || '');
            }
        }
        let imageCount = 0;
        let nativeFileCount = 0;
        if (Array.isArray(msg.content)) {
            for (const part of msg.content) {
                if (!part || typeof part !== 'object') continue;
                if (part.type === 'image_url' || part.type === 'image') {
                    imageCount += 1;
                } else if (part.type === 'file') {
                    nativeFileCount += 1;
                }
            }
        }
        const atts = normalizeChatAttachments(msg.attachments);
        for (const att of atts) {
            if (att.kind === 'image') {
                imageCount += 1;
            } else if (isNativeDocumentAttachment(att)) {
                nativeFileCount += 1;
            } else {
                total += estimateTextTokens(`[Attached file: /attachments/${att.name || att.path}]`);
            }
        }
        total += imageCount * IMAGE_ESTIMATE_TOKENS;
        total += nativeFileCount * FILE_DOCUMENT_ESTIMATE_TOKENS;
    }
    return total;
}

/**
 * Splits non-system conversation messages into atomic exchange blocks so
 * compaction never separates an `assistant(tool_calls)` message from its
 * paired `role: 'tool'` results.
 *
 * @param {Array<object>} messages
 * @returns {Array<Array<object>>}
 */
export function groupExchangeBlocks(messages) {
    const groups = [];
    for (const msg of Array.isArray(messages) ? messages : []) {
        if (!msg || typeof msg !== 'object') continue;
        if (msg.role === 'tool') {
            if (groups.length > 0) {
                groups[groups.length - 1].push(msg);
            } else {
                groups.push([msg]);
            }
            continue;
        }
        groups.push([msg]);
    }
    return groups;
}

function formatAttachmentForTranscript(att) {
    if (att.kind === 'file') {
        const label = att.name ? `${att.name} (${att.path})` : att.path;
        return `[File attachment: ${label}]`;
    }
    return `[Image attachment: ${att.path}]`;
}

function formatMessageForTranscript(msg, { omitToolBody = false } = {}) {
    if (!msg || typeof msg !== 'object') return '';
    const role = String(msg.role || 'unknown').toUpperCase();
    const parts = [];
    const text = extractTextContent(msg.content).trim();
    const atts = normalizeChatAttachments(msg.attachments);

    if (msg.role === 'tool') {
        const header = `[TOOL ${msg.tool_call_id || ''}]`.trim();
        if (omitToolBody) {
            parts.push(`${header} [earlier raw tool output omitted to fit summarizer context]`);
        } else if (text) {
            parts.push(`${header}\n${text}`);
        } else {
            parts.push(`${header} (empty)`);
        }
        if (atts.length > 0) {
            parts.push(atts.map(formatAttachmentForTranscript).join('\n'));
        }
        return parts.join('\n');
    }

    if (text) {
        parts.push(`[${role}]\n${text}`);
    } else if (!Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) {
        parts.push(`[${role}]`);
    }

    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const callsDesc = msg.tool_calls.map(tc => `${tc?.function?.name || 'tool'}(${tc?.function?.arguments || '{}'})`).join('\n');
        parts.push(`[${role} TOOL_CALLS]\n${callsDesc}`);
    }
    if (atts.length > 0) {
        parts.push(atts.map(formatAttachmentForTranscript).join('\n'));
    }
    return parts.join('\n');
}

function buildTranscriptFromGroups(groups, { omitToolBodiesBeforeGroup = 0 } = {}) {
    const sections = [];
    for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
        const omitTools = gIdx < omitToolBodiesBeforeGroup;
        for (const msg of groups[gIdx]) {
            const line = formatMessageForTranscript(msg, { omitToolBody: omitTools });
            if (line) sections.push(line);
        }
    }
    return sections.join('\n\n');
}

/**
 * Formats a summary text into the canonical `<context_summary>` checkpoint
 * message sequence ready to prepend before `tailMessages`.
 *
 * @param {string} summaryText
 * @param {Array<object>} [tailMessages=[]]
 * @returns {Array<object>}
 */
export function buildCheckpointMessages(summaryText, tailMessages = []) {
    const cleanSummary = String(summaryText || '').trim();
    const checkpointUser = {
        role: 'user',
        content: `<context_summary>\n${cleanSummary}\n</context_summary>`,
    };
    const firstTailRole = tailMessages[0]?.role || '';
    if (firstTailRole === 'assistant') {
        return [checkpointUser];
    }
    return [
        checkpointUser,
        {
            role: 'assistant',
            content: 'Understood. Continuing from the compacted context summary.',
        },
    ];
}

async function summarizeGroupsWithoutLoss(groups, { generateSummary, signal = null } = {}) {
    let omitToolBodiesBeforeGroup = 0;

    while (true) {
        if (signal?.aborted) {
            throw new Error('Compaction aborted.');
        }
        const transcript = buildTranscriptFromGroups(groups, { omitToolBodiesBeforeGroup });
        try {
            const raw = await generateSummary({
                systemPrompt: COMPACTION_SYSTEM_PROMPT,
                transcript,
                signal,
            });
            const summaryText = String(raw || '').trim();
            if (!summaryText) {
                throw new Error('Context compaction returned an empty summary.');
            }
            return summaryText;
        } catch (err) {
            if (signal?.aborted || !isContextOverflowError(err)) {
                throw err;
            }
            // First strip raw tool outputs from oldest groups containing tool results
            // so every retry strictly shrinks the transcript without losing dialogue.
            let nextToolGroupIdx = -1;
            for (let idx = omitToolBodiesBeforeGroup; idx < groups.length; idx += 1) {
                if (groups[idx].some(m => m?.role === 'tool')) {
                    nextToolGroupIdx = idx;
                    break;
                }
            }
            if (nextToolGroupIdx >= 0) {
                omitToolBodiesBeforeGroup = nextToolGroupIdx + 1;
                continue;
            }
            // All raw tool outputs already omitted; split into two halves recursively
            // and merge their sub-summaries instead of silently dropping earliest turns.
            if (groups.length > 1) {
                const mid = Math.floor(groups.length / 2);
                const leftSummary = await summarizeGroupsWithoutLoss(groups.slice(0, mid), { generateSummary, signal });
                const rightSummary = await summarizeGroupsWithoutLoss(groups.slice(mid), { generateSummary, signal });
                if (signal?.aborted) {
                    throw new Error('Compaction aborted.');
                }
                const mergeTranscript = [
                    '[EARLIER SEGMENT SUMMARY]',
                    leftSummary,
                    '',
                    '[LATER SEGMENT SUMMARY]',
                    rightSummary,
                ].join('\n');
                const mergedRaw = await generateSummary({
                    systemPrompt: COMPACTION_SYSTEM_PROMPT,
                    transcript: mergeTranscript,
                    signal,
                });
                const mergedSummary = String(mergedRaw || '').trim();
                if (!mergedSummary) {
                    throw new Error('Context compaction returned an empty merged summary.');
                }
                return mergedSummary;
            }
            throw err;
        }
    }
}

/**
 * Compacts earlier conversation exchanges into a `<context_summary>` checkpoint
 * while preserving leading system prompts and the latest `preserveTailGroups`
 * atomic exchange groups (default 1; pass 0 to summarize the entire history).
 * If `generateSummary` itself throws `isContextOverflowError`, progressively
 * omits oldest raw tool outputs and then recursively bisects `headGroups` to
 * merge sub-summaries without dropping any user conversation turns.
 *
 * @param {{
 *   messages: Array<object>,
 *   generateSummary: (args: { systemPrompt: string, transcript: string, signal?: AbortSignal | null }) => Promise<string>,
 *   signal?: AbortSignal | null,
 *   beforeTokens?: number | null,
 *   preserveTailGroups?: number,
 * }} options
 * @returns {Promise<{ summaryText: string, compactedMessages: Array<object>, tailMessages: Array<object>, beforeTokens: number, afterTokens: number }>}
 */
export async function compactAgentHistory({
    messages,
    generateSummary,
    signal = null,
    beforeTokens = null,
    preserveTailGroups = 1,
}) {
    if (!Array.isArray(messages) || messages.length === 0) {
        throw new Error('Cannot compact empty message history.');
    }
    if (typeof generateSummary !== 'function') {
        throw new Error('compactAgentHistory requires a generateSummary function.');
    }

    const systemMessages = [];
    const conversation = [];
    for (const msg of messages) {
        if (!msg || typeof msg !== 'object') continue;
        if (msg.role === 'system' && conversation.length === 0) {
            systemMessages.push(msg);
        } else {
            conversation.push(msg);
        }
    }

    const keepCount = Math.max(0, Math.floor(Number(preserveTailGroups) || 0));
    const groups = groupExchangeBlocks(conversation);
    if (groups.length < keepCount + 1) {
        throw new Error('Not enough conversation history to compact.');
    }

    const tailGroup = keepCount > 0 ? groups.slice(-keepCount).flat() : [];
    const headGroups = keepCount > 0 ? groups.slice(0, -keepCount) : groups.slice();
    const effectiveBefore = (typeof beforeTokens === 'number' && Number.isFinite(beforeTokens) && beforeTokens > 0)
        ? Math.round(beforeTokens)
        : estimateMessageTokens(messages);

    const summaryText = await summarizeGroupsWithoutLoss(headGroups, { generateSummary, signal });

    const checkpointPrefix = buildCheckpointMessages(summaryText, tailGroup);
    const compactedMessages = [
        ...systemMessages,
        ...checkpointPrefix,
        ...tailGroup,
    ];
    const afterTokens = estimateMessageTokens(compactedMessages);

    return {
        summaryText,
        compactedMessages,
        tailMessages: tailGroup,
        beforeTokens: effectiveBefore,
        afterTokens,
    };
}
