// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { createResponseExtractor } from '../../public/scripts/generation/response-extractor.js';
import { createTempResponseLengthController } from '../../public/scripts/generation/streaming-processor.js';
import {
    STREAMING_FRAME_BUDGET_MS,
    STREAMING_YIELD_MULTIPLIER,
    computeAdaptiveStreamingIntervalMs,
    resolveBaseStreamingIntervalMs,
    syncSwipeExtraForStreamingFrame,
} from '../../public/scripts/lib/chat-render-scheduler.js';
import { getSegmenter, isSegmenterSupported } from '../../public/scripts/util/stream-fadein.js';
import {
    amount_gen,
    appRuntimeState,
    resetAllRuntimeStores,
    setAmountGen,
    setMainApi,
    setName1,
    setName2,
} from '../../public/scripts/state/index.js';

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

describe('streaming adaptive throttling, swipe extra sync, and segmenter cache helpers', () => {
    test('resolveBaseStreamingIntervalMs converts valid FPS and guards invalid values', () => {
        expect(resolveBaseStreamingIntervalMs(25)).toBe(40);
        expect(resolveBaseStreamingIntervalMs(50)).toBe(20);
        expect(resolveBaseStreamingIntervalMs(0)).toBe(1);
        expect(resolveBaseStreamingIntervalMs(-10)).toBe(1);
        expect(resolveBaseStreamingIntervalMs(Number.NaN)).toBe(1);
    });

    test('computeAdaptiveStreamingIntervalMs scales cooldown when render exceeds frame budget and recovers immediately when fast', () => {
        const baseIntervalMs = 1000 / 30;

        // Within single-frame budget (<= 16ms): keep configured base FPS interval.
        expect(computeAdaptiveStreamingIntervalMs({
            baseIntervalMs,
            renderDurationMs: STREAMING_FRAME_BUDGET_MS,
        })).toBe(baseIntervalMs);
        expect(computeAdaptiveStreamingIntervalMs({
            baseIntervalMs,
            renderDurationMs: 4,
        })).toBe(baseIntervalMs);

        // Over budget (> 16ms): yield at least 2x render duration.
        expect(computeAdaptiveStreamingIntervalMs({
            baseIntervalMs,
            renderDurationMs: 45,
        })).toBe(45 * STREAMING_YIELD_MULTIPLIER);

        // When base interval is already slower than 2x render duration, never speed up past user FPS cap.
        expect(computeAdaptiveStreamingIntervalMs({
            baseIntervalMs: 100,
            renderDurationMs: 25,
        })).toBe(100);
    });

    test('syncSwipeExtraForStreamingFrame avoids per-frame deep clones while keeping scalar fields fresh and final clone isolated', () => {
        const heavyNested = [{ id: 'doc-1', payload: 'x'.repeat(100) }];
        const messageExtra = {
            time_to_first_token: 120,
            reasoning: 'step 1',
            reasoning_duration: 500,
            reasoning_type: 'model',
            media: heavyNested,
        };

        // First sync performs a full clone isolated from live messageExtra.
        const first = syncSwipeExtraForStreamingFrame({
            swipeInfoEntry: undefined,
            messageExtra,
            isFinal: false,
            lastSyncedExtraRef: null,
        });
        expect(first.cloned).toBe(true);
        expect(first.nextSyncedExtraRef).toBe(messageExtra);
        expect(first.extra).not.toBe(messageExtra);
        expect(first.extra.media).not.toBe(heavyNested);
        expect(first.extra.media).toEqual(heavyNested);

        // Intermediate frame with same messageExtra ref skips deep clone and updates scalar fields in place.
        const clonedMediaRef = first.extra.media;
        messageExtra.reasoning = 'step 1 -> step 2';
        messageExtra.reasoning_duration = 950;
        messageExtra.token_count = 42;
        const second = syncSwipeExtraForStreamingFrame({
            swipeInfoEntry: { extra: first.extra },
            messageExtra,
            isFinal: false,
            lastSyncedExtraRef: first.nextSyncedExtraRef,
        });
        expect(second.cloned).toBe(false);
        expect(second.extra).toBe(first.extra);
        expect(second.extra.media).toBe(clonedMediaRef);
        expect(second.extra.reasoning).toBe('step 1 -> step 2');
        expect(second.extra.reasoning_duration).toBe(950);
        expect(second.extra.token_count).toBe(42);

        // Deleted scalar field on messageExtra is also removed from the synced clone.
        delete messageExtra.token_count;
        const third = syncSwipeExtraForStreamingFrame({
            swipeInfoEntry: { extra: second.extra },
            messageExtra,
            isFinal: false,
            lastSyncedExtraRef: second.nextSyncedExtraRef,
        });
        expect(third.cloned).toBe(false);
        expect(Object.hasOwn(third.extra, 'token_count')).toBe(false);

        // Replacing messageExtra reference triggers a fresh clone.
        const replacedExtra = { ...messageExtra, citations: [{ url: 'https://example.com' }] };
        const fourth = syncSwipeExtraForStreamingFrame({
            swipeInfoEntry: { extra: third.extra },
            messageExtra: replacedExtra,
            isFinal: false,
            lastSyncedExtraRef: third.nextSyncedExtraRef,
        });
        expect(fourth.cloned).toBe(true);
        expect(fourth.extra.citations).toEqual([{ url: 'https://example.com' }]);
        expect(fourth.extra.citations).not.toBe(replacedExtra.citations);

        // Final frame always performs a full deep clone to capture all late metadata.
        replacedExtra.finish_reason = 'stop';
        const finalSync = syncSwipeExtraForStreamingFrame({
            swipeInfoEntry: { extra: fourth.extra },
            messageExtra: replacedExtra,
            isFinal: true,
            lastSyncedExtraRef: fourth.nextSyncedExtraRef,
        });
        expect(finalSync.cloned).toBe(true);
        expect(finalSync.extra).not.toBe(fourth.extra);
        expect(finalSync.extra.finish_reason).toBe('stop');
    });

    test('getSegmenter caches Intl.Segmenter instances per granularity', () => {
        expect(isSegmenterSupported()).toBe(true);
        const wordA = getSegmenter('word');
        const wordB = getSegmenter('word');
        const grapheme = getSegmenter('grapheme');

        expect(wordA).toBe(wordB);
        expect(wordA).not.toBe(grapheme);
        expect(Array.from(wordA.segment('hello world'), s => s.segment)).toEqual(['hello', ' ', 'world']);
    });
});
