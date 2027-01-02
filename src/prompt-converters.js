import crypto from 'node:crypto';
import { getConfigValue, tryParse } from './util.js';
import {
    resolveModelCapabilities,
    resolveReasoningEffort,
} from '../public/scripts/lib/provider-capabilities.js';
import {
    getOpenRouterReasoningSignatureFormat,
    isOpenRouterReasoningSignatureModel,
} from '../public/scripts/lib/tool-turn-replay.js';

function getPromptPlaceholder() {
    return getConfigValue('promptPlaceholder', '[Start a new chat]');
}

const REASONING_EFFORT = {
    auto: 'auto',
    low: 'low',
    medium: 'medium',
    high: 'high',
    min: 'min',
    max: 'max',
};

export const PROMPT_PROCESSING_TYPE = {
    NONE: '',
    /** @deprecated Use MERGE instead. */
    CLAUDE: 'claude',
    MERGE: 'merge',
    SEMI: 'semi',
    STRICT: 'strict',
    SINGLE: 'single',
};

// 'auto' is intentionally unmapped
const GEMINI_MEDIA_RESOLUTION = {
    low: 'media_resolution_low',
    high: 'media_resolution_high',
};

function isThoughtSignaturesEnabled() {
    return !!getConfigValue('gemini.thoughtSignatures', true, 'boolean');
}

/**
 * @typedef {object} PromptNames
 * @property {string} charName Character name
 * @property {string} userName User name
 * @property {string[]} groupNames Group member names
 * @property {function(string): boolean} startsWithGroupName Check if a message starts with a group name
 */

/**
 * Extracts the character name, user name, and group member names from the request.
 *
 * SHAPE WARNING (for luker-dispatch callers): this helper only reads
 * `request.body.*`. Chat-completion providers that live under
 * `src/luker-dispatch/providers/chat-completions/` (COHERE, AI21, MINIMAX,
 * MISTRALAI, ...) call this as `getPromptNames({ body })` — passing a
 * bare `{ body }` object instead of the full Express `request`. If a future
 * change makes this helper depend on any other request field
 * (e.g. `request.user`, `request.query`, `request.headers`), those
 * dispatch-side callers will SILENTLY read `undefined` and drop the field
 * on the floor — no error, no warning, just missing data in the prompt.
 *
 * If you extend this helper beyond `body`, either:
 *   (a) update every `getPromptNames({ body })` call site to pass the fields
 *       you now need, or
 *   (b) split the extra logic into a separate helper.
 *
 * @param {import('express').Request} request Express request object
 * @returns {PromptNames} Prompt names
 */
export function getPromptNames(request) {
    return {
        charName: String(request.body.char_name || ''),
        userName: String(request.body.user_name || ''),
        groupNames: Array.isArray(request.body.group_names) ? request.body.group_names.map(String) : [],
        startsWithGroupName: function (message) {
            return this.groupNames.some(name => message.startsWith(`${name}: `));
        },
    };
}

/**
 * Adds an assistant prefix to the last message.
 * @param {any[]} prompt Prompt messages array
 * @param {any[]} tools Array of tool definitions
 * @param {string} property The property to set the prefix on
 * @returns {any[]} Transformed messages array
 */
export function addAssistantPrefix(prompt, tools, property) {
    if (!prompt.length) {
        return prompt;
    }
    const hasAnyTools = (Array.isArray(tools) && tools.length > 0) || prompt.some(x => x.role === 'tool');
    if (!hasAnyTools && prompt[prompt.length - 1].role === 'assistant') {
        prompt[prompt.length - 1][property] = true;
    }
    return prompt;
}

/**
 * Applies a post-processing step to the generated messages.
 * @param {object[]} messages Messages to post-process
 * @param {string} type Prompt conversion type
 * @param {PromptNames} names Prompt names
 * @returns
 */
export function postProcessPrompt(messages, type, names) {
    switch (type) {
        case PROMPT_PROCESSING_TYPE.CLAUDE:
            return mergeMessages(messages, names, { strict: false, placeholders: false, single: false, tools: false });
        case PROMPT_PROCESSING_TYPE.MERGE:
        case 'merge_tools':
            return mergeMessages(messages, names, { strict: false, placeholders: false, single: false, tools: true });
        case PROMPT_PROCESSING_TYPE.SEMI:
        case 'semi_tools':
            return mergeMessages(messages, names, { strict: true, placeholders: false, single: false, tools: true });
        case PROMPT_PROCESSING_TYPE.STRICT:
        case 'strict_tools':
            return mergeMessages(messages, names, { strict: true, placeholders: true, single: false, tools: true });
        case PROMPT_PROCESSING_TYPE.SINGLE:
            return mergeMessages(messages, names, { strict: true, placeholders: false, single: true, tools: false });
        default:
            return messages;
    }
}

/**
 * Convert a prompt from the ChatML objects to the format used by Claude.
 * Mainly deprecated. Only used for counting tokens.
 * @param {object[]} messages Array of messages
 * @param {boolean}  addAssistantPostfix Add Assistant postfix.
 * @param {string}   addAssistantPrefill Add Assistant prefill after the assistant postfix.
 * @param {boolean}  withSysPromptSupport Indicates if the Claude model supports the system prompt format.
 * @param {boolean}  useSystemPrompt Indicates if the system prompt format should be used.
 * @param {boolean}  excludePrefixes Exlude Human/Assistant prefixes.
 * @param {string}   addSysHumanMsg Add Human message between system prompt and assistant.
 * @returns {string} Prompt for Claude
 * @copyright Prompt Conversion script taken from RisuAI by kwaroran (GPLv3).
 */
export function convertClaudePrompt(messages, addAssistantPostfix, addAssistantPrefill, withSysPromptSupport, useSystemPrompt, addSysHumanMsg, excludePrefixes) {
    //Prepare messages for claude.
    //When 'Exclude Human/Assistant prefixes' checked, setting messages role to the 'system'(last message is exception).
    if (messages.length > 0) {
        messages.forEach((m) => {
            if (!m.content) {
                m.content = '';
            }
            if (m.tool_calls) {
                m.content += JSON.stringify(m.tool_calls);
            }
        });
        if (excludePrefixes) {
            messages.slice(0, -1).forEach(message => message.role = 'system');
        } else {
            messages[0].role = 'system';
        }
        //Add the assistant's message to the end of messages.
        if (addAssistantPostfix) {
            messages.push({
                role: 'assistant',
                content: addAssistantPrefill || '',
            });
        }
        // Find the index of the first message with an assistant role and check for a "'user' role/Human:" before it.
        let hasUser = false;
        const firstAssistantIndex = messages.findIndex((message, i) => {
            if (i >= 0 && (message.role === 'user' || message.content.includes('\n\nHuman: '))) {
                hasUser = true;
            }
            return message.role === 'assistant' && i > 0;
        });
        // When 2.1+ and 'Use system prompt' checked, switches to the system prompt format by setting the first message's role to the 'system'.
        // Inserts the human's message before the first the assistant one, if there are no such message or prefix found.
        if (withSysPromptSupport && useSystemPrompt) {
            messages[0].role = 'system';
            if (firstAssistantIndex > 0 && addSysHumanMsg && !hasUser) {
                messages.splice(firstAssistantIndex, 0, {
                    role: 'user',
                    content: addSysHumanMsg,
                });
            }
        } else {
            // Otherwise, use the default message format by setting the first message's role to 'user'(compatible with all claude models including 2.1.)
            messages[0].role = 'user';
            // Fix messages order for default message format when(messages > Context Size) by merging two messages with "\n\nHuman: " prefixes into one, before the first Assistant's message.
            if (firstAssistantIndex > 0 && !excludePrefixes) {
                messages[firstAssistantIndex - 1].role = firstAssistantIndex - 1 !== 0 && messages[firstAssistantIndex - 1].role === 'user' ? 'FixHumMsg' : messages[firstAssistantIndex - 1].role;
            }
        }
    }

    // Convert messages to the prompt.
    let requestPrompt = messages.map((v, i) => {
        // Set prefix according to the role. Also, when "Exclude Human/Assistant prefixes" is checked, names are added via the system prefix.
        let prefix = {
            'assistant': '\n\nAssistant: ',
            'user': '\n\nHuman: ',
            'system': i === 0 ? '' : v.name === 'example_assistant' ? '\n\nA: ' : v.name === 'example_user' ? '\n\nH: ' : excludePrefixes && v.name ? `\n\n${v.name}: ` : '\n\n',
            'FixHumMsg': '\n\nFirst message: ',
        }[v.role] ?? '';
        // Claude doesn't support message names, so we'll just add them to the message content.
        return `${prefix}${v.name && v.role !== 'system' ? `${v.name}: ` : ''}${v.content}`;
    }).join('');

    return requestPrompt;
}

/**
 * Convert ChatML objects into working with Anthropic's new Messaging API.
 * @param {object[]} messages Array of messages
 * @param {string}   prefillString User determined prefill string
 * @param {boolean}  useSysPrompt See if we want to use a system prompt
 * @param {boolean}  useTools See if we want to use tools
 * @param {PromptNames} names Prompt names
 * @returns {{messages: object[], systemPrompt: object[]}} Prompt for Anthropic
 */
