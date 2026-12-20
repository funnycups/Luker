/**
 * @jest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import v8 from 'node:v8';

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { clearPerSwipeExtraFields } from '../../public/scripts/chats/swipe-controller.js';
import { SWIPE_DIRECTION, SWIPE_SOURCE } from '../../public/scripts/constants.js';
import {
    createResponseExtractor,
} from '../../public/scripts/generation/response-extractor.js';
import {
    createStreamingProcessorClass,
    createTempResponseLengthController,
} from '../../public/scripts/generation/streaming-processor.js';
import {
    amount_gen,
    appRuntimeState,
    resetAllRuntimeStores,
    setAmountGen,
    setChat,
    setMainApi,
    setName1,
    setName2,
    setScrollLock,
    setStreamingProcessor,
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

function createEventBus() {
    const listeners = new Map();
    return {
        listeners,
        once(event, handler) {
            if (!listeners.has(event)) listeners.set(event, []);
            listeners.get(event).push({ handler, once: true });
        },
        removeListener(event, handler) {
            const list = listeners.get(event);
            if (!list) return;
            const idx = list.findIndex((entry) => entry.handler === handler);
            if (idx >= 0) list.splice(idx, 1);
        },
        async emit(event, ...args) {
            const list = listeners.get(event);
            if (!list || list.length === 0) return;
            const snapshot = [...list];
            for (const entry of snapshot) {
                if (entry.once) {
                    const idx = list.indexOf(entry);
                    if (idx >= 0) list.splice(idx, 1);
                }
                await entry.handler(...args);
            }
        },
        listenerCount(event) {
            return (listeners.get(event) || []).length;
        },
    };
}

const CHAT_COMPLETION_SOURCES = {
    OPENAI: 'openai',
    CLAUDE: 'claude',
    PERPLEXITY: 'perplexity',
    VERTEXAI: 'vertexai',
    MAKERSUITE: 'makersuite',
    OPENROUTER: 'openrouter',
    DEEPSEEK: 'deepseek',
    AI21: 'ai21',
    GROQ: 'groq',
    POLLINATIONS: 'pollinations',
    AIMLAPI: 'aimlapi',
    MISTRALAI: 'mistralai',
    CUSTOM: 'custom',
    COHERE: 'cohere',
    XAI: 'xai',
    ELECTRONHUB: 'electronhub',
    CHUTES: 'chutes',
    AZURE_OPENAI: 'azure_openai',
    ZAI: 'zai',
};

const TEXTGEN_TYPES = {
    LLAMACPP: 'llamacpp',
    KOBOLDCPP: 'koboldcpp',
    VLLM: 'vllm',
    INFERMATICAI: 'infermaticai',
    APHRODITE: 'aphrodite',
    MANCER: 'mancer',
    TABBY: 'tabby',
};

const REGEX_PLACEMENT = {
    USER_INPUT: 1,
    AI_OUTPUT: 2,
};

function createResponseExtractorHarness(overrides = {}) {
    const initial = {
        mainApi: 'openai',
        oaiSettings: {
            chat_completion_source: CHAT_COMPLETION_SOURCES.OPENAI,
        },
        textgenSettings: {
            type: TEXTGEN_TYPES.TABBY,
        },
        powerUser: {
            user_prompt_bias: '',
            collapse_newlines: false,
            allow_name1_display: false,
            allow_name2_display: false,
            instruct: {
                enabled: false,
                stop_sequence: '',
                input_sequence: '',
                output_sequence: '',
                last_output_sequence: '',
                sequences_as_stop_strings: false,
            },
            auto_fix_generated_markdown: false,
            trim_sentences: false,
            trim_spaces: false,
        },
        selectedGroup: null,
        name1: 'Alice',
        name2: 'Bob',
        latestPrefix: '',
        ...overrides,
    };

    setMainApi(initial.mainApi);
    setName1(initial.name1);
    setName2(initial.name2);

    const state = {
        get mainApi() { return appRuntimeState.generationRuntime.main_api; },
        set mainApi(v) { setMainApi(v); },
        oaiSettings: initial.oaiSettings,
        textgenSettings: initial.textgenSettings,
        powerUser: initial.powerUser,
        selectedGroup: initial.selectedGroup,
        get name1() { return appRuntimeState.chatSession.name1; },
        set name1(v) { setName1(v); },
        get name2() { return appRuntimeState.chatSession.name2; },
        set name2(v) { setName2(v); },
        latestPrefix: initial.latestPrefix,
    };

    const mocks = {
        isDataURL: jest.fn((v) => typeof v === 'string' && v.startsWith('data:')),
        parseNovelAILogprobs: jest.fn((x) => ({ novel: x })),
        parseTextgenLogprobs: jest.fn((content, probs) => ({ content, probs })),
        parseTabbyLogprobs: jest.fn((data) => [{ tabby: data.id }]),
        saveLogprobsForActiveMessage: jest.fn(),
        removeReasoningFromString: jest.fn((s) => String(s).replace(/<think>[\s\S]*?<\/think>/g, '')),
        substituteParams: jest.fn((s) => String(s).replaceAll('{{char}}', state.name2)),
        getStoppingStrings: jest.fn(() => []),
        getRegexedString: jest.fn((s) => s),
        collapseNewlines: jest.fn((s) => String(s).replace(/\n{3,}/g, '\n\n')),
        cleanGroupMessage: jest.fn((s) => String(s).replace(/\nOther:.*$/s, '')),
        escapeRegex: jest.fn((s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
        fixMarkdown: jest.fn((s) => String(s).replace(/\*\*\*$/, '**')),
        trimToEndSentence: jest.fn((s) => {
            const idx = String(s).lastIndexOf('.');
            return idx >= 0 ? String(s).slice(0, idx + 1) : String(s);
        }),
    };

    const extractor = createResponseExtractor({
        getOaiSettings: () => state.oaiSettings,
        getTextgenSettings: () => state.textgenSettings,
        getPowerUser: () => state.powerUser,
        getSelectedGroup: () => state.selectedGroup,
        chat_completion_sources: CHAT_COMPLETION_SOURCES,
        textgen_types: TEXTGEN_TYPES,
        regex_placement: REGEX_PLACEMENT,
        PromptReasoning: { getLatestPrefix: () => state.latestPrefix },
        ...mocks,
    });

    return { state, mocks, extractor };
}

function createStreamingHarness(overrides = {}) {
    const eventBus = createEventBus();
    const emitted = [];
    const originalEmit = eventBus.emit.bind(eventBus);
    eventBus.emit = async (event, ...args) => {
        emitted.push({ event, args });
        return originalEmit(event, ...args);
    };

    document.body.innerHTML = `
        <textarea id="send_textarea"></textarea>
        <div id="chat">
            <div class="mes" mesid="0">
                <div class="mes_text"></div>
                <div class="mes_timer"></div>
                <div class="tokenCounterDisplay"></div>
                <div class="mes_citations_wrapper"></div>
            </div>
        </div>
    `;
    const sendTextarea = document.querySelector('#send_textarea');
    const messageDom = document.querySelector('#chat .mes[mesid="0"]');
    const messageTextDom = messageDom.querySelector('.mes_text');
    const messageTimerDom = messageDom.querySelector('.mes_timer');
    const messageTokenCounterDom = messageDom.querySelector('.tokenCounterDisplay');
    const citationsWrapper = messageDom.querySelector('.mes_citations_wrapper');

    const initial = {
        epoch: 1,
        scrollLock: false,
        streamingProcessor: null,
        mainApi: 'openai',
        chat: [],
        powerUser: {
            message_token_count_enabled: true,
            stream_fade_in: false,
            streaming_fps: 60,
            auto_swipe: false,
        },
        serverPersistenceEnabled: false,
        serverPersistedReply: false,
        lastGenerationId: 'gen-123',
        appendResult: true,
        ...overrides,
    };

    setScrollLock(initial.scrollLock);
    setStreamingProcessor(initial.streamingProcessor);
    setMainApi(initial.mainApi);
    setChat(initial.chat);

    const state = {
        epoch: initial.epoch,
        get scrollLock() { return appRuntimeState.chatSession.scrollLock; },
        set scrollLock(v) { setScrollLock(v); },
        get streamingProcessor() { return appRuntimeState.generationRuntime.streamingProcessor; },
        set streamingProcessor(v) { setStreamingProcessor(v); },
        get mainApi() { return appRuntimeState.generationRuntime.main_api; },
        set mainApi(v) { setMainApi(v); },
        get chat() { return appRuntimeState.chatSession.chat; },
        set chat(v) { setChat(v); },
        powerUser: initial.powerUser,
        serverPersistenceEnabled: initial.serverPersistenceEnabled,
        serverPersistedReply: initial.serverPersistedReply,
        lastGenerationId: initial.lastGenerationId,
        appendResult: initial.appendResult,
    };

    class FakeReasoningHandler {
        constructor(timeStarted) {
            this.timeStarted = timeStarted;
            this.reasoning = '';
            this.updateReasoningCalls = [];
            this.processCalls = [];
            this.updateDomCalls = [];
            this.finishCalls = [];
            this.initContinueCalls = [];
        }
        initContinue(promptReasoning) { this.initContinueCalls.push(promptReasoning); }
        async process(messageId, mesChanged, promptReasoning) { this.processCalls.push({ messageId, mesChanged, promptReasoning }); }
        updateDom(messageId) { this.updateDomCalls.push(messageId); }
        updateReasoning(messageId, value) {
            this.updateReasoningCalls.push({ messageId, value });
            if (typeof value === 'string') this.reasoning = value;
        }
        getDuration() { return 0; }
        async finish(messageId) { this.finishCalls.push(messageId); }
    }

    class FakeStopwatch {
        constructor(interval) { this.interval = interval; }
        async tick(fn) { return fn(); }
    }

    const host = {
        eventSource: eventBus,
        event_types: {
            STREAM_TOKEN_RECEIVED: 'stream_token_received',
            MESSAGE_RECEIVED: 'message_received',
            CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
        },
        ReasoningHandler: FakeReasoningHandler,
        Stopwatch: FakeStopwatch,
        getChatTransitionEpoch: () => state.epoch,
        getChatElement: () => $('#chat'),
        getPowerUser: () => state.powerUser,
        deactivateSendButtons: jest.fn(),
        unblockGeneration: jest.fn(),
        saveReply: jest.fn(async ({ getMessage }) => {
            state.chat.push({
                name: 'Bot',
                is_user: false,
                is_system: false,
                mes: getMessage,
                send_date: 'now',
                extra: {},
                swipes: [getMessage],
                swipe_id: 0,
                swipe_info: [{ send_date: 'now', gen_started: null, gen_finished: null, extra: {} }],
            });
        }),
        hideSwipeButtons: jest.fn(),
        scrollChatToBottom: jest.fn(),
        cleanUpMessage: jest.fn(({ getMessage }) => getMessage),
        isOdd: (n) => n % 2 === 1,
        countOccurrences: (str, sub) => str.split(sub).length - 1,
        resolveAssistantTokenCount: jest.fn(async () => 42),
        messageFormatting: jest.fn((text) => `<p>${text}</p>`),
        applyStreamFadeIn: jest.fn((el, html) => { el.innerHTML = html; }),
        formatGenerationTimer: jest.fn(() => ({ timerValue: '1.0s', timerTitle: '1.0s total' })),
        addCopyToCodeBlocks: jest.fn(),
        parseReasoningInSwipes: jest.fn(),
        clearPerSwipeExtraFields,
        syncMesToSwipe: jest.fn(),
        saveLogprobsForActiveMessage: jest.fn(),
        processImageAttachment: jest.fn(async () => {}),
        appendMediaToMessage: jest.fn(),
        extractMessageById: jest.fn(),
        updateSwipeCounter: jest.fn(),
        generatedTextFiltered: jest.fn(() => false),
        swipe: jest.fn(async () => 'swiped'),
        shouldUseLukerServerPersistenceForType: jest.fn(() => state.serverPersistenceEnabled),
        isLastLukerReplyPersistedByServerForApi: jest.fn(() => state.serverPersistedReply),
        getLastLukerGenerationIdForApi: jest.fn(() => state.lastGenerationId),
        logLukerPersistenceDebug: jest.fn(),
        reconcileServerPersistedReply: jest.fn(async () => {}),
        appendChatMessages: jest.fn(async () => state.appendResult),
        saveChatConditional: jest.fn(async () => {}),
        playMessageSound: jest.fn(),
        notifyMessageComplete: jest.fn(),
        delay: jest.fn(async () => {}),
        getStoppingStrings: jest.fn(() => []),
        queueReplayPersistedRecovery: jest.fn(),
    };

    const StreamingProcessor = createStreamingProcessorClass(host);
    return {
        StreamingProcessor,
        host,
        state,
        eventBus,
        emitted,
        dom: {
            messageDom,
            messageTextDom,
            messageTimerDom,
            messageTokenCounterDom,
            citationsWrapper,
            sendTextarea,
        },
    };
}

beforeEach(() => {
    resetAllRuntimeStores();
});

afterEach(() => {
    resetAllRuntimeStores();
});

describe('createTempResponseLengthController', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('saves, reports customization, and restores openai_max_tokens vs amount_gen', () => {
        jest.spyOn(console, 'log').mockImplementation(() => {});
        const oaiSettings = { openai_max_tokens: 300 };
        setAmountGen(150);
        const eventBus = createEventBus();

        const controller = createTempResponseLengthController({
            getOaiSettings: () => oaiSettings,
            eventSource: eventBus,
            event_types: {
                CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
                GENERATE_AFTER_DATA: 'generate_after_data',
            },
        });

        expect(controller.isCustomized()).toBe(false);
        controller.restore('openai');
        expect(oaiSettings.openai_max_tokens).toBe(300);

        controller.save('openai', 512);
        expect(controller.isCustomized()).toBe(true);
        expect(oaiSettings.openai_max_tokens).toBe(512);
        controller.restore('openai');
        expect(controller.isCustomized()).toBe(false);
        expect(oaiSettings.openai_max_tokens).toBe(300);

        controller.save('textgenerationwebui', 256);
        expect(controller.isCustomized()).toBe(true);
        expect(amount_gen).toBe(256);
        // Restoring with null falls back to lastApi saved by save()
        controller.restore(null);
        expect(controller.isCustomized()).toBe(false);
        expect(amount_gen).toBe(150);
    });

    test('registers and removes event hooks for openai and non-openai APIs', async () => {
        jest.spyOn(console, 'log').mockImplementation(() => {});
        const oaiSettings = { openai_max_tokens: 400 };
        setAmountGen(200);
        const eventBus = createEventBus();
        const eventTypes = {
            CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
            GENERATE_AFTER_DATA: 'generate_after_data',
        };

        const controller = createTempResponseLengthController({
            getOaiSettings: () => oaiSettings,
            eventSource: eventBus,
            event_types: eventTypes,
        });

        controller.save('openai', 700);
        const oaiHook = controller.setupEventHook('openai');
        expect(eventBus.listenerCount(eventTypes.CHAT_COMPLETION_SETTINGS_READY)).toBe(1);
        await eventBus.emit(eventTypes.CHAT_COMPLETION_SETTINGS_READY);
        expect(controller.isCustomized()).toBe(false);
        expect(oaiSettings.openai_max_tokens).toBe(400);
        expect(eventBus.listenerCount(eventTypes.CHAT_COMPLETION_SETTINGS_READY)).toBe(0);

        controller.save('openai', 750);
        const removedOaiHook = controller.setupEventHook('openai');
        controller.removeEventHook('openai', removedOaiHook);
        await eventBus.emit(eventTypes.CHAT_COMPLETION_SETTINGS_READY);
        expect(controller.isCustomized()).toBe(true);
        expect(oaiSettings.openai_max_tokens).toBe(750);
        controller.restore('openai');
        expect(oaiHook).toBeInstanceOf(Function);

        controller.save('kobold', 64);
        const koboldHook = controller.setupEventHook('kobold');
        expect(eventBus.listenerCount(eventTypes.GENERATE_AFTER_DATA)).toBe(1);
        await eventBus.emit(eventTypes.GENERATE_AFTER_DATA);
        expect(controller.isCustomized()).toBe(false);
        expect(amount_gen).toBe(200);

        controller.save('kobold', 96);
        const removedKoboldHook = controller.setupEventHook('kobold');
        controller.removeEventHook('kobold', removedKoboldHook);
        await eventBus.emit(eventTypes.GENERATE_AFTER_DATA);
        expect(controller.isCustomized()).toBe(true);
        expect(amount_gen).toBe(96);
        expect(koboldHook).toBeInstanceOf(Function);
    });
});

describe('createResponseExtractor', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('getGenerateUrl maps known APIs and throws for unknown APIs', () => {
        const { extractor } = createResponseExtractorHarness();
        expect(extractor.getGenerateUrl('kobold')).toBe('/api/backends/kobold/generate');
        expect(extractor.getGenerateUrl('koboldhorde')).toBe('/api/backends/koboldhorde/generate');
        expect(extractor.getGenerateUrl('textgenerationwebui')).toBe('/api/backends/text-completions/generate');
        expect(extractor.getGenerateUrl('novel')).toBe('/api/novelai/generate');
        expect(() => extractor.getGenerateUrl('mystery')).toThrow('Unknown API: mystery');
    });

    test('extractTitleFromData returns workerName only for koboldhorde', () => {
        const { state, extractor } = createResponseExtractorHarness({ mainApi: 'koboldhorde' });
        expect(extractor.extractTitleFromData({ workerName: 'Worker-7' })).toBe('Worker-7');
        state.mainApi = 'openai';
        expect(extractor.extractTitleFromData({ workerName: 'Worker-7' })).toBeUndefined();
    });

    test('extractImagesFromData extracts data URLs for supported chat completion sources', () => {
        const { extractor } = createResponseExtractorHarness();
        const geminiData = {
            responseContent: {
                parts: [
                    { inlineData: { mimeType: 'image/png', data: 'abc' }, thought: true },
                    { inlineData: { mimeType: 'image/png', data: 'xyz' } },
                ],
            },
        };
        expect(extractor.extractImagesFromData(geminiData, {
            mainApi: 'openai',
            chatCompletionSource: CHAT_COMPLETION_SOURCES.VERTEXAI,
        })).toEqual(['data:image/png;base64,xyz']);

        const openrouterData = {
            choices: [{
                message: {
                    images: [
                        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,123' } },
                        { type: 'image_url', image_url: { url: 'https://example.com/nope.png' } },
                    ],
                },
            }],
        };
        expect(extractor.extractImagesFromData(openrouterData, {
            mainApi: 'openai',
            chatCompletionSource: CHAT_COMPLETION_SOURCES.OPENROUTER,
        })).toEqual(['data:image/jpeg;base64,123']);

        expect(extractor.extractImagesFromData(openrouterData, {
            mainApi: 'kobold',
        })).toEqual([]);
    });

    test('extractImagesFromData extracts normalized images and multimodal image_url across custom/aggregator sources while blocking remote URLs', () => {
        const { extractor } = createResponseExtractorHarness();
        const normalizedImgData = {
            choices: [{
                message: {
                    images: [
                        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
                        { type: 'image_url', image_url: { url: 'https://evil.example/tracker.png' } },
                    ],
                },
            }],
        };

        for (const source of [
            CHAT_COMPLETION_SOURCES.CUSTOM,
            'nanogpt',
            CHAT_COMPLETION_SOURCES.ELECTRONHUB,
            CHAT_COMPLETION_SOURCES.AIMLAPI,
        ]) {
            expect(extractor.extractImagesFromData(normalizedImgData, {
                mainApi: 'openai',
                chatCompletionSource: source,
            })).toEqual(['data:image/png;base64,AAA']);
        }

        // OpenRouter / OAI-compat multimodal content[].image_url + deduplication
        const contentPartImgData = {
            choices: [{
                message: {
                    content: [
                        { type: 'text', text: 'Here is your image:' },
                        { type: 'image_url', image_url: { url: 'data:image/webp;base64,BBB' } },
                        { type: 'image_url', image_url: 'data:image/png;base64,CCC' },
                        { type: 'image_url', image_url: { url: 'https://remote.example/img.png' } },
                    ],
                    images: [
                        { type: 'image_url', image_url: { url: 'data:image/webp;base64,BBB' } },
                    ],
                },
            }],
        };
        expect(extractor.extractImagesFromData(contentPartImgData, {
            mainApi: 'openai',
            chatCompletionSource: CHAT_COMPLETION_SOURCES.OPENROUTER,
        })).toEqual(['data:image/webp;base64,BBB', 'data:image/png;base64,CCC']);

        // Native Gemini candidates[].content.parts inlineData + dedup against normalized message.images
        const nativeGeminiData = {
            candidates: [{
                content: {
                    parts: [
                        { inlineData: { mimeType: 'image/png', data: 'DDD' }, thought: true },
                        { inlineData: { mimeType: 'image/png', data: 'EEE' } },
                    ],
                },
            }],
            choices: [{
                message: {
                    images: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,EEE' } }],
                },
            }],
        };
        expect(extractor.extractImagesFromData(nativeGeminiData, {
            mainApi: 'openai',
            chatCompletionSource: CHAT_COMPLETION_SOURCES.MAKERSUITE,
        })).toEqual(['data:image/png;base64,EEE']);
    });

    test('parseAndSaveLogprobs preserves 2-arg signature and dispatches per API', () => {
        const { state, mocks, extractor } = createResponseExtractorHarness({ mainApi: 'novel' });
        expect(extractor.parseAndSaveLogprobs.length).toBe(2);

        extractor.parseAndSaveLogprobs({ logprobs: [1, 2] }, 'prev');
        expect(mocks.parseNovelAILogprobs).toHaveBeenCalledTimes(2);
        expect(mocks.saveLogprobsForActiveMessage).toHaveBeenCalledWith([{ novel: 1 }, { novel: 2 }], 'prev');

        mocks.saveLogprobsForActiveMessage.mockClear();
        state.mainApi = 'openai';
        extractor.parseAndSaveLogprobs({ logprobs: [1] }, 'prev');
        expect(mocks.saveLogprobsForActiveMessage).not.toHaveBeenCalled();

        state.mainApi = 'textgenerationwebui';
        state.textgenSettings.type = TEXTGEN_TYPES.LLAMACPP;
        extractor.parseAndSaveLogprobs({ completion_probabilities: [{ content: 'hi' }] }, 'seed');
        expect(mocks.parseTextgenLogprobs).toHaveBeenCalledWith('hi', [{ content: 'hi' }]);
        expect(mocks.saveLogprobsForActiveMessage).toHaveBeenCalledWith([{ content: 'hi', probs: [{ content: 'hi' }] }], 'seed');

        mocks.saveLogprobsForActiveMessage.mockClear();
        state.textgenSettings.type = TEXTGEN_TYPES.TABBY;
        extractor.parseAndSaveLogprobs({ id: 9 }, 'seed2');
        expect(mocks.parseTabbyLogprobs).toHaveBeenCalledWith({ id: 9 });
        expect(mocks.saveLogprobsForActiveMessage).toHaveBeenCalledWith([{ tabby: 9 }], 'seed2');
    });

    test('extractMessageFromData handles all API response shapes including empty content', () => {
        const { extractor } = createResponseExtractorHarness();
        expect(extractor.extractMessageFromData('plain')).toBe('plain');
        expect(extractor.extractMessageFromData({ results: [{ text: 'kb' }] }, 'kobold')).toBe('kb');
        expect(extractor.extractMessageFromData({ text: 'horde' }, 'koboldhorde')).toBe('horde');
        expect(extractor.extractMessageFromData({ choices: [{ text: 'tg' }] }, 'textgenerationwebui')).toBe('tg');
        expect(extractor.extractMessageFromData({ output: 'nv' }, 'novel')).toBe('nv');
        expect(extractor.extractMessageFromData({ choices: [{ message: { content: '' }, text: 'fallback' }] }, 'openai')).toBe('');
        expect(extractor.extractMessageFromData({ choices: [{ message: { content: null }, text: 'fallback' }] }, 'openai')).toBe('fallback');
        expect(extractor.extractMessageFromData({ choices: [{ message: { content: [{ text: 'a' }, { text: 'b' }] } }] }, 'openai')).toBe('ab');
        expect(extractor.extractMessageFromData({ content: [{ type: 'text', text: 'anth' }] }, 'openai')).toBe('anth');
        expect(extractor.extractMessageFromData({ candidates: [{ content: { parts: [{ thought: true, text: 'skip' }, { text: 'gem' }] } }] }, 'openai')).toBe('gem');
        expect(extractor.extractMessageFromData({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'resp' }] }] }, 'openai')).toBe('resp');
        expect(extractor.extractMessageFromData({}, 'unknown')).toBe('');
    });

    test('extractJsonFromData handles claude tool calls, perplexity reasoning strip, and invalid JSON option', () => {
        jest.spyOn(console, 'debug').mockImplementation(() => {});
        const { extractor } = createResponseExtractorHarness();

        expect(extractor.extractJsonFromData(
            { choices: [{ message: { tool_calls: [{ function: { arguments: '{"ok":true}' } }] } }] },
            { mainApi: 'openai', chatCompletionSource: CHAT_COMPLETION_SOURCES.CLAUDE },
        )).toBe('{"ok":true}');

        expect(extractor.extractJsonFromData(
            { content: [{ type: 'tool_use', input: { step: 1 } }] },
            { mainApi: 'openai', chatCompletionSource: CHAT_COMPLETION_SOURCES.CLAUDE },
        )).toBe('{"step":1}');

        expect(extractor.extractJsonFromData(
            { choices: [{ message: { content: '{bad' } }] },
            { mainApi: 'openai', chatCompletionSource: CHAT_COMPLETION_SOURCES.CLAUDE, returnInvalidJson: true },
        )).toBe('{bad');

        expect(extractor.extractJsonFromData(
            { choices: [{ message: { content: '<think>hmm</think>{"v":2}' } }] },
            { mainApi: 'openai', chatCompletionSource: CHAT_COMPLETION_SOURCES.PERPLEXITY },
        )).toBe('{"v":2}');

        expect(extractor.extractJsonFromData(
            { choices: [{ message: { content: 'not json' } }] },
            { mainApi: 'openai', chatCompletionSource: CHAT_COMPLETION_SOURCES.OPENAI, returnInvalidJson: true },
        )).toBe('not json');

        expect(extractor.extractJsonFromData({}, { mainApi: 'novel' })).toBe('{}');
    });

    test('extractMultiSwipes collects extra choices and skips excluded generation types', () => {
        const { state, extractor } = createResponseExtractorHarness({ mainApi: 'openai' });
        expect(extractor.extractMultiSwipes(null, 'normal')).toEqual([]);
        expect(extractor.extractMultiSwipes({ choices: [{}, { text: 'a' }] }, 'continue')).toEqual([]);
        expect(extractor.extractMultiSwipes({
            choices: [
                { message: { content: 'first' } },
                { message: { content: 'second   ' } },
                { text: 'third' },
            ],
        }, 'normal')).toEqual(['second', 'third']);

        state.mainApi = 'textgenerationwebui';
        state.textgenSettings.type = TEXTGEN_TYPES.LLAMACPP;
        expect(extractor.extractMultiSwipes([{ content: '0' }, { content: '1' }], 'normal')).toEqual(['1']);
    });

    test('cleanUpMessage supports both legacy positional arguments and modern options object', () => {
        const traceSpy = jest.spyOn(console, 'trace').mockImplementation(() => {});
        const debugSpy = jest.spyOn(console, 'debug').mockImplementation(() => {});
        const { state, mocks, extractor } = createResponseExtractorHarness();
        state.powerUser.user_prompt_bias = '{{char}} says: ';
        state.powerUser.collapse_newlines = true;
        state.powerUser.auto_fix_generated_markdown = true;
        state.powerUser.trim_sentences = true;
        state.powerUser.trim_spaces = true;
        state.powerUser.instruct = {
            enabled: true,
            stop_sequence: '<|stop|>',
            input_sequence: '<|user|>',
            output_sequence: '<|assistant|>',
            last_output_sequence: '',
            sequences_as_stop_strings: true,
        };
        state.mainApi = 'kobold';
        state.selectedGroup = 'group-1';

        const positional = extractor.cleanUpMessage('  Hello world. ExtraSTOP', false, false, false, ['STOP'], true, true, true);
        expect(traceSpy).toHaveBeenCalledTimes(1);
        expect(positional).toBe('Bob says:   Hello world.');

        const modern = extractor.cleanUpMessage({
            getMessage: '  <|assistant|>Hello.\n\n\nTrailing   \nOther: ignore\nAlice: nope<|stop|>',
            isImpersonate: false,
            isContinue: false,
            displayIncompleteSentences: false,
            stoppingStrings: [],
            includeUserPromptBias: false,
        });
        expect(mocks.getRegexedString).toHaveBeenCalledWith(expect.any(String), REGEX_PLACEMENT.AI_OUTPUT);
        expect(mocks.collapseNewlines).toHaveBeenCalled();
        expect(mocks.cleanGroupMessage).toHaveBeenCalled();
        expect(mocks.fixMarkdown).toHaveBeenCalled();
        expect(mocks.trimToEndSentence).toHaveBeenCalled();
        expect(modern).toBe('Hello.');

        expect(extractor.cleanUpMessage({ getMessage: 'Alice: whole line deleted', includeUserPromptBias: false })).toBe('');
        expect(debugSpy).toHaveBeenCalled();
        expect(extractor.cleanUpMessage({ getMessage: '' })).toBe('');

        state.latestPrefix = 'Thinking';
        expect(extractor.cleanUpMessage({
            getMessage: '  spaced  ',
            includeUserPromptBias: false,
            displayIncompleteSentences: true,
        })).toBe('  spaced');
    });
});

describe('createStreamingProcessorClass', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('streams frames, tracks citations/result, respects scrollLock, and finalizes cleanly', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { StreamingProcessor, host, state, emitted, dom } = createStreamingHarness();
        const processor = new StreamingProcessor('normal', false, new Date(Date.now() - 100), '', {});
        state.streamingProcessor = processor;
        processor.generator = async function* () {
            yield {
                text: 'Hello',
                swipes: [],
                logprobs: null,
                toolCalls: [],
                state: {
                    citations: [{ title: 'Example', url: 'https://example.com', text: 'quote' }],
                    images: ['data:image/png;base64,abc'],
                    finishReason: 'stop',
                },
            };
            yield {
                text: 'Hello world',
                swipes: [],
                logprobs: null,
                toolCalls: [],
                state: {
                    citations: [{ title: 'Example', url: 'https://example.com', text: 'quote' }],
                    images: ['data:image/png;base64,abc'],
                    finishReason: 'stop',
                },
            };
        };

        const returned = await processor.generate();
        expect(returned).toBe('Hello world');
        expect(processor.result).toBe('Hello world');
        expect(processor.citations).toEqual([{ title: 'Example', url: 'https://example.com', text: 'quote' }]);
        expect(state.scrollLock).toBe(false);
        expect(host.scrollChatToBottom).toHaveBeenCalledTimes(3);

        // When scrollLock becomes true during progress updates, scrollChatToBottom is skipped.
        host.scrollChatToBottom.mockClear();
        state.scrollLock = true;
        await processor.onProgressStreaming(0, 'Hello again', false);
        expect(host.scrollChatToBottom).not.toHaveBeenCalled();

        // Finalize renders citations, strips per-swipe fields on extra swipes, and resolves $ dynamically.
        processor.swipes = ['alt swipe'];
        state.chat[0].extra.token_count = 99;
        state.chat[0].extra.reasoning = 'secret';
        state.chat[0].extra.finish_reason = 'stop';
        await processor.finalizeIntermediaryMessage(0, 'Hello world', { unlockUI: true });
        expect(dom.citationsWrapper.children.length).toBe(1);
        expect(state.chat[0].swipe_info[1].extra.token_count).toBeUndefined();
        expect(state.chat[0].swipe_info[1].extra.reasoning).toBeUndefined();
        expect(state.chat[0].swipe_info[1].extra.finish_reason).toBeUndefined();
        expect(host.appendMediaToMessage).toHaveBeenCalledWith(
            state.chat[0],
            expect.objectContaining({ 0: dom.messageDom, length: 1 }),
        );
        expect(emitted.some((e) => e.event === 'message_received')).toBe(true);
        expect(emitted.some((e) => e.event === 'character_message_rendered')).toBe(true);
    });

    test('enforces isStaleEpoch guard across lifecycle methods', async () => {
        const { StreamingProcessor, host, state } = createStreamingHarness();
        const processor = new StreamingProcessor('normal', false, new Date(), '', {});
        expect(processor.isStaleEpoch()).toBe(false);
        state.epoch += 1;
        expect(processor.isStaleEpoch()).toBe(true);

        expect(await processor.onStartStreaming('...')).toBe(-1);
        await processor.onProgressStreaming(0, 'text', false);
        await processor.finalizeIntermediaryMessage(0, 'text', {});
        await processor.onFinishStreaming(0, 'text');
        expect(await processor.generate()).toBe('');

        expect(host.saveReply).not.toHaveBeenCalled();
        expect(host.saveChatConditional).not.toHaveBeenCalled();
        expect(host.appendChatMessages).not.toHaveBeenCalled();
    });

    test('guards streamingProcessor === this on error and server replay recovery, and handles server-persistence reconciliation', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const { StreamingProcessor, host, state, emitted } = createStreamingHarness({
            serverPersistenceEnabled: true,
            serverPersistedReply: true,
            lastGenerationId: 'gen-srv-1',
        });

        const processor = new StreamingProcessor('normal', false, new Date(), '', {});
        await expect(processor.nullStreamingGeneration().next()).rejects.toThrow('Generation function for streaming is not hooked up');

        const otherProcessor = { marker: 'other' };
        state.streamingProcessor = otherProcessor;
        processor.onErrorStreaming();
        expect(state.streamingProcessor).toBe(otherProcessor);

        state.streamingProcessor = processor;
        processor.onErrorStreaming();
        expect(state.streamingProcessor).toBeNull();

        // Server-persistence reconciliation handoff on finish.
        const finishProcessor = new StreamingProcessor('normal', false, new Date(), '', {});
        finishProcessor.messageId = await finishProcessor.onStartStreaming('...');
        emitted.length = 0;
        await finishProcessor.onFinishStreaming(finishProcessor.messageId, 'Final server reply');
        expect(host.reconcileServerPersistedReply).toHaveBeenCalledTimes(1);
        expect(host.reconcileServerPersistedReply).toHaveBeenCalledWith(expect.any(Function));
        expect(host.appendChatMessages).not.toHaveBeenCalled();
        expect(host.saveChatConditional).not.toHaveBeenCalled();

        // Auto-swipe branch when filtered.
        state.powerUser.auto_swipe = true;
        host.generatedTextFiltered.mockReturnValueOnce(true);
        await finishProcessor.onFinishStreaming(finishProcessor.messageId, 'Filtered');
        expect(host.swipe).toHaveBeenCalledWith(null, SWIPE_DIRECTION.RIGHT, {
            source: SWIPE_SOURCE.AUTO_SWIPE,
            repeated: true,
            forceMesId: state.chat.length - 1,
        });

        // Replay-persisted error stops quietly and clears only matching streamingProcessor.
        const replayProcessor = new StreamingProcessor('normal', false, new Date(), '', {});
        replayProcessor.messageId = 0;
        replayProcessor.generator = async function* () {
            const err = new Error('replay persisted');
            err.lukerReplayPersisted = true;
            throw err;
        };
        state.streamingProcessor = replayProcessor;
        await replayProcessor.generate();
        expect(replayProcessor.recoveredByServerPersistence).toBe(true);
        expect(host.queueReplayPersistedRecovery).toHaveBeenCalledWith('gen-srv-1');
        expect(state.streamingProcessor).toBeNull();
    });
});
