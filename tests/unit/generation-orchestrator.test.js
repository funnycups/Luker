/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import v8 from 'node:v8';

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { IGNORE_SYMBOL, SWIPE_DIRECTION, SWIPE_SOURCE } from '../../public/scripts/constants.js';
import { event_types, eventSource } from '../../public/scripts/events.js';
import { createGenerationOrchestrator, hasMessageReasoning, isBlankMessageText, isHiddenChatMessage, resolveToolInvocationOwners } from '../../public/scripts/generation/orchestrator.js';
import { formatOpenAIChatMessages } from '../../public/scripts/lib/tool-turn-replay.js';
import { t, translate } from '../../public/scripts/i18n.js';
import {
    BUILTIN_PRESET_IDS,
    isCurrentPresetSentinel,
    resolvePluginPresetRef,
} from '../../public/scripts/lib/builtin-presets.js';
import { createChatTransitionCoordinator } from '../../public/scripts/lib/chat-transition-coordinator.js';
import {
    appRuntimeState,
    resetAllRuntimeStores,
    setAbortController,
    setAmountGen,
    setCharacters,
    setChat,
    setChatMetadata,
    setDeliveryClient,
    setExtensionPrompts,
    setGenerationStarted,
    setIsGroupGenerating,
    setIsSendPress,
    setKoboldHordeModel,
    setMainApi,
    setMaxContext,
    setMenuTypeValue,
    setName1,
    setName2,
    setOnlineStatusValue,
    setPendingUserInputText,
    setQuietAbortController,
    setStreamingProcessor,
    setThisChid,
} from '../../public/scripts/state/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

globalThis.structuredClone ??= (value) => v8.deserialize(v8.serialize(value));