export function convertClaudeMessages(messages, prefillString, useSysPrompt, useTools, names) {
    let systemPrompt = [];
    if (useSysPrompt) {
        // Collect leading text-only system messages up until the first non-system
        // or media-bearing system message, then remove them from messages.
        let i;
        for (i = 0; i < messages.length; i++) {
            if (messages[i].role !== 'system' || hasNonTextMediaPart(messages[i].content)) {
                break;
            }
            // Append example names if not already done by the frontend (e.g. for group chats).
            if (names.userName && messages[i].name === 'example_user') {
                prependNamePrefixToMessage(messages[i], names.userName);
            }
            if (names.charName && messages[i].name === 'example_assistant') {
                prependNamePrefixToMessage(messages[i], names.charName, text => names.startsWithGroupName(text));
            }
            if (Array.isArray(messages[i].content)) {
                for (const text of extractTextPartsFromContent(messages[i].content)) {
                    systemPrompt.push({ type: 'text', text });
                }
            } else {
                systemPrompt.push({ type: 'text', text: messages[i].content });
            }
        }

        messages.splice(0, i);

        // Check if the first message in the array is of type user, if not, interject with humanMsgFix or a blank message.
        // Also prevents erroring out if the messages array is empty.
        if (messages.length === 0) {
            messages.unshift({
                role: 'user',
                content: getPromptPlaceholder(),
            });
        }
    }

    // Now replace all further messages that have the role 'system' with the role 'user'. (or all if we're not using one)
    const parseToolInput = (raw) => {
        let parsed = raw;
        if (typeof raw === 'string') {
            const trimmed = raw.trim();
            if (!trimmed) {
                return {};
            }
            parsed = tryParse(trimmed);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return {};
        }
        return parsed;
    };

    const convertImageUrlPartToClaudeImage = (imageUrlField) => {
        const rawUrl = typeof imageUrlField === 'string' ? imageUrlField : imageUrlField?.url;
        if (typeof rawUrl !== 'string') return null;
        const trimmed = rawUrl.trim();
        if (!trimmed) return null;
        if (/^https?:\/\//i.test(trimmed)) {
            return {
                type: 'image',
                source: {
                    type: 'url',
                    url: trimmed,
                },
            };
        }
        if (trimmed.startsWith('data:')) {
            const commaIdx = trimmed.indexOf(',');
            if (commaIdx !== -1) {
                const header = trimmed.slice(5, commaIdx);
                const mimeType = header.split(';')[0]?.trim();
                const base64Data = trimmed.slice(commaIdx + 1).trim();
                if (mimeType && base64Data) {
                    return {
                        type: 'image',
                        source: {
                            type: 'base64',
                            media_type: mimeType,
                            data: base64Data,
                        },
                    };
                }
            }
        }
        return null;
    };

    const convertFilePartToClaudeDocument = (fileField) => {
        if (!fileField || typeof fileField !== 'object') return null;
        const rawData = typeof fileField.file_data === 'string' ? fileField.file_data.trim() : '';
        if (!rawData) return null;
        const title = typeof fileField.filename === 'string' ? fileField.filename.trim() : '';
        const titleFields = title ? { title } : {};
        if (/^https?:\/\//i.test(rawData)) {
            return {
                type: 'document',
                source: {
                    type: 'url',
                    url: rawData,
                },
                ...titleFields,
            };
        }
        if (rawData.startsWith('data:')) {
            const commaIdx = rawData.indexOf(',');
            if (commaIdx !== -1) {
                const header = rawData.slice(5, commaIdx);
                const mimeType = header.split(';')[0]?.trim();
                const base64Data = rawData.slice(commaIdx + 1).trim();
                if (mimeType && base64Data) {
                    return {
                        type: 'document',
                        source: {
                            type: 'base64',
                            media_type: mimeType,
                            data: base64Data,
                        },
                        ...titleFields,
                    };
                }
            }
        }
        return null;
    };

    // Extract and sanitize thinking / redacted_thinking blocks that must be echoed
    // verbatim before tool_use blocks. Anthropic will 400 if the signature is missing
    // or blocks are reordered when Extended Thinking + tool_use is in effect.
    const extractReasoningBlocks = (raw) => {
        if (!Array.isArray(raw)) return [];
        const out = [];
        for (const block of raw) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'thinking') {
                const preserved = { type: 'thinking', thinking: String(block.thinking || '') };
                if (typeof block.signature === 'string' && block.signature.length > 0) {
                    preserved.signature = block.signature;
                }
                out.push(preserved);
            } else if (block.type === 'redacted_thinking' && typeof block.data === 'string' && block.data.length > 0) {
                out.push({ type: 'redacted_thinking', data: block.data });
            }
        }
        return out;
    };

    const canReplayNativeContentBlocks = (message) => {
        if (message.role !== 'assistant' || !Array.isArray(message.native_content_blocks) || message.native_content_blocks.length === 0) {
            return false;
        }
        if (Array.isArray(message.content)) {
            return false;
        }
        const blocks = message.native_content_blocks.filter(block => block && typeof block === 'object');
        if (blocks.length === 0) {
            return false;
        }
        const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
        const nativeToolBlocks = blocks.filter(block => block.type === 'tool_use');
        if (nativeToolBlocks.length !== toolCalls.length) {
            return false;
        }
        if (toolCalls.length > 0) {
            const nativeToolIds = new Set(
                nativeToolBlocks
                    .filter(block => typeof block.id === 'string' && block.id.length > 0)
                    .map(block => block.id),
            );
            for (const tc of toolCalls) {
                if (!tc?.id || !nativeToolIds.has(tc.id)) {
                    return false;
                }
            }
        }
        if (typeof message.content === 'string') {
            const expectedText = message.content.replace(/\r/g, '').trim();
            const nativeText = blocks
                .filter(block => block.type === 'text' && typeof block.text === 'string')
                .map(block => block.text)
                .join('')
                .replace(/\r/g, '')
                .trim();
            if (expectedText !== nativeText) {
                return false;
            }
        }
        const hasPlainThinking = blocks.some(
            block => block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim().length > 0,
        );
        if (hasPlainThinking && message.reasoning === '') {
            return false;
        }
        return true;
    };

    messages.forEach((message) => {
        if (canReplayNativeContentBlocks(message)) {
            // Replay exact ordered native Anthropic blocks verbatim (preserving
            // interleaved thinking/text/citations/tool_use/server_tool_use/
            // web_search_tool_result positions for prefix-bound signatures and
            // pause_turn continuation).
            const replayedBlocks = message.native_content_blocks
                .filter(block => block && typeof block === 'object')
                .map(block => structuredClone(block));
            if (message.name) {
                const speakerPrefix = message.name === 'example_user'
                    ? names.userName
                    : (message.name === 'example_assistant' ? names.charName : message.name);
                const hasServerToolUse = replayedBlocks.some(block => block.type === 'server_tool_use');
                const firstTextIdx = replayedBlocks.findIndex(
                    block => block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0,
                );
                const hasThinkingAfterFirstText = firstTextIdx !== -1
                    && replayedBlocks.slice(firstTextIdx + 1).some(
                        block => block.type === 'thinking' || block.type === 'redacted_thinking',
                    );
                if (speakerPrefix && !hasServerToolUse && firstTextIdx !== -1 && !hasThinkingAfterFirstText) {
                    const firstTextBlock = replayedBlocks[firstTextIdx];
                    const skipForGroup = message.name === 'example_assistant' && names.startsWithGroupName?.(firstTextBlock.text);
                    if (!skipForGroup && !firstTextBlock.text.startsWith(`${speakerPrefix}: `)) {
                        firstTextBlock.text = `${speakerPrefix}: ${firstTextBlock.text}`;
                    }
                }
            }
            message.content = replayedBlocks;
            delete message.name;
            delete message.tool_calls;
            delete message.tool_call_id;
            delete message.reasoning_blocks;
            delete message.reasoning;
            delete message.signature;
            delete message.reasoning_details;
            delete message.native_content_blocks;
            delete message.native_parts;
            delete message.responses_output_items;
            return;
        }

        const reasoningBlocks = message.role === 'assistant' && message.reasoning !== ''
            ? extractReasoningBlocks(message.reasoning_blocks)
            : [];

        if (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
            const prefixBlocks = [];
            if (typeof message.content === 'string') {
                if (message.content.trim().length > 0) {
                    prefixBlocks.push({ type: 'text', text: message.name ? `${message.name}: ${message.content}` : message.content });
                }
                delete message.name;
            } else if (Array.isArray(message.content)) {
                for (const block of message.content) {
                    if (block && typeof block === 'object') {
                        prefixBlocks.push(block);
                    }
                }
            }
            const toolUseBlocks = message.tool_calls.map((tc) => ({
                type: 'tool_use',
                id: tc.id,
                name: tc.function.name,
                input: parseToolInput(tc.function.arguments),
            }));
            message.content = [...prefixBlocks, ...toolUseBlocks];
        }

        if (message.role === 'tool') {
            message.role = 'user';
            message.content = [{
                type: 'tool_result',
                tool_use_id: message.tool_call_id,
                content: Array.isArray(message.content)
                    ? message.content.map((part) => {
                        if (part?.type === 'text') {
                            return { type: 'text', text: String(part.text ?? '') };
                        }
                        if (part?.type === 'image'
                            && typeof part.data === 'string' && part.data.length > 0
                            && typeof part.mimeType === 'string' && part.mimeType.length > 0) {
                            return {
                                type: 'image',
                                source: {
                                    type: 'base64',
                                    media_type: part.mimeType,
                                    data: part.data,
                                },
                            };
                        }
                        if (part?.type === 'image_url') {
                            const converted = convertImageUrlPartToClaudeImage(part.image_url);
                            if (converted) {
                                return converted;
                            }
                        }
                        if (part?.type === 'file') {
                            return convertFilePartToClaudeDocument(part.file);
                        }
                        return part;
                    }).filter(Boolean)
                    : message.content,
            }];
        }

        if (message.role === 'system') {
            if (names.userName && message.name === 'example_user') {
                prependNamePrefixToMessage(message, names.userName);
            }
            if (names.charName && message.name === 'example_assistant') {
                prependNamePrefixToMessage(message, names.charName, text => names.startsWithGroupName(text));
            }
            message.role = 'user';

            // Delete name here so it doesn't get added later
            delete message.name;
        }

        // Convert everything to an array of it would be easier to work with
        if (typeof message.content === 'string') {
            // Take care of name properties since claude messages don't support them
            if (message.name) {
                message.content = `${message.name}: ${message.content}`;
            }

            message.content = [{ type: 'text', text: message.content }];
        } else if (Array.isArray(message.content)) {
            message.content = message.content.map((content) => {
                if (content.type === 'image_url') {
                    const converted = convertImageUrlPartToClaudeImage(content?.image_url);
                    if (converted) {
                        return converted;
                    }
                    const imageEntry = content?.image_url;
                    const imageData = typeof imageEntry === 'string' ? imageEntry : imageEntry?.url;
                    const mimeType = imageData?.split(';')?.[0].split(':')?.[1];
                    const base64Data = imageData?.split(',')?.[1];

                    return {
                        type: 'image',
                        source: {
                            type: 'base64',
                            media_type: mimeType,
                            data: base64Data,
                        },
                    };
                }

                if (content.type === 'file') {
                    return convertFilePartToClaudeDocument(content.file);
                }

                if (content.type === 'text') {
                    if (message.name) {
                        content.text = `${message.name}: ${content.text}`;
                    }

                    return { type: 'text', text: content.text };
                }

                return content;
            }).filter(Boolean);
        }

        // Prepend reasoning blocks so thinking / redacted_thinking precede tool_use
        // per Anthropic Extended Thinking contract.
        if (reasoningBlocks.length > 0 && Array.isArray(message.content)) {
            message.content = [...reasoningBlocks, ...message.content];
        }

        // Remove offending properties. Root-level `reasoning`, `signature`, and
        // `reasoning_details` are OAI/OpenRouter/Gemini-shaped sidecars that
        // /v1/messages rejects as extra inputs; thinking state already travelled
        // into the content array via the extracted `reasoning_blocks` above.
        delete message.name;
        delete message.tool_calls;
        delete message.tool_call_id;
        delete message.reasoning_blocks;
        delete message.reasoning;
        delete message.signature;
        delete message.reasoning_details;
        delete message.native_content_blocks;
        delete message.native_parts;
        delete message.responses_output_items;
    });

    // Images and documents in assistant messages should be moved to the next user message
    const isClaudeUserOnlyMediaBlock = (block) => block?.type === 'image' || block?.type === 'document';
    for (let i = 0; i < messages.length; i++) {
        if (messages[i].role === 'assistant' && messages[i].content.some(isClaudeUserOnlyMediaBlock)) {
            // Find the next user message
            let j = i + 1;
            while (j < messages.length && messages[j].role !== 'user') {
                j++;
            }

            // Move the media blocks
            if (j >= messages.length) {
                // If there is no user message after the assistant message, add a new one
                messages.splice(i + 1, 0, { role: 'user', content: [] });
            }

            messages[j].content.push(...messages[i].content.filter(isClaudeUserOnlyMediaBlock));
            messages[i].content = messages[i].content.filter(c => !isClaudeUserOnlyMediaBlock(c));
        }
    }

    // Shouldn't be conditional anymore, messages api expects the last role to be user unless we're explicitly prefilling
    if (prefillString) {
        messages.push({
            role: 'assistant',
            // Dangling whitespace are not allowed for prefilling
            content: [{ type: 'text', text: prefillString.trimEnd() }],
        });
    }

    const isThinkingBlock = (block) => block?.type === 'thinking' || block?.type === 'redacted_thinking';
    const canSafelyMergeAssistantContent = (prevContent, nextContent) => {
        if (!Array.isArray(nextContent) || !nextContent.some(isThinkingBlock)) {
            return true;
        }
        // Never append thinking / redacted_thinking after non-thinking content
        // or splice two signed thinking turns together, as Anthropic requires
        // thinking blocks to start the assistant turn with intact signatures.
        if (Array.isArray(prevContent) && prevContent.length > 0) {
            return false;
        }
        return true;
    };

    const appendOrMergeClaudeMessage = (targetList, role, content) => {
        const last = targetList[targetList.length - 1];
        if (last && last.role === role) {
            if (role === 'assistant' && !canSafelyMergeAssistantContent(last.content, content)) {
                targetList.push({
                    role: 'user',
                    content: [{ type: 'text', text: getPromptPlaceholder() }],
                });
                targetList.push({ role, content: [...content] });
            } else if (role === 'user' && useTools && content.some(block => block?.type === 'tool_result')) {
                const combined = [...last.content, ...content];
                const toolResults = combined.filter(block => block?.type === 'tool_result');
                const nonToolResults = combined.filter(block => block?.type !== 'tool_result');
                last.content = [...toolResults, ...nonToolResults];
            } else {
                last.content.push(...content);
            }
        } else {
            targetList.push({ role, content: [...content] });
        }
    };

    // Since the messaging endpoint only supports alternating user/assistant turns,
    // merge consecutive same-role messages except when doing so would place
    // thinking/redacted_thinking blocks after prior assistant content.
    const mergedMessages = [];
    messages.forEach((message) => {
        appendOrMergeClaudeMessage(mergedMessages, message.role, message.content);
    });

    if (!useTools) {
        mergedMessages.forEach((message) => {
            message.content = message.content.flatMap((content) => {
                if (content.type === 'tool_use') {
                    return [{ type: 'text', text: JSON.stringify(content.input) }];
                }
                if (content.type === 'tool_result') {
                    if (Array.isArray(content.content)) {
                        return content.content;
                    }
                    return [{ type: 'text', text: content.content }];
                }
                return [content];
            });
        });
    }

    // Anthropic rejects text blocks that are empty or whitespace-only. Drop
    // such blocks, then drop any message left with zero content blocks, then
    // re-merge adjacent same-role survivors that became neighbours while
    // preserving thinking block leading-position invariants.
    const compactedMessages = [];
    for (const message of mergedMessages) {
        const keptContent = message.content.filter((content) => {
            if (content.type !== 'text') return true;
            return typeof content.text === 'string' && content.text.trim() !== '';
        });
        if (keptContent.length === 0) continue;
        // Claude input messages accept only role and content. Chat history may
        // carry provider-specific metadata such as reasoning, which the
        // Messages API rejects even when the content itself is valid.
        appendOrMergeClaudeMessage(compactedMessages, message.role, keptContent);
    }

    if (compactedMessages.length === 0) {
        compactedMessages.push({
            role: 'user',
            content: [{ type: 'text', text: getPromptPlaceholder() }],
        });
    }

    return { messages: compactedMessages, systemPrompt: systemPrompt };
}

