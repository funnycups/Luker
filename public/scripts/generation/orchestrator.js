// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    IGNORE_SYMBOL,
    SWIPE_DIRECTION,
    SWIPE_SOURCE,
    extension_prompt_roles,
    extension_prompt_types,
    inject_ids,
} from '../constants.js';
import { event_types, eventSource } from '../events.js';
import { settleMessageDeleted } from '../floor-state.js';
import { t } from '../i18n.js';
import { runIsolatedImpersonate } from '../impersonate.js';
import { extractCitationsFromData } from '../lib/citations.js';
import { isFileInliningAllowed } from '../lib/media-inlining.js';
import { shouldSkipIntermediaryFinalizeForToolPreview } from '../lib/streaming-tool-reply.js';
import {
    applyToolRoundReplayExtra,
    extractToolRoundReplayExtra,
    isInvocationSummaryChatItem,
} from '../lib/tool-turn-replay.js';
import {
    computeContinuedGenerationStart,
    resolveGenerationOwnership,
    runTakeoverLifecycle,
} from '../message-takeover.js';
import { classifyInvocationSummary, getOpenToolTaskTailStart } from '../tool-invocation-hide.js';
import { peekPresetSlot } from '../util/lazy-preset-slots.js';
import {
    characters,
    depth_prompt_depth_default,
    depth_prompt_role_default,
    this_chid,
} from '../state/character-catalog-store.js';
import {
    chat,
    chat_metadata,
    name1,
    name2,
    systemUserName,
} from '../state/chat-session-store.js';
import {
    abortController,
    amount_gen,
    deliveryClient,
    extension_prompts,
    generation_started,
    is_group_generating,
    is_send_press,
    main_api,
    max_context,
    online_status,
    pendingUserInputText,
    quietAbortController,
    setAbortController,
    setGenerationStarted,
    setIsSendPress,
    setKoboldHordeModel,
    setPendingUserInputText,
    setQuietAbortController,
    setStreamingProcessor,
    streamingProcessor,
} from '../state/generation-runtime-store.js';
import { menu_type } from '../state/ui-shell-store.js';
import { shouldUseLukerServerPersistenceForType } from './recovery-client.js';

const PHASE_STOP = Symbol('PHASE_STOP');

function stopPhase(value = undefined) {
    return { [PHASE_STOP]: true, value };
}

function isPhaseStop(result) {
    return Boolean(result && typeof result === 'object' && result[PHASE_STOP] === true);
}

/**
 * Whether a chat message's text is empty after trimming. Used at prompt-build
 * time to detect turns a user hid by blanking the text (regex script on the
 * prompt lane, manual edit), which must cascade to the turn's tool records.
 * @param {any} mes Message text
 * @returns {boolean}
 */
export function isBlankMessageText(mes) {
    return typeof mes !== 'string' || mes.trim().length === 0;
}

/**
 * Whether a chat message carries a reasoning payload. Reasoning tool rounds
 * legitimately produce an empty-text assistant turn; their invocations must
 * not be dropped by the blank-owner rule.
 * @param {object} message Chat message
 * @returns {boolean}
 */
export function hasMessageReasoning(message) {
    if (typeof message?.extra?.reasoning === 'string' && message.extra.reasoning.trim().length > 0) {
        return true;
    }
    if (Array.isArray(message?.extra?.reasoning_blocks) && message.extra.reasoning_blocks.length > 0) {
        return true;
    }
    if (Array.isArray(message?.extra?.reasoning_details) && message.extra.reasoning_details.length > 0) {
        return true;
    }
    return false;
}

/**
 * Whether a chat message is hidden from the prompt: /hide sets is_system
 * on a message that is otherwise a normal turn, and the ignore symbol
 * marks a message for complete exclusion.
 * @param {object} message Chat message
 * @returns {boolean}
 */
export function isHiddenChatMessage(message) {
    return !message || message.is_system === true || message?.extra?.[IGNORE_SYMBOL] === true;
}

/**
 * Gets the tool calls that belong to the active swipe of a message.
 * @param {object} message Assistant message
 * @returns {Array<{ text?: string, tool_invocations: any[], api?: string, model?: string }>}
 */
function getSwipeToolCalls(message) {
    const calls = message?.extra?.swipe_tool_calls;
    return Array.isArray(calls) ? calls.filter(call => Array.isArray(call?.tool_invocations)) : [];
}

/**
 * Builds the prompt messages for the tool calls of the active swipe: the text written before each call, then the call itself.
 * @param {object} message Assistant message
 * @returns {object[]} Messages that go before the swipe in the prompt
 */
function expandSwipeToolCalls(message) {
    return getSwipeToolCalls(message).flatMap(call => {
        const { text, tool_invocations, api, model } = call;
        const replayExtra = extractToolRoundReplayExtra({ messageExtra: call });
        const toolExtra = {
            isSmallSys: true,
            tool_invocations,
            api,
            model,
            ...(message?.name ? { tool_origin_name: message.name } : {}),
        };
        if (!text) {
            toolExtra.standalone_tool_turn = true;
            Object.assign(toolExtra, replayExtra);
        }
        const toolMessage = { name: systemUserName, is_system: true, is_user: false, mes: '', extra: toolExtra };
        return text ? [{ ...message, mes: text, extra: { api, model, ...replayExtra } }, toolMessage] : [toolMessage];
    });
}

/**
 * Resolve, for every tool invocation summary that survived into coreChat,
 * the assistant turn that owns it. The summary is stored right after its
 * owner's final reply; the owner is the nearest preceding assistant
 * message, skipping other invocation summaries. When no assistant turn
 * precedes the summary within the chat, the owner is the final reply that
 * follows it (a pure tool round — no text, no reasoning — deletes its
 * empty assistant message before the summary is saved, so the summary
 * sits directly after the user turn and its result feeds the reply
 * generated afterwards). An owner that cannot be resolved at all (the
 * recursive generation mid-round, where the summary is the last message)
 * is reported as missing — those summaries must survive so the tool
 * results can reach the model that has yet to produce the final reply.
 * @param {object[]} rawChat Unfiltered chat snapshot
 * @param {object[]} coreChat Post-filter chat snapshot
 * @returns {Map<number, {hidden: boolean, ownerCoreIndex: number, inOpenTail: boolean}>} Per-summary (keyed by coreChat index)
 * whether the owner turn is hidden, the owner's coreChat index (-1 when absent), and whether the summary sits in the open tool-task tail.
 */
export function resolveToolInvocationOwners(rawChat, coreChat) {
    const isInvocationSummary = (message) => message?.extra?.isSmallSys === true
        && Array.isArray(message.extra.tool_invocations)
        && message.extra.tool_invocations.length > 0;

    // coreChat is a filtered subset of rawChat with order preserved, and the
    // regex map step (which replaces every entry with a spread copy) runs
    // AFTER this pass — so identify entries by raw index, not by object
    // identity, and report indexes the merge step can look up post-map.
    const coreIndexOfRawIndex = new Map();
    const summaryCoreIndexes = [];
    for (let coreIndex = 0; coreIndex < coreChat.length; coreIndex++) {
        const rawIndex = rawChat.indexOf(coreChat[coreIndex]);
        if (rawIndex === -1) {
            continue;
        }
        coreIndexOfRawIndex.set(rawIndex, coreIndex);
        if (isInvocationSummary(coreChat[coreIndex])) {
            summaryCoreIndexes.push([coreIndex, rawIndex]);
        }
    }

    const openTailStart = getOpenToolTaskTailStart(rawChat);
    const summaryOwners = new Map();
    for (const [coreIndex, rawIndex] of summaryCoreIndexes) {
        // Nearest preceding assistant turn, skipping other summaries.
        let ownerRawIndex = -1;
        for (let i = rawIndex - 1; i >= 0; i--) {
            const candidate = rawChat[i];
            if (isInvocationSummary(candidate)) {
                continue;
            }
            if (!candidate?.is_user) {
                ownerRawIndex = i;
            }
            break;
        }
        // Pure tool round: owner is the final reply generated after the results.
        if (ownerRawIndex === -1) {
            for (let i = rawIndex + 1; i < rawChat.length; i++) {
                const candidate = rawChat[i];
                if (isInvocationSummary(candidate) || candidate?.is_user) {
                    continue;
                }
                ownerRawIndex = i;
                break;
            }
        }

        summaryOwners.set(coreIndex, {
            hidden: ownerRawIndex !== -1 && isHiddenChatMessage(rawChat[ownerRawIndex]),
            ownerCoreIndex: ownerRawIndex === -1 ? -1 : (coreIndexOfRawIndex.get(ownerRawIndex) ?? -1),
            inOpenTail: rawIndex >= openTailStart,
        });
    }
    return summaryOwners;
}

/**
 * Creates the multi-stage generation orchestrator coordinating command hooks,
 * isolated impersonation, world info scanning, prompt assembly, API payload
 * building, streaming/takeover/non-streaming dispatch, persistence, and error
 * recovery. Does not read `host` properties during construction.
 * @param {object} host Host dependency bridge
 * @returns {{ generateInternal: Function }}
 */