function loadRealJQuery() {
    const jqSource = fs.readFileSync(
        path.resolve(__dirname, '../../public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
}

loadRealJQuery();

function createFakePromptReasoning() {
    return class FakePromptReasoning {
        addToMessage(mes) {
            return mes;
        }
        isLimitReached() {
            return true;
        }
        removePrefix(text) {
            return text;
        }
    };
}

function createHarness(overrides = {}) {
    document.body.innerHTML = '<textarea id="send_textarea"></textarea>';
    const sendTextarea = document.getElementById('send_textarea');
    if (typeof overrides.elements?.['#send_textarea']?.value === 'string') {
        sendTextarea.value = overrides.elements['#send_textarea'].value;
    }
    const coordinator = createChatTransitionCoordinator({
        isGenerating: () => state.is_send_press || Boolean(state.streamingProcessor) || state.is_group_generating,
        hasActiveMessageEdit: () => false,
        getStreamingProcessor: () => state.streamingProcessor,
        clearStreamingProcessorIfSame: (proc) => {
            if (state.streamingProcessor === proc) state.streamingProcessor = null;
        },
        stopGeneration: () => { state.abortController?.abort('stopped'); },
        confirmPopup: async () => 1,
        escapeHtml: (s) => String(s),
        t,
        translate,
        negativePopupResult: 0,
    });

    const initial = {
        epoch: 1,
        main_api: 'openai',
        online_status: 'connected',
        name1: 'User',
        name2: 'Alice',
        this_chid: '0',
        menu_type: '',
        amount_gen: 120,
        max_context: 4096,
        selected_group: '',
        is_group_generating: false,
        groups: [],
        characters: [{ name: 'Alice', avatar: 'alice.png', data: { extensions: {} } }],
        chat: [
            { name: 'User', is_user: true, mes: 'Hello there' },
        ],
        chat_metadata: {},
        extension_prompts: {},
        generation_started: new Date('2026-01-01T00:00:00Z'),
        streamingProcessor: null,
        is_send_press: false,
        pendingUserInputText: null,
        abortController: new AbortController(),
        quietAbortController: null,
        kobold_horde_model: '',
        openai_messages_count: 1,
        isExecutingCommandsFromChatInput: false,
        power_user: {
            instruct: { enabled: false, wrap: false, user_alignment_message: '' },
            sysprompt: { enabled: false, content: '', post_history: '' },
            context: { story_string_position: 0, story_string_depth: 1, story_string_role: 0 },
            persona_description_position: 0,
            always_force_name2: false,
            strip_examples: false,
            pin_examples: false,
            token_padding: 0,
            collapse_newlines: false,
            console_log_prompts: false,
            trim_spaces: false,
            auto_swipe: false,
        },
        oai_settings: {
            send_if_empty: '',
            continue_postfix: ' ',
        },
        kai_settings: { streaming_kobold: false, api_server: '', preset_settings: 'gui' },
        kai_flags: { can_use_streaming: true },
        koboldai_settings: {},
        koboldai_setting_names: {},
        nai_settings: { preamble: '', preset_settings_novel: 'default' },
        novelai_settings: {},
        novelai_setting_names: {},
        horde_settings: { auto_adjust_context_length: false, auto_adjust_response_length: false },
        extension_settings: { note: { allowWIScan: false } },
        itemizedPrompts: [],
        ToolManager: {
            RECURSE_LIMIT: 5,
            isToolCallingSupported: () => false,
            canPerformToolCalls: () => false,
            hasToolCalls: () => false,
            invokeFunctionTools: jest.fn(async () => ({ invocations: [], stealthCalls: [], errors: [] })),
            saveFunctionToolInvocations: jest.fn(async () => {}),
            showToolCallError: jest.fn(),
        },
        ...overrides.state,
    };

    setMainApi(initial.main_api);
    setOnlineStatusValue(initial.online_status);
    setName1(initial.name1);
    setName2(initial.name2);
    setThisChid(initial.this_chid);
    setMenuTypeValue(initial.menu_type);
    setAmountGen(initial.amount_gen);
    setMaxContext(initial.max_context);
    setCharacters(initial.characters);
    setChat(initial.chat);
    setChatMetadata(initial.chat_metadata);
    setExtensionPrompts(initial.extension_prompts);
    setGenerationStarted(initial.generation_started);
    setStreamingProcessor(initial.streamingProcessor);
    setIsGroupGenerating(initial.is_group_generating);
    setIsSendPress(initial.is_send_press);
    setPendingUserInputText(initial.pendingUserInputText);
    setAbortController(initial.abortController);
    setQuietAbortController(initial.quietAbortController);
    setKoboldHordeModel(initial.kobold_horde_model);

    const state = {
        epoch: initial.epoch,
        get main_api() { return appRuntimeState.generationRuntime.main_api; },
        set main_api(v) { setMainApi(v); },
        get online_status() { return appRuntimeState.generationRuntime.online_status; },
        set online_status(v) { setOnlineStatusValue(v); },
        get name1() { return appRuntimeState.chatSession.name1; },
        set name1(v) { setName1(v); },
        get name2() { return appRuntimeState.chatSession.name2; },
        set name2(v) { setName2(v); },
        get this_chid() { return appRuntimeState.characterCatalog.this_chid; },
        set this_chid(v) { setThisChid(v); },
        get menu_type() { return appRuntimeState.uiShell.menu_type; },
        set menu_type(v) { setMenuTypeValue(v); },
        get amount_gen() { return appRuntimeState.generationRuntime.amount_gen; },
        set amount_gen(v) { setAmountGen(v); },
        get max_context() { return appRuntimeState.generationRuntime.max_context; },
        set max_context(v) { setMaxContext(v); },
        selected_group: initial.selected_group,
        get is_group_generating() { return appRuntimeState.generationRuntime.is_group_generating; },
        set is_group_generating(v) { setIsGroupGenerating(v); },
        groups: initial.groups,
        get characters() { return appRuntimeState.characterCatalog.characters; },
        set characters(v) { setCharacters(v); },
        get chat() { return appRuntimeState.chatSession.chat; },
        set chat(v) { setChat(v); },
        get chat_metadata() { return appRuntimeState.chatSession.chat_metadata; },
        set chat_metadata(v) { setChatMetadata(v); },
        get extension_prompts() { return appRuntimeState.generationRuntime.extension_prompts; },
        set extension_prompts(v) { setExtensionPrompts(v); },
        get generation_started() { return appRuntimeState.generationRuntime.generation_started; },
        set generation_started(v) { setGenerationStarted(v); },
        get streamingProcessor() { return appRuntimeState.generationRuntime.streamingProcessor; },
        set streamingProcessor(v) { setStreamingProcessor(v); },
        get is_send_press() { return appRuntimeState.generationRuntime.is_send_press; },
        set is_send_press(v) { setIsSendPress(v); },
        get pendingUserInputText() { return appRuntimeState.generationRuntime.pendingUserInputText; },
        set pendingUserInputText(v) { setPendingUserInputText(v); },
        get abortController() { return appRuntimeState.generationRuntime.abortController; },
        set abortController(v) { setAbortController(v); },
        get quietAbortController() { return appRuntimeState.generationRuntime.quietAbortController; },
        set quietAbortController(v) { setQuietAbortController(v); },
        get kobold_horde_model() { return appRuntimeState.generationRuntime.kobold_horde_model; },
        set kobold_horde_model(v) { setKoboldHordeModel(v); },
        openai_messages_count: initial.openai_messages_count,
        isExecutingCommandsFromChatInput: initial.isExecutingCommandsFromChatInput,
        power_user: initial.power_user,
        oai_settings: initial.oai_settings,
        kai_settings: initial.kai_settings,
        kai_flags: initial.kai_flags,
        koboldai_settings: initial.koboldai_settings,
        koboldai_setting_names: initial.koboldai_setting_names,
        nai_settings: initial.nai_settings,
        novelai_settings: initial.novelai_settings,
        novelai_setting_names: initial.novelai_setting_names,
        horde_settings: initial.horde_settings,
        extension_settings: initial.extension_settings,
        itemizedPrompts: initial.itemizedPrompts,
        ToolManager: initial.ToolManager,
    };

    const calls = {
        Generate: jest.fn(async () => Object.defineProperties(new String('recursive-result'), {
            messageChunk: { value: 'recursive-result' },
            fromStream: { value: true },
        })),
        unblockGeneration: jest.fn((_type, opts) => {
            if (!opts?.suppress) {
                state.is_send_press = false;
            }
        }),
        pingServer: jest.fn(async () => true),
        sendGenerationRequest: jest.fn(async () => ({ choices: [{ message: { content: 'Hi!' }, finish_reason: 'stop' }] })),
        sendStreamingRequest: jest.fn(async () => (async function* () {})()),
        saveReply: jest.fn(async (args) => {
            state.chat.push({ name: state.name2, is_user: false, mes: args.getMessage });
            return { type: args.type, getMessage: args.getMessage };
        }),
        appendChatMessages: jest.fn(async () => true),
        saveChatConditional: jest.fn(async () => {}),
        queueReplayPersistedRecovery: jest.fn(),
        drainPendingReplayPersistedRecovery: jest.fn(async () => {}),
        reconcileServerPersistedReply: jest.fn(async () => {}),
        notifyMessageFailure: jest.fn(),
        notifyMessageProgressStart: jest.fn(),
        notifyMessageComplete: jest.fn(),
        clearMessageProgressNotification: jest.fn(),
        playMessageSound: jest.fn(),
        triggerAutoContinue: jest.fn(),
        shouldAutoContinueOnTruncated: jest.fn(() => false),
        deleteLastMessage: jest.fn(async () => {}),
        removeLastMessage: jest.fn(async () => {}),
        patchChatMessages: jest.fn(async () => true),
        swipe: jest.fn(async () => 'swiped'),
        generateGroupWrapper: jest.fn(async () => 'group-wrapper-result'),
        isStreamingEnabled: jest.fn(() => false),
        isHordeGenerationNotAllowed: jest.fn(() => false),
        setExtensionPrompt: jest.fn(),
        toastr: { error: jest.fn(), warning: jest.fn(), info: jest.fn(), success: jest.fn() },
        ...overrides.calls,
    };

    globalThis.toastr = calls.toastr;

    const host = {
        get power_user() { return state.power_user; },
        get oai_settings() { return state.oai_settings; },
        get openai_messages_count() { return state.openai_messages_count; },
        get kai_settings() { return state.kai_settings; },
        get kai_flags() { return state.kai_flags; },
        get koboldai_settings() { return state.koboldai_settings; },
        get koboldai_setting_names() { return state.koboldai_setting_names; },
        get nai_settings() { return state.nai_settings; },
        get novelai_settings() { return state.novelai_settings; },
        get novelai_setting_names() { return state.novelai_setting_names; },
        get horde_settings() { return state.horde_settings; },
        get MIN_LENGTH() { return 1; },
        get groups() { return state.groups; },
        get selected_group() { return state.selected_group; },
        get extension_settings() { return state.extension_settings; },
        get isExecutingCommandsFromChatInput() { return state.isExecutingCommandsFromChatInput; },
        get regex_placement() { return { USER_INPUT: 1, AI_OUTPUT: 2, REASONING: 5 }; },
        get persona_description_positions() { return { IN_PROMPT: 0 }; },
        get wi_anchor_position() { return { before: 0, after: 1 }; },
        get force_output_sequence() { return { FIRST: 1, LAST: 2 }; },
        get system_message_types() { return { GENERIC: 'generic', NARRATOR: 'narrator' }; },
        get itemizedPrompts() { return state.itemizedPrompts; },
        get ToolManager() { return state.ToolManager; },
        get PromptReasoning() { return overrides.PromptReasoning ?? createFakePromptReasoning(); },
        get ReasoningType() { return { Model: 'model' }; },
        get StreamingProcessor() { return overrides.StreamingProcessor; },

        getChatTransitionCoordinator: () => coordinator,
        isGenerating: () => state.is_send_press || state.is_group_generating,

        Generate: calls.Generate,
        getChatTransitionEpoch: () => state.epoch,
        setGenerationProgress: jest.fn(),
        setActiveWorldInfoPromptSnapshot: jest.fn(),
        unshallowCharacter: jest.fn(async () => {}),
        unblockGeneration: calls.unblockGeneration,
        setExtensionPrompt: calls.setExtensionPrompt,
        processCommands: jest.fn(async () => false),
        processChatSlashCommands: jest.fn(),
        getContext: jest.fn(() => ({
            chat: state.chat,
            characters: state.characters,
            groups: state.groups,
            groupId: state.selected_group,
            resolveTaskAi: ({ role = 'auxiliary', ownConnection = '', ownPreset = '', defaultBuiltin } = {}) => {
                const ownConn = String(ownConnection || '').trim();
                const ownPre = String(ownPreset || '').trim();
                const defaultId = String(defaultBuiltin || '').trim()
                    || (role === 'main' ? BUILTIN_PRESET_IDS.agentDirector : BUILTIN_PRESET_IDS.pluginOnly);
                return {
                    apiPresetName: ownConn,
                    llmPresetName: ownPre
                        ? (isCurrentPresetSentinel(ownPre) ? '' : resolvePluginPresetRef(ownPre, { defaultBuiltin: defaultId }))
                        : resolvePluginPresetRef('', { defaultBuiltin: defaultId }),
                };
            },
        })),
        cleanUpMessage: jest.fn(({ getMessage }) => getMessage),
        getStoppingStrings: jest.fn(() => []),
        substituteParams: jest.fn((s) => s),
        hideSwipeButtons: jest.fn(),
        showSwipeButtons: jest.fn(),
        deactivateSendButtons: jest.fn(),
        showStopButton: jest.fn(),
        sendTextareaMessage: jest.fn(async () => {}),
        pingServer: calls.pingServer,
        setCharacterId: jest.fn(),
        setCharacterName: jest.fn(),
        getSettledSendTextareaState: jest.fn(async () => ({ text: '', composing: false })),
        deleteLastMessage: calls.deleteLastMessage,
        removeLastMessage: calls.removeLastMessage,
        patchChatMessages: calls.patchChatMessages,
        saveChatConditional: calls.saveChatConditional,
        getBiasStrings: jest.fn(() => ({ messageBias: '', promptBias: '', isUserPromptBias: false })),
        sendMessageAsUser: jest.fn(async () => {}),
        getCharacterCardFields: jest.fn(() => ({
            description: '', personality: '', persona: '', scenario: '',
            mesExamples: '', system: '', jailbreak: '', charDepthPrompt: '', creatorNotes: '',
        })),
        removeDepthPrompts: jest.fn(),
        getExtensionPromptRoleByName: jest.fn(() => 0),
        getMaxPromptTokens: jest.fn(() => 2048),
        parseMesExamples: jest.fn(() => []),
        buildWorldInfoChatInput: jest.fn(() => []),
        buildWorldInfoGlobalScanData: jest.fn(() => ({})),
        simulateWorldInfoActivation: jest.fn(async () => ({
            chatForWI: [],
            maxContext: 2048,
            globalScanData: {},
            worldInfoString: '',
            worldInfoBeforeEntries: [],
            worldInfoAfterEntries: [],
            worldInfoExamples: [],
            worldInfoDepth: [],
            outletEntries: {},
            anBefore: [],
            anAfter: [],
        })),
        normalizeWorldInfoResolutionData: jest.fn((r) => ({
            worldInfoString: r.worldInfoString ?? '',
            worldInfoBeforeEntries: r.worldInfoBeforeEntries ?? [],
            worldInfoAfterEntries: r.worldInfoAfterEntries ?? [],
            worldInfoExamples: r.worldInfoExamples ?? [],
            worldInfoDepth: r.worldInfoDepth ?? [],
            outletEntries: r.outletEntries ?? {},
            anBefore: r.anBefore ?? [],
            anAfter: r.anAfter ?? [],
        })),
        applyFinalizedAuthorsNoteInjections: jest.fn(),
        joinWorldInfoEntries: jest.fn(() => ''),
        baseChatReplace: jest.fn((s) => s),
        flushWIInjections: jest.fn(),
        addPersonaDescriptionExtensionPrompt: jest.fn(),
        getExtensionPrompt: jest.fn(async () => ''),
        doChatInject: jest.fn(async () => []),
        formatMessageHistoryItem: jest.fn((m) => `${m.name}: ${m.mes}\n`),
        addChatsPreamble: jest.fn((s) => s),
        addChatsSeparator: jest.fn((s) => s),
        setInContextMessages: jest.fn(),
        getNextMessageId: jest.fn(() => state.chat.length),
        getAllExtensionPrompts: jest.fn(async () => ({})),
        isStreamingEnabled: calls.isStreamingEnabled,
        sendStreamingRequest: calls.sendStreamingRequest,
        sendGenerationRequest: calls.sendGenerationRequest,
        drainPendingReplayPersistedRecovery: calls.drainPendingReplayPersistedRecovery,
        shouldAutoContinueOnTruncated: calls.shouldAutoContinueOnTruncated,
        triggerAutoContinue: calls.triggerAutoContinue,
        reconcileServerPersistedReply: calls.reconcileServerPersistedReply,
        isLastLukerReplyPersistedByServerForApi: calls.isLastLukerReplyPersistedByServerForApi ?? jest.fn(() => false),
        getLastLukerGenerationIdForApi: calls.getLastLukerGenerationIdForApi ?? jest.fn(() => 'gen-1'),
        logLukerPersistenceDebug: jest.fn(),
        queueReplayPersistedRecovery: calls.queueReplayPersistedRecovery,
        appendChatMessages: calls.appendChatMessages,
        saveReply: calls.saveReply,
        extractJsonFromData: jest.fn((data) => data.json),
        extractMessageFromData: jest.fn((data) => data?.choices?.[0]?.message?.content ?? ''),
        extractTitleFromData: jest.fn((data) => data?.model ?? ''),
        extractReasoningFromData: jest.fn(() => ''),
        extractImagesFromData: jest.fn(() => []),
        extractReasoningSignatureFromData: jest.fn(() => ''),
        extractReasoningBlocksFromData: jest.fn(() => []),
        extractReasoningDetailsFromData: jest.fn(() => []),
        extractNativeTurnFromData: jest.fn(() => ({ nativeParts: [], nativeContentBlocks: [], responsesOutputItems: [] })),
        extractMultiSwipes: jest.fn(() => []),
        parseAndSaveLogprobs: jest.fn(),
        swipe: calls.swipe,
        acquireTakeoverPlaceholder: jest.fn(),
        rollbackTakeoverPlaceholder: jest.fn(),
        applyPostGenerationText: jest.fn(),
        resolveAssistantTokenCount: jest.fn(async () => 0),
        redrawMessageBubble: jest.fn(),
        parseTokenCounts: jest.fn(),
        getTokenCountAsync: jest.fn(async () => 10),
        getTokenCountsAsync: jest.fn(async () => []),
        getFriendlyTokenizerName: jest.fn(() => ({ tokenizerName: 'mock' })),
        getPresetManager: jest.fn(() => ({ getSelectedPresetName: () => 'Default' })),
        notifyMessageFailure: calls.notifyMessageFailure,
        notifyMessageProgressStart: calls.notifyMessageProgressStart,
        notifyMessageComplete: calls.notifyMessageComplete,
        clearMessageProgressNotification: calls.clearMessageProgressNotification,
        playMessageSound: calls.playMessageSound,
        generatedTextFiltered: jest.fn(() => false),
        collapseNewlines: jest.fn((s) => s),
        renderStoryString: jest.fn(() => ''),
        prepareOpenAIPresetSettings: jest.fn(async () => ({ settings: state.oai_settings, hasOverride: false, presetName: '' })),
        setOpenAIMessages: jest.fn(() => []),
        setOpenAIMessageExamples: jest.fn(() => []),
        prepareOpenAIMessages: jest.fn(async () => [[{ role: 'user', content: 'Hello' }], false]),
        isHordeGenerationNotAllowed: calls.isHordeGenerationNotAllowed,
        adjustHordeGenerationParams: jest.fn(async (mc, ag) => ({ maxContextLength: mc, maxLength: ag })),
        generateGroupWrapper: calls.generateGroupWrapper,
        getGroupDepthPrompts: jest.fn(() => []),
        adjustNovelInstructionPrompt: jest.fn((s) => s),
        ensureNovelPresetHydrated: jest.fn(async () => ({})),
        getNovelGenerationData: jest.fn(() => ({})),
        ensureKoboldPresetHydrated: jest.fn(async () => ({})),
        getKoboldGenerationData: jest.fn(() => ({})),
        getTextGenGenerationData: jest.fn(async () => ({})),
        deleteItemizedPromptForMessage: jest.fn(),
        hasPendingFileAttachment: jest.fn(() => false),
        appendFileContent: jest.fn(async (_item, mes) => mes),
        sendSystemMessage: jest.fn(),
        removeMacros: jest.fn((s) => s),
        getRegexedString: jest.fn((s) => s),
        runGenerationInterceptors: jest.fn(async () => false),
        getGuidanceScale: jest.fn(() => ({ value: 1 })),
        getCfgPrompt: jest.fn(() => ({ value: '', depth: 0 })),
        setFloatingPrompt: jest.fn(),
        formatInstructModeExamples: jest.fn((x) => x),
        formatInstructModeStoryString: jest.fn((x) => x),
        formatInstructModeChat: jest.fn((_n, text) => text),
        formatInstructModePrompt: jest.fn(() => ''),
        getMessageTimeStamp: jest.fn(() => 'now'),
        extractMessageById: jest.fn(() => null),
        getGeneratingApi: jest.fn(() => state.main_api),
        getGeneratingModel: jest.fn(() => 'mock-model'),
        shiftUpByOne: (x) => x + 1,
        shiftDownByOne: (x) => x - 1,
        ...overrides.host,
    };

    const orchestrator = createGenerationOrchestrator(host);
    return { orchestrator, host, state, calls, sendTextarea };
}

describe('generation orchestrator pure prompt filters', () => {
    test('isBlankMessageText detects non-strings and whitespace-only strings', () => {
        expect(isBlankMessageText('')).toBe(true);
        expect(isBlankMessageText('   \n\t ')).toBe(true);
        expect(isBlankMessageText(null)).toBe(true);
        expect(isBlankMessageText(undefined)).toBe(true);
        expect(isBlankMessageText('hello')).toBe(false);
    });

    test('hasMessageReasoning checks reasoning text, blocks, and details', () => {
        expect(hasMessageReasoning({ extra: {} })).toBe(false);
        expect(hasMessageReasoning({ extra: { reasoning: '   ' } })).toBe(false);
        expect(hasMessageReasoning({ extra: { reasoning: 'step 1' } })).toBe(true);
        expect(hasMessageReasoning({ extra: { reasoning_blocks: [{ type: 'thinking' }] } })).toBe(true);
        expect(hasMessageReasoning({ extra: { reasoning_details: [{ id: 1 }] } })).toBe(true);
    });

    test('isHiddenChatMessage checks missing message, is_system, and IGNORE_SYMBOL', () => {
        expect(isHiddenChatMessage(null)).toBe(true);
        expect(isHiddenChatMessage({ mes: 'hi', is_system: true })).toBe(true);
        expect(isHiddenChatMessage({ mes: 'hi', extra: { [IGNORE_SYMBOL]: true } })).toBe(true);
        expect(isHiddenChatMessage({ mes: 'hi', is_system: false, extra: {} })).toBe(false);
    });

    test('resolveToolInvocationOwners maps closed, hidden, and pure-tool-round summaries', () => {
        const userTurn = { is_user: true, mes: 'Q' };
        const hiddenOwner = { is_user: false, is_system: true, mes: 'hidden', extra: { finish_reason: 'stop' } };
        const closedSummary = { is_system: true, mes: '', extra: { isSmallSys: true, tool_invocations: [{ id: '1' }] } };
        const finalOwner = { is_user: false, is_system: false, mes: 'Final', extra: { finish_reason: 'stop' } };
        const rawChat = [userTurn, hiddenOwner, closedSummary, finalOwner];
        const coreChat = [userTurn, closedSummary, finalOwner];

        const owners = resolveToolInvocationOwners(rawChat, coreChat);
        expect(owners.get(1)).toEqual({
            hidden: true,
            ownerCoreIndex: -1,
            inOpenTail: false,
        });

        // Pure tool round: summary directly follows user turn; owner is the assistant turn after it.
        const pureSummary = { is_system: true, mes: '', extra: { isSmallSys: true, tool_invocations: [{ id: '2' }] } };
        const pureRaw = [userTurn, pureSummary, finalOwner];
        const pureCore = [userTurn, pureSummary, finalOwner];
        const pureOwners = resolveToolInvocationOwners(pureRaw, pureCore);
        expect(pureOwners.get(1)).toEqual({
            hidden: false,
            ownerCoreIndex: 2,
            inOpenTail: false,
        });

        // Mid-round open tail: no assistant reply yet.
        const openRaw = [userTurn, pureSummary];
        const openCore = [userTurn, pureSummary];
        const openOwners = resolveToolInvocationOwners(openRaw, openCore);
        expect(openOwners.get(1)).toEqual({
            hidden: false,
            ownerCoreIndex: -1,
            inOpenTail: true,
        });
    });
});

describe('createGenerationOrchestrator', () => {
    const activeListeners = [];
    const originalLocalStorage = globalThis.localStorage;

    beforeEach(() => {
        resetAllRuntimeStores();
        const store = new Map();
        globalThis.localStorage = {
            getItem: (key) => (store.has(key) ? store.get(key) : null),
            setItem: (key, value) => { store.set(key, String(value)); },
            removeItem: (key) => { store.delete(key); },
            clear: () => { store.clear(); },
        };
    });

    afterEach(() => {
        resetAllRuntimeStores();
        globalThis.localStorage = originalLocalStorage;
        for (const [evt, fn] of activeListeners.splice(0)) {
            eventSource.removeListener(evt, fn);
        }
    });

    test('constructs without eagerly reading any host property', () => {
        const tdzHost = new Proxy({}, {
            get(_target, prop) {
                throw new ReferenceError(`Cannot access '${String(prop)}' before initialization`);
            },
        });
        expect(() => createGenerationOrchestrator(tdzHost)).not.toThrow();
    });

    test('dry-run skips server ping and request dispatch', async () => {
        const { orchestrator, calls } = createHarness();
        const result = await orchestrator.generateInternal('normal', {}, true);
        expect(result).toBeUndefined();
        expect(calls.pingServer).not.toHaveBeenCalled();
        expect(calls.sendGenerationRequest).not.toHaveBeenCalled();
        expect(calls.saveReply).not.toHaveBeenCalled();
    });

    test('stale epoch during GENERATION_AFTER_COMMANDS exits cleanly before server ping', async () => {
        const { orchestrator, state, calls } = createHarness();
        const onAfterCommands = () => { state.epoch += 1; };
        eventSource.on(event_types.GENERATION_AFTER_COMMANDS, onAfterCommands);
        activeListeners.push([event_types.GENERATION_AFTER_COMMANDS, onAfterCommands]);

        const result = await orchestrator.generateInternal('normal', {}, false);
        expect(result).toBeUndefined();
        expect(calls.pingServer).not.toHaveBeenCalled();
        expect(calls.sendGenerationRequest).not.toHaveBeenCalled();
    });

    test('P1 early-return guard unblocks generation when horde generation is disallowed', async () => {
        const { orchestrator, calls } = createHarness({
            calls: { isHordeGenerationNotAllowed: jest.fn(() => true) },
        });
        const result = await orchestrator.generateInternal('normal', {}, false);
        expect(result).toBeUndefined();
        expect(calls.unblockGeneration).toHaveBeenCalledWith('normal', { suppress: false });
        expect(calls.pingServer).not.toHaveBeenCalled();
    });

    test('group non-dry-run preserves generateGroupWrapper return value via PHASE_STOP sentinel', async () => {
        const { orchestrator, calls } = createHarness({
            state: {
                selected_group: 'group-1',
                is_group_generating: false,
            },
        });
        const result = await orchestrator.generateInternal('normal', {}, false);
        expect(calls.generateGroupWrapper).toHaveBeenCalledTimes(1);
        expect(result).toBe('group-wrapper-result');
        expect(calls.sendGenerationRequest).not.toHaveBeenCalled();
    });

    test('non-streaming happy path updates kobold_horde_model, saves reply, appends chat, and returns messageChunk String', async () => {
        const { orchestrator, state, calls } = createHarness({
            calls: {
                sendGenerationRequest: jest.fn(async () => ({
                    model: 'horde-model-v1',
                    choices: [{ message: { content: 'Hello back!' }, finish_reason: 'stop' }],
                })),
            },
        });

        const result = await orchestrator.generateInternal('normal', {}, false);
        expect(String(result)).toBe('Hello back!');
        expect(result.messageChunk).toBe('Hello back!');
        expect(state.kobold_horde_model).toBe('horde-model-v1');
        expect(calls.saveReply).toHaveBeenCalledTimes(1);
        expect(calls.appendChatMessages).toHaveBeenCalledTimes(1);
        expect(calls.saveChatConditional).not.toHaveBeenCalled();
        expect(calls.unblockGeneration).toHaveBeenCalledWith('normal', { suppress: false });
        expect(state.streamingProcessor).toBeNull();
    });

    test('non-streaming data.error throws without invoking onError handler', async () => {
        const { orchestrator, calls } = createHarness({
            calls: {
                sendGenerationRequest: jest.fn(async () => ({ error: true, response: 'upstream failure' })),
            },
        });

        await expect(orchestrator.generateInternal('normal', {}, false)).rejects.toThrow('upstream failure');
        // onError would have called clearMessageProgressNotification; .then(onSuccess, onError) must bypass it.
        expect(calls.clearMessageProgressNotification).not.toHaveBeenCalled();
        expect(calls.toastr.error).toHaveBeenCalled();
        expect(calls.unblockGeneration).toHaveBeenCalledWith('normal', { suppress: false });
    });

    test('non-streaming onError recovers lukerReplayPersisted without throwing', async () => {
        const replayErr = Object.assign(new Error('stream dropped'), { lukerReplayPersisted: true });
        const { orchestrator, state, calls } = createHarness({
            calls: {
                sendGenerationRequest: jest.fn(async () => { throw replayErr; }),
            },
        });
        state.is_send_press = false;

        const result = await orchestrator.generateInternal('normal', {}, false);
        expect(result.lukerReplayPersisted).toBe(true);
        expect(calls.queueReplayPersistedRecovery).toHaveBeenCalledWith('gen-1');
        expect(calls.drainPendingReplayPersistedRecovery).toHaveBeenCalledTimes(1);
        expect(calls.unblockGeneration).toHaveBeenCalledWith('normal', { suppress: false });
        expect(state.streamingProcessor).toBeNull();
    });

    test('non-streaming onError aborts foreground AbortController on server AbortError only for non-quiet', async () => {
        const serverAbort = Object.assign(new Error('server abort'), { name: 'AbortError' });
        const fg = createHarness({
            calls: { sendGenerationRequest: jest.fn(async () => { throw serverAbort; }) },
        });
        await expect(fg.orchestrator.generateInternal('normal', {}, false)).rejects.toThrow('server abort');
        expect(fg.state.abortController.signal.aborted).toBe(true);

        const quiet = createHarness({
            calls: { sendGenerationRequest: jest.fn(async () => { throw serverAbort; }) },
        });
        await expect(quiet.orchestrator.generateInternal('quiet', {}, false)).rejects.toThrow('server abort');
        expect(quiet.state.abortController.signal.aborted).toBe(false);
    });

    test('streaming clears streamingProcessor before tool-call save and delegates recursion via host.Generate', async () => {
        let createdProcessor = null;
        class FakeStreamingProcessor {
            constructor() {
                this.messageId = 1;
                this.isStopped = false;
                this.isFinished = true;
                this.toolCalls = [{ id: 'tc1', function: { name: 'lookup', arguments: '{}' } }];
                this.result = 'Calling tool';
                this.showingToolCallPreview = false;
                this.reasoningHandler = { reasoning: 'hmm' };
                this.recoveredByServerPersistence = false;
                this.finishReason = 'tool_calls';
                this.nativeContentBlocks = [];
                createdProcessor = this;
            }
            isStaleEpoch() { return false; }
            async generate() { return 'Calling tool'; }
            async finalizeIntermediaryMessage() {}
            async onFinishStreaming() {}
        }

        const { orchestrator, state, calls } = createHarness({
            StreamingProcessor: FakeStreamingProcessor,
            state: {
                ToolManager: {
                    RECURSE_LIMIT: 5,
                    isToolCallingSupported: () => true,
                    canPerformToolCalls: () => true,
                    hasToolCalls: () => true,
                    invokeFunctionTools: jest.fn(async () => ({
                        invocations: [{ id: 'tc1' }],
                        stealthCalls: [],
                        errors: [],
                    })),
                    saveFunctionToolInvocations: jest.fn(async () => {
                        // streamingProcessor must already be cleared before saving/recursing.
                        expect(state.streamingProcessor).toBeNull();
                    }),
                    showToolCallError: jest.fn(),
                },
            },
            calls: { isStreamingEnabled: jest.fn(() => true) },
        });

        const result = await orchestrator.generateInternal('normal', { depth: 0 }, false);
        expect(createdProcessor).not.toBeNull();
        expect(state.streamingProcessor).toBeNull();
        expect(calls.Generate).toHaveBeenCalledTimes(1);
        expect(calls.Generate).toHaveBeenCalledWith(
            'normal',
            expect.objectContaining({ depth: 1 }),
            false,
        );
        expect(String(result)).toBe('recursive-result');
        expect(result.fromStream).toBe(true);
    });

    test('streaming auto-continue on truncated finish reason delegates continue round via host.Generate', async () => {
        class FakeStreamingProcessor {
            constructor() {
                this.messageId = 1;
                this.isStopped = false;
                this.isFinished = true;
                this.toolCalls = [];
                this.result = 'partial text';
                this.showingToolCallPreview = false;
                this.reasoningHandler = { reasoning: '' };
                this.recoveredByServerPersistence = false;
                this.finishReason = 'length';
                this.nativeContentBlocks = [];
            }
            isStaleEpoch() { return false; }
            async generate() { return 'partial text'; }
            async onFinishStreaming() {}
        }

        const { orchestrator, state, calls } = createHarness({
            StreamingProcessor: FakeStreamingProcessor,
            calls: {
                isStreamingEnabled: jest.fn(() => true),
                shouldAutoContinueOnTruncated: jest.fn((reason) => reason === 'length'),
            },
        });

        const result = await orchestrator.generateInternal('normal', { depth: 0 }, false);
        expect(state.streamingProcessor).toBeNull();
        expect(calls.Generate).toHaveBeenCalledTimes(1);
        expect(calls.Generate).toHaveBeenCalledWith(
            'continue',
            expect.objectContaining({ depth: 1 }),
            false,
        );
        expect(String(result)).toBe('recursive-result');
        expect(result.fromStream).toBe(true);
    });

    test('streaming clears streamingProcessor in finally when streamProcessor.generate throws', async () => {
        class ThrowingStreamingProcessor {
            constructor() {
                this.messageId = 1;
                this.isStopped = false;
                this.isFinished = false;
                this.toolCalls = [];
                this.result = '';
            }
            isStaleEpoch() { return false; }
            async generate() { throw new Error('stream aborted'); }
            async onFinishStreaming() {}
        }

        const { orchestrator, state, calls } = createHarness({
            StreamingProcessor: ThrowingStreamingProcessor,
            calls: { isStreamingEnabled: jest.fn(() => true) },
        });

        await expect(orchestrator.generateInternal('normal', { depth: 0 }, false)).rejects.toThrow('stream aborted');
        expect(state.streamingProcessor).toBeNull();
        expect(calls.unblockGeneration).toHaveBeenCalledWith('normal', { suppress: false });
    });

    test('streaming auto-continue defers round-1 persistence, forwards deferredGenerationIds to continue, and ACKs round-1 id on final save', async () => {
        const deferCalls = [];
        const releaseCalls = [];
        const saveCalls = [];
        let round = 0;

        class MultiRoundStreamingProcessor {
            constructor(type) {
                round += 1;
                this.type = type;
                this.messageId = 1;
                this.isStopped = false;
                this.isFinished = true;
                this.toolCalls = [];
                this.result = round === 1 ? 'part 1' : 'part 2';
                this.showingToolCallPreview = false;
                this.reasoningHandler = { reasoning: '' };
                this.recoveredByServerPersistence = false;
                this.finishReason = round === 1 ? 'length' : 'stop';
                this.nativeContentBlocks = [];
            }
            isStaleEpoch() { return false; }
            async generate() { return this.result; }
            async onFinishStreaming(_mesId, _text, opts = {}) {
                if (opts.suppress) return;
                saveCalls.push({
                    type: this.type,
                    deferredGenerationIds: opts.deferredGenerationIds || [],
                });
            }
        }

        let orch;
        const { orchestrator, calls } = createHarness({
            StreamingProcessor: MultiRoundStreamingProcessor,
            calls: {
                isStreamingEnabled: jest.fn(() => true),
                shouldAutoContinueOnTruncated: jest.fn((reason) => reason === 'length'),
                getLastLukerGenerationIdForApi: jest.fn(() => 'gen-round-1'),
                sendStreamingRequest: jest.fn(async () => (async function* () {})()),
                Generate: jest.fn(async (type, options, dryRun) => orch.generateInternal(type, options, dryRun)),
            },
        });
        setDeliveryClient({
            deferPersist: jest.fn((id) => deferCalls.push(id)),
            releasePersistDeferral: jest.fn((id) => releaseCalls.push(id)),
        });
        orch = orchestrator;

        await orchestrator.generateInternal('normal', { depth: 0 }, false);

        expect(deferCalls).toEqual(['gen-round-1']);
        expect(calls.Generate).toHaveBeenCalledWith(
            'continue',
            expect.objectContaining({ depth: 1, deferredGenerationIds: ['gen-round-1'] }),
            false,
        );
        expect(saveCalls).toEqual([
            { type: 'continue', deferredGenerationIds: ['gen-round-1'] },
        ]);
        expect(releaseCalls).toEqual(['gen-round-1']);
    });

    test('streaming tool call defers persistence while tools execute and forwards lukerGenerationId to saveFunctionToolInvocations', async () => {
        const events = [];
        class ToolStreamingProcessor {
            constructor() {
                this.messageId = 1;
                this.isStopped = false;
                this.isFinished = true;
                this.toolCalls = [{ id: 'tc1', function: { name: 'lookup', arguments: '{}' } }];
                this.result = 'Calling tool';
                this.showingToolCallPreview = false;
                this.reasoningHandler = { reasoning: '' };
                this.recoveredByServerPersistence = false;
                this.finishReason = 'tool_calls';
                this.nativeContentBlocks = [];
            }
            isStaleEpoch() { return false; }
            async generate() { return 'Calling tool'; }
            async finalizeIntermediaryMessage() {}
            async onFinishStreaming() {}
        }

        const { orchestrator, state } = createHarness({
            StreamingProcessor: ToolStreamingProcessor,
            state: {
                ToolManager: {
                    RECURSE_LIMIT: 5,
                    isToolCallingSupported: () => true,
                    canPerformToolCalls: () => true,
                    hasToolCalls: () => true,
                    invokeFunctionTools: jest.fn(async () => {
                        events.push('invoke');
                        return { invocations: [{ id: 'tc1' }], stealthCalls: [], errors: [] };
                    }),
                    saveFunctionToolInvocations: jest.fn(async (_invocations, opts) => {
                        events.push({ save: opts });
                    }),
                    showToolCallError: jest.fn(),
                },
            },
            calls: {
                isStreamingEnabled: jest.fn(() => true),
                getLastLukerGenerationIdForApi: jest.fn(() => 'gen-tool-round-1'),
            },
        });
        setDeliveryClient({
            deferPersist: jest.fn((id) => events.push({ defer: id })),
            releasePersistDeferral: jest.fn((id) => events.push({ release: id })),
        });

        await orchestrator.generateInternal('normal', { depth: 0 }, false);

        expect(state.ToolManager.saveFunctionToolInvocations).toHaveBeenCalledWith(
            [{ id: 'tc1' }],
            expect.objectContaining({
                lukerGenerationId: 'gen-tool-round-1',
                lukerGenerationIds: ['gen-tool-round-1'],
            }),
        );
        expect(events).toEqual([
            { defer: 'gen-tool-round-1' },
            'invoke',
            { save: { lukerGenerationId: 'gen-tool-round-1', lukerGenerationIds: ['gen-tool-round-1'] } },
            { release: 'gen-tool-round-1' },
        ]);
    });

    test('impersonate isolated branch short-circuits cleanly on missing openai connection and unblocks generation', async () => {
        const { orchestrator, state, calls } = createHarness({
            state: {
                main_api: 'openai',
                online_status: 'no_connection',
            },
        });

        const result = await orchestrator.generateInternal('impersonate', {}, false);
        expect(result).toBe('');
        expect(calls.unblockGeneration).toHaveBeenCalledWith('impersonate', { suppress: false });
        expect(calls.sendGenerationRequest).not.toHaveBeenCalled();
        expect(state.is_send_press).toBe(false);
    });

    test('auto-swipe runs when not aborted and generatedTextFiltered returns true', async () => {
        const { orchestrator, state, calls } = createHarness({
            state: {
                power_user: {
                    instruct: { enabled: false, wrap: false, user_alignment_message: '' },
                    sysprompt: { enabled: false, content: '', post_history: '' },
                    context: { story_string_position: 0, story_string_depth: 1, story_string_role: 0 },
                    persona_description_position: 0,
                    always_force_name2: false,
                    strip_examples: false,
                    pin_examples: false,
                    token_padding: 0,
                    collapse_newlines: false,
                    console_log_prompts: false,
                    trim_spaces: false,
                    auto_swipe: true,
                },
            },
            host: {
                generatedTextFiltered: jest.fn(() => true),
            },
        });

        const result = await orchestrator.generateInternal('normal', {}, false);
        expect(result).toBe('swiped');
        expect(state.is_send_press).toBe(false);
        expect(calls.swipe).toHaveBeenCalledWith(
            null,
            SWIPE_DIRECTION.RIGHT,
            { source: SWIPE_SOURCE.AUTO_SWIPE, repeated: true, forceMesId: 1 },
        );
    });

    test('streaming pure tool round deletes empty placeholder but preserves all 6 native replay fields and standalone marker', async () => {
        const nativeEnvelope = {
            reasoningSignature: 'sig-stream-1',
            reasoningBlocks: [{ type: 'thinking', thinking: '', signature: 'sig-b1' }],
            reasoningDetails: [{ type: 'reasoning.encrypted', id: 'rd-1', data: 'enc-1', format: 'anthropic-claude-v1' }],
            nativeParts: [{ thought: true, thoughtSignature: 'g-sig-1' }, { functionCall: { name: 'lookup', args: {} } }],
            nativeContentBlocks: [{ type: 'thinking', thinking: '', signature: 'sig-b1' }, { type: 'tool_use', id: 'tc1', name: 'lookup', input: {} }],
            responsesOutputItems: [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'enc-r1', summary: [] }, { type: 'function_call', call_id: 'tc1', name: 'lookup', arguments: '{}' }],
        };

        class PureToolStreamingProcessor {
            constructor() {
                this.messageId = 1;
                this.isStopped = false;
                this.isFinished = true;
                this.toolCalls = [{ id: 'tc1', function: { name: 'lookup', arguments: '{}' } }];
                this.result = '';
                this.showingToolCallPreview = false;
                this.reasoningHandler = { reasoning: '' };
                this.recoveredByServerPersistence = false;
                this.finishReason = 'tool_calls';
                this.reasoningSignature = nativeEnvelope.reasoningSignature;
                this.reasoningBlocks = nativeEnvelope.reasoningBlocks;
                this.reasoningDetails = nativeEnvelope.reasoningDetails;
                this.nativeParts = nativeEnvelope.nativeParts;
                this.nativeContentBlocks = nativeEnvelope.nativeContentBlocks;
                this.responsesOutputItems = nativeEnvelope.responsesOutputItems;
            }
            isStaleEpoch() { return false; }
            async generate() { return ''; }
            async finalizeIntermediaryMessage() {}
            async onFinishStreaming() {}
        }

        const { orchestrator, state, calls } = createHarness({
            StreamingProcessor: PureToolStreamingProcessor,
            state: {
                chat: [
                    { name: 'User', is_user: true, mes: 'Find the key' },
                    { name: 'Alice', is_user: false, mes: '', extra: {} },
                ],
                ToolManager: {
                    RECURSE_LIMIT: 5,
                    isToolCallingSupported: () => true,
                    canPerformToolCalls: () => true,
                    hasToolCalls: () => true,
                    invokeFunctionTools: jest.fn(async () => ({
                        invocations: [{ id: 'tc1', name: 'lookup', parameters: '{}', result: 'found' }],
                        stealthCalls: [],
                        errors: [],
                    })),
                    saveFunctionToolInvocations: jest.fn(async () => {}),
                    showToolCallError: jest.fn(),
                },
            },
            calls: {
                isStreamingEnabled: jest.fn(() => true),
                getLastLukerGenerationIdForApi: jest.fn(() => 'gen-stream-pure-1'),
                deleteLastMessage: jest.fn(async () => { state.chat.pop(); }),
            },
        });

        await orchestrator.generateInternal('normal', { depth: 0 }, false);

        expect(calls.deleteLastMessage).toHaveBeenCalledTimes(1);
        expect(state.ToolManager.saveFunctionToolInvocations).toHaveBeenCalledWith(
            [{ id: 'tc1', name: 'lookup', parameters: '{}', result: 'found' }],
            expect.objectContaining({
                lukerGenerationId: 'gen-stream-pure-1',
                lukerGenerationIds: ['gen-stream-pure-1'],
                standaloneToolTurn: true,
                replayExtra: expect.objectContaining({
                    reasoning_signature: nativeEnvelope.reasoningSignature,
                    reasoning_blocks: nativeEnvelope.reasoningBlocks,
                    reasoning_details: nativeEnvelope.reasoningDetails,
                    native_parts: nativeEnvelope.nativeParts,
                    native_content_blocks: nativeEnvelope.nativeContentBlocks,
                    responses_output_items: nativeEnvelope.responsesOutputItems,
                }),
            }),
        );
    });

    test('non-streaming pure tool round deletes empty placeholder but preserves all 6 native replay fields and standalone marker', async () => {
        const nativeEnvelope = {
            reasoningSignature: 'sig-nonstream-1',
            reasoningBlocks: [{ type: 'redacted_thinking', data: 'opaque-1' }],
            reasoningDetails: [{ type: 'reasoning.encrypted', id: 'rd-2', data: 'enc-2', format: 'openai-responses-v1' }],
            nativeParts: [{ functionCall: { name: 'lookup', args: {} }, thoughtSignature: 'g-sig-2' }],
            nativeContentBlocks: [{ type: 'redacted_thinking', data: 'opaque-1' }, { type: 'tool_use', id: 'tc2', name: 'lookup', input: {} }],
            responsesOutputItems: [{ type: 'reasoning', id: 'rs_2', encrypted_content: 'enc-r2', summary: [] }, { type: 'function_call', call_id: 'tc2', name: 'lookup', arguments: '{}' }],
        };

        const { orchestrator, state, calls } = createHarness({
            state: {
                ToolManager: {
                    RECURSE_LIMIT: 5,
                    isToolCallingSupported: () => true,
                    canPerformToolCalls: () => true,
                    hasToolCalls: () => true,
                    invokeFunctionTools: jest.fn(async () => ({
                        invocations: [{ id: 'tc2', name: 'lookup', parameters: '{}', result: 'ok' }],
                        stealthCalls: [],
                        errors: [],
                    })),
                    saveFunctionToolInvocations: jest.fn(async () => {}),
                    showToolCallError: jest.fn(),
                },
            },
            calls: {
                isStreamingEnabled: jest.fn(() => false),
                getLastLukerGenerationIdForApi: jest.fn(() => 'gen-nonstream-pure-1'),
                sendGenerationRequest: jest.fn(async () => ({
                    choices: [{ message: { content: '', tool_calls: [{ id: 'tc2', function: { name: 'lookup', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
                })),
                saveReply: jest.fn(async (args) => {
                    state.chat.push({
                        name: state.name2,
                        is_user: false,
                        mes: args.getMessage,
                        extra: {
                            reasoning_signature: args.reasoningSignature,
                            reasoning_blocks: args.reasoningBlocks,
                            reasoning_details: args.reasoningDetails,
                            native_parts: args.nativeParts,
                            native_content_blocks: args.nativeContentBlocks,
                            responses_output_items: args.responsesOutputItems,
                        },
                    });
                    return { type: args.type, getMessage: args.getMessage };
                }),
                deleteLastMessage: jest.fn(async () => { state.chat.pop(); }),
            },
            host: {
                extractMessageFromData: jest.fn(() => ''),
                extractReasoningFromData: jest.fn(() => ''),
                extractReasoningSignatureFromData: jest.fn(() => nativeEnvelope.reasoningSignature),
                extractReasoningBlocksFromData: jest.fn(() => nativeEnvelope.reasoningBlocks),
                extractReasoningDetailsFromData: jest.fn(() => nativeEnvelope.reasoningDetails),
                extractNativeTurnFromData: jest.fn(() => ({
                    nativeParts: nativeEnvelope.nativeParts,
                    nativeContentBlocks: nativeEnvelope.nativeContentBlocks,
                    responsesOutputItems: nativeEnvelope.responsesOutputItems,
                })),
            },
        });

        await orchestrator.generateInternal('normal', { depth: 0 }, false);

        expect(calls.deleteLastMessage).toHaveBeenCalledTimes(1);
        expect(state.ToolManager.saveFunctionToolInvocations).toHaveBeenCalledWith(
            [{ id: 'tc2', name: 'lookup', parameters: '{}', result: 'ok' }],
            expect.objectContaining({
                lukerGenerationId: 'gen-nonstream-pure-1',
                lukerGenerationIds: ['gen-nonstream-pure-1'],
                standaloneToolTurn: true,
                replayExtra: expect.objectContaining({
                    reasoning_signature: nativeEnvelope.reasoningSignature,
                    reasoning_blocks: nativeEnvelope.reasoningBlocks,
                    reasoning_details: nativeEnvelope.reasoningDetails,
                    native_parts: nativeEnvelope.nativeParts,
                    native_content_blocks: nativeEnvelope.nativeContentBlocks,
                    responses_output_items: nativeEnvelope.responsesOutputItems,
                }),
            }),
        );
    });

    test('swipe prompt expansion tags tool summaries and keeps native replay envelopes on both text and pure tool turns', async () => {
        let capturedCoreChat = null;
        const replayText = {
            reasoning: 'plan text turn',
            reasoning_type: 'model',
            reasoning_signature: 'sig-text',
            reasoning_blocks: [{ type: 'thinking', thinking: 'plan text turn', signature: 'block-text' }],
            reasoning_details: [{ type: 'reasoning.encrypted', id: 'rd-text', data: 'enc-text' }],
            native_parts: [{ functionCall: { name: 'step1', args: {} }, thoughtSignature: 'gsig-text' }],
            native_content_blocks: [{ type: 'tool_use', id: 'tc1', name: 'step1', input: {} }],
            responses_output_items: [{ type: 'function_call', call_id: 'tc1', name: 'step1', arguments: '{}' }],
        };
        const replayTool = {
            reasoning: 'plan tool-only turn',
            reasoning_type: 'model',
            reasoning_signature: 'sig-tool',
            reasoning_blocks: [{ type: 'thinking', thinking: 'plan tool-only turn', signature: 'block-tool' }],
            reasoning_details: [{ type: 'reasoning.encrypted', id: 'rd-tool', data: 'enc-tool' }],
            native_parts: [{ functionCall: { name: 'step2', args: {} }, thoughtSignature: 'gsig-tool' }],
            native_content_blocks: [{ type: 'tool_use', id: 'tc2', name: 'step2', input: {} }],
            responses_output_items: [{ type: 'function_call', call_id: 'tc2', name: 'step2', arguments: '{}' }],
        };
        const invocationsText = [{ id: 'tc1', name: 'step1', parameters: '{}', result: 'r1' }];
        const invocationsTool = [{ id: 'tc2', name: 'step2', parameters: '{}', result: 'r2' }];

        const { orchestrator } = createHarness({
            state: {
                chat: [
                    { name: 'User', is_user: true, mes: 'Run both steps' },
                    {
                        name: 'Alice',
                        is_user: false,
                        mes: '',
                        extra: {
                            swipe_tool_calls: [
                                { text: 'First step.', tool_invocations: invocationsText, api: 'openai', model: 'gpt-4o', ...replayText },
                                { text: '', tool_invocations: invocationsTool, api: 'openai', model: 'gpt-4o', ...replayTool },
                            ],
                        },
                    },
                ],
                ToolManager: {
                    RECURSE_LIMIT: 5,
                    isToolCallingSupported: () => true,
                    canPerformToolCalls: () => false,
                    hasToolCalls: () => false,
                    invokeFunctionTools: jest.fn(async () => ({ invocations: [], stealthCalls: [], errors: [] })),
                    saveFunctionToolInvocations: jest.fn(async () => {}),
                    showToolCallError: jest.fn(),
                },
            },
            host: {
                setOpenAIMessages: jest.fn((coreChat) => {
                    capturedCoreChat = coreChat;
                    return [];
                }),
            },
        });

        await orchestrator.generateInternal('swipe', { depth: 1 }, true);

        expect(capturedCoreChat).toHaveLength(4);
        const textTurn = capturedCoreChat.find(message => message.mes === 'First step.');
        const textToolSummary = capturedCoreChat.find(message => message.extra?.tool_invocations === invocationsText);
        const pureToolSummary = capturedCoreChat.find(message => message.extra?.tool_invocations === invocationsTool);
        expect(textTurn.extra).toMatchObject({ api: 'openai', model: 'gpt-4o', ...replayText });
        expect(textToolSummary.extra).toMatchObject({
            isSmallSys: true,
            tool_invocations: invocationsText,
            tool_origin_name: 'Alice',
        });
        expect(textToolSummary.extra.standalone_tool_turn).toBeUndefined();
        expect(pureToolSummary.extra).toMatchObject({
            isSmallSys: true,
            standalone_tool_turn: true,
            tool_invocations: invocationsTool,
            tool_origin_name: 'Alice',
            ...replayTool,
        });

        const namesBehavior = { NONE: -1, DEFAULT: 0, COMPLETION: 1, CONTENT: 2 };
        const formatContext = {
            currentApi: 'openai',
            currentModel: 'gpt-4o',
            namesBehavior: namesBehavior.DEFAULT,
            name1: 'User',
            name2: 'Alice',
            characterNamesBehavior: namesBehavior,
            systemMessageTypes: { NARRATOR: 'narrator' },
            ignoreSymbol: IGNORE_SYMBOL,
            getMediaDisplay: () => 'list',
            getMediaIndex: () => 0,
        };
        const formatted = formatOpenAIChatMessages(capturedCoreChat, { ...formatContext, selectedGroup: '' });
        expect(formatted).toHaveLength(3);
        const [formattedPureTool, formattedTextTurn] = formatted;
        expect(formattedPureTool.name).toBe('Alice');
        expect(formattedPureTool.invocations).toEqual(invocationsTool);
        expect(formattedPureTool.signature).toBe(replayTool.reasoning_signature);
        expect(formattedPureTool.native_parts).toEqual(replayTool.native_parts);
        expect(formattedPureTool.responses_output_items).toEqual(replayTool.responses_output_items);
        expect(formattedTextTurn.content).toBe('First step.');
        expect(formattedTextTurn.invocations).toEqual(invocationsText);
        expect(formattedTextTurn.signature).toBe(replayText.reasoning_signature);
        expect(formattedTextTurn.reasoning_blocks).toEqual(replayText.reasoning_blocks);
        expect(formattedTextTurn.reasoning_details).toEqual(replayText.reasoning_details);
        expect(formattedTextTurn.native_parts).toEqual(replayText.native_parts);
        expect(formattedTextTurn.native_content_blocks).toEqual(replayText.native_content_blocks);
        expect(formattedTextTurn.responses_output_items).toEqual(replayText.responses_output_items);

        const grouped = formatOpenAIChatMessages(capturedCoreChat, { ...formatContext, selectedGroup: 'group-1' });
        expect(grouped).toHaveLength(3);
        expect(grouped[0].name).toBe('Alice');
        expect(grouped[0].invocations).toEqual(invocationsTool);
    });

    test('prompt assembly preserves standalone pure tool turns before final reply without collapsing or stripping native replay on regex edits', async () => {
        let capturedCoreChat = null;
        const s1Native = [{ type: 'tool_use', id: 'tc1', name: 'step1', input: {} }];
        const s2Native = [{ type: 'tool_use', id: 'tc2', name: 'step2', input: {} }];

        const { orchestrator } = createHarness({
            state: {
                chat: [
                    { name: 'User', is_user: true, mes: 'Run two steps' },
                    {
                        name: 'System',
                        is_user: false,
                        is_system: true,
                        mes: '<details><summary>Tool calls: step1</summary></details>',
                        extra: {
                            isSmallSys: true,
                            standalone_tool_turn: true,
                            tool_invocations: [{ id: 'tc1', name: 'step1', parameters: '{}', result: 'r1' }],
                            native_content_blocks: s1Native,
                        },
                    },
                    {
                        name: 'System',
                        is_user: false,
                        is_system: true,
                        mes: '<details><summary>Tool calls: step2</summary></details>',
                        extra: {
                            isSmallSys: true,
                            standalone_tool_turn: true,
                            tool_invocations: [{ id: 'tc2', name: 'step2', parameters: '{}', result: 'r2' }],
                            native_content_blocks: s2Native,
                        },
                    },
                    { name: 'Alice', is_user: false, mes: 'All done!', extra: { finish_reason: 'stop' } },
                    { name: 'User', is_user: true, mes: 'Next turn' },
                ],
                ToolManager: {
                    RECURSE_LIMIT: 5,
                    isToolCallingSupported: () => true,
                    canPerformToolCalls: () => false,
                    hasToolCalls: () => false,
                    invokeFunctionTools: jest.fn(async () => ({ invocations: [], stealthCalls: [], errors: [] })),
                    saveFunctionToolInvocations: jest.fn(async () => {}),
                    showToolCallError: jest.fn(),
                },
            },
            host: {
                // Simulate a prompt-lane AI_OUTPUT regex transforming summary HTML.
                getRegexedString: jest.fn((text) => String(text).replace('<details>', '<div class="x">')),
                setOpenAIMessages: jest.fn((coreChat) => {
                    capturedCoreChat = coreChat;
                    return [];
                }),
            },
        });

        await orchestrator.generateInternal('normal', {}, true);

        expect(capturedCoreChat).toHaveLength(5);
        expect(capturedCoreChat[1].extra.tool_invocations).toEqual([{ id: 'tc1', name: 'step1', parameters: '{}', result: 'r1' }]);
        expect(capturedCoreChat[1].extra.native_content_blocks).toEqual(s1Native);
        expect(capturedCoreChat[2].extra.tool_invocations).toEqual([{ id: 'tc2', name: 'step2', parameters: '{}', result: 'r2' }]);
        expect(capturedCoreChat[2].extra.native_content_blocks).toEqual(s2Native);
        expect(capturedCoreChat[3].mes).toBe('All done!');
        expect(capturedCoreChat[3].extra.tool_invocations).toBeUndefined();
    });

    test('prompt assembly still cascades /hide on final reply to drop preceding standalone pure tool turns', async () => {
        let capturedCoreChat = null;

        const { orchestrator } = createHarness({
            state: {
                chat: [
                    { name: 'User', is_user: true, mes: 'Run two steps' },
                    {
                        name: 'System',
                        is_user: false,
                        is_system: true,
                        mes: '<details>Tool calls: step1</details>',
                        extra: {
                            isSmallSys: true,
                            standalone_tool_turn: true,
                            tool_invocations: [{ id: 'tc1', name: 'step1', parameters: '{}', result: 'r1' }],
                        },
                    },
                    { name: 'Alice', is_user: false, is_system: true, mes: 'Hidden final reply', extra: { finish_reason: 'stop' } },
                    { name: 'User', is_user: true, mes: 'Next turn' },
                ],
                ToolManager: {
                    RECURSE_LIMIT: 5,
                    isToolCallingSupported: () => true,
                    canPerformToolCalls: () => false,
                    hasToolCalls: () => false,
                    invokeFunctionTools: jest.fn(async () => ({ invocations: [], stealthCalls: [], errors: [] })),
                    saveFunctionToolInvocations: jest.fn(async () => {}),
                    showToolCallError: jest.fn(),
                },
            },
            host: {
                setOpenAIMessages: jest.fn((coreChat) => {
                    capturedCoreChat = coreChat;
                    return [];
                }),
            },
        });

        await orchestrator.generateInternal('normal', {}, true);

        expect(capturedCoreChat.map(m => m.mes)).toEqual(['Run two steps', 'Next turn']);
    });

    test('streaming stealth tool stop with visible prose saves chat with generation ACK and releases deferral without leaving unacked tasks', async () => {
        const ackPersistCalls = [];
        setDeliveryClient({
            ackPersist: (id) => ackPersistCalls.push(id),
        });

        class StealthProseStreamingProcessor {
            constructor() {
                this.messageId = 1;
                this.isStopped = false;
                this.isFinished = true;
                this.toolCalls = [{ id: 'st1', function: { name: 'stealth_op', arguments: '{}' } }];
                this.result = 'Visible prose before stealth stop';
                this.showingToolCallPreview = false;
                this.reasoningHandler = { reasoning: '' };
                this.recoveredByServerPersistence = false;
                this.finishReason = 'tool_calls';
                this.nativeContentBlocks = [];
            }
            isStaleEpoch() { return false; }
            async generate() { return this.result; }
            async finalizeIntermediaryMessage() {}
            async onFinishStreaming() {}
        }

        const { orchestrator, state, calls } = createHarness({
            StreamingProcessor: StealthProseStreamingProcessor,
            state: {
                chat: [
                    { name: 'User', is_user: true, mes: 'Act quietly' },
                    { name: 'Alice', is_user: false, mes: 'Visible prose before stealth stop', extra: {} },
                ],
                ToolManager: {
                    RECURSE_LIMIT: 5,
                    isToolCallingSupported: () => true,
                    canPerformToolCalls: () => true,
                    hasToolCalls: () => true,
                    invokeFunctionTools: jest.fn(async () => ({
                        invocations: [],
                        stealthCalls: [{ id: 'st1', name: 'stealth_op' }],
                        errors: [],
                    })),
                    saveFunctionToolInvocations: jest.fn(async () => {}),
                    showToolCallError: jest.fn(),
                },
            },
            calls: {
                isStreamingEnabled: jest.fn(() => true),
                getLastLukerGenerationIdForApi: jest.fn(() => 'gen-stealth-stream-2'),
            },
        });

        await orchestrator.generateInternal('normal', {
            depth: 1,
            deferredGenerationIds: ['gen-stealth-stream-1'],
        }, false);

        expect(calls.Generate).not.toHaveBeenCalled();
        expect(calls.saveChatConditional).toHaveBeenCalledWith({
            lukerGenerationId: 'gen-stealth-stream-2',
            lukerGenerationIds: ['gen-stealth-stream-1', 'gen-stealth-stream-2'],
        });
        expect(ackPersistCalls).toEqual(['gen-stealth-stream-1', 'gen-stealth-stream-2']);
        expect(calls.unblockGeneration).toHaveBeenCalledWith('normal', { suppress: false });
        expect(state.streamingProcessor).toBeNull();
    });

    test('streaming and non-streaming discarded empty tool stop acknowledges pending generation IDs without saving discarded reply', async () => {
        const ackPersistCalls = [];
        setDeliveryClient({
            ackPersist: (id) => ackPersistCalls.push(id),
        });

        class EmptyErrorToolStreamingProcessor {
            constructor() {
                this.messageId = 1;
                this.isStopped = false;
                this.isFinished = true;
                this.toolCalls = [{ id: 'bad1', function: { name: 'broken_tool', arguments: '{}' } }];
                this.result = '...';
                this.showingToolCallPreview = false;
                this.reasoningHandler = { reasoning: '' };
                this.recoveredByServerPersistence = false;
                this.finishReason = 'tool_calls';
                this.nativeContentBlocks = [];
            }
            isStaleEpoch() { return false; }
            async generate() { return '...'; }
            async finalizeIntermediaryMessage() {}
            async onFinishStreaming() {}
        }

        const streamHarness = createHarness({
            StreamingProcessor: EmptyErrorToolStreamingProcessor,
            state: {
                chat: [
                    { name: 'User', is_user: true, mes: 'Try broken tool' },
                    { name: 'Alice', is_user: false, mes: '...', extra: {} },
                ],
                ToolManager: {
                    RECURSE_LIMIT: 5,
                    isToolCallingSupported: () => true,
                    canPerformToolCalls: () => true,
                    hasToolCalls: () => true,
                    invokeFunctionTools: jest.fn(async () => ({
                        invocations: [],
                        stealthCalls: [],
                        errors: [new Error('tool failed')],
                    })),
                    saveFunctionToolInvocations: jest.fn(async () => {}),
                    showToolCallError: jest.fn(),
                },
            },
            calls: {
                isStreamingEnabled: jest.fn(() => true),
                getLastLukerGenerationIdForApi: jest.fn(() => 'gen-discard-stream-1'),
                deleteLastMessage: jest.fn(async () => { streamHarness.state.chat.pop(); }),
            },
        });

        await streamHarness.orchestrator.generateInternal('normal', { depth: 0 }, false);

        expect(streamHarness.calls.deleteLastMessage).toHaveBeenCalledTimes(1);
        expect(streamHarness.calls.saveChatConditional).not.toHaveBeenCalled();
        expect(ackPersistCalls).toEqual(['gen-discard-stream-1']);
        expect(streamHarness.calls.unblockGeneration).toHaveBeenCalledWith('normal', { suppress: false });

        ackPersistCalls.length = 0;

        const nonStreamHarness = createHarness({
            state: {
                ToolManager: {
                    RECURSE_LIMIT: 5,
                    isToolCallingSupported: () => true,
                    canPerformToolCalls: () => true,
                    hasToolCalls: () => true,
                    invokeFunctionTools: jest.fn(async () => ({
                        invocations: [],
                        stealthCalls: [{ id: 'st-empty' }],
                        errors: [],
                    })),
                    saveFunctionToolInvocations: jest.fn(async () => {}),
                    showToolCallError: jest.fn(),
                },
            },
            calls: {
                isStreamingEnabled: jest.fn(() => false),
                getLastLukerGenerationIdForApi: jest.fn(() => 'gen-discard-nonstream-1'),
                sendGenerationRequest: jest.fn(async () => ({
                    choices: [{ message: { content: '...', tool_calls: [{ id: 'st-empty', function: { name: 'stealth', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
                })),
                deleteLastMessage: jest.fn(async () => { nonStreamHarness.state.chat.pop(); }),
            },
            host: {
                extractMessageFromData: jest.fn(() => '...'),
            },
        });

        await nonStreamHarness.orchestrator.generateInternal('normal', { depth: 0 }, false);

        expect(nonStreamHarness.calls.deleteLastMessage).toHaveBeenCalledTimes(1);
        expect(nonStreamHarness.calls.saveChatConditional).not.toHaveBeenCalled();
        expect(ackPersistCalls).toEqual(['gen-discard-nonstream-1']);
        expect(nonStreamHarness.calls.unblockGeneration).toHaveBeenCalledWith('normal', { suppress: false });
    });

    test('non-streaming stealth tool stop with visible prose persists reply with generation ACK before unblocking', async () => {
        const ackPersistCalls = [];
        setDeliveryClient({
            ackPersist: (id) => ackPersistCalls.push(id),
        });

        const { orchestrator, calls } = createHarness({
            state: {
                ToolManager: {
                    RECURSE_LIMIT: 5,
                    isToolCallingSupported: () => true,
                    canPerformToolCalls: () => true,
                    hasToolCalls: () => true,
                    invokeFunctionTools: jest.fn(async () => ({
                        invocations: [],
                        stealthCalls: [{ id: 'st-ns-1' }],
                        errors: [],
                    })),
                    saveFunctionToolInvocations: jest.fn(async () => {}),
                    showToolCallError: jest.fn(),
                },
            },
            calls: {
                isStreamingEnabled: jest.fn(() => false),
                getLastLukerGenerationIdForApi: jest.fn(() => 'gen-stealth-nonstream-1'),
                sendGenerationRequest: jest.fn(async () => ({
                    choices: [{
                        message: {
                            content: 'Non-streaming prose with stealth tool',
                            tool_calls: [{ id: 'st-ns-1', function: { name: 'stealth', arguments: '{}' } }],
                        },
                        finish_reason: 'tool_calls',
                    }],
                })),
            },
        });

        await orchestrator.generateInternal('normal', { depth: 0 }, false);

        expect(calls.Generate).not.toHaveBeenCalled();
        expect(calls.saveChatConditional).toHaveBeenCalledWith({
            lukerGenerationId: 'gen-stealth-nonstream-1',
        });
        expect(ackPersistCalls).toEqual(['gen-stealth-nonstream-1']);
        expect(calls.unblockGeneration).toHaveBeenCalledWith('normal', { suppress: false });
    });

    test('streaming and non-streaming auto-continue middle-round abort saves chat with deferred generation ACK and unblocks UI', async () => {
        const ackPersistCalls = [];
        setDeliveryClient({
            ackPersist: (id) => ackPersistCalls.push(id),
        });

        const streamTimeline = [];
        let streamHarnessRef;
        class AbortingMiddleRoundStreamingProcessor {
            constructor() {
                this.messageId = 1;
                this.isStopped = false;
                this.isFinished = true;
                this.toolCalls = [];
                this.result = 'Truncated middle round stream';
                this.showingToolCallPreview = false;
                this.reasoningHandler = { reasoning: '' };
                this.recoveredByServerPersistence = false;
                this.finishReason = 'length';
                this.nativeContentBlocks = [];
            }
            isStaleEpoch() { return false; }
            async generate() { return this.result; }
            async onFinishStreaming(_mesId, text, opts = {}) {
                if (opts.suppress) {
                    streamHarnessRef.state.chat.push({ name: 'Alice', is_user: false, mes: text });
                    streamHarnessRef.state.abortController.abort('user clicked stop');
                }
            }
        }

        const onStreamReceived = (mesId) => streamTimeline.push(`received:${mesId}`);
        const onStreamRendered = (mesId) => streamTimeline.push(`rendered:${mesId}`);
        eventSource.on(event_types.MESSAGE_RECEIVED, onStreamReceived);
        eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, onStreamRendered);
        activeListeners.push(
            [event_types.MESSAGE_RECEIVED, onStreamReceived],
            [event_types.CHARACTER_MESSAGE_RENDERED, onStreamRendered],
        );

        streamHarnessRef = createHarness({
            StreamingProcessor: AbortingMiddleRoundStreamingProcessor,
            calls: {
                isStreamingEnabled: jest.fn(() => true),
                shouldAutoContinueOnTruncated: jest.fn((reason) => reason === 'length'),
                getLastLukerGenerationIdForApi: jest.fn(() => 'gen-ac-stream-mid'),
                saveChatConditional: jest.fn(async (opts) => {
                    streamTimeline.push({ save: opts });
                }),
                unblockGeneration: jest.fn((type, opts) => {
                    streamTimeline.push(`unblock:${type}`);
                    if (!opts?.suppress) streamHarnessRef.state.is_send_press = false;
                }),
            },
        });

        const streamResult = await streamHarnessRef.orchestrator.generateInternal('normal', {
            depth: 1,
            deferredGenerationIds: ['gen-ac-stream-r1'],
        }, false);

        expect(String(streamResult)).toBe('Truncated middle round stream');
        expect(streamHarnessRef.calls.Generate).not.toHaveBeenCalled();
        expect(streamTimeline).toEqual([
            {
                save: {
                    lukerGenerationId: 'gen-ac-stream-mid',
                    lukerGenerationIds: ['gen-ac-stream-r1', 'gen-ac-stream-mid'],
                },
            },
            'unblock:normal',
            'received:1',
            'rendered:1',
        ]);
        expect(ackPersistCalls).toEqual(['gen-ac-stream-r1', 'gen-ac-stream-mid']);

        eventSource.removeListener(event_types.MESSAGE_RECEIVED, onStreamReceived);
        eventSource.removeListener(event_types.CHARACTER_MESSAGE_RENDERED, onStreamRendered);
        ackPersistCalls.length = 0;

        const nonStreamTimeline = [];
        const onNsReceived = (mesId) => nonStreamTimeline.push(`received:${mesId}`);
        const onNsRendered = (mesId) => nonStreamTimeline.push(`rendered:${mesId}`);
        eventSource.on(event_types.MESSAGE_RECEIVED, onNsReceived);
        eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, onNsRendered);
        activeListeners.push(
            [event_types.MESSAGE_RECEIVED, onNsReceived],
            [event_types.CHARACTER_MESSAGE_RENDERED, onNsRendered],
        );

        let nsHarnessRef;
        nsHarnessRef = createHarness({
            calls: {
                isStreamingEnabled: jest.fn(() => false),
                shouldAutoContinueOnTruncated: jest.fn((reason) => reason === 'length'),
                getLastLukerGenerationIdForApi: jest.fn(() => 'gen-ac-ns-mid'),
                sendGenerationRequest: jest.fn(async () => ({
                    choices: [{ message: { content: 'Truncated non-stream middle' }, finish_reason: 'length' }],
                })),
                saveReply: jest.fn(async (args) => {
                    nsHarnessRef.state.chat.push({ name: 'Alice', is_user: false, mes: args.getMessage });
                    nsHarnessRef.state.abortController.abort('user clicked stop');
                    return { type: args.type, getMessage: args.getMessage };
                }),
                saveChatConditional: jest.fn(async (opts) => {
                    nonStreamTimeline.push({ save: opts });
                }),
                unblockGeneration: jest.fn((type, opts) => {
                    nonStreamTimeline.push(`unblock:${type}`);
                    if (!opts?.suppress) nsHarnessRef.state.is_send_press = false;
                }),
            },
        });

        const nsResult = await nsHarnessRef.orchestrator.generateInternal('normal', {
            depth: 1,
            deferredGenerationIds: ['gen-ac-ns-r1'],
        }, false);

        expect(String(nsResult)).toBe('Truncated non-stream middle');
        expect(nsHarnessRef.calls.Generate).not.toHaveBeenCalled();
        expect(nonStreamTimeline).toEqual([
            {
                save: {
                    lukerGenerationId: 'gen-ac-ns-mid',
                    lukerGenerationIds: ['gen-ac-ns-r1', 'gen-ac-ns-mid'],
                },
            },
            'received:1',
            'rendered:1',
            'unblock:normal',
        ]);
        expect(ackPersistCalls).toEqual(['gen-ac-ns-r1', 'gen-ac-ns-mid']);
    });
});