const CLAUDE_USER_CONTENT_BLOCK_TYPES = new Set([
    'text',
    'image',
    'document',
    'tool_result',
    'search_result',
]);

/**
 * Convert a trailing Claude assistant message into a valid user message when
 * thinking or no-prefill constraints prohibit trailing assistant prefill.
 * Strips assistant-only blocks (`thinking`, `redacted_thinking`, `tool_use`,
 * `server_tool_use`, `web_search_tool_result`, etc.) and assistant-only block
 * properties such as `citations`.
 *
 * @param {object[]} messages Converted Claude messages array (mutated in place)
 */
export function convertTrailingClaudeAssistantToUser(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return;

    while (messages.length > 0) {
        const last = messages[messages.length - 1];
        if (!last || last.role !== 'assistant') return;

        const rawBlocks = Array.isArray(last.content)
            ? last.content
            : (typeof last.content === 'string' && last.content.trim() !== ''
                ? [{ type: 'text', text: last.content }]
                : []);
        const sanitizedBlocks = [];
        for (const block of rawBlocks) {
            if (!block || typeof block !== 'object') continue;
            if (!CLAUDE_USER_CONTENT_BLOCK_TYPES.has(block.type)) continue;
            if (block.type === 'text') {
                if (typeof block.text !== 'string' || block.text.trim() === '') continue;
                const cleanText = { type: 'text', text: block.text };
                if (block.cache_control) {
                    cleanText.cache_control = block.cache_control;
                }
                sanitizedBlocks.push(cleanText);
            } else {
                sanitizedBlocks.push(block);
            }
        }

        if (sanitizedBlocks.length === 0) {
            if (messages.length > 1) {
                messages.pop();
                continue;
            }
            last.role = 'user';
            last.content = [{ type: 'text', text: getPromptPlaceholder() }];
            return;
        }

        last.role = 'user';
        last.content = sanitizedBlocks;
        return;
    }
}

const PROTOTYPE_POLLUTION_KEYS = new Set([
    '__proto__',
    'constructor',
    'prototype',
]);

/**
 * Luker-internal cross-protocol replay envelopes, signature sidecars, and
 * pipeline provenance fields that must never leak to any upstream endpoint.
 */
const INTERNAL_OUTBOUND_MESSAGE_BLACKLIST = new Set([
    'native_parts',
    'native_content_blocks',
    'responses_output_items',
    'reasoning_blocks',
    'signature',
    'reasoning_signature',
    'reasoning_duration',
    'reasoning_type',
    'invocations',
    'tool_invocations',
    'standalone_tool_turn',
    'tool_origin_name',
    'sourceFloorIndex',
    'applyPluginRegex',
    'substituteMacros',
    '_round',
]);

const INTERNAL_OUTBOUND_TOOL_CALL_BLACKLIST = new Set([
    'signature',
    'thoughtSignature',
]);

const OFFICIAL_REASONING_CONTENT_SOURCES = new Set([
    'deepseek',
    'moonshot',
    'zai',
    'minimax',
    'fireworks',
    'pollinations',
    'chutes',
    'electronhub',
    'nanogpt',
    'aimlapi',
    'siliconflow',
    'workers_ai',
]);

const OFFICIAL_PREFIX_SOURCES = new Set([
    'deepseek',
    'mistralai',
]);

const OFFICIAL_PARTIAL_SOURCES = new Set([
    'moonshot',
]);

const OFFICIAL_TOOL_PLAN_SOURCES = new Set([
    'cohere',
]);

const PROXY_TOOL_CALL_EXTRA_CONTENT_SOURCES = new Set([
    'openrouter',
    'custom',
    'electronhub',
    'nanogpt',
    'aimlapi',
    'chutes',
    'pollinations',
    'fireworks',
    'siliconflow',
    'workers_ai',
]);

const ALL_NON_CHAT_REPLAY_KEYS = Object.freeze([
    'native_parts',
    'native_content_blocks',
    'responses_output_items',
    'reasoning_blocks',
    'signature',
    'reasoning_details',
]);

const CLAUDE_UNUSED_REPLAY_KEYS = Object.freeze([
    'native_parts',
    'responses_output_items',
    'signature',
    'reasoning_details',
]);

const GOOGLE_UNUSED_REPLAY_KEYS = Object.freeze([
    'native_content_blocks',
    'responses_output_items',
    'reasoning_blocks',
    'reasoning_details',
]);

const RESPONSES_UNUSED_REPLAY_KEYS = Object.freeze([
    'native_parts',
    'native_content_blocks',
    'reasoning_blocks',
    'signature',
    'reasoning_details',
]);

const OPENROUTER_WITH_SIGNATURE_UNUSED_REPLAY_KEYS = Object.freeze([
    'native_parts',
    'native_content_blocks',
    'responses_output_items',
    'reasoning_blocks',
]);

const OPENROUTER_NO_SIGNATURE_UNUSED_REPLAY_KEYS = Object.freeze([
    'native_parts',
    'native_content_blocks',
    'responses_output_items',
    'reasoning_blocks',
    'signature',
]);

function stripReplayKeysFromMessages(messages, keysToStrip) {
    if (!Array.isArray(messages)) return messages;
    return messages.map((msg) => {
        if (!msg || typeof msg !== 'object') return msg;
        if (!keysToStrip.some((key) => key in msg)) {
            return msg;
        }
        const clone = { ...msg };
        for (const key of keysToStrip) {
            delete clone[key];
        }
        return clone;
    });
}

/**
 * Strip provider-specific internal replay envelopes before prompt post-processing
 * (e.g. role merging) so foreign native blocks never block same-role collapsing.
 * @param {any} messages
 * @returns {any}
 */
export function stripNonChatReplayFields(messages) {
    return stripReplayKeysFromMessages(messages, ALL_NON_CHAT_REPLAY_KEYS);
}

/**
 * Strip structured replay sidecars that the target outbound channel does not consume
 * before running `postProcessPrompt` / `mergeMessages`, so stale or cross-source
 * signatures and native blocks never block consecutive same-role collapsing while
 * preserving plaintext `reasoning` / `reasoning_content` and `tool_calls[].extra_content`.
 *
 * @param {any} messages
 * @param {string} source Target chat_completion_source identifier
 * @param {{ model?: string }} [options]
 * @returns {any}
 */
export function stripUnusedReplayFieldsForSource(messages, source, options = {}) {
    if (!Array.isArray(messages)) return messages;
    const normalizedSource = typeof source === 'string' ? source.trim().toLowerCase() : '';
    switch (normalizedSource) {
        case 'claude':
            return stripReplayKeysFromMessages(messages, CLAUDE_UNUSED_REPLAY_KEYS);
        case 'makersuite':
        case 'vertexai':
            return stripReplayKeysFromMessages(messages, GOOGLE_UNUSED_REPLAY_KEYS);
        case 'openai_responses':
            return stripReplayKeysFromMessages(messages, RESPONSES_UNUSED_REPLAY_KEYS);
        case 'openrouter':
            return stripReplayKeysFromMessages(
                messages,
                isOpenRouterReasoningSignatureModel(options?.model)
                    ? OPENROUTER_WITH_SIGNATURE_UNUSED_REPLAY_KEYS
                    : OPENROUTER_NO_SIGNATURE_UNUSED_REPLAY_KEYS,
            );
        default:
            return stripNonChatReplayFields(messages);
    }
}

function shouldStripOutboundMessageKey(key, normalizedSource, isCustomPassthrough, options) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key) || INTERNAL_OUTBOUND_MESSAGE_BLACKLIST.has(key)) {
        return true;
    }
    if (isCustomPassthrough) {
        return false;
    }
    switch (key) {
        case 'reasoning':
        case 'reasoning_details':
            return normalizedSource !== 'openrouter';
        case 'reasoning_content':
            return !options?.preserveReasoningContent && !OFFICIAL_REASONING_CONTENT_SOURCES.has(normalizedSource);
        case 'prefix':
            return !OFFICIAL_PREFIX_SOURCES.has(normalizedSource);
        case 'partial':
            return !OFFICIAL_PARTIAL_SOURCES.has(normalizedSource);
        case 'tool_plan':
            return !OFFICIAL_TOOL_PLAN_SOURCES.has(normalizedSource);
        case 'refusal':
            return normalizedSource === 'cohere';
        default:
            return false;
    }
}

/**
 * Serialize outbound chat completion messages through an exact blacklist:
 * - Always strips Luker-internal cross-protocol replay envelopes, signature
 *   sidecars, and pipeline markers (`native_*`, `responses_output_items`,
 *   `reasoning_blocks`, `signature`, `tool_calls[].signature`, etc.).
 * - Strips unsupported cross-provider reasoning/prefill keys per official
 *   channel while keeping valid extension/unknown fields (`cache_control`,
 *   `audio`, `tool_calls[].index`, custom fields).
 * - Preserves all non-internal protocol/extension fields when `source === 'custom'`
 *   or `options.isCustomEndpoint` is true.
 *
 * @param {any} messages
 * @param {string} source Chat completion source key
 * @param {{ isCustomEndpoint?: boolean, preserveToolCallExtraContent?: boolean, preserveReasoningContent?: boolean }} [options]
 * @returns {any}
 */
export function serializeOutboundMessagesForSource(messages, source, options = {}) {
    if (!Array.isArray(messages)) return messages;
    const normalizedSource = typeof source === 'string' ? source.trim().toLowerCase() : '';
    const isCustomPassthrough = normalizedSource === 'custom' || Boolean(options?.isCustomEndpoint);
    const allowToolCallExtraContent = isCustomPassthrough
        || Boolean(options?.preserveToolCallExtraContent)
        || PROXY_TOOL_CALL_EXTRA_CONTENT_SOURCES.has(normalizedSource);

    return messages.map((msg) => {
        if (!msg || typeof msg !== 'object') return msg;
        const out = {};
        for (const key of Object.keys(msg)) {
            if (shouldStripOutboundMessageKey(key, normalizedSource, isCustomPassthrough, options)) {
                continue;
            }
            if (key === 'tool_calls' && Array.isArray(msg.tool_calls)) {
                out.tool_calls = msg.tool_calls.map((tc) => {
                    if (!tc || typeof tc !== 'object') return tc;
                    const cleanCall = {};
                    for (const tcKey of Object.keys(tc)) {
                        if (PROTOTYPE_POLLUTION_KEYS.has(tcKey) || INTERNAL_OUTBOUND_TOOL_CALL_BLACKLIST.has(tcKey)) {
                            continue;
                        }
                        if (tcKey === 'extra_content' && !allowToolCallExtraContent) {
                            continue;
                        }
                        if (tc[tcKey] !== undefined) {
                            cleanCall[tcKey] = tc[tcKey];
                        }
                    }
                    return cleanCall;
                });
                continue;
            }
            out[key] = msg[key];
        }
        return out;
    });
}