export function createGenerationOrchestrator(host) {
    function normalizeGenerationIdList(ids) {
        if (!Array.isArray(ids)) return [];
        return [...new Set(ids.map(id => (typeof id === 'string' ? id.trim() : '')).filter(Boolean))];
    }

    function collectPendingGenerationIds(genCtx) {
        const inherited = normalizeGenerationIdList(genCtx?.deferredGenerationIds);
        const current = shouldUseLukerServerPersistenceForType(genCtx?.type)
            ? String(host.getLastLukerGenerationIdForApi?.() || '').trim()
            : '';
        return [...new Set([...inherited, ...(current ? [current] : [])])];
    }

    function acknowledgeHandledGenerationIds(generationIds) {
        const ids = normalizeGenerationIdList(generationIds);
        if (ids.length === 0) {
            return;
        }
        const delivery = deliveryClient;
        if (delivery && typeof delivery.ackPersist === 'function') {
            for (const id of ids) {
                delivery.ackPersist(id);
            }
        }
    }

    function deferGenerationPersist(generationIds) {
        const delivery = deliveryClient;
        if (!delivery || typeof delivery.deferPersist !== 'function' || !Array.isArray(generationIds)) {
            return;
        }
        for (const id of generationIds) {
            if (id) delivery.deferPersist(id);
        }
    }

    function releaseGenerationPersistDeferral(generationIds) {
        const delivery = deliveryClient;
        if (!delivery || typeof delivery.releasePersistDeferral !== 'function' || !Array.isArray(generationIds)) {
            return;
        }
        for (const id of generationIds) {
            if (id) delivery.releasePersistDeferral(id);
        }
    }

    async function persistCommittedGenerationReply(genCtx, allGenerationIds, {
        isAborted = false,
        messageId = chat.length - 1,
        isStale = genCtx.isStaleEpoch,
    } = {}) {
        const normalizedIds = normalizeGenerationIdList(allGenerationIds);
        const tracksLukerPersistence = shouldUseLukerServerPersistenceForType(genCtx.type);
        const serverPersistedReply = tracksLukerPersistence && Boolean(host.isLastLukerReplyPersistedByServerForApi?.());
        const currentRoundGenerationId = tracksLukerPersistence
            ? String(host.getLastLukerGenerationIdForApi?.() || '').trim()
            : '';
        const commitGenerationId = currentRoundGenerationId || normalizedIds[normalizedIds.length - 1] || '';
        const ackSaveOptions = {
            ...(commitGenerationId ? { lukerGenerationId: commitGenerationId } : {}),
            ...(normalizedIds.length > 1 ? { lukerGenerationIds: normalizedIds } : {}),
        };
        if (tracksLukerPersistence || normalizedIds.length > 0) {
            host.logLukerPersistenceDebug?.(main_api, 'save_decision', {
                type: genCtx.type,
                strategy: serverPersistedReply ? 'skip_local_save' : 'save',
                generation_id: commitGenerationId,
                ...(normalizedIds.length > 1 ? { generation_ids: normalizedIds } : {}),
                server_persisted: serverPersistedReply,
                aborted: Boolean(isAborted),
                message_id: messageId,
            });
        }
        if (serverPersistedReply) {
            await host.reconcileServerPersistedReply(isStale);
        } else {
            await host.saveChatConditional(ackSaveOptions);
        }
        if (isStale()) {
            return false;
        }
        acknowledgeHandledGenerationIds(normalizedIds);
        return true;
    }

    function renderSwipeToolCalls(message, messageElement) {
        if (typeof host.renderSwipeToolCalls === 'function') {
            host.renderSwipeToolCalls(message, messageElement);
            return;
        }
        if (!messageElement?.length) {
            return;
        }
        const container = messageElement.find('.mes_swipe_tool_calls').empty();
        const formatMessage = host.messageFormatting ?? host.getContext?.()?.messageFormatting;
        for (const call of getSwipeToolCalls(message)) {
            if (call.text && typeof formatMessage === 'function') {
                container.append(formatMessage(call.text, message.name, false, false, -1));
            }
            if (typeof host.ToolManager?.formatToolInvocationMessage === 'function') {
                container.append(host.ToolManager.formatToolInvocationMessage(call.tool_invocations));
            }
        }
    }

    /**
     * Runs the tools that the model called, until they are done or the user stops the reply.
     * @param {any} data Response data or streamed tool calls
     * @param {string?} reasoningText Reasoning that came with the calls
     * @returns {Promise<{ invocations: any[], errors: any[], stealthCalls: any[], isStopped: boolean }>}
     */
    async function runTools(data, reasoningText) {
        // A tool can generate text itself, which replaces the global abort controller
        const toolAbortController = new AbortController();
        const { signal } = toolAbortController;
        const stopTools = () => toolAbortController.abort();
        eventSource.on(event_types.GENERATION_STOPPED, stopTools);
        host.setIsRunningTools?.(true);
        try {
            const result = await host.ToolManager.invokeFunctionTools(data, { reasoningText, signal });
            return { ...result, isStopped: signal.aborted };
        } finally {
            host.setIsRunningTools?.(false);
            eventSource.removeListener(event_types.GENERATION_STOPPED, stopTools);
        }
    }

    /**
     * Saves completed tool invocations (into the chat or onto the active swipe)
     * and determines whether generation stops (aborted/stale) or recurses.
     * @param {object} genCtx
     * @param {{ invocations: any[], isStopped: boolean }} toolResult
     * @param {object} [options]
     * @returns {Promise<{ done: true, value: any } | { done: false, nextType: string }>}
     */
    async function followUpToolCalls(genCtx, { invocations, isStopped }, {
        saveToolOptions = {},
        toolRoundGenIds = [],
        isStale = genCtx.isStaleEpoch,
        staleReturnValue = undefined,
        clearProcessorOnStop = false,
    } = {}) {
        const swipeMessage = genCtx.type === 'swipe' ? chat.at(-1) : null;
        if (swipeMessage) {
            await host.ToolManager.saveFunctionToolInvocations(invocations, swipeMessage);
        } else if (Object.keys(saveToolOptions).length > 0) {
            await host.ToolManager.saveFunctionToolInvocations(invocations, saveToolOptions);
        } else {
            await host.ToolManager.saveFunctionToolInvocations(invocations);
        }
        if (isStale()) {
            return { done: true, value: staleReturnValue };
        }
        if (swipeMessage && invocations.length) {
            host.syncMesToSwipe?.();
            renderSwipeToolCalls(swipeMessage, $('#chat').children('.mes').last());
            await eventSource.emit(event_types.TOOL_CALLS_RENDERED, invocations);
            if (isStale()) {
                return { done: true, value: staleReturnValue };
            }
        }
        if (isStopped) {
            const persistedOk = await persistCommittedGenerationReply(genCtx, toolRoundGenIds, {
                isAborted: true,
                messageId: chat.length - 1,
                isStale,
            });
            if (!persistedOk) {
                return { done: true, value: staleReturnValue };
            }
            genCtx.unblockThisGeneration(genCtx.type);
            if (clearProcessorOnStop) {
                setStreamingProcessor(null);
            }
            return { done: true, value: undefined };
        }
        return { done: false, nextType: swipeMessage ? 'swipe' : 'normal' };
    }

    function modifyLastPromptLine(genCtx, lastMesString) {
        const currentChat = chat;

        // Add quiet generation prompt at depth 0
        if (genCtx.quiet_prompt && genCtx.quiet_prompt.length) {
            // here name1 is forced for all quiet prompts..why?
            const name = name1;
            //checks if we are in instruct, if so, formats the chat as such, otherwise just adds the quiet prompt
            const quietAppend = genCtx.isInstruct
                ? host.formatInstructModeChat(name, genCtx.quiet_prompt, false, true, '', name1, name2, false)
                : `\n${genCtx.quiet_prompt}`;

            //This begins to fix quietPrompts (particularly /sysgen) for instruct
            //previously instruct input sequence was being appended to the last chat message w/o '\n'
            //and no output sequence was added after the input's content.
            //TODO: respect output_sequence vs last_output_sequence settings
            //TODO: decide how to prompt this to clarify who is talking 'Narrator', 'System', etc.
            if (genCtx.isInstruct) {
                lastMesString += quietAppend; // + power_user.instruct.output_sequence + '\n';
            } else {
                lastMesString += quietAppend;
            }

            // Bailing out early prevents quiet prompts from respecting other instruct prompt toggles.
            // For sysgen, SD, and summary this prevents the AI from responding as char;
            // for idle prompting, other prompt toggles remain active per extension settings.
            if (!genCtx.isInstruct && !genCtx.quietToLoud) {
                return lastMesString;
            }
        }

        // Get instruct mode line
        if (genCtx.isInstruct && !genCtx.isContinue) {
            const name = (genCtx.quiet_prompt && !genCtx.quietToLoud) ? (genCtx.quietName ?? 'System') : name2;
            const isQuiet = genCtx.quiet_prompt && genCtx.type == 'quiet';
            lastMesString += host.formatInstructModePrompt(name, false, genCtx.promptBias, name1, name2, isQuiet, genCtx.quietToLoud);
        }

        // Add character's name
        // Force name append on continue (if not continuing on user message or first message)
        const isContinuingOnFirstMessage = currentChat.length === 1 && genCtx.isContinue;
        if (!genCtx.isInstruct && genCtx.force_name2 && !isContinuingOnFirstMessage) {
            if (!lastMesString.endsWith('\n')) {
                lastMesString += '\n';
            }
            if (!genCtx.isContinue || !(currentChat[currentChat.length - 1]?.is_user)) {
                lastMesString += `${name2}:`;
            }
        }

        return lastMesString;
    }

    function setPromptString(genCtx) {
        if (main_api == 'openai') {
            return;
        }

        console.debug('--setting Prompt string');
        genCtx.mesExmString = genCtx.pinExmString ?? genCtx.mesExamplesArray.slice(0, genCtx.count_exm_add).join('');

        if (genCtx.mesSend.length) {
            genCtx.mesSend[genCtx.mesSend.length - 1].message = modifyLastPromptLine(
                genCtx,
                genCtx.mesSend[genCtx.mesSend.length - 1].message,
            );
        }
    }

    async function getMessagesTokenCount(genCtx) {
        const encodeString = [
            genCtx.combinedStoryString,
            genCtx.examplesString,
            genCtx.userAlignmentMessage,
            genCtx.chatString,
            modifyLastPromptLine(genCtx, ''),
            genCtx.cyclePrompt,
        ].join('').replace(/\r/gm, '');
        return host.getTokenCountAsync(encodeString, host.power_user.token_padding);
    }

    async function checkPromptSize(genCtx) {
        console.debug('---checking Prompt size');
        setPromptString(genCtx);
        const jointMessages = genCtx.mesSend.map((e) => `${e.extensionPrompts.join('')}${e.message}`).join('');
        const prompt = [
            genCtx.combinedStoryString,
            genCtx.mesExmString,
            host.addChatsPreamble(host.addChatsSeparator(jointMessages)),
            '\n',
            modifyLastPromptLine(genCtx, ''),
            genCtx.generatedPromptCache,
        ].join('').replace(/\r/gm, '');
        const thisPromptContextSize = await host.getTokenCountAsync(prompt, host.power_user.token_padding);

        if (thisPromptContextSize > genCtx.this_max_context) { // if the prepared prompt is larger than the max context size...
            if (genCtx.count_exm_add > 0) { // ...and we have example messages...
                genCtx.count_exm_add--; // remove the example messages...
                await checkPromptSize(genCtx); // and try again...
            } else if (genCtx.mesSend.length > 0) { // if the chat history is longer than 0
                genCtx.mesSend.shift(); // remove the first (oldest) chat entry...
                await checkPromptSize(genCtx); // and check size again...
            } else {
                // end
                console.debug(`---mesSend.length = ${genCtx.mesSend.length}`);
            }
        }
    }

    async function getCombinedPrompt(genCtx, isNegative) {
        // Only return if the guidance scale doesn't exist or the value is 1
        // Also don't return if constructing the neutral prompt
        if (isNegative && !genCtx.useCfgPrompt) {
            return;
        }

        const mainApi = main_api;
        // OAI has its own prompt manager. No need to do anything here
        if (mainApi === 'openai') {
            return '';
        }

        // Deep clone
        const finalMesSend = structuredClone(genCtx.mesSend);

        if (genCtx.useCfgPrompt) {
            const cfgPrompt = host.getCfgPrompt(genCtx.cfgGuidanceScale, isNegative);
            if (cfgPrompt.value) {
                if (cfgPrompt.depth === 0) {
                    finalMesSend[finalMesSend.length - 1].message +=
                        /\s/.test(finalMesSend[finalMesSend.length - 1].message.slice(-1))
                            ? cfgPrompt.value
                            : ` ${cfgPrompt.value}`;
                } else {
                    // TODO: Make all extension prompts use an array/splice method
                    const lengthDiff = genCtx.mesSend.length - cfgPrompt.depth;
                    const cfgDepth = lengthDiff >= 0 ? lengthDiff : 0;
                    const cfgMessage = finalMesSend[cfgDepth];
                    if (cfgMessage) {
                        if (!Array.isArray(finalMesSend[cfgDepth].extensionPrompts)) {
                            finalMesSend[cfgDepth].extensionPrompts = [];
                        }
                        finalMesSend[cfgDepth].extensionPrompts.push(`${cfgPrompt.value}\n`);
                    }
                }
            }
        }

        // Add prompt bias after everything else
        // Always run with continue
        if (!genCtx.isInstruct) {
            if (genCtx.promptBias.trim().length !== 0) {
                finalMesSend[finalMesSend.length - 1].message +=
                    /\s/.test(finalMesSend[finalMesSend.length - 1].message.slice(-1))
                        ? genCtx.promptBias.trimStart()
                        : ` ${genCtx.promptBias.trimStart()}`;
            }
        }

        // Flattens the multiple prompt objects to a string.
        const combine = () => {
            // Right now, everything is suffixed with a newline
            genCtx.mesSendString = finalMesSend.map((e) => `${e.extensionPrompts.join('')}${e.message}`).join('');

            // add a custom dingus (if defined)
            genCtx.mesSendString = host.addChatsSeparator(genCtx.mesSendString);

            // add chat preamble
            genCtx.mesSendString = host.addChatsPreamble(genCtx.mesSendString);

            let combinedPrompt = [
                genCtx.combinedStoryString,
                genCtx.mesExmString,
                genCtx.mesSendString,
                genCtx.generatedPromptCache,
            ].join('').replace(/\r/gm, '');

            if (host.power_user.collapse_newlines) {
                combinedPrompt = host.collapseNewlines(combinedPrompt);
            }

            return combinedPrompt;
        };

        finalMesSend.forEach((item, i) => {
            item.injected = genCtx.injectedIndices.includes(finalMesSend.length - i - 1);
        });

        const data = {
            api: mainApi,
            combinedPrompt: null,
            description: genCtx.description,
            personality: genCtx.personality,
            persona: genCtx.persona,
            scenario: genCtx.scenario,
            char: name2,
            user: name1,
            worldInfoBefore: genCtx.worldInfoBefore,
            worldInfoAfter: genCtx.worldInfoAfter,
            beforeScenarioAnchor: genCtx.beforeScenarioAnchor,
            afterScenarioAnchor: genCtx.afterScenarioAnchor,
            storyString: genCtx.storyString,
            mesExmString: genCtx.mesExmString,
            mesSendString: genCtx.mesSendString,
            finalMesSend,
            generatedPromptCache: genCtx.generatedPromptCache,
            main: genCtx.system,
            jailbreak: genCtx.jailbreak,
            naiPreamble: host.nai_settings.preamble,
        };

        // Before returning the combined prompt, give available context related information to all subscribers.
        await eventSource.emit(event_types.GENERATE_BEFORE_COMBINE_PROMPTS, data);

        // If one or multiple subscribers return a value, forfeit the responsibility of flattening the context.
        return !data.combinedPrompt ? combine() : data.combinedPrompt;
    }

    /**
     * P1: Guard epochs, emit GENERATION_AFTER_COMMANDS, resolve presets/inputs,
     * validate group/Horde/connection state, filter coreChat + tool invocations,
     * apply prompt reasoning, compute max context & CFG, and emit GENERATION_CONTEXT_READY.
     */
    async function prepareGenerationContext(genCtx) {
        if (genCtx.isStaleEpoch()) {
            return stopPhase();
        }

        // Chat completion API doesn't need instruct mode; it uses its own main prompt instead.
        genCtx.isInstruct = host.power_user.instruct.enabled && main_api !== 'openai';

        // Occurs only if the generation is not aborted due to slash commands execution
        await eventSource.emit(event_types.GENERATION_AFTER_COMMANDS, genCtx.type, genCtx.generationEventParams, genCtx.dryRun);
        if (genCtx.isStaleEpoch()) {
            return stopPhase();
        }

        const effectiveLlmPresetName = typeof genCtx.generationEventParams.llmPresetName === 'string'
            ? genCtx.generationEventParams.llmPresetName
            : '';
        const effectiveLlmPresetOverride = genCtx.generationEventParams.llmPresetOverride
            && typeof genCtx.generationEventParams.llmPresetOverride === 'object'
            && !Array.isArray(genCtx.generationEventParams.llmPresetOverride)
            ? genCtx.generationEventParams.llmPresetOverride
            : null;
        genCtx.openAiPromptPreset = main_api === 'openai' && (effectiveLlmPresetOverride || effectiveLlmPresetName)
            ? await host.prepareOpenAIPresetSettings({
                llmPresetName: effectiveLlmPresetName,
                llmPresetOverride: effectiveLlmPresetOverride,
                signal: genCtx.generationAbortController?.signal,
            })
            : { settings: host.oai_settings, hasOverride: false, presetName: '' };
        if (genCtx.isStaleEpoch()) {
            return stopPhase();
        }
        genCtx.effectiveOaiSettings = genCtx.openAiPromptPreset.settings;
        genCtx.presetForwardOptions = {
            ...(effectiveLlmPresetName ? { llmPresetName: effectiveLlmPresetName } : {}),
            ...(effectiveLlmPresetOverride ? { llmPresetOverride: effectiveLlmPresetOverride } : {}),
        };

        // Compatibility bridge for scripts that rewrite #send_textarea during GENERATION_AFTER_COMMANDS.
        // Snapshotting the textarea early protects IME input; if a listener intentionally rewrites the
        // textarea text in this step, sync the one-shot pending input with the rewritten value.
        if (!genCtx.dryRun && genCtx.type !== 'regenerate' && genCtx.type !== 'swipe' && genCtx.type !== 'quiet') {
            const currentTextareaText = String($('#send_textarea').val());
            const textareaChangedAfterSnapshot = typeof pendingUserInputText === 'string'
                && currentTextareaText !== pendingUserInputText;

            if (textareaChangedAfterSnapshot) {
                setPendingUserInputText(currentTextareaText);
            }
        }

        // Script injects persist in chat metadata, but the live prompt cache is extension_prompts.
        // Re-sync before every generation so the final request body cannot drift from /inject state.
        host.processChatSlashCommands();

        if (main_api == 'kobold' && host.kai_settings.streaming_kobold && !host.kai_flags.can_use_streaming) {
            globalThis.toastr.error(t`Streaming is enabled, but the version of Kobold used does not support token streaming.`, undefined, { timeOut: 10000, preventDuplicates: true });
            genCtx.unblockThisGeneration(genCtx.type);
            return stopPhase();
        }

        if (host.isHordeGenerationNotAllowed()) {
            genCtx.unblockThisGeneration(genCtx.type);
            return stopPhase();
        }

        if (!genCtx.dryRun) {
            // Ping server to make sure it is still alive
            const pingResult = await host.pingServer();
            if (genCtx.isStaleEpoch()) {
                return stopPhase();
            }

            if (!pingResult) {
                genCtx.unblockThisGeneration(genCtx.type);
                globalThis.toastr.error(t`Verify that the server is running and accessible.`, t`ST Server cannot be reached`);
                if (genCtx.type !== 'quiet') {
                    host.notifyMessageFailure(t`Server cannot be reached.`, String(name2 || ''));
                }
                throw new Error('Server unreachable');
            }

            // Hide swipes if not in a dry run.
            if (!genCtx.sharesInFlightController) {
                host.hideSwipeButtons();
            }
            // If generated any message, set the flag to indicate it can't be recreated again.
            chat_metadata.tainted = true;
        }

        if (host.selected_group && !is_group_generating) {
            if (!genCtx.dryRun) {
                // Returns the promise that generateGroupWrapper returns; resolves when generation is done
                return stopPhase(await host.generateGroupWrapper(false, genCtx.type, {
                    quiet_prompt: genCtx.quiet_prompt,
                    force_chid: genCtx.force_chid,
                    signal: genCtx.generationAbortController.signal,
                    quietImage: genCtx.quietImage,
                    jsonSchema: genCtx.jsonSchema,
                    ...genCtx.presetForwardOptions,
                }));
            }

            const characterIndexMap = new Map(characters.map((char, index) => [char.avatar, index]));
            const group = host.groups.find((x) => x.id === host.selected_group);

            const enabledMembers = group.members.reduce((acc, member) => {
                if (!group.disabled_members.includes(member) && !acc.includes(member)) {
                    acc.push(member);
                }
                return acc;
            }, []);

            const memberIds = enabledMembers
                .map((member) => characterIndexMap.get(member))
                .filter((index) => index !== undefined && index !== null);

            if (memberIds.length > 0) {
                if (menu_type != 'character_edit') host.setCharacterId(memberIds[0]);
                host.setCharacterName('');
            } else {
                console.log('No enabled members found');
                genCtx.unblockThisGeneration(genCtx.type);
                return stopPhase();
            }
        }

        // Special care for novel quiet instruction prompts
        if (genCtx.quiet_prompt) {
            genCtx.quiet_prompt = host.substituteParams(genCtx.quiet_prompt);
            genCtx.quiet_prompt = main_api == 'novel' && !genCtx.quietToLoud
                ? host.adjustNovelInstructionPrompt(genCtx.quiet_prompt)
                : genCtx.quiet_prompt;
        }

        const hasBackendConnection = online_status !== 'no_connection';

        // We can't do anything because we're not in a chat right now. (Unless it's a dry run, in which case we need to
        // assemble the prompt so we can count its tokens regardless of whether a chat is active.)
        if (!genCtx.dryRun && !hasBackendConnection) {
            if (!genCtx.sharesInFlightController) {
                setIsSendPress(false);
            }
            return stopPhase();
        }

        const initialChat = chat;
        const lastMessage = initialChat[initialChat.length - 1];

        let textareaText;
        if (genCtx.type !== 'regenerate' && genCtx.type !== 'swipe' && genCtx.type !== 'quiet' && !genCtx.dryRun && !genCtx.depth) {
            setIsSendPress(true);
            const pendingText = pendingUserInputText;
            if (typeof pendingText === 'string') {
                textareaText = pendingText;
            } else {
                const textareaState = await host.getSettledSendTextareaState();
                textareaText = textareaState.text;
            }
            $('#send_textarea').val('')[0].dispatchEvent(new Event('input', { bubbles: true }));
        } else {
            textareaText = '';
            if (initialChat.length && lastMessage.is_user) {
                // Intentionally keep the trailing user message unchanged.
            } else if (genCtx.type !== 'quiet' && genCtx.type !== 'swipe' && !genCtx.dryRun && !genCtx.depth && initialChat.length) {
                host.deleteItemizedPromptForMessage(initialChat.length - 1);
                const deletedMessage = initialChat[initialChat.length - 1];
                const deletedPlayableSeq = deletedMessage && !deletedMessage.is_system
                    ? initialChat.reduce((count, message) => count + (message && !message.is_system ? 1 : 0), 0)
                    : null;
                const deletedAssistantSeq = deletedMessage && !deletedMessage.is_system && !deletedMessage.is_user
                    ? initialChat.reduce((count, message) => count + (message && !message.is_system && !message.is_user ? 1 : 0), 0)
                    : null;
                const removedMessageIndex = initialChat.length - 1;
                initialChat.length = initialChat.length - 1;
                await host.removeLastMessage();
                const patchedRemove = await host.patchChatMessages([{ op: 'remove', path: `/${removedMessageIndex}` }]);
                if (!patchedRemove) {
                    await host.saveChatConditional();
                }
                const liveChat = chat;
                await settleMessageDeleted(liveChat.length);
                await eventSource.emit(event_types.MESSAGE_DELETED, liveChat.length, {
                    kind: 'delete',
                    deletedFromIndex: liveChat.length,
                    deletedPlayableSeqFrom: deletedPlayableSeq,
                    deletedPlayableSeqTo: deletedPlayableSeq,
                    deletedAssistantSeqFrom: deletedAssistantSeq,
                    deletedAssistantSeqTo: deletedAssistantSeq,
                });
            }
        }

        genCtx.isContinue = genCtx.type == 'continue';

        if (!genCtx.dryRun && !genCtx.sharesInFlightController) {
            host.deactivateSendButtons();
        }

        const { messageBias, promptBias, isUserPromptBias } = host.getBiasStrings(textareaText, genCtx.type);
        genCtx.promptBias = promptBias;

        // These generation types should not attach pending files to the chat
        const noAttachTypes = [
            'regenerate',
            'swipe',
            'quiet',
            'continue',
        ];
        // For normal messages sent from user
        if ((textareaText != '' || (host.hasPendingFileAttachment() && !noAttachTypes.includes(genCtx.type))) && !genCtx.automatic_trigger && genCtx.type !== 'quiet' && !genCtx.dryRun && !genCtx.depth) {
            // If user message contains no text other than bias - send as a system message
            if (messageBias && !host.removeMacros(textareaText)) {
                host.sendSystemMessage(host.system_message_types.GENERIC, ' ', { bias: messageBias });
            } else {
                await host.sendMessageAsUser(textareaText, messageBias);
            }
        } else if (textareaText == '' && !genCtx.automatic_trigger && !genCtx.dryRun && [undefined, 'normal'].includes(genCtx.type) && main_api == 'openai' && genCtx.effectiveOaiSettings.send_if_empty.trim().length > 0 && !genCtx.depth) {
            // Use send_if_empty if set and the user message is empty. Only when sending messages normally
            await host.sendMessageAsUser(genCtx.effectiveOaiSettings.send_if_empty.trim(), messageBias);
        }

        const cardFields = host.getCharacterCardFields();
        const rawPromptOverrides = host.getRawCharacterPromptOverrides();
        genCtx.description = cardFields.description;
        genCtx.personality = cardFields.personality;
        genCtx.persona = cardFields.persona;
        genCtx.scenario = cardFields.scenario;
        genCtx.mesExamples = cardFields.mesExamples;
        genCtx.system = cardFields.system;
        genCtx.jailbreak = cardFields.jailbreak;
        genCtx.rawSystemOverride = rawPromptOverrides.system;
        genCtx.rawJailbreakOverride = rawPromptOverrides.jailbreak;
        genCtx.charDepthPrompt = cardFields.charDepthPrompt;
        genCtx.creatorNotes = cardFields.creatorNotes;

        // Depth prompt (character-specific A/N)
        host.removeDepthPrompts();
        const thisChid = this_chid;
        const groupDepthPrompts = host.getGroupDepthPrompts(host.selected_group, Number(thisChid));

        if (host.selected_group && Array.isArray(groupDepthPrompts) && groupDepthPrompts.length > 0) {
            groupDepthPrompts.forEach((value, index) => {
                const role = host.getExtensionPromptRoleByName(value.role);
                host.setExtensionPrompt(inject_ids.DEPTH_PROMPT_INDEX(index), value.text, extension_prompt_types.IN_CHAT, value.depth, host.extension_settings.note.allowWIScan, role, null, { substituted: true });
            });
        } else {
            const depthPromptText = genCtx.charDepthPrompt || '';
            const depthPromptDepth = characters[thisChid]?.data?.extensions?.depth_prompt?.depth ?? depth_prompt_depth_default;
            const depthPromptRole = host.getExtensionPromptRoleByName(characters[thisChid]?.data?.extensions?.depth_prompt?.role ?? depth_prompt_role_default);
            host.setExtensionPrompt(inject_ids.DEPTH_PROMPT, depthPromptText, extension_prompt_types.IN_CHAT, depthPromptDepth, host.extension_settings.note.allowWIScan, depthPromptRole, null, { substituted: true });
        }

        // Collect messages with usable content
        const rawChat = chat;
        const canUseTools = host.ToolManager.isToolCallingSupported();
        genCtx.canPerformToolCalls = !genCtx.dryRun && host.ToolManager.canPerformToolCalls(genCtx.type) && genCtx.depth < host.ToolManager.RECURSE_LIMIT;
        const coreMessages = [];
        for (let i = rawChat.length - 1; i >= 0; i--) {
            const message = rawChat[i];
            const isToolMessage = message.is_system && Array.isArray(message.extra?.tool_invocations);
            const isSwipeTarget = genCtx.type === 'swipe' && i === rawChat.length - 1;
            const swipeToolCalls = canUseTools && (!isSwipeTarget || genCtx.depth) ? expandSwipeToolCalls(message) : [];
            if (isSwipeTarget) {
                coreMessages.push(...swipeToolCalls.reverse());
            } else if (!message.is_system || (canUseTools && isToolMessage)) {
                coreMessages.push(message, ...swipeToolCalls.reverse());
            }
        }
        let coreChat = coreMessages.reverse();

        // Continue writes to the last chat message, so it must also be the last message in the prompt.
        if (genCtx.isContinue && !genCtx.dryRun && coreChat.at(-1) !== rawChat.at(-1)) {
            globalThis.toastr.warning(t`Cannot continue a hidden message. Unhide it first.`, undefined, { preventDuplicates: true });
            genCtx.unblockThisGeneration(genCtx.type);
            return stopPhase();
        }

        // Rewrite the generation timer to account for the time passed for all the continuations.
        const continuedStart = computeContinuedGenerationStart({
            dryRun: genCtx.dryRun,
            isContinue: genCtx.isContinue,
            lastMessage: rawChat.length ? lastMessage : null,
        });
        if (continuedStart) {
            setGenerationStarted(continuedStart);
        }

        // Tool invocation summaries are persisted as compact system display messages
        // that get merged back into their owning assistant turn at prompt-build time
        // (see below). When that owner turn is hidden — via /hide (is_system), the
        // ignore symbol, or a regex script blanking the message text — the merged
        // tool_calls would keep flowing to the provider on top of a hidden turn.
        // Resolve the owner of every invocation summary while the full raw chat is
        // still available (hidden messages are filtered out of coreChat above, so
        // the merge step below cannot see them). Closed tasks drop those summaries.
        // The open tail (no assistant `stop` yet) must keep them: stripping tool
        // records mid-task makes the model call the same tools again.
        const invocationOwnerBySummary = canUseTools ? resolveToolInvocationOwners(rawChat, coreChat) : null;

        const inlineNativeFiles = isFileInliningAllowed({
            mainApi: main_api,
            settings: genCtx.effectiveOaiSettings,
        });
        const lastCoreChatItem = coreChat.at(-1);

        coreChat = await Promise.all(coreChat.map(async (chatItem, index) => {
            // OpenAI substitutes every chat turn once in populateChatHistory; non-OpenAI
            // text-completion paths evaluate the opening greeting on this copy without
            // mutating rawChat[0].mes in place.
            const message = (main_api !== 'openai' && rawChat.length > 0 && chatItem === rawChat[0])
                ? host.substituteParams(chatItem.mes)
                : chatItem.mes;
            const regexType = chatItem.is_user ? host.regex_placement.USER_INPUT : host.regex_placement.AI_OUTPUT;
            const options = { isPrompt: true, depth: (coreChat.length - index - (genCtx.isContinue ? 2 : 1)) };

            let regexedMessage = host.getRegexedString(message, regexType, options);
            const notifyUnextractable = !genCtx.dryRun
                && main_api !== 'openai'
                && Boolean(chatItem.is_user)
                && chatItem === lastCoreChatItem;
            regexedMessage = await host.appendFileContent(chatItem, regexedMessage, {
                inlineNativeFiles,
                notifyUnextractable,
            });

            const titles = [];
            if (chatItem?.extra?.append_title && chatItem?.extra?.title) {
                titles.push(chatItem.extra.title);
            }
            if (Array.isArray(chatItem?.extra?.media)) {
                for (const mediaItem of chatItem.extra.media) {
                    if (mediaItem?.title && mediaItem?.append_title) {
                        titles.push(mediaItem.title);
                    }
                }
            }
            if (titles.length > 0) {
                regexedMessage = `${regexedMessage}\n\n${titles.join('\n\n')}`;
            }

            let nextExtra = chatItem.extra;
            const isInvocationSummary = isInvocationSummaryChatItem(chatItem);
            if (!isInvocationSummary && regexedMessage !== chatItem.mes && nextExtra && (nextExtra.native_parts || nextExtra.native_content_blocks || nextExtra.responses_output_items)) {
                nextExtra = { ...nextExtra };
                delete nextExtra.native_parts;
                delete nextExtra.native_content_blocks;
                delete nextExtra.responses_output_items;
            }

            return {
                ...chatItem,
                ...(nextExtra !== chatItem.extra ? { extra: nextExtra } : {}),
                mes: regexedMessage,
                original_mes: message,
                index,
            };
        }));

        if (canUseTools) {
            const coreChatByIndex = new Map(coreChat.map(x => [x.index, x]));
            // Summaries absorbed into an owner turn (merged) or dropped by a
            // hiding gesture. Anything else survives as a standalone entry —
            // most importantly the summary of the round currently generating:
            // the recursive Generate() call runs before the final reply
            // exists, so its owner is not in the chat yet and the tool results
            // must reach the model unmerged.
            const consumedSummaryIndexes = new Set();
            for (const chatItem of coreChat) {
                const invocations = chatItem?.extra?.tool_invocations;
                const isInvocationSummary = chatItem?.extra?.isSmallSys === true && Array.isArray(invocations) && invocations.length > 0;

                if (isInvocationSummary) {
                    const owner = invocationOwnerBySummary?.get(chatItem.index);
                    const targetMessage = owner && owner.ownerCoreIndex >= 0
                        ? coreChatByIndex.get(owner.ownerCoreIndex)
                        : null;
                    // Non-streaming histories store the summary between the user
                    // turn and the final reply, so the owning assistant turn sits
                    // AFTER the summary, not before it. Merge by resolved owner
                    // index instead of guessing from the normalized tail.
                    // A regex script on the prompt lane may blank out the owner's
                    // text. That is a hiding gesture the same way /hide is, so a
                    // closed task drops the tool records owned by a blanked turn.
                    // Reasoning rounds legitimately produce an empty-text owner —
                    // those are not blank for this check. The open tail never drops:
                    // the model still needs the calls. A hidden owner in that tail
                    // is not merged into, or the filtered turn would swallow them.
                    const action = classifyInvocationSummary({
                        inOpenTail: owner?.inOpenTail === true,
                        ownerHidden: owner?.hidden === true,
                        ownerPresent: Boolean(targetMessage),
                        ownerBlank: Boolean(targetMessage && isBlankMessageText(targetMessage.mes) && !hasMessageReasoning(targetMessage)),
                        ownerMergeable: Boolean(targetMessage)
                            && !targetMessage.is_user
                            && targetMessage?.extra?.type !== host.system_message_types.NARRATOR
                            && chatItem?.extra?.standalone_tool_turn !== true
                            && owner.ownerCoreIndex < chatItem.index
                            && !(Array.isArray(targetMessage?.extra?.tool_invocations) && targetMessage.extra.tool_invocations.length > 0),
                    });
                    if (action === 'drop') {
                        consumedSummaryIndexes.add(chatItem.index);
                        continue;
                    }
                    if (action === 'merge') {
                        const mergedExtra = {
                            ...(targetMessage.extra || {}),
                            tool_invocations: Array.isArray(targetMessage?.extra?.tool_invocations)
                                ? targetMessage.extra.tool_invocations.concat(invocations)
                                : invocations.slice(),
                        };
                        coreChatByIndex.set(owner.ownerCoreIndex, {
                            ...targetMessage,
                            extra: mergedExtra,
                        });
                        consumedSummaryIndexes.add(chatItem.index);
                        continue;
                    }
                }
            }

            // Rebuild in original order: owner entries that absorbed invocations
            // substitute in, summaries consumed above drop out.
            coreChat = coreChat
                .filter(x => !(x?.extra?.isSmallSys === true && Array.isArray(x.extra?.tool_invocations) && x.extra.tool_invocations.length > 0 && consumedSummaryIndexes.has(x.index)))
                .map(x => coreChatByIndex.get(x.index) ?? x);
        }

        const PromptReasoningCtor = host.PromptReasoning;
        const promptReasoning = new PromptReasoningCtor();
        genCtx.promptReasoning = promptReasoning;
        const ReasoningType = host.ReasoningType;
        const activeName2 = name2;
        for (let i = coreChat.length - 1; i >= 0; i--) {
            const depth = coreChat.length - i - (genCtx.isContinue ? 2 : 1);
            const isPrefix = genCtx.isContinue && i === coreChat.length - 1;

            // In group chats, only include reasoning from the currently generating character
            const isOtherGroupMember = host.selected_group && coreChat[i].name !== activeName2;

            // Skip reasoning-tag text fallback when a native structured reasoning channel exists
            // (reasoning_blocks, reasoning_details, or provider-native reasoning field marked
            // reasoning_type='model'). Structured channels replay reasoning verbatim; text fallback
            // would duplicate it alongside signature-bearing reasoning blocks and pollute output
            // format. On continue turns the isPrefix path still falls back for reasoning_type='parsed',
            // 'manual', and 'edited', which have no verified native channel.
            const extra = coreChat[i].extra || {};
            const hasNativeReasoningChannel =
                (Array.isArray(extra.reasoning_blocks) && extra.reasoning_blocks.length > 0)
                || (Array.isArray(extra.reasoning_details) && extra.reasoning_details.length > 0)
                || extra.reasoning_type === ReasoningType.Model;

            coreChat[i] = {
                ...coreChat[i],
                mes: (isOtherGroupMember || hasNativeReasoningChannel)
                    ? coreChat[i].mes
                    : promptReasoning.addToMessage(
                        coreChat[i].mes,
                        host.getRegexedString(
                            String(coreChat[i].extra?.reasoning ?? ''),
                            host.regex_placement.REASONING,
                            { isPrompt: true, depth: depth },
                        ),
                        isPrefix,
                        coreChat[i].extra?.reasoning_duration,
                    ),
            };
            if (promptReasoning.isLimitReached()) {
                break;
            }
        }

        // Determine token limit
        let thisMaxContext = host.getMaxPromptTokens();

        if (!genCtx.dryRun) {
            console.debug('Running extension interceptors');
            const aborted = await host.runGenerationInterceptors(coreChat, thisMaxContext, genCtx.type);
            if (genCtx.isStaleEpoch()) {
                return stopPhase();
            }

            if (aborted) {
                console.debug('Generation aborted by extension interceptors');
                genCtx.unblockThisGeneration(genCtx.type);
                return stopPhase();
            }
        } else {
            console.debug('Skipping extension interceptors for dry run');
        }

        // Adjust token limit for Horde
        let adjustedParams;
        if (main_api == 'koboldhorde' && (host.horde_settings.auto_adjust_context_length || host.horde_settings.auto_adjust_response_length)) {
            try {
                adjustedParams = await host.adjustHordeGenerationParams(max_context, amount_gen);
            } catch {
                genCtx.unblockThisGeneration(genCtx.type);
                return stopPhase();
            }
            if (host.horde_settings.auto_adjust_context_length) {
                thisMaxContext = (adjustedParams.maxContextLength - adjustedParams.maxLength);
            }
        }
        genCtx.adjustedParams = adjustedParams;

        // Fetches the combined prompt for both negative and positive prompts
        const cfgGuidanceScale = host.getGuidanceScale();
        const useCfgPrompt = cfgGuidanceScale && cfgGuidanceScale.value !== 1;
        genCtx.cfgGuidanceScale = cfgGuidanceScale;
        genCtx.useCfgPrompt = useCfgPrompt;

        // Adjust max context based on CFG prompt to prevent overfitting
        if (useCfgPrompt) {
            const negativePrompt = host.getCfgPrompt(cfgGuidanceScale, true, true)?.value || '';
            const positivePrompt = host.getCfgPrompt(cfgGuidanceScale, false, true)?.value || '';
            if (negativePrompt || positivePrompt) {
                const previousMaxContext = thisMaxContext;
                const [negativePromptTokenCount, positivePromptTokenCount] = await Promise.all([
                    host.getTokenCountAsync(negativePrompt),
                    host.getTokenCountAsync(positivePrompt),
                ]);
                const decrement = Math.max(negativePromptTokenCount, positivePromptTokenCount);
                thisMaxContext -= decrement;
                console.log(`Max context reduced by ${decrement} tokens of CFG prompt (${previousMaxContext} -> ${thisMaxContext})`);
            }
        }

        const generationContextPayload = {
            type: genCtx.type,
            dryRun: genCtx.dryRun,
            isContinue: genCtx.isContinue,
            isImpersonate: false,
            coreChat,
            maxContext: thisMaxContext,
        };
        await eventSource.emit(event_types.GENERATION_CONTEXT_READY, generationContextPayload);
        if (Array.isArray(generationContextPayload.coreChat)) {
            coreChat = generationContextPayload.coreChat;
        }
        if (Number.isFinite(generationContextPayload.maxContext) && Number(generationContextPayload.maxContext) > 0) {
            thisMaxContext = Number(generationContextPayload.maxContext);
        }

        genCtx.coreChat = coreChat;
        genCtx.this_max_context = thisMaxContext;

        console.log(`Core/all messages: ${genCtx.coreChat.length}/${chat.length}`);

        if ((genCtx.promptBias && !isUserPromptBias) || host.power_user.always_force_name2 || main_api == 'novel') {
            genCtx.force_name2 = true;
        }

        genCtx.mesExamplesArray = host.parseMesExamples(genCtx.mesExamples, genCtx.isInstruct);
    }

    /**
     * P2: Run three-stage World Info scanning and events, apply Author's Note
     * and Persona injections, build the System Prompt and Story String, and
     * inject in-chat depth/jailbreak prompts.
     */
    async function collectWorldInfoAndStoryContext(genCtx) {
        // Set non-WI AN
        host.setFloatingPrompt();

        // Add WI to prompt (and also inject WI to AN value via hijack)
        // Make quiet prompt available for WIAN
        host.setExtensionPrompt(inject_ids.QUIET_PROMPT, genCtx.quiet_prompt || '', extension_prompt_types.IN_PROMPT, 0, true, extension_prompt_roles.SYSTEM, null, { substituted: true });
        let chatForWI = host.buildWorldInfoChatInput(genCtx.coreChat);
        let globalScanData = host.buildWorldInfoGlobalScanData(genCtx.type, {
            personaDescription: genCtx.persona,
            characterDescription: genCtx.description,
            characterPersonality: genCtx.personality,
            characterDepthPrompt: genCtx.charDepthPrompt,
            scenario: genCtx.scenario,
            creatorNotes: genCtx.creatorNotes,
        });

        const runWIScan = async (overrides = {}) => {
            return await host.simulateWorldInfoActivation({
                coreChat: overrides.coreChat ?? genCtx.coreChat,
                maxContext: overrides.maxContext ?? genCtx.this_max_context,
                dryRun: genCtx.dryRun,
                type: genCtx.type,
                chatForWI: overrides.chatForWI ?? chatForWI,
                globalScanData: overrides.globalScanData ?? globalScanData,
            });
        };

        const wiScanPayload = {
            type: genCtx.type,
            dryRun: genCtx.dryRun,
            signal: genCtx.generationAbortController?.signal || null,
            maxContext: genCtx.this_max_context,
            coreChat: genCtx.coreChat,
            chatForWI,
            useCustomChatForWI: false,
            globalScanData,
            requestRescan: false,
            worldInfoResolutionOverride: null,
            simulateWorldInfo: async (overrides = {}) => await runWIScan(overrides),
        };
        await eventSource.emit(event_types.GENERATION_BEFORE_WORLD_INFO_SCAN, wiScanPayload);
        if (genCtx.exitAbortedGenerationIfNeeded()) {
            return stopPhase();
        }
        if (Array.isArray(wiScanPayload.coreChat)) {
            genCtx.coreChat = wiScanPayload.coreChat;
        }
        if (Number.isFinite(wiScanPayload.maxContext) && Number(wiScanPayload.maxContext) > 0) {
            genCtx.this_max_context = Number(wiScanPayload.maxContext);
        }
        if (wiScanPayload.useCustomChatForWI === true && Array.isArray(wiScanPayload.chatForWI)) {
            chatForWI = wiScanPayload.chatForWI;
        } else {
            chatForWI = host.buildWorldInfoChatInput(genCtx.coreChat);
        }
        if (wiScanPayload.globalScanData && typeof wiScanPayload.globalScanData === 'object') {
            globalScanData = wiScanPayload.globalScanData;
        }

        const initialWorldInfoResult = await runWIScan();
        if (genCtx.exitAbortedGenerationIfNeeded()) {
            return stopPhase();
        }
        chatForWI = initialWorldInfoResult.chatForWI;
        genCtx.this_max_context = initialWorldInfoResult.maxContext;
        globalScanData = initialWorldInfoResult.globalScanData;
        let worldInfoResolution = initialWorldInfoResult;

        const wiAfterPayload = {
            ...wiScanPayload,
            chatForWI,
            maxContext: genCtx.this_max_context,
            globalScanData,
            ...host.normalizeWorldInfoResolutionData(worldInfoResolution),
            worldInfoResolution,
            requestRescan: Boolean(wiScanPayload.requestRescan),
            worldInfoResolutionOverride: wiScanPayload.worldInfoResolutionOverride ?? null,
            simulateWorldInfo: async (overrides = {}) => await runWIScan(overrides),
        };
        // Expose latest WI prompt snapshot before AFTER_WORLD_INFO_SCAN hooks run.
        host.setActiveWorldInfoPromptSnapshot({
            worldInfoBeforeEntries: Array.isArray(wiAfterPayload.worldInfoBeforeEntries) ? wiAfterPayload.worldInfoBeforeEntries : [],
            worldInfoAfterEntries: Array.isArray(wiAfterPayload.worldInfoAfterEntries) ? wiAfterPayload.worldInfoAfterEntries : [],
        });
        await eventSource.emit(event_types.GENERATION_AFTER_WORLD_INFO_SCAN, wiAfterPayload);
        if (genCtx.exitAbortedGenerationIfNeeded()) {
            return stopPhase();
        }

        if (Array.isArray(wiAfterPayload.coreChat)) {
            genCtx.coreChat = wiAfterPayload.coreChat;
        }
        if (Number.isFinite(wiAfterPayload.maxContext) && Number(wiAfterPayload.maxContext) > 0) {
            genCtx.this_max_context = Number(wiAfterPayload.maxContext);
        }
        if (wiAfterPayload.useCustomChatForWI === true && Array.isArray(wiAfterPayload.chatForWI)) {
            chatForWI = wiAfterPayload.chatForWI;
        } else {
            chatForWI = host.buildWorldInfoChatInput(genCtx.coreChat);
        }
        if (wiAfterPayload.globalScanData && typeof wiAfterPayload.globalScanData === 'object') {
            globalScanData = wiAfterPayload.globalScanData;
        }

        let worldInfoRescanned = false;
        if (wiAfterPayload.worldInfoResolutionOverride && typeof wiAfterPayload.worldInfoResolutionOverride === 'object') {
            worldInfoResolution = wiAfterPayload.worldInfoResolutionOverride;
        } else if (wiAfterPayload.requestRescan === true) {
            worldInfoResolution = await runWIScan();
            if (genCtx.exitAbortedGenerationIfNeeded()) {
                return stopPhase();
            }
            chatForWI = Array.isArray(worldInfoResolution.chatForWI) ? worldInfoResolution.chatForWI : chatForWI;
            genCtx.this_max_context = Number.isFinite(worldInfoResolution.maxContext) ? Number(worldInfoResolution.maxContext) : genCtx.this_max_context;
            globalScanData = worldInfoResolution.globalScanData && typeof worldInfoResolution.globalScanData === 'object'
                ? worldInfoResolution.globalScanData
                : globalScanData;
            worldInfoRescanned = true;
        }

        let {
            worldInfoString,
            worldInfoBeforeEntries,
            worldInfoAfterEntries,
            worldInfoExamples,
            worldInfoDepth,
            outletEntries,
            anBefore,
            anAfter,
        } = host.normalizeWorldInfoResolutionData(worldInfoResolution);

        host.setActiveWorldInfoPromptSnapshot({
            worldInfoBeforeEntries,
            worldInfoAfterEntries,
        });

        const wiFinalizedPayload = {
            ...wiAfterPayload,
            coreChat: genCtx.coreChat,
            chatForWI,
            maxContext: genCtx.this_max_context,
            globalScanData,
            worldInfoString,
            worldInfoBeforeEntries,
            worldInfoAfterEntries,
            worldInfoExamples,
            worldInfoDepth,
            anBefore,
            anAfter,
            outletEntries,
            worldInfoResolution,
            rescanned: worldInfoRescanned,
        };
        await eventSource.emit(event_types.GENERATION_WORLD_INFO_FINALIZED, wiFinalizedPayload);
        if (genCtx.exitAbortedGenerationIfNeeded()) {
            return stopPhase();
        }

        if (Array.isArray(wiFinalizedPayload.coreChat)) {
            genCtx.coreChat = wiFinalizedPayload.coreChat;
        }
        if (Array.isArray(wiFinalizedPayload.chatForWI)) {
            chatForWI = wiFinalizedPayload.chatForWI;
        }
        if (Number.isFinite(wiFinalizedPayload.maxContext) && Number(wiFinalizedPayload.maxContext) > 0) {
            genCtx.this_max_context = Number(wiFinalizedPayload.maxContext);
        }
        if (wiFinalizedPayload.globalScanData && typeof wiFinalizedPayload.globalScanData === 'object') {
            globalScanData = wiFinalizedPayload.globalScanData;
        }
        if (wiFinalizedPayload.worldInfoResolution && typeof wiFinalizedPayload.worldInfoResolution === 'object') {
            worldInfoResolution = wiFinalizedPayload.worldInfoResolution;
        }

        ({
            worldInfoString,
            worldInfoBeforeEntries,
            worldInfoAfterEntries,
            worldInfoExamples,
            worldInfoDepth,
            outletEntries,
            anBefore,
            anAfter,
        } = host.normalizeWorldInfoResolutionData({
            ...worldInfoResolution,
            ...wiFinalizedPayload,
        }));

        genCtx.worldInfoString = worldInfoString;
        genCtx.worldInfoBeforeEntries = worldInfoBeforeEntries;
        genCtx.worldInfoAfterEntries = worldInfoAfterEntries;

        host.setActiveWorldInfoPromptSnapshot({
            worldInfoBeforeEntries,
            worldInfoAfterEntries,
        });

        host.applyFinalizedAuthorsNoteInjections(anBefore, anAfter);
        host.setExtensionPrompt(inject_ids.QUIET_PROMPT, '', extension_prompt_types.IN_PROMPT, 0, true);
        genCtx.worldInfoBefore = host.joinWorldInfoEntries(worldInfoBeforeEntries);
        genCtx.worldInfoAfter = host.joinWorldInfoEntries(worldInfoAfterEntries);

        // Add message example WI
        for (const example of worldInfoExamples) {
            const exampleMessage = example.content;

            if (exampleMessage.length === 0) {
                continue;
            }

            const formattedExample = host.formatCardWhitespace(exampleMessage);
            const cleanedExample = host.parseMesExamples(formattedExample, genCtx.isInstruct);

            // Insert depending on before or after position
            if (example.position === host.wi_anchor_position.before) {
                genCtx.mesExamplesArray.unshift(...cleanedExample);
            } else {
                genCtx.mesExamplesArray.push(...cleanedExample);
            }
        }

        // At this point, the raw message examples can be created
        const mesExamplesRawArray = [...genCtx.mesExamplesArray];

        if (genCtx.mesExamplesArray && genCtx.isInstruct) {
            genCtx.mesExamplesArray = host.formatInstructModeExamples(genCtx.mesExamplesArray, name1, name2);
        }

        if (genCtx.skipWIAN !== true) {
            console.log('skipWIAN not active, adding WIAN');
            // Add all depth WI entries to prompt
            host.flushWIInjections();
            if (Array.isArray(worldInfoDepth)) {
                worldInfoDepth.forEach((e) => {
                    const joinedEntries = e.entries.join('\n');
                    host.setExtensionPrompt(inject_ids.CUSTOM_WI_DEPTH_ROLE(e.depth, e.role), joinedEntries, extension_prompt_types.IN_CHAT, e.depth, false, e.role, null, { substituted: true });
                });
            }
            if (outletEntries && typeof outletEntries === 'object' && Object.keys(outletEntries).length > 0) {
                Object.entries(outletEntries).forEach(([key, value]) => {
                    host.setExtensionPrompt(inject_ids.CUSTOM_WI_OUTLET(key), value.join('\n'), extension_prompt_types.NONE, 0, false, extension_prompt_roles.SYSTEM, null, { substituted: true });
                });
            }
        } else {
            console.log('skipping WIAN');
        }

        // Add persona description to prompt
        host.addPersonaDescriptionExtensionPrompt();

        const powerUser = host.power_user;
        // Prepare the system prompt for Text Completion APIs
        if (main_api !== 'openai') {
            if (powerUser.sysprompt.enabled) {
                genCtx.system = powerUser.prefer_character_prompt && genCtx.rawSystemOverride
                    ? host.substituteParams(host.formatCardWhitespace(genCtx.rawSystemOverride), { original: powerUser.sysprompt.content ?? '' })
                    : host.baseChatReplace(powerUser.sysprompt.content);
            } else {
                // Nullify if it's not enabled
                genCtx.system = '';
            }
        }

        // Collect before / after story string injections
        genCtx.beforeScenarioAnchor = await host.getExtensionPrompt(extension_prompt_types.BEFORE_PROMPT);
        genCtx.afterScenarioAnchor = await host.getExtensionPrompt(extension_prompt_types.IN_PROMPT);

        const storyStringParams = {
            description: genCtx.description,
            personality: genCtx.personality,
            persona: host.power_user.persona_description_position == host.persona_description_positions.IN_PROMPT ? genCtx.persona : '',
            scenario: genCtx.scenario,
            system: genCtx.system,
            char: name2,
            user: name1,
            wiBefore: genCtx.worldInfoBefore,
            wiAfter: genCtx.worldInfoAfter,
            loreBefore: genCtx.worldInfoBefore,
            loreAfter: genCtx.worldInfoAfter,
            anchorBefore: genCtx.beforeScenarioAnchor.trim(),
            anchorAfter: genCtx.afterScenarioAnchor.trim(),
            mesExamples: genCtx.mesExamplesArray.join(''),
            mesExamplesRaw: mesExamplesRawArray.join(''),
        };

        // Render the story string and combine with injections
        genCtx.storyString = host.renderStoryString(storyStringParams);
        genCtx.combinedStoryString = genCtx.isInstruct ? host.formatInstructModeStoryString(genCtx.storyString) : genCtx.storyString;

        // Inject the story string as in-chat prompt (if needed)
        const applyStoryStringInject = main_api !== 'openai' && host.power_user.context.story_string_position === extension_prompt_types.IN_CHAT;
        if (applyStoryStringInject) {
            const depth = host.power_user.context.story_string_depth ?? 1;
            const role = host.power_user.context.story_string_role ?? extension_prompt_roles.SYSTEM;
            host.setExtensionPrompt(inject_ids.STORY_STRING, genCtx.combinedStoryString, extension_prompt_types.IN_CHAT, depth, false, role, null, { substituted: true });
            // Remove to prevent duplication
            genCtx.combinedStoryString = '';
        } else {
            host.setExtensionPrompt(inject_ids.STORY_STRING, '', extension_prompt_types.IN_CHAT, 0);
        }

        // Story string rendered, safe to remove
        if (host.power_user.strip_examples) {
            genCtx.mesExamplesArray = [];
        }

        // Inject all Depth prompts. Chat Completion does it separately
        let injectedIndices = [];
        if (main_api !== 'openai') {
            injectedIndices = await host.doChatInject(genCtx.coreChat, genCtx.isContinue);
        }

        if (main_api !== 'openai' && host.power_user.sysprompt.enabled) {
            genCtx.jailbreak = host.power_user.prefer_character_jailbreak && genCtx.rawJailbreakOverride
                ? host.substituteParams(host.formatCardWhitespace(genCtx.rawJailbreakOverride), { original: host.power_user.sysprompt.post_history ?? '' })
                : host.baseChatReplace(host.power_user.sysprompt.post_history);

            // Only inject the jb if there is one
            if (genCtx.jailbreak) {
                // When continuing generation of previous output, last user message precedes the message to continue
                if (genCtx.isContinue) {
                    genCtx.coreChat.splice(genCtx.coreChat.length - 1, 0, { mes: genCtx.jailbreak, is_user: true });
                } else {
                    // This operation will result in the injectedIndices indexes being off by one
                    genCtx.coreChat.push({ mes: genCtx.jailbreak, is_user: true });
                    // Add +1 to the elements to correct for the new PHI/Jailbreak message.
                    injectedIndices.forEach(host.shiftUpByOne);
                }
            }
        }
        genCtx.injectedIndices = injectedIndices;
    }

    /**
     * P3: Construct chat2 / chat-completion messages, allocate token budget across
     * injections, chat history, and examples, finalize prompt strings, and emit
     * GENERATE_AFTER_COMBINE_PROMPTS.
     */
    async function assemblePromptAndTokenBudget(genCtx) {
        const chat2 = [];
        let continueMag = '';
        let userMessageIndices = [];
        const mainApiAtStart = main_api;
        const lastUserMessageIndex = genCtx.coreChat.findLastIndex(x => x.is_user);

        for (let i = genCtx.coreChat.length - 1, j = 0; i >= 0; i--, j++) {
            if (mainApiAtStart == 'openai') {
                chat2[i] = genCtx.coreChat[j].mes;
                if (i === 0 && genCtx.isContinue) {
                    chat2[i] = chat2[i].slice(0, chat2[i].lastIndexOf(genCtx.coreChat[j].mes) + genCtx.coreChat[j].mes.length);
                    continueMag = genCtx.coreChat[j].original_mes ?? genCtx.coreChat[j].mes;
                }
                continue;
            }

            chat2[i] = host.formatMessageHistoryItem(genCtx.coreChat[j], genCtx.isInstruct, false);

            if (j === 0 && genCtx.isInstruct) {
                // Reformat with the first output sequence (if any)
                chat2[i] = host.formatMessageHistoryItem(genCtx.coreChat[j], genCtx.isInstruct, host.force_output_sequence.FIRST);
            }

            if (lastUserMessageIndex >= 0 && j === lastUserMessageIndex && genCtx.isInstruct) {
                // Reformat with the last input sequence (if any)
                chat2[i] = host.formatMessageHistoryItem(genCtx.coreChat[j], genCtx.isInstruct, host.force_output_sequence.LAST);
            }

            // Do not suffix the message for continuation
            if (i === 0 && genCtx.isContinue) {
                // Pick something that's very unlikely to be in a message
                const FORMAT_TOKEN = '\u0000\ufffc\u0000\ufffd';

                if (genCtx.isInstruct) {
                    const originalMessage = String(genCtx.coreChat[j].mes ?? '');
                    genCtx.coreChat[j].mes = originalMessage.replaceAll(FORMAT_TOKEN, '') + FORMAT_TOKEN;
                    // Reformat with the last output sequence (if any)
                    chat2[i] = host.formatMessageHistoryItem(genCtx.coreChat[j], genCtx.isInstruct, host.force_output_sequence.LAST);
                    genCtx.coreChat[j].mes = originalMessage;
                }

                chat2[i] = chat2[i].includes(FORMAT_TOKEN)
                    ? chat2[i].slice(0, chat2[i].lastIndexOf(FORMAT_TOKEN))
                    : chat2[i].slice(0, chat2[i].lastIndexOf(genCtx.coreChat[j].mes) + genCtx.coreChat[j].mes.length);
                continueMag = genCtx.coreChat[j].original_mes ?? genCtx.coreChat[j].mes;
            }

            if (genCtx.coreChat[j].is_user) {
                userMessageIndices.push(i);
            }
        }
        genCtx.continue_mag = continueMag;

        const addUserAlignment = genCtx.isInstruct && host.power_user.instruct.user_alignment_message;
        genCtx.userAlignmentMessage = '';

        if (addUserAlignment) {
            const alignmentMessage = {
                name: name1,
                mes: host.substituteParams(host.power_user.instruct.user_alignment_message),
                is_user: true,
            };
            genCtx.userAlignmentMessage = host.formatMessageHistoryItem(alignmentMessage, genCtx.isInstruct, host.force_output_sequence.FIRST);
        }

        genCtx.oaiMessages = [];
        genCtx.oaiMessageExamples = [];

        if (main_api === 'openai') {
            genCtx.oaiMessages = host.setOpenAIMessages(genCtx.coreChat, { settings: genCtx.effectiveOaiSettings });
            genCtx.oaiMessageExamples = host.setOpenAIMessageExamples(genCtx.mesExamplesArray);
        }

        // Fallback entry for regeneration of the first message
        if (chat2.length == 0) {
            chat2.push('');
        }

        genCtx.examplesString = '';
        genCtx.chatString = host.addChatsPreamble(host.addChatsSeparator(''));
        genCtx.cyclePrompt = '';

        // Force pinned examples into the context
        genCtx.pinExmString = undefined;
        if (host.power_user.pin_examples) {
            genCtx.pinExmString = genCtx.examplesString = genCtx.mesExamplesArray.join('');
        }

        // Only add the chat in context if past the greeting message
        if (genCtx.isContinue && (chat2.length > 1 || main_api === 'openai')) {
            genCtx.cyclePrompt = chat2.shift();
            // Adjust indices to account for the shift
            genCtx.injectedIndices = genCtx.injectedIndices.map(host.shiftDownByOne).filter(x => x >= 0);
            userMessageIndices = userMessageIndices.map(host.shiftDownByOne).filter(x => x >= 0);
        }

        // Collect enough messages to fill the context
        let arrMes = new Array(chat2.length);
        let tokenCount = await getMessagesTokenCount(genCtx);
        let lastAddedIndex = 0;

        // Pre-allocate all injections first.
        // If it doesn't fit, leave remaining entries unallocated.
        for (const index of genCtx.injectedIndices) {
            // not needed for OAI prompting
            if (main_api == 'openai') {
                break;
            }

            const item = chat2[index];
            if (typeof item !== 'string') {
                continue;
            }

            tokenCount += await host.getTokenCountAsync(item.replace(/\r/gm, ''));
            if (tokenCount < genCtx.this_max_context) {
                genCtx.chatString = genCtx.chatString + item;
                arrMes[index] = item;
                lastAddedIndex = Math.max(lastAddedIndex, index);
            } else {
                break;
            }
        }

        for (let i = 0; i < chat2.length; i++) {
            // not needed for OAI prompting
            if (main_api == 'openai') {
                break;
            }

            // Skip already injected messages
            if (arrMes[i] !== undefined) {
                continue;
            }

            const item = chat2[i];
            if (typeof item !== 'string') {
                continue;
            }

            tokenCount += await host.getTokenCountAsync(item.replace(/\r/gm, ''));
            if (tokenCount < genCtx.this_max_context) {
                genCtx.chatString = genCtx.chatString + item;
                arrMes[i] = item;
                lastAddedIndex = Math.max(lastAddedIndex, i);
            } else {
                break;
            }
        }

        // Add user alignment message if last message is not a user message
        const stoppedAtUser = userMessageIndices.includes(lastAddedIndex);
        if (addUserAlignment && !stoppedAtUser) {
            tokenCount += await host.getTokenCountAsync(genCtx.userAlignmentMessage.replace(/\r/gm, ''));
            genCtx.chatString = genCtx.userAlignmentMessage + genCtx.chatString;
            arrMes.push(genCtx.userAlignmentMessage);
            genCtx.injectedIndices.push(arrMes.length - 1);
        }

        // Unsparse the array. Adjust injected indices
        const newArrMes = [];
        const newInjectedIndices = [];
        for (let i = 0; i < arrMes.length; i++) {
            if (arrMes[i] !== undefined) {
                newArrMes.push(arrMes[i]);
                if (genCtx.injectedIndices.includes(i)) {
                    newInjectedIndices.push(newArrMes.length - 1);
                }
            }
        }

        genCtx.arrMes = newArrMes;
        genCtx.injectedIndices = newInjectedIndices;

        if (main_api !== 'openai') {
            host.setInContextMessages(genCtx.arrMes.length - genCtx.injectedIndices.length, genCtx.type);
        }

        // Estimate how many unpinned example messages fit in the context
        tokenCount = await getMessagesTokenCount(genCtx);
        genCtx.count_exm_add = 0;
        if (!host.power_user.pin_examples) {
            for (const example of genCtx.mesExamplesArray) {
                tokenCount += await host.getTokenCountAsync(example.replace(/\r/gm, ''));
                genCtx.examplesString += example;
                if (tokenCount < genCtx.this_max_context) {
                    genCtx.count_exm_add++;
                } else {
                    break;
                }
            }
        }

        genCtx.mesSend = [];
        console.debug('calling runGenerate');

        if (genCtx.isContinue) {
            const currentChat = chat;
            const isPauseTurnContinue = currentChat[currentChat.length - 1]?.extra?.finish_reason === 'pause_turn';
            // Skip spacing postfix on pause_turn continuation so server-tool turns
            // with empty initial text do not gain a stray prefix.
            if (main_api === 'openai' && !isPauseTurnContinue && !genCtx.cyclePrompt.endsWith(' ')) {
                genCtx.cyclePrompt += genCtx.effectiveOaiSettings.continue_postfix;
                genCtx.continue_mag += genCtx.effectiveOaiSettings.continue_postfix;
            }
        }

        genCtx.originalType = genCtx.type;

        if (!genCtx.dryRun && !genCtx.sharesInFlightController) {
            setIsSendPress(true);
        }

        genCtx.generatedPromptCache = genCtx.cyclePrompt || '';
        if (genCtx.generatedPromptCache.length == 0 || genCtx.type === 'continue') {
            console.debug('generating prompt');
            genCtx.chatString = '';
            genCtx.arrMes = genCtx.arrMes.reverse();
            for (let i = 0; i < genCtx.arrMes.length; i++) {
                // OAI doesn't need all of this
                if (main_api === 'openai') {
                    break;
                }

                let item = genCtx.arrMes[i];
                // Removes a newline from the end of the last message in the context.
                // Last prompt line adds a newline if it's not a continuation.
                // In instruct mode it only removes it if wrap is enabled and it's not a quiet generation.
                if (i === genCtx.arrMes.length - 1 && genCtx.type !== 'continue') {
                    if (!genCtx.isInstruct || (host.power_user.instruct.wrap && genCtx.type !== 'quiet')) {
                        item = item.replace(/\n?$/, '');
                    }
                }

                genCtx.mesSend[genCtx.mesSend.length] = { message: item, extensionPrompts: [] };
            }
        }

        genCtx.mesExmString = '';

        if (genCtx.generatedPromptCache.length > 0 && main_api !== 'openai') {
            console.debug('---Generated Prompt Cache length: ' + genCtx.generatedPromptCache.length);
            await checkPromptSize(genCtx);
        } else {
            console.debug('---calling setPromptString ' + genCtx.generatedPromptCache.length);
            setPromptString(genCtx);
        }

        // For prompt bit itemization
        genCtx.mesSendString = '';

        genCtx.finalPrompt = await getCombinedPrompt(genCtx, false);

        const eventData = { prompt: genCtx.finalPrompt, dryRun: genCtx.dryRun };
        await eventSource.emit(event_types.GENERATE_AFTER_COMBINE_PROMPTS, eventData);
        genCtx.finalPrompt = eventData.prompt;
    }

    /**
     * P4: Build the backend-specific generation payload, emit GENERATE_AFTER_DATA,
     * and stop cleanly on dry-run or stale epoch.
     */
    async function buildApiGenerationPayload(genCtx) {
        const mainApi = main_api;
        let maxLength = Number(amount_gen); // how many tokens the AI will be requested to generate
        genCtx.thisPromptBits = [];

        let generateData;
        switch (mainApi) {
            case 'koboldhorde':
            case 'kobold':
                if (mainApi == 'koboldhorde' && host.horde_settings.auto_adjust_response_length) {
                    maxLength = Math.min(maxLength, genCtx.adjustedParams.maxLength);
                    maxLength = Math.max(maxLength, host.MIN_LENGTH); // prevent validation errors
                }

                generateData = {
                    prompt: genCtx.finalPrompt,
                    gui_settings: true,
                    max_length: maxLength,
                    max_context_length: max_context,
                    api_server: host.kai_settings.api_server,
                };

                if (host.kai_settings.preset_settings != 'gui') {
                    const isHorde = mainApi == 'koboldhorde';
                    const presetSettings = peekPresetSlot(host.koboldai_settings, host.koboldai_setting_names[host.kai_settings.preset_settings])
                        || await host.ensureKoboldPresetHydrated(host.kai_settings.preset_settings);
                    const maxContext = (genCtx.adjustedParams && host.horde_settings.auto_adjust_context_length)
                        ? genCtx.adjustedParams.maxContextLength
                        : max_context;
                    generateData = host.getKoboldGenerationData(genCtx.finalPrompt, presetSettings, maxLength, maxContext, isHorde, genCtx.type);
                }
                break;
            case 'textgenerationwebui': {
                const cfgValues = genCtx.useCfgPrompt
                    ? { guidanceScale: genCtx.cfgGuidanceScale, negativePrompt: await getCombinedPrompt(genCtx, true) }
                    : null;
                generateData = await host.getTextGenGenerationData(genCtx.finalPrompt, maxLength, false, genCtx.isContinue, cfgValues, genCtx.type);
                break;
            }
            case 'novel': {
                const cfgValues = genCtx.useCfgPrompt ? { guidanceScale: genCtx.cfgGuidanceScale } : null;
                const presetSettings = peekPresetSlot(host.novelai_settings, host.novelai_setting_names[host.nai_settings.preset_settings_novel])
                    || await host.ensureNovelPresetHydrated(host.nai_settings.preset_settings_novel);
                generateData = host.getNovelGenerationData(genCtx.finalPrompt, presetSettings, maxLength, false, genCtx.isContinue, cfgValues, genCtx.type);
                break;
            }
            case 'openai': {
                let prompt, counts;
                try {
                    [prompt, counts] = await host.prepareOpenAIMessages({
                        name2: name2,
                        charDescription: genCtx.description,
                        charPersonality: genCtx.personality,
                        scenario: genCtx.scenario,
                        worldInfoBeforeEntries: genCtx.worldInfoBeforeEntries,
                        worldInfoAfterEntries: genCtx.worldInfoAfterEntries,
                        extensionPrompts: extension_prompts,
                        bias: genCtx.promptBias,
                        type: genCtx.type,
                        quietPrompt: genCtx.quiet_prompt,
                        quietImage: genCtx.quietImage,
                        cyclePrompt: genCtx.cyclePrompt,
                        systemPromptOverride: genCtx.rawSystemOverride,
                        jailbreakPromptOverride: genCtx.rawJailbreakOverride,
                        messages: genCtx.oaiMessages,
                        messageExamples: genCtx.oaiMessageExamples,
                        presetSettings: genCtx.openAiPromptPreset.hasOverride ? genCtx.effectiveOaiSettings : null,
                    }, genCtx.dryRun);
                } catch (error) {
                    if (!genCtx.dryRun && !genCtx.isStaleEpoch()) {
                        if (genCtx.type !== 'quiet') {
                            host.notifyMessageFailure(String(error?.message || error || ''), String(name2 || ''));
                        }
                        host.unblockGeneration(genCtx.type);
                    }
                    throw error;
                }
                generateData = { prompt: prompt };

                // counts will return false if the user has not enabled the token breakdown feature
                if (counts) {
                    host.parseTokenCounts(counts, genCtx.thisPromptBits);
                }

                if (!genCtx.dryRun) {
                    host.setInContextMessages(host.openai_messages_count, genCtx.type);
                }
                break;
            }
        }

        genCtx.generate_data = generateData;

        await eventSource.emit(event_types.GENERATE_AFTER_DATA, genCtx.generate_data, genCtx.dryRun);

        if (genCtx.dryRun || genCtx.isStaleEpoch()) {
            return stopPhase();
        }
    }

    /**
     * P5: Record itemized prompt bits, allow plugin takeover, or dispatch via
     * streaming (with tool-call and truncated auto-continue recursion plus
     * `finally` processor cleanup) or non-streaming `sendGenerationRequest`.
     * @returns {Promise<any>}
     */
    async function dispatchGeneration(genCtx) {
        if (genCtx.isStaleEpoch()) {
            return;
        }
        if (host.power_user.console_log_prompts) {
            console.log(genCtx.generate_data.prompt);
        }

        console.debug('rungenerate calling API');

        // A quiet generation sharing an in-flight one keeps that
        // generation's Stop button and its generation type.
        if (!genCtx.sharesInFlightController) {
            host.showStopButton(genCtx.type);
        }

        // Set array object for prompt token itemization of this message
        const currentArrayEntry = Number(genCtx.thisPromptBits.length - 1);
        const allAnchors = await host.getAllExtensionPrompts();
        if (genCtx.isStaleEpoch()) {
            return;
        }
        const extensionPrompts = extension_prompts;
        const mainApi = main_api;
        const powerUser = host.power_user;
        const additionalPromptStuff = {
            ...genCtx.thisPromptBits[currentArrayEntry],
            rawPrompt: genCtx.generate_data.prompt || genCtx.generate_data.input,
            mesId: host.getNextMessageId(genCtx.type),
            allAnchors,
            chatInjects: genCtx.injectedIndices?.map(index => genCtx.arrMes[genCtx.arrMes.length - index - 1])?.join('') || '',
            authorsNoteString: (extensionPrompts['2_floating_prompt']?.value || ''),
            smartContextString: (extensionPrompts.chromadb?.value || ''),
            chatVectorsString: (extensionPrompts['3_vectors']?.value || ''),
            dataBankVectorsString: (extensionPrompts['4_vectors_data_bank']?.value || ''),
            worldInfoString: genCtx.worldInfoString,
            storyString: genCtx.storyString,
            beforeScenarioAnchor: genCtx.beforeScenarioAnchor,
            afterScenarioAnchor: genCtx.afterScenarioAnchor,
            examplesString: genCtx.examplesString,
            mesSendString: genCtx.mesSendString,
            generatedPromptCache: genCtx.generatedPromptCache,
            promptBias: genCtx.promptBias,
            finalPrompt: genCtx.finalPrompt,
            charDescription: genCtx.description,
            charPersonality: genCtx.personality,
            scenarioText: genCtx.scenario,
            this_max_context: genCtx.this_max_context,
            padding: powerUser.token_padding,
            main_api: mainApi,
            instruction: mainApi !== 'openai' && powerUser.sysprompt.enabled
                ? genCtx.system
                : '',
            userPersona: (powerUser.persona_description_position == host.persona_description_positions.IN_PROMPT ? (genCtx.persona || '') : ''),
            tokenizer: host.getFriendlyTokenizerName(mainApi).tokenizerName || '',
            presetName: (genCtx.openAiPromptPreset.hasOverride && genCtx.openAiPromptPreset.presetName)
                ? genCtx.openAiPromptPreset.presetName
                : (host.getPresetManager()?.getSelectedPresetName() || ''),
            messagesCount: mainApi !== 'openai' ? genCtx.mesSend.length : genCtx.oaiMessages.length,
            examplesCount: mainApi !== 'openai' ? (genCtx.pinExmString ? genCtx.mesExamplesArray.length : genCtx.count_exm_add) : genCtx.oaiMessageExamples.length,
        };

        const itemizedPrompts = host.itemizedPrompts;
        const itemizedIndex = itemizedPrompts.findIndex((item) => item.mesId === additionalPromptStuff.mesId);

        if (itemizedIndex !== -1) {
            itemizedPrompts[itemizedIndex] = additionalPromptStuff;
        } else {
            itemizedPrompts.push(additionalPromptStuff);
        }

        console.debug(`pushed prompt bits to itemizedPrompts array. Length is now: ${itemizedPrompts.length}`);

        // Plugin takeover hook: extensions may claim message production via a buffer-only
        // handle while the core owns chat mutation, redraw, persistence, and rollback.
        if (genCtx.type !== 'quiet') {
            const dispatchEvent = {
                type: genCtx.type,
                isContinue: genCtx.isContinue,
                forceName2: genCtx.force_name2,
                isStreamingEnabled: host.isStreamingEnabled(),
                finalPrompt: genCtx.finalPrompt,
                generateData: genCtx.generate_data,
                takeoverHandle: null,
                abortSignal: genCtx.generationAbortController.signal,
            };
            await eventSource.emit(event_types.GENERATE_TAKEOVER_DISPATCH, dispatchEvent);
            if (genCtx.isStaleEpoch()) {
                try { dispatchEvent.takeoverHandle?.setOnUpdate?.(null); } catch { /* idempotent */ }
                return Object.defineProperties(new String(''), {
                    'fromTakeover': { value: true },
                });
            }

            if (dispatchEvent.takeoverHandle) {
                // Takeover plugins replace the sendOpenAIRequest step, which is where
                // CHAT_COMPLETION_SETTINGS_READY normally fires for chat-completion
                // prompt processors. Emit it here so assembled messages still pass
                // through those hooks before the plugin reads them.
                if (main_api === 'openai' && Array.isArray(genCtx.generate_data?.prompt)) {
                    const hookData = { messages: genCtx.generate_data.prompt };
                    await eventSource.emit(event_types.CHAT_COMPLETION_SETTINGS_READY, hookData);
                    if (genCtx.isStaleEpoch()) {
                        try { dispatchEvent.takeoverHandle?.setOnUpdate?.(null); } catch { /* idempotent */ }
                        return Object.defineProperties(new String(''), {
                            'fromTakeover': { value: true },
                        });
                    }
                    genCtx.generate_data.prompt = hookData.messages;
                }

                return await runTakeoverLifecycle({
                    type: genCtx.type,
                    handle: dispatchEvent.takeoverHandle,
                    isContinue: genCtx.isContinue,
                    isImpersonate: false,
                    genEpoch: genCtx.genEpoch,
                    myAbortController: abortController,
                    getAbortController: () => abortController,
                    getChatTransitionEpoch: host.getChatTransitionEpoch,
                    getChat: () => chat,
                    powerUser: host.power_user,
                    getMessageTimeStamp: host.getMessageTimeStamp,
                    getGeneratingApi: host.getGeneratingApi,
                    getGeneratingModel: host.getGeneratingModel,
                    acquireTakeoverPlaceholder: host.acquireTakeoverPlaceholder,
                    rollbackTakeoverPlaceholder: host.rollbackTakeoverPlaceholder,
                    applyPostGenerationText: host.applyPostGenerationText,
                    resolveAssistantTokenCount: host.resolveAssistantTokenCount,
                    finalizeAssistantMessageCore: host.finalizeAssistantMessageCore,
                    redrawMessageBubble: host.redrawMessageBubble,
                    hideSwipeButtons: host.hideSwipeButtons,
                    showSwipeButtons: host.showSwipeButtons,
                    appendChatMessages: host.appendChatMessages,
                    saveChatConditional: host.saveChatConditional,
                    reconcileServerPersistedReply: () => host.reconcileServerPersistedReply(genCtx.isStaleEpoch),
                    // Plugin takeover bypasses main /generate server persistence;
                    // never inherit the previous turn's generation ID or persisted flag.
                    isLastLukerReplyPersistedByServerForApi: () => false,
                    emitEvent: (event, ...args) => eventSource.emit(event, ...args),
                    unblockThisGeneration: genCtx.unblockThisGeneration,
                    triggerAutoContinue: host.triggerAutoContinue,
                });
            }
        }

        if (host.isStreamingEnabled(genCtx.effectiveOaiSettings) && genCtx.type !== 'quiet') {
            const StreamingProcessorCtor = host.StreamingProcessor;
            const streamProcessor = new StreamingProcessorCtor(
                genCtx.type,
                genCtx.force_name2,
                generation_started,
                genCtx.continue_mag,
                genCtx.promptReasoning,
            );
            setStreamingProcessor(streamProcessor);
            const clearStreamingProcessorIfOwned = () => {
                if (streamingProcessor === streamProcessor) {
                    setStreamingProcessor(null);
                }
            };
            try {
                if (genCtx.isContinue) {
                    // Save reply does add cycle text to the prompt, so it's not needed here
                    streamProcessor.firstMessageText = '';
                }

                streamProcessor.generator = await host.sendStreamingRequest(
                    genCtx.type,
                    genCtx.generate_data,
                    { jsonSchema: genCtx.jsonSchema, ...genCtx.presetForwardOptions },
                );
                if (genCtx.isStaleEpoch() || streamProcessor.isStaleEpoch()) {
                    return Object.defineProperties(new String(''), {
                        'messageChunk': { value: '' },
                        'fromStream': { value: true },
                    });
                }

                host.hideSwipeButtons();
                let getMessage = await streamProcessor.generate();
                if (streamProcessor.recoveredByServerPersistence) {
                    clearStreamingProcessorIfOwned();
                    if (!genCtx.isStaleEpoch() && !host.isGenerating()) {
                        await host.drainPendingReplayPersistedRecovery();
                    }
                    return Object.defineProperties(new String(''), {
                        'messageChunk': { value: '' },
                        'fromStream': { value: true },
                        'lukerReplayPersisted': { value: true },
                    });
                }
                if (genCtx.isStaleEpoch() || streamProcessor.isStaleEpoch()) {
                    return Object.defineProperties(new String(''), {
                        'messageChunk': { value: '' },
                        'fromStream': { value: true },
                    });
                }
                const messageChunk = host.cleanUpMessage({
                    getMessage: getMessage,
                    isImpersonate: false,
                    isContinue: genCtx.isContinue,
                    displayIncompleteSentences: false,
                });

                if (genCtx.isContinue) {
                    getMessage = genCtx.continue_mag + getMessage;
                }

                const isStreamFinished = !streamProcessor.isStopped && streamProcessor.isFinished;
                const isStreamWithToolCalls = Array.isArray(streamProcessor.toolCalls) && streamProcessor.toolCalls.length;
                if (genCtx.canPerformToolCalls && isStreamFinished && isStreamWithToolCalls) {
                    const currentChat = chat;
                    const lastMessage = currentChat[currentChat.length - 1];
                    const hasToolCalls = host.ToolManager.hasToolCalls(streamProcessor.toolCalls);
                    const onlyHadPreview = shouldSkipIntermediaryFinalizeForToolPreview({
                        showingToolCallPreview: streamProcessor.showingToolCallPreview,
                        result: streamProcessor.result,
                    });
                    const shouldDeleteMessage = genCtx.type !== 'swipe'
                        && (['', '...'].includes(lastMessage?.mes) || onlyHadPreview)
                        && !lastMessage?.extra?.reasoning
                        && (['', '...'].includes(streamProcessor.result) || onlyHadPreview);
                    const toolRoundGenIds = hasToolCalls ? collectPendingGenerationIds(genCtx) : [];
                    const deletedToolRoundReplayExtra = hasToolCalls && shouldDeleteMessage
                        ? extractToolRoundReplayExtra({ streamProcessor, messageExtra: lastMessage?.extra })
                        : null;
                    const streamStaleReturn = Object.defineProperties(new String(''), {
                        'messageChunk': { value: '' },
                        'fromStream': { value: true },
                    });
                    let invocationResult;
                    let followUpResult = null;
                    if (toolRoundGenIds.length > 0) {
                        deferGenerationPersist(toolRoundGenIds);
                    }
                    try {
                        hasToolCalls && shouldDeleteMessage && await host.deleteLastMessage();
                        if (genCtx.isStaleEpoch() || streamProcessor.isStaleEpoch()) {
                            return streamStaleReturn;
                        }
                        if (hasToolCalls && !shouldDeleteMessage && !onlyHadPreview) {
                            await streamProcessor.finalizeIntermediaryMessage(streamProcessor.messageId, getMessage, { unlockUI: false });
                            if (genCtx.isStaleEpoch() || streamProcessor.isStaleEpoch()) {
                                return streamStaleReturn;
                            }
                        } else if (hasToolCalls && !shouldDeleteMessage && onlyHadPreview && lastMessage) {
                            const previewReplayExtra = extractToolRoundReplayExtra({ streamProcessor, messageExtra: lastMessage.extra });
                            if (Object.keys(previewReplayExtra).length > 0) {
                                lastMessage.extra = lastMessage.extra || {};
                                applyToolRoundReplayExtra(lastMessage.extra, { replayExtra: previewReplayExtra });
                            }
                        }
                        invocationResult = await runTools(streamProcessor.toolCalls, streamProcessor.reasoningHandler.reasoning);
                        if (genCtx.isStaleEpoch() || streamProcessor.isStaleEpoch()) {
                            return streamStaleReturn;
                        }
                        const shouldStopGeneration = (!invocationResult.invocations.length && shouldDeleteMessage) || invocationResult.stealthCalls.length;
                        if (hasToolCalls) {
                            if (shouldStopGeneration) {
                                if (Array.isArray(invocationResult.errors) && invocationResult.errors.length) {
                                    host.ToolManager.showToolCallError(invocationResult.errors);
                                }
                                clearStreamingProcessorIfOwned();
                                if (!shouldDeleteMessage) {
                                    if (onlyHadPreview) {
                                        await streamProcessor.finalizeIntermediaryMessage(streamProcessor.messageId, getMessage, {
                                            unlockUI: false,
                                            deferEmit: true,
                                        });
                                        if (genCtx.isStaleEpoch() || streamProcessor.isStaleEpoch()) {
                                            return streamStaleReturn;
                                        }
                                    }
                                    const targetMessageId = Number.isInteger(streamProcessor.messageId) && streamProcessor.messageId >= 0
                                        ? streamProcessor.messageId
                                        : chat.length - 1;
                                    const persistedOk = await persistCommittedGenerationReply(genCtx, toolRoundGenIds, {
                                        isAborted: Boolean(abortController?.signal?.aborted),
                                        messageId: targetMessageId,
                                        isStale: () => genCtx.isStaleEpoch() || streamProcessor.isStaleEpoch(),
                                    });
                                    if (!persistedOk) {
                                        return streamStaleReturn;
                                    }
                                    genCtx.unblockThisGeneration(genCtx.type);
                                    if (onlyHadPreview) {
                                        await eventSource.emit(event_types.MESSAGE_RECEIVED, targetMessageId, genCtx.type);
                                        if (genCtx.isStaleEpoch() || streamProcessor.isStaleEpoch()) {
                                            return streamStaleReturn;
                                        }
                                        await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, targetMessageId, genCtx.type);
                                    }
                                    return;
                                }
                                acknowledgeHandledGenerationIds(toolRoundGenIds);
                                genCtx.unblockThisGeneration(genCtx.type);
                                return;
                            }

                            clearStreamingProcessorIfOwned();
                            genCtx.depth = genCtx.depth + 1;
                            const saveToolOptions = {
                                ...(toolRoundGenIds.length > 0 ? {
                                    lukerGenerationId: toolRoundGenIds[toolRoundGenIds.length - 1],
                                    lukerGenerationIds: toolRoundGenIds,
                                } : {}),
                                ...(shouldDeleteMessage ? {
                                    standaloneToolTurn: true,
                                    ...(deletedToolRoundReplayExtra && Object.keys(deletedToolRoundReplayExtra).length > 0 ? { replayExtra: deletedToolRoundReplayExtra } : {}),
                                    ...(name2 ? { originName: name2 } : {}),
                                } : {}),
                            };
                            followUpResult = await followUpToolCalls(genCtx, invocationResult, {
                                saveToolOptions,
                                toolRoundGenIds,
                                isStale: () => genCtx.isStaleEpoch() || streamProcessor.isStaleEpoch(),
                                staleReturnValue: streamStaleReturn,
                            });
                            if (followUpResult.done) {
                                return followUpResult.value;
                            }
                        }
                    } finally {
                        if (toolRoundGenIds.length > 0) {
                            releaseGenerationPersistDeferral(toolRoundGenIds);
                        }
                    }
                    if (followUpResult && !followUpResult.done) {
                        return host.Generate(followUpResult.nextType, {
                            automatic_trigger: genCtx.automatic_trigger,
                            force_name2: genCtx.force_name2,
                            quiet_prompt: genCtx.quiet_prompt,
                            quietToLoud: genCtx.quietToLoud,
                            skipWIAN: genCtx.skipWIAN,
                            force_chid: genCtx.force_chid,
                            signal: genCtx.signal,
                            quietImage: genCtx.quietImage,
                            quietName: genCtx.quietName,
                            depth: genCtx.depth,
                            ...genCtx.presetForwardOptions,
                        }, genCtx.dryRun);
                    }
                }

                if (isStreamFinished) {
                    const streamFinishReason = streamProcessor.finishReason ?? null;
                    const willContinuePausedTurn = streamFinishReason === 'pause_turn'
                        && genCtx.depth < host.ToolManager.RECURSE_LIMIT
                        && Array.isArray(streamProcessor.nativeContentBlocks)
                        && streamProcessor.nativeContentBlocks.length > 0;
                    const willAutoContinue = willContinuePausedTurn
                        || (!streamProcessor.showingToolCallPreview && host.shouldAutoContinueOnTruncated(streamFinishReason, false));
                    if (willAutoContinue) {
                        // Middle round of an auto-continue-on-truncated chain.
                        // Finalize DOM / chat[i].mes state locally without emitting
                        // MESSAGE_RECEIVED / CHARACTER_MESSAGE_RENDERED, persisting,
                        // releasing the send lock, or playing the completion sound.
                        const nextDeferredIds = collectPendingGenerationIds(genCtx);
                        if (nextDeferredIds.length > 0) {
                            deferGenerationPersist(nextDeferredIds);
                        }
                        try {
                            await streamProcessor.onFinishStreaming(streamProcessor.messageId, getMessage, { suppress: true });
                            clearStreamingProcessorIfOwned();
                            if (genCtx.isStaleEpoch() || streamProcessor.isStaleEpoch()) {
                                return Object.defineProperties(new String(''), {
                                    'messageChunk': { value: '' },
                                    'fromStream': { value: true },
                                });
                            }
                            // Re-check abort after async suppress-finalize before recursive Generate().
                            if (abortController?.signal?.aborted) {
                                console.debug('[auto-continue-on-truncated] aborted between middle-round finalize and recursive Generate; honoring stop');
                                const targetMessageId = chat.length - 1;
                                const persistedOk = await persistCommittedGenerationReply(genCtx, nextDeferredIds, {
                                    isAborted: true,
                                    messageId: targetMessageId,
                                    isStale: () => genCtx.isStaleEpoch() || streamProcessor.isStaleEpoch(),
                                });
                                if (!persistedOk) {
                                    return Object.defineProperties(new String(''), {
                                        'messageChunk': { value: '' },
                                        'fromStream': { value: true },
                                    });
                                }
                                genCtx.unblockThisGeneration(genCtx.type);
                                await eventSource.emit(event_types.MESSAGE_RECEIVED, targetMessageId, genCtx.type);
                                if (genCtx.isStaleEpoch() || streamProcessor.isStaleEpoch()) {
                                    return Object.defineProperties(new String(''), {
                                        'messageChunk': { value: '' },
                                        'fromStream': { value: true },
                                    });
                                }
                                await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, targetMessageId, genCtx.type);
                                return Object.defineProperties(new String(getMessage), {
                                    'messageChunk': { value: messageChunk },
                                    'fromStream': { value: true },
                                });
                            }
                            return await host.Generate('continue', {
                                automatic_trigger: genCtx.automatic_trigger,
                                force_name2: genCtx.force_name2,
                                quiet_prompt: genCtx.quiet_prompt,
                                quietToLoud: genCtx.quietToLoud,
                                skipWIAN: genCtx.skipWIAN,
                                force_chid: genCtx.force_chid,
                                signal: genCtx.signal,
                                quietImage: genCtx.quietImage,
                                quietName: genCtx.quietName,
                                depth: genCtx.depth + 1,
                                ...(nextDeferredIds.length > 0 ? { deferredGenerationIds: nextDeferredIds } : {}),
                                ...genCtx.presetForwardOptions,
                            }, genCtx.dryRun);
                        } finally {
                            if (nextDeferredIds.length > 0) {
                                releaseGenerationPersistDeferral(nextDeferredIds);
                            }
                        }
                    }
                    const finishedProcessor = streamProcessor;
                    const inheritedDeferredIds = normalizeGenerationIdList(genCtx.deferredGenerationIds);
                    if (inheritedDeferredIds.length > 0) {
                        await finishedProcessor.onFinishStreaming(finishedProcessor.messageId, getMessage, {
                            deferredGenerationIds: inheritedDeferredIds,
                        });
                    } else {
                        await finishedProcessor.onFinishStreaming(finishedProcessor.messageId, getMessage);
                    }
                    // This also saves the chat. A swipe may have started meanwhile, with a processor of its own.
                    if (streamingProcessor === finishedProcessor) {
                        setStreamingProcessor(null);
                    }
                    if (genCtx.isStaleEpoch() || streamProcessor.isStaleEpoch()) {
                        return Object.defineProperties(new String(''), {
                            'messageChunk': { value: '' },
                            'fromStream': { value: true },
                        });
                    }
                    if (!streamProcessor.showingToolCallPreview) {
                        host.triggerAutoContinue(messageChunk, false);
                    }
                    return Object.defineProperties(new String(getMessage), {
                        'messageChunk': { value: messageChunk },
                        'fromStream': { value: true },
                    });
                }
            } finally {
                clearStreamingProcessorIfOwned();
            }
        } else {
            return await host.sendGenerationRequest(
                genCtx.type,
                genCtx.generate_data,
                { jsonSchema: genCtx.jsonSchema, ...genCtx.presetForwardOptions },
                genCtx.generationAbortController.signal,
            );
        }
    }

    /**
     * P6: Handle successful non-streaming responses (and pass through streaming
     * or plugin takeover markers), extract fields, persist via saveReply /
     * appendChatMessages / saveChatConditional / server reconcile, and trigger
     * recursive auto-continue, tool-calls, or auto-swipe.
     * @param {object} genCtx
     * @param {any} data
     * @returns {Promise<any>}
     */
    async function handleGenerationSuccess(genCtx, data) {
        if (!data) return;

        if (data?.fromStream) {
            return data;
        }

        // Plugin takeover path already saved the assistant message via the
        // editor handle; skip re-extraction and saveReply to avoid duplicates.
        if (data?.fromTakeover) {
            if (!genCtx.isStaleEpoch()) {
                genCtx.unblockThisGeneration(genCtx.type);
            }
            return data;
        }

        if (genCtx.isStaleEpoch()) {
            return;
        }

        let messageChunk = '';

        // If an error was returned in data (textgenwebui), show it and throw it
        if (data.error) {
            genCtx.unblockThisGeneration(genCtx.type);

            if (data?.response) {
                globalThis.toastr.error(data.response, t`API Error`, { preventDuplicates: true });
            }
            throw new Error(data?.response);
        }

        if (genCtx.jsonSchema) {
            genCtx.unblockThisGeneration(genCtx.type);
            return host.extractJsonFromData(data, { returnInvalidJson: genCtx.jsonSchema.returnInvalid ?? false });
        }

        let getMessage = host.extractMessageFromData(data);
        const title = host.extractTitleFromData(data);
        let reasoning = host.extractReasoningFromData(data);
        const imageUrls = host.extractImagesFromData(data);
        const reasoningSignature = host.extractReasoningSignatureFromData(data);
        const reasoningBlocks = host.extractReasoningBlocksFromData(data);
        const reasoningDetails = host.extractReasoningDetailsFromData(data);
        const { nativeParts, nativeContentBlocks, responsesOutputItems } = host.extractNativeTurnFromData(data);
        const citations = extractCitationsFromData(data);
        setKoboldHordeModel(title);

        const swipes = host.extractMultiSwipes(data, genCtx.type);

        messageChunk = host.cleanUpMessage({
            getMessage: getMessage,
            isImpersonate: false,
            isContinue: genCtx.isContinue,
            displayIncompleteSentences: false,
        });

        reasoning = host.getRegexedString(reasoning, host.regex_placement.REASONING);

        if (host.power_user.trim_spaces) {
            reasoning = reasoning.trim();
        }

        if (genCtx.isContinue) {
            getMessage = genCtx.continue_mag + getMessage;
        }

        // Formatting
        const displayIncomplete = genCtx.type === 'quiet' && !genCtx.quietToLoud;
        getMessage = host.cleanUpMessage({
            getMessage: getMessage,
            isImpersonate: false,
            isContinue: genCtx.isContinue,
            displayIncompleteSentences: displayIncomplete,
        });

        if (genCtx.type == 'quiet') {
            if (!genCtx.isStaleEpoch()) {
                genCtx.unblockThisGeneration(genCtx.type);
            }
            return getMessage;
        } else {
            // Decide auto-continue-on-truncated BEFORE saveReply so suppressEmit skips
            // intermediate events, persistence, and unblock across chain-middle rounds.
            const nonStreamFinishReason = data?.choices?.[0]?.finish_reason ?? null;
            const willContinuePausedTurn = nonStreamFinishReason === 'pause_turn'
                && genCtx.depth < host.ToolManager.RECURSE_LIMIT
                && Array.isArray(nativeContentBlocks)
                && nativeContentBlocks.length > 0;
            const willAutoContinue = willContinuePausedTurn || host.shouldAutoContinueOnTruncated(nonStreamFinishReason, false);
            // Same contract as the streaming stamp: a tool round with no
            // provider reason must not look like a legacy close.
            const stampedFinishReason = nonStreamFinishReason
                || (genCtx.canPerformToolCalls && host.ToolManager.hasToolCalls(data) ? 'tool_calls' : null);

            // Without streaming we'll be having a full message on continuation. Treat it as a last chunk.
            if (genCtx.originalType !== 'continue') {
                ({ type: genCtx.type, getMessage } = await host.saveReply({
                    type: genCtx.type,
                    getMessage,
                    title,
                    swipes,
                    reasoning,
                    imageUrls,
                    reasoningSignature,
                    reasoningBlocks,
                    reasoningDetails,
                    nativeParts,
                    nativeContentBlocks,
                    responsesOutputItems,
                    citations,
                    suppressEmit: willAutoContinue,
                    finishReason: stampedFinishReason,
                }));
            } else {
                ({ type: genCtx.type, getMessage } = await host.saveReply({
                    type: 'appendFinal',
                    getMessage,
                    title,
                    swipes,
                    reasoning,
                    imageUrls,
                    reasoningSignature,
                    reasoningBlocks,
                    reasoningDetails,
                    nativeParts,
                    nativeContentBlocks,
                    responsesOutputItems,
                    citations,
                    suppressEmit: willAutoContinue,
                    finishReason: stampedFinishReason,
                }));
            }
            if (genCtx.isStaleEpoch()) {
                return;
            }

            // This relies on `saveReply` having been called to add the message to the chat, so it must be last.
            host.parseAndSaveLogprobs(data, genCtx.continue_mag);

            if (willAutoContinue) {
                const nextDeferredIds = collectPendingGenerationIds(genCtx);
                if (nextDeferredIds.length > 0) {
                    deferGenerationPersist(nextDeferredIds);
                }
                try {
                    if (abortController?.signal?.aborted) {
                        console.debug('[auto-continue-on-truncated] aborted between middle-round saveReply and recursive Generate; honoring stop');
                        const targetMessageId = chat.length - 1;
                        const persistedOk = await persistCommittedGenerationReply(genCtx, nextDeferredIds, {
                            isAborted: true,
                            messageId: targetMessageId,
                            isStale: genCtx.isStaleEpoch,
                        });
                        if (!persistedOk) {
                            return;
                        }
                        await eventSource.emit(event_types.MESSAGE_RECEIVED, targetMessageId, genCtx.type);
                        if (genCtx.isStaleEpoch()) {
                            return;
                        }
                        await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, targetMessageId, genCtx.type);
                        if (!genCtx.isStaleEpoch()) {
                            genCtx.unblockThisGeneration(genCtx.type);
                            setStreamingProcessor(null);
                        }
                        return Object.defineProperty(new String(getMessage), 'messageChunk', { value: messageChunk });
                    }
                    return await host.Generate('continue', {
                        automatic_trigger: genCtx.automatic_trigger,
                        force_name2: genCtx.force_name2,
                        quiet_prompt: genCtx.quiet_prompt,
                        quietToLoud: genCtx.quietToLoud,
                        skipWIAN: genCtx.skipWIAN,
                        force_chid: genCtx.force_chid,
                        signal: genCtx.signal,
                        quietImage: genCtx.quietImage,
                        quietName: genCtx.quietName,
                        depth: genCtx.depth + 1,
                        ...(nextDeferredIds.length > 0 ? { deferredGenerationIds: nextDeferredIds } : {}),
                        ...genCtx.presetForwardOptions,
                    }, genCtx.dryRun);
                } finally {
                    if (nextDeferredIds.length > 0) {
                        releaseGenerationPersistDeferral(nextDeferredIds);
                    }
                }
            }
        }

        if (genCtx.canPerformToolCalls) {
            const hasToolCalls = host.ToolManager.hasToolCalls(data);
            const shouldDeleteMessage = genCtx.type !== 'swipe' && ['', '...'].includes(getMessage) && !reasoning;
            const toolRoundGenIds = hasToolCalls ? collectPendingGenerationIds(genCtx) : [];
            const currentChatBeforeToolDelete = chat;
            const lastMessageBeforeToolDelete = currentChatBeforeToolDelete[currentChatBeforeToolDelete.length - 1];
            const deletedToolRoundReplayExtra = hasToolCalls && shouldDeleteMessage
                ? extractToolRoundReplayExtra({
                    extracted: {
                        reasoning,
                        reasoningSignature,
                        reasoningBlocks,
                        reasoningDetails,
                        nativeParts,
                        nativeContentBlocks,
                        responsesOutputItems,
                    },
                    messageExtra: lastMessageBeforeToolDelete?.extra,
                })
                : null;
            let followUpResult = null;
            if (toolRoundGenIds.length > 0) {
                deferGenerationPersist(toolRoundGenIds);
            }
            try {
                hasToolCalls && shouldDeleteMessage && await host.deleteLastMessage();
                if (genCtx.isStaleEpoch()) {
                    return;
                }
                const invocationResult = await runTools(data, reasoning);
                if (genCtx.isStaleEpoch()) {
                    return;
                }
                const shouldStopGeneration = (!invocationResult.invocations.length && shouldDeleteMessage) || invocationResult.stealthCalls.length;
                if (hasToolCalls) {
                    if (shouldStopGeneration) {
                        if (Array.isArray(invocationResult.errors) && invocationResult.errors.length) {
                            host.ToolManager.showToolCallError(invocationResult.errors);
                        }
                        if (!shouldDeleteMessage) {
                            const persistedOk = await persistCommittedGenerationReply(genCtx, toolRoundGenIds, {
                                isAborted: Boolean(abortController?.signal?.aborted),
                                messageId: chat.length - 1,
                                isStale: genCtx.isStaleEpoch,
                            });
                            if (!persistedOk) {
                                return;
                            }
                        } else {
                            acknowledgeHandledGenerationIds(toolRoundGenIds);
                        }
                        genCtx.unblockThisGeneration(genCtx.type);
                        setStreamingProcessor(null);
                        return;
                    }

                    genCtx.depth = genCtx.depth + 1;
                    const saveToolOptions = {
                        ...(toolRoundGenIds.length > 0 ? {
                            lukerGenerationId: toolRoundGenIds[toolRoundGenIds.length - 1],
                            lukerGenerationIds: toolRoundGenIds,
                        } : {}),
                        ...(shouldDeleteMessage ? {
                            standaloneToolTurn: true,
                            ...(deletedToolRoundReplayExtra && Object.keys(deletedToolRoundReplayExtra).length > 0 ? { replayExtra: deletedToolRoundReplayExtra } : {}),
                            ...(name2 ? { originName: name2 } : {}),
                        } : {}),
                    };
                    followUpResult = await followUpToolCalls(genCtx, invocationResult, {
                        saveToolOptions,
                        toolRoundGenIds,
                        isStale: genCtx.isStaleEpoch,
                        staleReturnValue: undefined,
                        clearProcessorOnStop: true,
                    });
                    if (followUpResult.done) {
                        return followUpResult.value;
                    }
                }
            } finally {
                if (toolRoundGenIds.length > 0) {
                    releaseGenerationPersistDeferral(toolRoundGenIds);
                }
            }
            if (followUpResult && !followUpResult.done) {
                return host.Generate(followUpResult.nextType, {
                    automatic_trigger: genCtx.automatic_trigger,
                    force_name2: genCtx.force_name2,
                    quiet_prompt: genCtx.quiet_prompt,
                    quietToLoud: genCtx.quietToLoud,
                    skipWIAN: genCtx.skipWIAN,
                    force_chid: genCtx.force_chid,
                    signal: genCtx.signal,
                    quietImage: genCtx.quietImage,
                    quietName: genCtx.quietName,
                    depth: genCtx.depth,
                    ...genCtx.presetForwardOptions,
                }, genCtx.dryRun);
            }
        }

        if (genCtx.isStaleEpoch()) {
            return;
        }

        const chatAfterSave = chat;
        if (genCtx.type !== 'quiet') {
            host.playMessageSound();
            host.notifyMessageComplete(getMessage, String(chatAfterSave[chatAfterSave.length - 1]?.name || ''));
        }

        const currentAbortController = abortController;
        const isAborted = currentAbortController && currentAbortController.signal.aborted;
        if (!isAborted && host.power_user.auto_swipe && host.generatedTextFiltered(getMessage)) {
            setIsSendPress(false);
            return await host.swipe(null, SWIPE_DIRECTION.RIGHT, {
                source: SWIPE_SOURCE.AUTO_SWIPE,
                repeated: true,
                forceMesId: chatAfterSave.length - 1,
            });
        }

        console.debug('/api/chats/save called by /Generate');
        // luker_generation_id is a protocol-layer ack/dedup token passed separately.
        // Only types that initiated server persistence own this tracker;
        // swipe/continue must never inherit the previous turn's state.
        const tracksLukerPersistence = shouldUseLukerServerPersistenceForType(genCtx.type);
        const serverPersistedReply = tracksLukerPersistence && host.isLastLukerReplyPersistedByServerForApi();
        const canUseIncrementalAppend = genCtx.type === 'normal'
            && chatAfterSave.length > 0
            && !chatAfterSave[chatAfterSave.length - 1]?.is_user
            && !serverPersistedReply;
        const localSaveStrategy = serverPersistedReply ? 'skip_local_save' : canUseIncrementalAppend ? 'append' : 'save';
        const allGenerationIds = collectPendingGenerationIds(genCtx);
        const currentRoundGenerationId = tracksLukerPersistence
            ? String(host.getLastLukerGenerationIdForApi() || '').trim()
            : '';
        const commitGenerationId = currentRoundGenerationId || allGenerationIds[allGenerationIds.length - 1] || '';
        const ackSaveOptions = {
            lukerGenerationId: commitGenerationId,
            ...(allGenerationIds.length > 1 ? { lukerGenerationIds: allGenerationIds } : {}),
        };
        if (tracksLukerPersistence || allGenerationIds.length > 0) {
            host.logLukerPersistenceDebug(main_api, 'save_decision', {
                type: genCtx.type,
                strategy: localSaveStrategy,
                generation_id: commitGenerationId,
                ...(allGenerationIds.length > 1 ? { generation_ids: allGenerationIds } : {}),
                server_persisted: serverPersistedReply,
                aborted: Boolean(isAborted),
                message_id: chatAfterSave.length - 1,
            });
        }
        if (serverPersistedReply) {
            await host.reconcileServerPersistedReply(genCtx.isStaleEpoch);
        } else if (canUseIncrementalAppend) {
            const appended = await host.appendChatMessages([chatAfterSave[chatAfterSave.length - 1]], 0, {
                ...ackSaveOptions,
                atIndex: chatAfterSave.length - 1,
            });
            if (!appended && !genCtx.isStaleEpoch()) {
                await host.saveChatConditional(ackSaveOptions);
            }
        } else {
            await host.saveChatConditional(ackSaveOptions);
        }
        if (genCtx.isStaleEpoch()) {
            return;
        }
        genCtx.unblockThisGeneration(genCtx.type);
        setStreamingProcessor(null);

        if (genCtx.type !== 'quiet') {
            // Truncation-driven auto-continue was already handled above before persistence.
            // Only the length heuristic runs here on the chain-final round.
            host.triggerAutoContinue(messageChunk, false);
        }

        // Don't break the API chain that expects a single string in return
        return Object.defineProperty(new String(getMessage), 'messageChunk', { value: messageChunk });
    }

    /**
     * P7: Handle dispatch failures, server-persisted replay recovery, server-initiated
     * abort synchronization, notifications, UI unblocking, and processor cleanup.
     * @param {object} genCtx
     * @param {any} exception
     * @throws {Error|object} Re-throws the exception unless recovered via replay persistence
     */
    async function handleGenerationError(genCtx, exception) {
        if (exception?.lukerReplayPersisted) {
            if (!genCtx.isStaleEpoch()) {
                if (!genCtx.sharesInFlightController) {
                    host.clearMessageProgressNotification();
                }
                host.queueReplayPersistedRecovery(host.getLastLukerGenerationIdForApi());
                genCtx.unblockThisGeneration(genCtx.type);
                if (!genCtx.sharesInFlightController) {
                    setStreamingProcessor(null);
                }
                if (!host.isGenerating()) {
                    await host.drainPendingReplayPersistedRecovery();
                }
            }
            return Object.defineProperties(new String(''), {
                'messageChunk': { value: '' },
                'lukerReplayPersisted': { value: true },
            });
        }
        if (genCtx.isStaleEpoch()) {
            console.log(exception);
            throw exception;
        }
        if (!genCtx.sharesInFlightController) {
            host.clearMessageProgressNotification();
        }

        const isAbortedError = genCtx.generationAbortController?.signal?.aborted
            || exception?.name === 'AbortError'
            || /aborted/i.test(String(exception?.message || ''));
        // A server-initiated abort arrives as an AbortError without flipping the local
        // controller. Abort the foreground controller so downstream checks see the same
        // state as a user stop; keep quiet requests isolated from foreground replies.
        const currentAbortController = abortController;
        if (genCtx.type !== 'quiet' && exception?.name === 'AbortError' && currentAbortController && !currentAbortController.signal.aborted) {
            currentAbortController.abort('Aborted by server');
        }
        const errorMessage = typeof exception?.error?.message === 'string'
            ? exception.error.message
            : (typeof exception?.message === 'string'
                ? exception.message
                : (typeof exception?.response === 'string' ? exception.response : ''));

        if (genCtx.type !== 'quiet' && !isAbortedError) {
            const chatSnapshot = chat;
            host.notifyMessageFailure(errorMessage, String(name2 || chatSnapshot?.[chatSnapshot.length - 1]?.name || ''));
        }

        // If the response JSON was thrown (novel|textgenerationwebui|kobold), show the error message
        if (typeof exception?.error?.message === 'string') {
            globalThis.toastr.error(exception.error.message, t`Text generation error`, { timeOut: 10000, extendedTimeOut: 20000 });
        }

        genCtx.unblockThisGeneration(genCtx.type);
        console.log(exception);
        // A quiet generation never streams, so a sharing one does not own
        // the processor of the streaming turn it shares with.
        if (!genCtx.sharesInFlightController) {
            setStreamingProcessor(null);
        }
        throw exception;
    }

    async function generateInternalAfterCommands(payload) {
        const genCtx = {
            ...payload,
            isStaleEpoch: () => !payload.dryRun && host.getChatTransitionEpoch() !== payload.genEpoch,
        };

        const p1 = await prepareGenerationContext(genCtx);
        if (isPhaseStop(p1)) return p1.value;

        const p2 = await collectWorldInfoAndStoryContext(genCtx);
        if (isPhaseStop(p2)) return p2.value;

        const p3 = await assemblePromptAndTokenBudget(genCtx);
        if (isPhaseStop(p3)) return p3.value;

        const p4 = await buildApiGenerationPayload(genCtx);
        if (isPhaseStop(p4)) return p4.value;

        if (genCtx.type !== 'quiet') {
            const currentChat = chat;
            host.notifyMessageProgressStart(String(name2 || currentChat?.[currentChat.length - 1]?.name || ''));
        }

        return await dispatchGeneration(genCtx).then(
            (data) => handleGenerationSuccess(genCtx, data),
            (err) => handleGenerationError(genCtx, err),
        );
    }

    async function generateInternal(type, { automatic_trigger, force_name2, quiet_prompt, quietToLoud, skipWIAN, force_chid, signal, quietImage, quietName, jsonSchema = null, depth = 0, llmPresetName = '', llmPresetOverride = null, deferredGenerationIds = [] } = {}, dryRun = false) {
        console.log('Generate entered');
        const genEpoch = host.getChatTransitionEpoch();
        // A quiet generation started while another generation is in flight
        // leaves the foreground generation's UI and send state alone: the
        // progress bar, timing, Send/Stop buttons, swipes and `is_send_press`
        // belong to the generation in flight, which unblocks them once, whether
        // it ends before or after this quiet generation.
        const initialOwnership = resolveGenerationOwnership({
            type,
            dryRun,
            isSendPress: is_send_press,
            abortController: abortController,
            quietAbortController: quietAbortController,
            externalSignal: signal,
            generationStarted: generation_started,
        });
        const sharesInFlightController = initialOwnership.sharesInFlightController;
        if (!sharesInFlightController) {
            host.setGenerationProgress(0);
        }
        setGenerationStarted(initialOwnership.generationStarted);
        host.setActiveWorldInfoPromptSnapshot();
        const generationEventParams = {
            automatic_trigger,
            force_name2,
            quiet_prompt,
            quietToLoud,
            skipWIAN,
            force_chid,
            signal,
            quietImage,
            llmPresetName,
            llmPresetOverride,
        };

        // Prevent generation from shallow characters
        await host.unshallowCharacter(this_chid);

        // Occurs every time, even if the generation is aborted due to slash commands execution
        await eventSource.emit(event_types.GENERATION_STARTED, type, generationEventParams, dryRun);

        // Prompt estimates and quiet background prompts must not replace the
        // controller that owns a live foreground generation. Don't recreate the
        // live controller if a signal is passed (group generation).
        const postStartOwnership = resolveGenerationOwnership({
            type,
            dryRun,
            isSendPress: is_send_press,
            abortController: abortController,
            quietAbortController: quietAbortController,
            externalSignal: signal,
            generationStarted: generation_started,
        });
        setAbortController(postStartOwnership.abortController);
        setQuietAbortController(postStartOwnership.quietAbortController);
        const generationAbortController = postStartOwnership.generationAbortController;
        const unblockThisGeneration = (generationType) => host.unblockGeneration(generationType, { suppress: sharesInFlightController });

        const isGenerationAborted = postStartOwnership.isGenerationAborted;

        const exitAbortedGenerationIfNeeded = () => {
            if (!isGenerationAborted()) {
                return false;
            }

            if (host.getChatTransitionEpoch() === genEpoch) {
                host.setExtensionPrompt(inject_ids.QUIET_PROMPT, '', extension_prompt_types.IN_PROMPT, 0, true);

                if (!dryRun && type !== 'quiet') {
                    unblockThisGeneration(type);
                }
            }

            return true;
        };

        if (!(dryRun || depth || type == 'regenerate' || type == 'swipe' || type == 'quiet')) {
            const interruptedByCommand = await host.processCommands(String($('#send_textarea').val()));

            if (interruptedByCommand) {
                if (host.getChatTransitionEpoch() === genEpoch) {
                    unblockThisGeneration(type);
                }
                return Promise.resolve();
            }
        }

        const generationPayload = {
            type,
            automatic_trigger,
            force_name2,
            quiet_prompt,
            quietToLoud,
            skipWIAN,
            force_chid,
            signal,
            quietImage,
            quietName,
            jsonSchema,
            depth,
            deferredGenerationIds: normalizeGenerationIdList(deferredGenerationIds),
            dryRun,
            genEpoch,
            generationEventParams,
            generationAbortController,
            sharesInFlightController,
            unblockThisGeneration,
            exitAbortedGenerationIfNeeded,
        };

        if (type === 'impersonate') {
            const isStaleImpersonateEpoch = () => !dryRun && host.getChatTransitionEpoch() !== genEpoch;
            if (isStaleImpersonateEpoch()) {
                return Promise.resolve();
            }
            await eventSource.emit(event_types.GENERATION_AFTER_COMMANDS, type, generationEventParams, dryRun);
            if (isStaleImpersonateEpoch()) {
                return Promise.resolve();
            }
            host.processChatSlashCommands();
            if (dryRun) {
                return Promise.resolve();
            }

            let impersonateLeaseEntered = false;
            try {
                return await runIsolatedImpersonate({
                    context: host.getContext(),
                    quietPrompt: quiet_prompt || '',
                    signal: generationAbortController.signal,
                    genEpoch,
                    getChatTransitionEpoch: host.getChatTransitionEpoch,
                    mainApi: main_api,
                    oaiSettings: host.oai_settings,
                    powerUser: host.power_user,
                    cleanUpMessage: host.cleanUpMessage,
                    getStoppingStrings: host.getStoppingStrings,
                    getTokenCountAsync: host.getTokenCountAsync,
                    getTokenCountsAsync: host.getTokenCountsAsync,
                    substituteParams: host.substituteParams,
                    notifyError: (message) => globalThis.toastr.error(message),
                    setTextareaValue: (value) => {
                        $('#send_textarea').val(value)[0]?.dispatchEvent(new Event('input', { bubbles: true }));
                    },
                    focusTextarea: () => {
                        $('#send_textarea')[0]?.focus();
                    },
                    emitImpersonateReady: async (text) => {
                        await eventSource.emit(event_types.IMPERSONATE_READY, text);
                    },
                    runInGenerationLease: async (fn) => {
                        impersonateLeaseEntered = true;
                        return await host.getChatTransitionCoordinator().runWithGenerationLease(
                            { type, dryRun, abortController: generationAbortController },
                            async () => {
                                const pingResult = await host.pingServer();
                                if (isStaleImpersonateEpoch()) {
                                    return null;
                                }
                                if (!pingResult) {
                                    unblockThisGeneration(type);
                                    globalThis.toastr.error(t`Verify that the server is running and accessible.`, t`ST Server cannot be reached`);
                                    host.notifyMessageFailure(t`Server cannot be reached.`, String(name2 || ''));
                                    throw new Error('Server unreachable');
                                }

                                const hasExplicitApiPreset = Boolean(String(host.power_user.impersonate?.api_preset || '').trim());
                                const hasImpersonateConnection = hasExplicitApiPreset
                                    || main_api !== 'openai'
                                    || online_status !== 'no_connection';
                                if (!hasImpersonateConnection) {
                                    unblockThisGeneration(type);
                                    return null;
                                }

                                if (!sharesInFlightController) {
                                    setIsSendPress(true);
                                    host.hideSwipeButtons();
                                    host.deactivateSendButtons();
                                    host.showStopButton('impersonate');
                                }

                                try {
                                    return await fn();
                                } finally {
                                    const currentAbortController = abortController;
                                    if (!isStaleImpersonateEpoch() && (!currentAbortController || currentAbortController === generationAbortController)) {
                                        unblockThisGeneration('impersonate');
                                    }
                                }
                            },
                        );
                    },
                    canSendImmediately: () => !host.isExecutingCommandsFromChatInput,
                    sendMessage: host.sendTextareaMessage,
                    eventSource,
                    eventTypes: event_types,
                });
            } finally {
                const currentAbortController = abortController;
                if (!impersonateLeaseEntered && !isStaleImpersonateEpoch() && (!currentAbortController || currentAbortController === generationAbortController)) {
                    unblockThisGeneration('impersonate');
                }
            }
        }

        return await host.getChatTransitionCoordinator().runWithGenerationLease(
            { type, dryRun, abortController: generationAbortController },
            () => generateInternalAfterCommands(generationPayload),
        );
    }

    return {
        generateInternal,
    };
}