function hasNonTextMediaPart(content) {
    if (!Array.isArray(content)) {
        return false;
    }
    return content.some(part => part && typeof part === 'object' && part.type !== 'text');
}

function extractTextPartsFromContent(content) {
    if (typeof content === 'string') {
        return [content];
    }
    if (!Array.isArray(content)) {
        return [];
    }
    const texts = [];
    for (const part of content) {
        if (typeof part === 'string') {
            texts.push(part);
        } else if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
            texts.push(part.text);
        }
    }
    return texts;
}

/**
 * Prepends a speaker name prefix to a message's content whether it is a plain
 * string or an array of multimodal content parts.
 * @param {object} message Message object to mutate in place
 * @param {string} prefix Speaker name prefix (without trailing colon)
 * @param {((text: string) => boolean)|null} [extraSkipCheck] Optional predicate to skip prefixing
 * @returns {void}
 */
function prependNamePrefixToMessage(message, prefix, extraSkipCheck = null) {
    if (!prefix) {
        return;
    }

    const formattedPrefix = `${prefix}: `;
    if (typeof message.content === 'string') {
        if (!message.content.startsWith(formattedPrefix) && !extraSkipCheck?.(message.content)) {
            message.content = `${formattedPrefix}${message.content}`;
        }
        return;
    }

    if (Array.isArray(message.content)) {
        const firstTextPart = message.content.find(part => part && part.type === 'text' && typeof part.text === 'string');
        if (firstTextPart) {
            if (!firstTextPart.text.startsWith(formattedPrefix) && !extraSkipCheck?.(firstTextPart.text)) {
                firstTextPart.text = `${formattedPrefix}${firstTextPart.text}`;
            }
        } else {
            message.content.unshift({ type: 'text', text: `${prefix}:` });
        }
    }
}

/**
 * Appends string or multimodal array content onto an existing message without
 * stringifying array parts.
 * @param {object} targetMessage Target message to mutate in place
 * @param {string|object[]} appendedContent Content to append
 * @returns {void}
 */
function appendContentToMessage(targetMessage, appendedContent) {
    if (typeof targetMessage.content === 'string' && typeof appendedContent === 'string') {
        targetMessage.content += '\n\n' + appendedContent;
        return;
    }

    const toParts = (content) => {
        if (Array.isArray(content)) {
            return content;
        }
        if (typeof content === 'string' && content.length > 0) {
            return [{ type: 'text', text: content }];
        }
        return [];
    };

    const targetParts = [...toParts(targetMessage.content)];
    for (const part of toParts(appendedContent)) {
        if (part?.type === 'text' && targetParts.length > 0 && targetParts[targetParts.length - 1]?.type === 'text') {
            targetParts[targetParts.length - 1] = {
                ...targetParts[targetParts.length - 1],
                text: `${targetParts[targetParts.length - 1].text}\n\n${part.text}`,
            };
        } else {
            targetParts.push(part);
        }
    }

    targetMessage.content = targetParts;
}

/**
 * Convert a prompt from the ChatML objects to the format used by Cohere.
 * @param {object[]} messages Array of messages
 * @param {PromptNames} names Prompt names
 * @param {{ isCustomEndpoint?: boolean }} [options]
 * @returns {{chatHistory: object[]}} Prompt for Cohere
 */
export function convertCohereMessages(messages, names, options = {}) {
    messages = options?.isCustomEndpoint
        ? messages.map(msg => (msg && typeof msg === 'object' ? { ...msg } : msg))
        : stripNonChatReplayFields(messages);
    if (messages.length === 0) {
        messages.unshift({
            role: 'user',
            content: getPromptPlaceholder(),
        });
    }

    const hasNonEmptyContent = (content) => (
        (typeof content === 'string' && content.trim().length > 0)
        || (Array.isArray(content) && content.length > 0)
    );

    const processed = [];
    for (const rawMsg of messages) {
        const msg = { ...rawMsg };

        // No names support (who would've thought)
        if (msg.name) {
            if (msg.role == 'system' && msg.name == 'example_assistant') {
                prependNamePrefixToMessage(msg, names.charName, text => names.startsWithGroupName(text));
            }
            if (msg.role == 'system' && msg.name == 'example_user') {
                prependNamePrefixToMessage(msg, names.userName);
            }
            if (msg.role !== 'system') {
                prependNamePrefixToMessage(msg, msg.name);
            }
            delete msg.name;
        }

        // Tool calls require an assistant primer when the tool-call turn has no content of its own.
        if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0 && !hasNonEmptyContent(msg.content)) {
            const prev = processed.length > 0 ? processed[processed.length - 1] : null;
            if (prev && prev.role === 'assistant' && !Array.isArray(prev.tool_calls)) {
                msg.content = prev.content;
                processed.pop();
            } else {
                msg.content = `I'm going to call a tool for that: ${msg.tool_calls.map(tc => tc?.function?.name).join(', ')}`;
            }
        }

        processed.push(msg);
    }

    return { chatHistory: serializeOutboundMessagesForSource(processed, 'cohere', options) };
}

/**
 * Convert a prompt from the ChatML objects to the format used by Google MakerSuite models.
 * @param {object[]} messages Array of messages
 * @param {string} model Model name
 * @param {boolean} useSysPrompt Use system prompt
 * @param {PromptNames} names Prompt names
 * @returns {{contents: *[], system_instruction: {parts: {text: string}[]}}} Prompt for Google MakerSuite models
 */
export function convertGooglePrompt(messages, model, useSysPrompt, names) {
    const sysPrompt = [];

    if (useSysPrompt) {
        while (messages.length > 1 && messages[0].role === 'system' && !hasNonTextMediaPart(messages[0].content)) {
            // Append example names if not already done by the frontend (e.g. for group chats).
            if (names.userName && messages[0].name === 'example_user') {
                prependNamePrefixToMessage(messages[0], names.userName);
            }
            if (names.charName && messages[0].name === 'example_assistant') {
                prependNamePrefixToMessage(messages[0], names.charName, text => names.startsWithGroupName(text));
            }
            if (Array.isArray(messages[0].content)) {
                sysPrompt.push(...extractTextPartsFromContent(messages[0].content));
            } else {
                sysPrompt.push(messages[0].content);
            }
            messages.shift();
        }
    }

    const system_instruction = { parts: sysPrompt.map(text => ({ text })) };
    const toolNameMap = {};
    const genuineToolCallIds = new Set();

    const geminiCaps = resolveModelCapabilities(model, { source: 'gemini' });
    const noPrefillModel = geminiCaps.prefill === 'unsupported';

    const contents = [];
    messages.forEach((message, index) => {
        // fix the roles
        const isToolMessage = message.role === 'tool';
        if (message.role === 'system' || message.role === 'tool') {
            message.role = 'user';
        } else if (message.role === 'assistant') {
            // A trailing model turn is a prefill, which is rejected by the newest models
            message.role = noPrefillModel && index === messages.length - 1 ? 'user' : 'model';
        }

        // When exact native Gemini Parts were captured for this model turn, replay them
        // verbatim in original order so per-Part thoughtSignature, interleaved text,
        // functionCall ids, and inlineData remain intact.
        let replayedContentImages = [];
        const canReplayNativeParts = (() => {
            if (message.role !== 'model' || !Array.isArray(message.native_parts) || message.native_parts.length === 0) {
                return false;
            }
            const parts = message.native_parts.filter(part => part && typeof part === 'object');
            if (parts.length === 0) {
                return false;
            }
            const hasPlainThought = parts.some(
                part => Boolean(part.thought) && typeof part.text === 'string' && part.text.trim().length > 0,
            );
            if (hasPlainThought && message.reasoning === '') {
                return false;
            }
            const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
            const nativeCalls = parts
                .map(part => part.functionCall ?? part.function_call)
                .filter(fc => fc && typeof fc === 'object' && fc.name);
            if (nativeCalls.length !== toolCalls.length) {
                return false;
            }
            if (toolCalls.length > 0) {
                const nativeCallIds = new Set(
                    nativeCalls
                        .map(fc => (typeof fc.id === 'string' && fc.id.length > 0 ? fc.id : null))
                        .filter(Boolean),
                );
                const nativeNameCounts = new Map();
                for (const fc of nativeCalls) {
                    const name = String(fc.name);
                    nativeNameCounts.set(name, (nativeNameCounts.get(name) || 0) + 1);
                }
                for (const tc of toolCalls) {
                    const tcId = typeof tc?.id === 'string' ? tc.id : '';
                    const tcName = String(tc?.function?.name || '');
                    if (nativeCallIds.size > 0 && tcId && !tcId.startsWith('gemini_call_') && !nativeCallIds.has(tcId)) {
                        return false;
                    }
                    if (tcName) {
                        const remaining = nativeNameCounts.get(tcName) || 0;
                        if (remaining <= 0) {
                            return false;
                        }
                        nativeNameCounts.set(tcName, remaining - 1);
                    }
                }
            }
            const nativeText = parts
                .filter(part => !part.thought && typeof part.text === 'string')
                .map(part => part.text)
                .join('')
                .replace(/\r/g, '')
                .trim();
            const normalizeImageMime = (mime) => {
                const lower = String(mime || '').toLowerCase();
                return lower === 'image/jpg' ? 'image/jpeg' : lower;
            };
            const nativeInlineImages = parts
                .filter(part => !part.thought && (part.inlineData || part.inline_data || part.inlineDataRef))
                .map(part => {
                    const inline = part.inlineData ?? part.inline_data;
                    if (inline && typeof inline === 'object') {
                        return {
                            kind: 'inline',
                            mimeType: normalizeImageMime(inline.mimeType ?? inline.mime_type),
                            data: String(inline.data ?? ''),
                        };
                    }
                    const ref = part.inlineDataRef;
                    return {
                        kind: 'ref',
                        mimeType: normalizeImageMime(ref?.mimeType ?? ref?.mime_type),
                        url: String(ref?.url ?? ''),
                    };
                })
                .filter(img => img.mimeType && (img.kind === 'ref' ? Boolean(img.url) : Boolean(img.data)));

            if (Array.isArray(message.content)) {
                const contentTexts = [];
                const contentImages = [];
                for (const item of message.content) {
                    if (!item || typeof item !== 'object') {
                        return false;
                    }
                    if (item.type === 'text' && typeof item.text === 'string') {
                        contentTexts.push(item.text);
                    } else if (item.type === 'image_url' && typeof item.image_url?.url === 'string') {
                        const match = /^data:([^;]+);base64,(.*)$/s.exec(item.image_url.url);
                        if (!match) {
                            return false;
                        }
                        contentImages.push({ mimeType: normalizeImageMime(match[1]), data: match[2] });
                    } else {
                        return false;
                    }
                }
                const expectedText = contentTexts.join('').replace(/\r/g, '').trim();
                if (expectedText !== nativeText) {
                    return false;
                }
                if (contentImages.length !== nativeInlineImages.length) {
                    return false;
                }
                for (let imgIdx = 0; imgIdx < contentImages.length; imgIdx++) {
                    if (contentImages[imgIdx].mimeType !== nativeInlineImages[imgIdx].mimeType) {
                        return false;
                    }
                    if (nativeInlineImages[imgIdx].kind === 'inline'
                        && contentImages[imgIdx].data !== nativeInlineImages[imgIdx].data) {
                        return false;
                    }
                    if (nativeInlineImages[imgIdx].kind === 'ref' && !contentImages[imgIdx].data) {
                        return false;
                    }
                }
                replayedContentImages = contentImages;
            } else {
                if (nativeInlineImages.length > 0) {
                    return false;
                }
                if (typeof message.content === 'string') {
                    const expectedText = message.content.replace(/\r/g, '').trim();
                    if (expectedText !== nativeText) {
                        return false;
                    }
                }
            }
            return true;
        })();

        if (canReplayNativeParts) {
            let replayedImageCursor = 0;
            const nativeParts = message.native_parts
                .filter(part => part && typeof part === 'object')
                .map((part) => {
                    const cloned = structuredClone(part);
                    if (!cloned.thought && (cloned.inlineData || cloned.inline_data || cloned.inlineDataRef)) {
                        const contentImage = replayedContentImages[replayedImageCursor++];
                        if (!cloned.inlineData && !cloned.inline_data && cloned.inlineDataRef && contentImage) {
                            cloned.inlineData = {
                                mimeType: contentImage.mimeType,
                                data: contentImage.data,
                            };
                            delete cloned.inlineDataRef;
                        }
                    }
                    return cloned;
                });
            if (message.name) {
                const speakerPrefix = message.name === 'example_user'
                    ? names.userName
                    : (message.name === 'example_assistant' ? names.charName : message.name);
                const firstVisibleTextPart = nativeParts.find(
                    part => !part.thought && typeof part.text === 'string' && part.text.trim().length > 0,
                );
                if (speakerPrefix && firstVisibleTextPart) {
                    const skipForGroup = message.name === 'example_assistant' && names.startsWithGroupName?.(firstVisibleTextPart.text);
                    if (!skipForGroup && !firstVisibleTextPart.text.startsWith(`${speakerPrefix}: `)) {
                        firstVisibleTextPart.text = `${speakerPrefix}: ${firstVisibleTextPart.text}`;
                    }
                }
                delete message.name;
            }
            const fallbackToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
            let nativeCallIdx = 0;
            for (const part of nativeParts) {
                const fc = part.functionCall ?? part.function_call;
                if (fc?.name) {
                    const fallbackId = fallbackToolCalls[nativeCallIdx]?.id || `gemini_call_${nativeCallIdx + 1}`;
                    nativeCallIdx += 1;
                    if (typeof fc.id === 'string' && fc.id.length > 0) {
                        toolNameMap[fc.id] = fc.name;
                        genuineToolCallIds.add(fc.id);
                    }
                    if (fallbackId) {
                        // Overwrite in chronological order so multi-turn fallback IDs
                        // (`gemini_call_1`) resolve to the most recent model turn.
                        toolNameMap[fallbackId] = fc.name;
                        if (!(typeof fc.id === 'string' && fc.id.length > 0)) {
                            genuineToolCallIds.delete(fallbackId);
                        }
                    }
                }
            }
            for (const tc of fallbackToolCalls) {
                if (tc?.id && tc?.function?.name && !Object.hasOwn(toolNameMap, tc.id)) {
                    toolNameMap[tc.id] = tc.function.name;
                }
            }
            if (nativeParts.length > 0) {
                contents.push({
                    role: message.role,
                    parts: nativeParts,
                });
                return;
            }
        }
        delete message.native_parts;
        delete message.native_content_blocks;
        delete message.responses_output_items;

        // Convert the content to an array of parts
        if (!Array.isArray(message.content)) {
            const hasToolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
            const hasToolCallId = typeof message.tool_call_id === 'string' && message.tool_call_id.length > 0;

            if (hasToolCalls) {
                const textStr = String(message.content ?? '');
                const combined = [];
                if (textStr.length > 0) {
                    combined.push({ type: 'text', text: textStr });
                }
                combined.push({ type: 'tool_calls', tool_calls: message.tool_calls });
                message.content = combined;
            } else if (hasToolCallId) {
                message.content = [{ type: 'tool_call_id', tool_call_id: message.tool_call_id, content: String(message.content ?? '') }];
            } else {
                message.content = [{ type: 'text', text: String(message.content ?? '') }];
            }
        } else if (isToolMessage) {
            // Tool results built with `toolResult()` arrive as typed content
            // parts. Gemini carries non-text payloads on `FunctionResponse.parts`.
            const toolCallId = typeof message.tool_call_id === 'string' ? message.tool_call_id : '';
            const name = toolNameMap[toolCallId] ?? 'unknown';
            const hasGenuineId = Boolean(toolCallId && genuineToolCallIds.has(toolCallId));
            const textParts = message.content
                .filter(part => part?.type === 'text')
                .map(part => String(part.text ?? ''));
            const functionResponse = {
                name,
                response: { name, content: textParts.join('\n\n') },
                ...(hasGenuineId ? { id: toolCallId } : {}),
            };
            const mediaParts = [];
            for (const part of message.content) {
                if (part?.type === 'image'
                    && typeof part.data === 'string' && part.data.length > 0
                    && typeof part.mimeType === 'string' && part.mimeType.length > 0) {
                    mediaParts.push({
                        inlineData: {
                            mimeType: part.mimeType,
                            data: part.data,
                        },
                    });
                } else if (part?.type === 'image_url') {
                    const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
                    if (typeof url === 'string' && url.startsWith('data:')) {
                        const [header, base64Data] = url.split(',');
                        const mimeType = header.match(/data:([^;]+)/)?.[1] || 'image/png';
                        if (base64Data) {
                            mediaParts.push({
                                inlineData: {
                                    mimeType,
                                    data: base64Data,
                                },
                            });
                        }
                    }
                } else if (part?.type === 'file') {
                    const url = typeof part.file?.file_data === 'string' ? part.file.file_data.trim() : '';
                    if (url.startsWith('data:')) {
                        const commaIdx = url.indexOf(',');
                        if (commaIdx !== -1) {
                            const header = url.slice(0, commaIdx);
                            const base64Data = url.slice(commaIdx + 1).trim();
                            const mimeType = header.match(/data:([^;]+)/)?.[1]?.trim() || 'application/pdf';
                            if (base64Data) {
                                mediaParts.push({
                                    inlineData: {
                                        mimeType,
                                        data: base64Data,
                                    },
                                });
                            }
                        }
                    }
                }
            }
            if (mediaParts.length > 0) {
                functionResponse.parts = mediaParts;
            }
            message.content = [{ functionResponse }];
        } else if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
            message.content = [...message.content, { type: 'tool_calls', tool_calls: message.tool_calls }];
        }

        // similar story as claude
        if (message.name) {
            message.content.forEach((part) => {
                if (part.type !== 'text') {
                    return;
                }
                if (message.name === 'example_user') {
                    if (names.userName && !part.text.startsWith(`${names.userName}: `)) {
                        part.text = `${names.userName}: ${part.text}`;
                    }
                } else if (message.name === 'example_assistant') {
                    if (names.charName && !part.text.startsWith(`${names.charName}: `) && !names.startsWithGroupName(part.text)) {
                        part.text = `${names.charName}: ${part.text}`;
                    }
                } else {
                    if (!part.text.startsWith(`${message.name}: `)) {
                        part.text = `${message.name}: ${part.text}`;
                    }
                }
            });

            delete message.name;
        }

        //create the prompt parts
        const parts = [];
        message.content.forEach((part) => {
            const addDataUrlPart = (/** @type {string} */ url, /** @type {string} */ defaultMimeType, /** @type {string?} */ detail = null) => {
                if (typeof url === 'string' && url.startsWith('data:')) {
                    const commaIdx = url.indexOf(',');
                    if (commaIdx === -1) {
                        return;
                    }
                    const header = url.slice(0, commaIdx);
                    const base64Data = url.slice(commaIdx + 1).trim();
                    if (!base64Data) {
                        return;
                    }
                    const mimeType = header.match(/data:([^;]+)/)?.[1]?.trim() || defaultMimeType;
                    const mediaResolution = GEMINI_MEDIA_RESOLUTION[detail] || null;

                    const part = {
                        inlineData: {
                            mimeType: mimeType,
                            data: base64Data,
                        },
                    };

                    // https://ai.google.dev/gemini-api/docs/gemini-3#media_resolution
                    if (geminiCaps.media.mediaResolution && mediaResolution) {
                        part.mediaResolution = {
                            level: mediaResolution,
                        };
                    }

                    parts.push(part);
                }
            };

            if (part.functionResponse) {
                parts.push(part);
            } else if (part.type === 'text') {
                parts.push({ text: part.text });
            } else if (part.type === 'tool_call_id') {
                const name = toolNameMap[part.tool_call_id] ?? 'unknown';
                const hasGenuineId = Boolean(part.tool_call_id && genuineToolCallIds.has(part.tool_call_id));
                parts.push({
                    functionResponse: {
                        name: name,
                        response: { name: name, content: part.content },
                        ...(hasGenuineId ? { id: part.tool_call_id } : {}),
                    },
                });
            } else if (part.type === 'tool_calls') {
                part.tool_calls.forEach((toolCall) => {
                    const rawId = typeof toolCall.id === 'string' ? toolCall.id : '';
                    const isSyntheticFallback = /^gemini_call_\d+$/.test(rawId);
                    const wireId = rawId && !isSyntheticFallback ? rawId : '';
                    parts.push({
                        functionCall: {
                            name: toolCall.function.name,
                            args: tryParse(toolCall.function.arguments) ?? toolCall.function.arguments,
                            ...(wireId ? { id: wireId } : {}),
                        },
                        ...(message.role === 'model' && toolCall.signature ? { thoughtSignature: toolCall.signature } : {}),
                    });

                    if (rawId) {
                        toolNameMap[rawId] = toolCall.function.name;
                        if (wireId) {
                            genuineToolCallIds.add(wireId);
                        } else {
                            genuineToolCallIds.delete(rawId);
                        }
                    }
                });
            } else if (part.type === 'image_url') {
                const imageUrl = part.image_url?.url;
                const detail = part.image_url?.detail;
                addDataUrlPart(imageUrl, 'image/png', detail);
            } else if (part.type === 'video_url') {
                const videoUrl = part.video_url?.url;
                const detail = part.video_url?.detail;
                addDataUrlPart(videoUrl, 'video/mp4', detail);
            } else if (part.type === 'audio_url') {
                const audioUrl = part.audio_url?.url;
                addDataUrlPart(audioUrl, 'audio/mpeg');
            } else if (part.type === 'file') {
                const fileData = part.file?.file_data;
                addDataUrlPart(fileData, 'application/pdf');
            }
        });

        // https://ai.google.dev/gemini-api/docs/gemini-3#migrating_from_other_models
        // Inject stored thought signatures, or fall back to bypass magic for Gemini 3/4
        if (geminiCaps.media.thoughtSignature && message.role === 'model') {
            const skipSignatureMagic = 'skip_thought_signature_validator';
            const textSignature = message.signature;
            const isGemini4Family = geminiCaps.family === 'gemini-4' || geminiCaps.family === 'gemini-helium';

            if (isGemini4Family) {
                if (isThoughtSignaturesEnabled() && textSignature) {
                    const signedPart = parts.findLast(part => typeof part.text === 'string');
                    if (signedPart && !signedPart.thoughtSignature) {
                        signedPart.thoughtSignature = textSignature;
                    }
                }
                parts.forEach((part) => {
                    if (part.functionCall && !part.thoughtSignature) {
                        part.thoughtSignature = skipSignatureMagic;
                    }
                });
            } else {
                parts.forEach((part) => {
                    if (part.thoughtSignature) {
                        return;
                    }
                    if (isThoughtSignaturesEnabled() && textSignature && typeof part.text === 'string') {
                        part.thoughtSignature = textSignature;
                    } else if (geminiCaps.media.requiresToolThoughtSignature) {
                        // Gemini 3/4: Fall back to bypass magic for function calls (mandatory) and images
                        if (part.functionCall && !part.thoughtSignature) {
                            part.thoughtSignature = skipSignatureMagic;
                        }
                        if (geminiCaps.media.requiresImageThoughtSignature) {
                            if (typeof part.text === 'string' || part.inlineData) {
                                part.thoughtSignature = skipSignatureMagic;
                            }
                        }
                    }
                    // Gemini 2.5 without stored signatures: signatures are optional, no bypass needed
                });
            }
        }

        // One input message = one output content entry, with ONE exception:
        // consecutive tool-response messages are grouped below. General
        // same-role squashing is deliberately NOT done here — the Google API
        // does not require alternating roles (see the Content type reference:
        // https://ai.google.dev/api/caching -- `role` is described only as
        // "Must be either 'user' or 'model'", with no sequence constraint),
        // and hard-coding it would override the user's
        // `custom_prompt_post_processing` choice for Google users only (the
        // historical behavior introduced by upstream ST PR #1973,
        // 2024-03-27, motivated by an unverified "gemini-1.5-pro was
        // incoherent without merging" claim). Users who want same-role
        // squashing can pick "Merge consecutive roles" (MERGE) in Settings;
        // the generic postProcessPrompt runs in the handler preamble
        // (src/endpoints/backends/chat-completions.js:1162-1170) before this
        // converter, so their choice is honored.
        //
        // Tool responses are the exception because the API requires it, not
        // as a style preference: every functionCall part in a model turn must
        // be answered by functionResponse parts in the SAME following turn. A
        // caller replaying N tool results as N separate role:'tool' messages
        // (the OpenAI shape) would otherwise emit N user contents each holding
        // one functionResponse, and Gemini rejects that with "number of
        // function response parts is not equal to the number of function call
        // parts of the function call turn". Group them.
        const isToolResponse = parts.some(part => part.functionResponse);
        const previous = contents[contents.length - 1];
        if (isToolResponse && previous && previous.role === message.role
            && Array.isArray(previous.parts) && previous.parts.some(part => part.functionResponse)) {
            previous.parts.push(...parts);
        } else {
            contents.push({
                role: message.role,
                parts: parts,
            });
        }
    });

    return { contents: contents, system_instruction: system_instruction };
}

/**
 * Convert AI21 prompt. Classic: system message squash, user/assistant message merge.
 * @param {object[]} messages Array of messages
 * @param {PromptNames} names Prompt names
 * @param {{ isCustomEndpoint?: boolean }} [options]
 * @returns {object[]} Prompt for AI21
 */
export function convertAI21Messages(messages, names, options = {}) {
    if (!Array.isArray(messages)) {
        return [];
    }
    messages = (options?.isCustomEndpoint ? messages : stripNonChatReplayFields(messages))
        .map(msg => (msg && typeof msg === 'object' ? { ...msg } : msg));

    // Collect leading text-only system messages up until the first non-system or media-bearing system message.
    let i = 0, systemPrompt = '';

    for (i = 0; i < messages.length; i++) {
        if (messages[i].role !== 'system' || hasNonTextMediaPart(messages[i].content)) {
            break;
        }
        // Append example names if not already done by the frontend (e.g. for group chats).
        if (names.userName && messages[i].name === 'example_user') {
            prependNamePrefixToMessage(messages[i], names.userName);
        }
        if (names.charName && messages[i].name === 'example_assistant') {
            prependNamePrefixToMessage(messages[i], names.charName, text => names.startsWithGroupName(text));
        }
        const textChunk = Array.isArray(messages[i].content)
            ? extractTextPartsFromContent(messages[i].content).join('\n\n')
            : String(messages[i].content ?? '');
        systemPrompt += `${textChunk}\n\n`;
    }

    messages.splice(0, i);

    // Prevent erroring out if the messages array is empty.
    if (messages.length === 0) {
        messages.unshift({
            role: 'user',
            content: getPromptPlaceholder(),
        });
    }

    if (systemPrompt) {
        messages.unshift({
            role: 'system',
            content: systemPrompt.trim(),
        });
    }

    // Doesn't support completion names, so prepend if not already done by the frontend (e.g. for group chats).
    messages.forEach(msg => {
        if ('name' in msg) {
            if (msg.role === 'system' && msg.name === 'example_user') {
                prependNamePrefixToMessage(msg, names.userName);
            } else if (msg.role === 'system' && msg.name === 'example_assistant') {
                prependNamePrefixToMessage(msg, names.charName, text => names.startsWithGroupName(text));
            } else if (msg.role !== 'system') {
                prependNamePrefixToMessage(msg, msg.name);
            }
            delete msg.name;
        }
    });

    // Since the messaging endpoint only supports alternating turns, merge adjacent
    // same-role messages safely while preserving multimodal arrays and tool boundaries.
    let mergedMessages = [];
    messages.forEach((message) => {
        const prev = mergedMessages.length > 0 ? mergedMessages[mergedMessages.length - 1] : null;
        const canMerge = prev
            && prev.role === message.role
            && message.role !== 'tool'
            && !(Array.isArray(prev.tool_calls) && prev.tool_calls.length > 0)
            && !(Array.isArray(message.tool_calls) && message.tool_calls.length > 0);
        if (canMerge) {
            appendContentToMessage(prev, message.content);
        } else {
            mergedMessages.push(message);
        }
    });

    return serializeOutboundMessagesForSource(mergedMessages, 'ai21', options);
}

/**
 * Convert a prompt from the ChatML objects to the format used by MistralAI.
 * @param {object[]} messages Array of messages
 * @param {PromptNames} names Prompt names
 * @param {{ isCustomEndpoint?: boolean }} [options]
 * @returns {object[]} Prompt for MistralAI
 */
export function convertMistralMessages(messages, names, options = {}) {
    if (!Array.isArray(messages)) {
        return [];
    }
    messages = (options?.isCustomEndpoint ? messages : stripNonChatReplayFields(messages))
        .map(msg => (msg && typeof msg === 'object' ? { ...msg } : msg));

    // Make the last assistant message a prefill
    const prefixEnabled = getConfigValue('mistral.enablePrefix', false, 'boolean');
    const lastMsg = messages[messages.length - 1];
    if (prefixEnabled && messages.length > 0 && lastMsg?.role === 'assistant') {
        lastMsg.prefix = true;
    }

    const sanitizeToolId = (id) => crypto.createHash('sha512').update(id).digest('hex').slice(0, 9);

    // Doesn't support completion names, so prepend if not already done by the frontend (e.g. for group chats).
    messages.forEach(msg => {
        if ('tool_calls' in msg && Array.isArray(msg.tool_calls)) {
            msg.tool_calls = msg.tool_calls.map(tool => (
                tool && typeof tool === 'object'
                    ? { ...tool, id: sanitizeToolId(tool.id) }
                    : tool
            ));
        }
        if ('tool_call_id' in msg && msg.role === 'tool') {
            msg.tool_call_id = sanitizeToolId(msg.tool_call_id);
        }
        if (msg.role === 'system' && msg.name === 'example_assistant') {
            prependNamePrefixToMessage(msg, names.charName, text => names.startsWithGroupName(text));
            delete msg.name;
        }

        if (msg.role === 'system' && msg.name === 'example_user') {
            prependNamePrefixToMessage(msg, names.userName);
            delete msg.name;
        }

        if (msg.name && msg.role !== 'system') {
            if (msg.role !== 'tool') {
                prependNamePrefixToMessage(msg, msg.name);
            }
            delete msg.name;
        }
    });

    // Convert system messages immediately following assistant or tool turns to user
    for (let i = 0; i < messages.length - 1; i++) {
        if ((messages[i].role === 'assistant' || messages[i].role === 'tool') && messages[i + 1].role === 'system') {
            messages[i + 1].role = 'user';
        }
    }

    // Mistral forbids `user` immediately after `tool`. Insert a minimal synthetic
    // assistant turn so hoisted tool media and post-tool user messages remain
    // strictly after the tool turn instead of merging backward into prior user turns.
    for (let i = 0; i < messages.length - 1; i++) {
        if (messages[i].role === 'tool' && messages[i + 1].role === 'user') {
            messages.splice(i + 1, 0, {
                role: 'assistant',
                content: 'Tool output received.',
            });
            i++;
        }
    }

    return serializeOutboundMessagesForSource(messages, 'mistralai', options);
}

/**
 * Finds the character that a completion name stands for. The frontend replaces every character
 * that is not allowed in a completion name (see PromptManager.sanitizeName), so "Dr. Bob" arrives
 * as "Dr__Bob". The name is returned unchanged when no character or more than one matches, unless
 * nothing but replaced characters is left of it.
 * @param {string} completionName Name from the message object
 * @param {PromptNames} names Prompt names
 * @returns {string} Name to show in front of the message, or an empty string for no name
 */
function resolveSpeakerName(completionName, names) {
    const matches = [...new Set([names.charName, ...names.groupNames])]
        .filter(name => name.replace(/[^a-zA-Z0-9_]/g, '_').substring(0, 64) === completionName);
    if (matches.length === 1) {
        return matches[0];
    }
    return /^_+$/.test(completionName) ? '' : completionName;
}

/**
 * Convert a prompt from the messages objects to the format used by xAI.
 * @param {object[]} messages Array of messages
 * @param {PromptNames} names Prompt names
 * @param {{ isCustomEndpoint?: boolean, preserveToolCallExtraContent?: boolean, preserveReasoningContent?: boolean }} [options]
 * @returns {object[]} Prompt for xAI
 */
export function convertXAIMessages(messages, names, options = {}) {
    if (!Array.isArray(messages)) {
        return [];
    }

    const cloned = messages.map(msg => (msg && typeof msg === 'object' ? { ...msg } : msg));
    cloned.forEach(msg => {
        if (!msg || typeof msg !== 'object' || !msg.name || msg.role === 'user') {
            return;
        }

        if (msg.role === 'assistant' || (msg.role === 'system' && msg.name === 'example_assistant')) {
            const speaker = msg.name === 'example_assistant' ? names.charName : resolveSpeakerName(msg.name, names);
            prependNamePrefixToMessage(msg, speaker, text => names.startsWithGroupName(text));
        } else if (msg.role === 'system' && msg.name === 'example_user') {
            prependNamePrefixToMessage(msg, names.userName);
        }

        delete msg.name;
    });

    return serializeOutboundMessagesForSource(cloned, 'xai', options);
}

/**
 * Merge messages with the same consecutive role, removing names if they exist.
 * @param {any[]} messages Messages to merge
 * @param {PromptNames} names Prompt names
 * @param {object} options Options for merging
 * @param {boolean} [options.strict] Enable strict mode: only allow one system message at the start, force user first message
 * @param {boolean} [options.placeholders] Add user placeholders to the messages in strict mode
 * @param {boolean} [options.single] Force every role to be user, merging all messages into one
 * @param {boolean} [options.tools] Allow tool calls in the prompt. If false, tool call messages are removed.
 * @returns {any[]} Merged messages
 */
export function mergeMessages(messages, names, { strict = false, placeholders = false, single = false, tools = false } = {}) {
    let mergedMessages = [];

    /** @type {Map<string,object>} */
    const contentTokens = new Map();

    const prependPrefixKeepingTokens = (message, prefix) => {
        const firstSegment = typeof message.content === 'string'
            ? message.content.split('\n\n', 1)[0]
            : '';
        if (contentTokens.has(firstSegment)) {
            message.content = `${prefix}:\n\n${message.content}`;
        } else {
            message.content = `${prefix}: ${message.content}`;
        }
    };

    // Remove names from the messages
    messages.forEach((message) => {
        if (!message.content) {
            message.content = '';
        }
        // Flatten contents and replace image URLs with random tokens.
        // Tool messages keep their typed content parts while tools stay
        // enabled: they are never merged with neighbouring messages, and
        // provider adapters translate the parts into their own wire format.
        // When tools are dropped, the tool role becomes a user role, so the
        // parts must be flattened like any other message.
        if (Array.isArray(message.content) && (message.role !== 'tool' || !tools)) {
            const text = message.content.map((content) => {
                if (content.type === 'text') {
                    return content.text;
                }
                // Could be extended with other non-text types
                if (['image_url', 'video_url', 'audio_url', 'file'].includes(content.type)) {
                    const token = crypto.randomBytes(32).toString('base64');
                    contentTokens.set(token, content);
                    return token;
                }
                if (content.type === 'image'
                    && typeof content.data === 'string' && content.data.length > 0
                    && typeof content.mimeType === 'string' && content.mimeType.length > 0) {
                    const token = crypto.randomBytes(32).toString('base64');
                    contentTokens.set(token, {
                        type: 'image_url',
                        image_url: { url: `data:${content.mimeType};base64,${content.data}` },
                    });
                    return token;
                }
                return '';
            }).join('\n\n');
            message.content = text;
        }
        const contentBeforeNamePrefix = message.content;
        if (message.role === 'system' && message.name === 'example_assistant') {
            if (names.charName && !message.content.startsWith(`${names.charName}: `) && !names.startsWithGroupName(message.content)) {
                prependPrefixKeepingTokens(message, names.charName);
            }
        }
        if (message.role === 'system' && message.name === 'example_user') {
            if (names.userName && !message.content.startsWith(`${names.userName}: `)) {
                prependPrefixKeepingTokens(message, names.userName);
            }
        }
        if (message.name && message.role !== 'system' && typeof message.content === 'string') {
            if (!message.content.startsWith(`${message.name}: `)) {
                prependPrefixKeepingTokens(message, message.name);
            }
        }
        if (message.content !== contentBeforeNamePrefix) {
            // Mutating message text with a speaker-name prefix invalidates
            // verbatim native turn replay envelopes; keep reasoning_blocks and
            // signatures intact so downstream converters emit the prefixed text
            // alongside valid thinking signatures.
            delete message.native_content_blocks;
            delete message.native_parts;
            delete message.responses_output_items;
        }
        if (message.role === 'tool' && !tools) {
            message.role = 'user';
        }
        if (single) {
            if (message.role === 'assistant') {
                if (names.charName && !message.content.startsWith(`${names.charName}: `) && !names.startsWithGroupName(message.content)) {
                    prependPrefixKeepingTokens(message, names.charName);
                }
            }
            if (message.role === 'user') {
                if (names.userName && !message.content.startsWith(`${names.userName}: `)) {
                    prependPrefixKeepingTokens(message, names.userName);
                }
            }

            message.role = 'user';
            delete message.native_content_blocks;
            delete message.native_parts;
            delete message.responses_output_items;
            delete message.reasoning_blocks;
            delete message.reasoning_details;
            delete message.reasoning;
            delete message.reasoning_content;
            delete message.signature;
        }
        delete message.name;
        if (!tools) {
            if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
                delete message.native_content_blocks;
                delete message.native_parts;
                delete message.responses_output_items;
            }
            delete message.tool_calls;
            delete message.tool_call_id;
        }
    });

    const hasNativeReplayBlocks = (msg) => Boolean(
        (Array.isArray(msg?.native_content_blocks) && msg.native_content_blocks.length > 0)
        || (Array.isArray(msg?.native_parts) && msg.native_parts.length > 0)
        || (Array.isArray(msg?.responses_output_items) && msg.responses_output_items.length > 0),
    );
    const hasStructuredTurnFields = (msg) => Boolean(
        hasNativeReplayBlocks(msg)
        || (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0)
        || (Array.isArray(msg?.reasoning_blocks) && msg.reasoning_blocks.length > 0)
        || (Array.isArray(msg?.reasoning_details) && msg.reasoning_details.length > 0)
        || (typeof msg?.signature === 'string' && msg.signature.length > 0),
    );
    const mergeTextField = (target, source, key) => {
        const nextVal = typeof source?.[key] === 'string' ? source[key] : '';
        if (!nextVal) return;
        const prevVal = typeof target?.[key] === 'string' ? target[key] : '';
        target[key] = prevVal ? `${prevVal}\n\n${nextVal}` : nextVal;
    };

    // Squash consecutive messages with the same role, refusing to merge across
    // turns carrying tool_calls, encrypted reasoning signatures, or native replay envelopes.
    messages.forEach((message) => {
        const prev = mergedMessages.length > 0 ? mergedMessages[mergedMessages.length - 1] : null;
        if (prev
            && prev.role === message.role
            && message.role !== 'tool'
            && !hasStructuredTurnFields(prev)
            && !hasStructuredTurnFields(message)) {
            if (prev.content && message.content) {
                prev.content += '\n\n' + message.content;
            } else if (!prev.content && message.content) {
                prev.content = message.content;
            }
            mergeTextField(prev, message, 'reasoning');
            mergeTextField(prev, message, 'reasoning_content');
        } else {
            mergedMessages.push(message);
        }
    });

    // Prevent erroring out if the mergedMessages array is empty.
    if (mergedMessages.length === 0) {
        mergedMessages.unshift({
            role: 'user',
            content: getPromptPlaceholder(),
        });
    }

    // Check for content tokens and replace them with the actual content objects
    if (contentTokens.size > 0) {
        mergedMessages.forEach((message) => {
            const hasValidToken = Array.from(contentTokens.keys()).some(token => message.content.includes(token));

            if (hasValidToken) {
                const splitContent = message.content.split('\n\n');
                const mergedContent = [];

                splitContent.forEach((content) => {
                    if (contentTokens.has(content)) {
                        mergedContent.push(contentTokens.get(content));
                    } else {
                        if (mergedContent.length > 0 && mergedContent[mergedContent.length - 1].type === 'text') {
                            mergedContent[mergedContent.length - 1].text += `\n\n${content}`;
                        } else {
                            mergedContent.push({ type: 'text', text: content });
                        }
                    }
                });

                message.content = mergedContent;
            }
        });
    }

    if (strict) {
        for (let i = 0; i < mergedMessages.length; i++) {
            // Force mid-prompt system messages to be user messages
            if (i > 0 && mergedMessages[i].role === 'system') {
                mergedMessages[i].role = 'user';
            }
        }
        if (mergedMessages.length && placeholders) {
            if (mergedMessages[0].role === 'system' && (mergedMessages.length === 1 || mergedMessages[1].role !== 'user')) {
                mergedMessages.splice(1, 0, { role: 'user', content: getPromptPlaceholder() });
            } else if (mergedMessages[0].role !== 'system' && mergedMessages[0].role !== 'user') {
                mergedMessages.unshift({ role: 'user', content: getPromptPlaceholder() });
            }
        }
        return mergeMessages(mergedMessages, names, { strict: false, placeholders, single: false, tools });
    }

    return mergedMessages;
}

/**
 * Convert a prompt from the ChatML objects to the format used by Text Completion API.
 * @param {object[]} messages Array of messages
 * @returns {string} Prompt for Text Completion API
 */
export function convertTextCompletionPrompt(messages) {
    if (typeof messages === 'string') {
        return messages;
    }

    const messageStrings = [];
    messages.forEach(m => {
        const text = Array.isArray(m.content)
            ? extractTextPartsFromContent(m.content).join('\n\n')
            : m.content;
        if (m.role === 'system' && m.name === undefined) {
            messageStrings.push('System: ' + text);
        } else if (m.role === 'system' && m.name !== undefined) {
            messageStrings.push(m.name + ': ' + text);
        } else {
            messageStrings.push(m.role + ': ' + text);
        }
    });
    return messageStrings.join('\n') + '\nassistant:';
}

/**
 * Append cache_control object to a Claude messages at depth. Directly modifies the messages array.
 * @param {any[]} messages Messages to modify
 * @param {number} cachingAtDepth Depth at which caching is supposed to occur
 * @param {string} ttl TTL value
 */
export function cachingAtDepthForClaude(messages, cachingAtDepth, ttl) {
    let passedThePrefill = false;
    let depth = 0;
    let previousRoleName = '';

    for (let i = messages.length - 1; i >= 0; i--) {
        if (!passedThePrefill && messages[i].role === 'assistant') {
            continue;
        }

        passedThePrefill = true;

        if (messages[i].role !== previousRoleName) {
            if (depth === cachingAtDepth || depth === cachingAtDepth + 2) {
                const content = messages[i].content;
                content[content.length - 1].cache_control = { type: 'ephemeral', ttl: ttl };
            }

            if (depth === cachingAtDepth + 2) {
                break;
            }

            depth += 1;
            previousRoleName = messages[i].role;
        }
    }
}

/**
 * Append cache_control headers to an OpenRouter request at depth. Directly modifies the
 * messages array.
 * @param {object[]} messages Array of messages
 * @param {number} cachingAtDepth Depth at which caching is supposed to occur
 * @param {string} ttl TTL value
 */
export function cachingAtDepthForOpenRouterClaude(messages, cachingAtDepth, ttl) {
    //caching the prefill is a terrible idea in general
    let passedThePrefill = false;
    //depth here is the number of message role switches
    let depth = 0;
    let previousRoleName = '';
    for (let i = messages.length - 1; i >= 0; i--) {
        if (!passedThePrefill && messages[i].role === 'assistant') {
            continue;
        }

        passedThePrefill = true;

        // Skip system messages so they don't affect depth counting or receive cache breakpoints
        if (messages[i].role === 'system') {
            continue;
        }

        if (messages[i].role !== previousRoleName) {
            if (depth === cachingAtDepth || depth === cachingAtDepth + 2) {
                const content = messages[i].content;
                if (typeof content === 'string') {
                    messages[i].content = [{
                        type: 'text',
                        text: content,
                        cache_control: { type: 'ephemeral', ttl: ttl },
                    }];
                } else if (content?.length > 0) {
                    const contentPartCount = content.length;
                    content[contentPartCount - 1].cache_control = {
                        type: 'ephemeral',
                        ttl: ttl,
                    };
                }
            }

            if (depth === cachingAtDepth + 2) {
                break;
            }

            depth += 1;
            previousRoleName = messages[i].role;
        }
    }
}

/**
 * Adds cache_control to the system prompt for OpenRouter requests.
 *
 * @param {object[]} messages Array of messages
 * @param {string} [ttl] TTL value (optional)
 */
export function cachingSystemPromptForOpenRouter(messages, ttl = undefined) {
    if (!Array.isArray(messages) || messages.length === 0) {
        return;
    }

    // Find the first system message
    const systemMessage = messages.find(msg => msg.role === 'system');
    if (!systemMessage) {
        return;
    }

    // Check if it already has cache_control (at message level)
    if (systemMessage.cache_control) {
        return;
    }

    const cacheControl = ttl
        ? { type: 'ephemeral', ttl }
        : { type: 'ephemeral' };

    if (Array.isArray(systemMessage.content)) {
        const hasExistingCacheControl = systemMessage.content.some(part => part?.cache_control);
        if (hasExistingCacheControl) {
            return;
        }

        for (let i = systemMessage.content.length - 1; i >= 0; i--) {
            if (systemMessage.content[i]?.type === 'text') {
                systemMessage.content[i].cache_control = cacheControl;
                return;
            }
        }
    } else if (typeof systemMessage.content === 'string') {
        systemMessage.content = [
            {
                type: 'text',
                text: systemMessage.content,
                cache_control: cacheControl,
            },
        ];
    }
}

/**
 * Calculate the Claude budget tokens for a given reasoning effort.
 * Accepts the canonical reasoning tokens (`auto`, `off`, `minimal`, `low`,
 * `medium`, `high`, `xhigh`, `max`) plus the legacy `min` alias.
 * Returns a string effort level for adaptive thinking (Opus 4.6+), a number for traditional thinking, or null for auto/off.
 * @param {number} maxTokens Maximum tokens
 * @param {string} reasoningEffort Canonical reasoning effort token
 * @param {boolean} stream If streaming is enabled
 * @param {boolean} isAdaptiveModel If the model supports adaptive thinking (Opus 4.6+)
 * @returns {number|string|null} Budget tokens, effort string, or null
 */
export function calculateClaudeBudgetTokens(maxTokens, reasoningEffort, stream, isAdaptiveModel) {
    if (!reasoningEffort) {
        return null;
    }

    // Adaptive thinking for Opus 4.6+: return effort string (like Gemini 3)
    if (isAdaptiveModel) {
        switch (reasoningEffort) {
            case REASONING_EFFORT.auto:
            case 'off':
                return null;
            case REASONING_EFFORT.min:
            case 'minimal':
            case REASONING_EFFORT.low:
                return 'low';
            case REASONING_EFFORT.medium:
                return 'medium';
            case REASONING_EFFORT.high:
                return 'high';
            case 'xhigh':
                return 'xhigh';
            case REASONING_EFFORT.max:
                return 'max';
        }
        return null;
    }

    let budgetTokens = 0;

    switch (reasoningEffort) {
        case REASONING_EFFORT.auto:
        case 'off':
            return null;
        case REASONING_EFFORT.min:
        case 'minimal':
            budgetTokens = 1024;
            break;
        case REASONING_EFFORT.low:
            budgetTokens = Math.floor(maxTokens * 0.1);
            break;
        case REASONING_EFFORT.medium:
            budgetTokens = Math.floor(maxTokens * 0.25);
            break;
        case REASONING_EFFORT.high:
            budgetTokens = Math.floor(maxTokens * 0.5);
            break;
        case 'xhigh':
        case REASONING_EFFORT.max:
            budgetTokens = Math.floor(maxTokens * 0.95);
            break;
    }

    budgetTokens = Math.max(budgetTokens, 1024);

    if (!stream) {
        budgetTokens = Math.min(budgetTokens, 21333);
    }

    return budgetTokens;
}

/**
 * Calculate the Google budget tokens for a given reasoning effort.
 * @param {number} maxTokens Maximum tokens
 * @param {string} reasoningEffort Reasoning effort
 * @param {string} model Model name
 * @returns {number|string|null} Budget tokens
 */
export function calculateGoogleBudgetTokens(maxTokens, reasoningEffort, model) {
    function getFlashBudget() {
        let budgetTokens = 0;

        switch (reasoningEffort) {
            case REASONING_EFFORT.auto:
                return null;
            case REASONING_EFFORT.min:
            case 'minimal':
                return 0;
            case REASONING_EFFORT.low:
                budgetTokens = Math.floor(maxTokens * 0.1);
                break;
            case REASONING_EFFORT.medium:
                budgetTokens = Math.floor(maxTokens * 0.25);
                break;
            case REASONING_EFFORT.high:
                budgetTokens = Math.floor(maxTokens * 0.5);
                break;
            case REASONING_EFFORT.max:
            case 'xhigh':
                budgetTokens = maxTokens;
                break;
        }

        budgetTokens = Math.min(budgetTokens, 24576);

        return budgetTokens;
    }

    function getFlashLiteBudget() {
        let budgetTokens = 0;

        switch (reasoningEffort) {
            case REASONING_EFFORT.auto:
                return null;
            case REASONING_EFFORT.min:
            case 'minimal':
                return 0;
            case REASONING_EFFORT.low:
                budgetTokens = Math.floor(maxTokens * 0.1);
                break;
            case REASONING_EFFORT.medium:
                budgetTokens = Math.floor(maxTokens * 0.25);
                break;
            case REASONING_EFFORT.high:
                budgetTokens = Math.floor(maxTokens * 0.5);
                break;
            case REASONING_EFFORT.max:
            case 'xhigh':
                budgetTokens = maxTokens;
                break;
        }

        budgetTokens = Math.max(Math.min(budgetTokens, 24576), 512);

        return budgetTokens;
    }

    function getProBudget() {
        let budgetTokens = 0;

        switch (reasoningEffort) {
            case REASONING_EFFORT.auto:
                return null;
            case REASONING_EFFORT.min:
            case 'minimal':
                budgetTokens = 128;
                break;
            case REASONING_EFFORT.low:
                budgetTokens = Math.floor(maxTokens * 0.1);
                break;
            case REASONING_EFFORT.medium:
                budgetTokens = Math.floor(maxTokens * 0.25);
                break;
            case REASONING_EFFORT.high:
                budgetTokens = Math.floor(maxTokens * 0.5);
                break;
            case REASONING_EFFORT.max:
            case 'xhigh':
                budgetTokens = maxTokens;
                break;
        }

        budgetTokens = Math.max(Math.min(budgetTokens, 32768), 128);

        return budgetTokens;
    }

    const geminiCaps = resolveModelCapabilities(model, { source: 'gemini' });
    if (geminiCaps.reasoning.mode === 'thinking_level') {
        if (reasoningEffort === 'off') {
            return null;
        }
        return resolveReasoningEffort(reasoningEffort, geminiCaps) ?? null;
    }

    if (/flash-lite/.test(model)) {
        return getFlashLiteBudget();
    }

    if (/flash/.test(model)) {
        return getFlashBudget();
    }

    if (/pro/.test(model)) {
        return getProBudget();
    }

    return null;
}

/**
 * Embed media content in OpenRouter messages (OpenAI-compatible).
 * @param {object[]} messages Array of messages
 * @param {object} options Options for embedding
 * @param {boolean} [options.audio] Enable audio embedding (default: true)
 * @param {boolean} [options.video] Enable video embedding (default: true)
 * @returns {void}
 */
export function embedOpenRouterMedia(messages, { audio = true, video = true } = { audio: true, video: true }) {
    if (!Array.isArray(messages)) {
        return;
    }

    for (const message of messages) {
        if (!Array.isArray(message.content)) {
            continue;
        }

        for (const contentPart of message.content) {
            if (video && contentPart?.type === 'video_url' && contentPart.video_url?.url?.startsWith('data:')) {
                contentPart.type = 'video_url';
            }

            if (audio && contentPart?.type === 'audio_url' && contentPart.audio_url?.url?.startsWith('data:')) {
                const formatMap = {
                    'audio/mpeg': 'mp3',
                    'audio/mp3': 'mp3',
                    'audio/x-mpeg': 'mp3',
                    'audio/x-mp3': 'mp3',
                    'audio/mpeg3': 'mp3',
                    'audio/x-mpeg-3': 'mp3',
                    'audio/wav': 'wav',
                    'audio/wave': 'wav',
                    'audio/x-wav': 'wav',
                    'audio/vnd.wave': 'wav',
                    'audio/x-pn-wav': 'wav',
                    'audio/ogg': 'ogg',
                    'audio/flac': 'flac',
                    'audio/x-flac': 'flac',
                    'audio/aac': 'aac',
                    'audio/x-aac': 'aac',
                    'audio/aacp': 'aac',
                    'audio/mp4': 'm4a',
                    'audio/m4a': 'm4a',
                    'audio/x-m4a': 'm4a',
                    'audio/aiff': 'aiff',
                    'audio/x-aiff': 'aiff',
                };

                const [header, base64Data] = contentPart.audio_url.url.split(',');
                const mimeType = header.match(/data:([^;]+)/i)?.[1]?.trim().toLowerCase() || '';
                const audioFormat = formatMap[mimeType];
                if (!audioFormat) {
                    const err = /** @type {Error & { status?: number }} */ (
                        new Error(`Unsupported inline audio MIME type: ${mimeType || '(missing)'}`)
                    );
                    err.status = 400;
                    throw err;
                }

                contentPart.type = 'input_audio';
                contentPart.input_audio = {
                    format: audioFormat,
                    data: base64Data,
                };

                delete contentPart.audio_url;
            }
        }
    }
}

/**
 * Ensures every assistant message in an outbound DeepSeek payload carries a
 * `reasoning_content` field. DeepSeek's `/beta` chat endpoint rejects any
 * assistant message missing this field with "思考内容没回传" / "reasoning
 * content required" errors — this covers the Chat Prefix Completion prefix
 * message, prior assistant turns in a tool call transcript, and any earlier
 * plain-content assistant turn while thinking mode is on. Widening the
 * seed to every assistant message avoids narrow gating that has historically
 * missed one of these branches.
 *
 * Rule:
 *   - Only touch `role === 'assistant'` messages.
 *   - Never overwrite an existing string `reasoning_content` (empty or not).
 *   - If an ST/Luker-internal `reasoning` field is present (orchestrator
 *     agents, real chat replays, etc.), promote it to `reasoning_content`
 *     verbatim and delete `reasoning` (not part of the DeepSeek schema).
 *   - Otherwise seed with a single space — the minimum non-empty payload
 *     that satisfies DeepSeek's schema without adding meaningful tokens.
 *
 * @param {object[]} messages Array of messages
 * @returns {void}
 */
export function ensureDeepSeekReasoningContent(messages) {
    if (!Array.isArray(messages)) {
        return;
    }

    for (const message of messages) {
        if (!message || message.role !== 'assistant') {
            continue;
        }

        if (typeof message.reasoning_content === 'string') {
            continue;
        }

        if (typeof message.reasoning === 'string' && message.reasoning.length > 0) {
            message.reasoning_content = message.reasoning;
            delete message.reasoning;
            continue;
        }

        message.reasoning_content = ' ';
    }
}

/**
 * Renames the assistant `reasoning` field to `reasoning_content` on every assistant message.
 * For providers that expect Preserved Thinking to be echoed on the `reasoning_content` field
 * (e.g. Moonshot Kimi K2.6 with thinking.keep="all", K2.7-code, K3). Kimi requires the
 * previous turns' reasoning_content to be preserved verbatim in the `messages` array or the
 * model loses reasoning context. Applies to ALL assistant messages regardless of tool_calls
 * presence — plain-text assistant turns also carry reasoning that must be echoed.
 * @param {object[]} messages Array of messages
 * @returns {void}
 */
export function renameAssistantReasoningToReasoningContent(messages) {
    if (!Array.isArray(messages)) {
        return;
    }

    for (const message of messages) {
        if (!message || message.role !== 'assistant') continue;
        if ('reasoning_content' in message) {
            delete message.reasoning;
            continue;
        }
        if (typeof message.reasoning !== 'string' || message.reasoning.length === 0) continue;
        message.reasoning_content = message.reasoning;
        delete message.reasoning;
    }
}

/**
 * Converts reasoning signatures to OpenRouter format.
 * @param {object[]} messages Array of messages
 * @param {string} model Model name
 * @return {void}
 */
export function addOpenRouterSignatures(messages, model) {
    if (!Array.isArray(messages)) {
        return;
    }

    const signatureFormat = getOpenRouterReasoningSignatureFormat(model);

    for (const message of messages) {
        // OpenRouter's opaque encrypted-signature contract preserves the full multi-block
        // ordering only via reasoning_details. When the response we're replaying already
        // carries reasoning_details (populated by client-side streaming/non-streaming
        // extract), pass it through verbatim so multi-thinking-block Claude/GPT/Grok
        // routes don't collapse to a single signature.
        if (Array.isArray(message.reasoning_details) && message.reasoning_details.length > 0) {
            if (typeof message.signature === 'string') {
                delete message.signature;
            }
            if (Array.isArray(message.tool_calls)) {
                message.tool_calls.forEach((toolCall) => {
                    if (typeof toolCall.signature === 'string') {
                        delete toolCall.signature;
                    }
                });
            }
            continue;
        }

        const details = [];
        const addDetail = (data, id) => {
            if (typeof data !== 'string' || data.length === 0) {
                return;
            }
            const detail = {
                index: details.length,
                id: id || `signature-${details.length}`,
                type: 'reasoning.encrypted',
                data: data,
                format: signatureFormat,
            };
            details.push(detail);
        };
        if (typeof message.signature === 'string') {
            if (isThoughtSignaturesEnabled()) {
                addDetail(message.signature);
            }
            delete message.signature;
        }
        if (Array.isArray(message.tool_calls)) {
            message.tool_calls.forEach((toolCall) => {
                if (typeof toolCall.signature === 'string') {
                    addDetail(toolCall.signature, toolCall.id);
                    delete toolCall.signature;
                }
            });
        }
        if (details.length > 0) {
            message.reasoning_details = details;
        }
    }
}
