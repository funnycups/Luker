/** @jest-environment jsdom */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const jqueryElement = {
    append: jest.fn(function () { return this; }),
    children: jest.fn(() => ({ each: jest.fn() })),
    detach: jest.fn(function () { return this; }),
    empty: jest.fn(function () { return this; }),
    find: jest.fn(function () { return this; }),
    on: jest.fn(function () { return this; }),
    prop: jest.fn(function () { return this; }),
    trigger: jest.fn(function () { return this; }),
    val: jest.fn(function () { return this; }),
    toggle: jest.fn(function () { return this; }),
};
globalThis.$ = jest.fn(() => jqueryElement);

const getStoppingStringsMock = jest.fn(() => ['\nUser:', '\nAlice:']);

jest.unstable_mockModule('../public/script.js', () => ({
    abortStatusCheck: { signal: undefined },
    ensureFullSettingsLoaded: jest.fn(),
    event_types: { TEXT_COMPLETION_SETTINGS_READY: 'tc_ready' },
    eventSource: { emit: jest.fn() },
    getRequestHeaders: jest.fn(() => ({})),
    getStoppingStrings: getStoppingStringsMock,
    main_api: 'textgenerationwebui',
    max_context: 4096,
    online_status: 'no_connection',
    resultCheckStatus: jest.fn(),
    saveSettingsDebounced: jest.fn(),
    setGenerationParamsFromPreset: jest.fn(),
    setOnlineStatus: jest.fn(),
    startStatusLoading: jest.fn(),
    substituteParams: (v) => String(v ?? ''),
}));
jest.unstable_mockModule('../public/scripts/power-user.js', () => ({
    MAX_CONTEXT_DEFAULT: 8192,
    MAX_RESPONSE_DEFAULT: 150,
    power_user: {
        request_token_probabilities: false,
        console_log_prompts: false,
    },
    registerDebugFunction: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/tokenizers.js', () => ({
    TOKENIZER_SUPPORTED_KEY: 'supported',
    getEncodingTokenizerType: jest.fn(() => 0),
    getTextTokens: jest.fn((_tok, str) => [String(str).length]),
    getTokenizerBestMatch: jest.fn(() => 0),
    tokenizers: { NONE: 0, NERD: 1, NERD2: 2, LLAMA: 3, LLAMA3: 4 },
}));
jest.unstable_mockModule('../public/scripts/sse-stream.js', () => ({ getEventSourceStream: jest.fn() }));
jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    arraysEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    buildPresetNameIndexMap: jest.fn(() => new Map()),
    getOrderedPresetNames: jest.fn(() => []),
    getSortableDelay: jest.fn(),
    getStringHash: jest.fn(),
    isObject: (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v)),
    onlyUnique: (v, i, arr) => arr.indexOf(v) === i,
    versionCompare: jest.fn(() => 0),
}));
jest.unstable_mockModule('../public/scripts/logit-bias.js', () => ({
    BIAS_CACHE: new Map(),
    createNewLogitBiasEntry: jest.fn(),
    displayLogitBias: jest.fn(),
    getLogitBiasListResult: jest.fn(() => []),
}));
jest.unstable_mockModule('../public/scripts/secrets.js', () => ({
    SECRET_KEYS: {},
    secret_state: {},
    writeSecret: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    t: (strings) => Array.isArray(strings) ? strings[0] : String(strings),
}));
jest.unstable_mockModule('../public/scripts/instruct-mode.js', () => ({
    autoSelectInstructPreset: jest.fn(),
    selectContextPreset: jest.fn(),
    selectInstructPreset: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/chat-templates.js', () => ({
    deriveTemplatesFromChatTemplate: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/samplerSelect.js', () => ({
    getActiveManualApiSamplers: jest.fn(() => []),
    loadApiSelectedSamplers: jest.fn(),
    isSamplerManualPriorityEnabled: jest.fn(() => false),
}));
jest.unstable_mockModule('../public/scripts/textgen-models.js', () => ({
    getCurrentDreamGenModelTokenizer: jest.fn(),
    getCurrentOpenRouterModelTokenizer: jest.fn(),
    loadAphroditeModels: jest.fn(),
    loadDreamGenModels: jest.fn(),
    loadFeatherlessModels: jest.fn(),
    loadGenericModels: jest.fn(),
    loadInfermaticAIModels: jest.fn(),
    loadLlamaCppModels: jest.fn(),
    loadMancerModels: jest.fn(),
    loadOllamaModels: jest.fn(),
    loadOpenRouterModels: jest.fn(),
    loadTabbyModels: jest.fn(),
    loadTogetherAIModels: jest.fn(),
    loadVllmModels: jest.fn(),
    updateOpenRouterProvidersWarning: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/lens-shared/select.js', () => ({
    syncLukerSelect: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/extensions/connection-manager/profile-retry.js', () => ({
    withProfileRetry: async (fn) => await fn(),
}));
jest.unstable_mockModule('../public/scripts/extensions/connection-manager/request-timeout.js', () => ({
    getRequestTimeoutMs: jest.fn(() => 0),
}));

let textgenMod;
let kaiMod;
let naiMod;

beforeAll(async () => {
    textgenMod = await import('../public/scripts/textgen-settings.js');
    kaiMod = await import('../public/scripts/kai-settings.js');
    naiMod = await import('../public/scripts/nai-settings.js');
});

beforeEach(() => {
    getStoppingStringsMock.mockClear();
    textgenMod.textgenerationwebui_banned_in_macros.length = 0;
});

describe('non-OpenAI quiet request isolation', () => {
    test('textgen-settings skips roleplay stopping strings and preserves macro bans on quiet requests', () => {
        const settings = {
            ...textgenMod.textgenerationwebui_settings,
            type: textgenMod.textgen_types.OOBA,
            send_banned_tokens: true,
            banned_tokens: '',
            global_banned_tokens: '',
        };
        textgenMod.textgenerationwebui_banned_in_macros.push('"forbidden_word"');

        // Quiet request without customStoppingStrings gets empty stop lists and does NOT drain macro bans
        const quietParams = textgenMod.createTextGenGenerationData(settings, 'llama', 'prompt', 64, false, false, null, 'quiet');
        expect(quietParams.stopping_strings).toEqual([]);
        expect(quietParams.stop).toEqual([]);
        expect(quietParams.banned_strings).toEqual([]);
        expect(getStoppingStringsMock).not.toHaveBeenCalled();
        expect(textgenMod.textgenerationwebui_banned_in_macros).toEqual(['"forbidden_word"']);

        // Quiet request with explicit customStoppingStrings uses caller-provided stops
        const quietCustom = textgenMod.createTextGenGenerationData(settings, 'llama', 'prompt', 64, false, false, null, 'quiet', {
            customStoppingStrings: ['</json>'],
        });
        expect(quietCustom.stopping_strings).toEqual(['</json>']);
        expect(quietCustom.stop).toEqual(['</json>']);
        expect(textgenMod.textgenerationwebui_banned_in_macros).toEqual(['"forbidden_word"']);

        // Main-chat normal request injects main stopping strings AND consumes macro bans
        const normalParams = textgenMod.createTextGenGenerationData(settings, 'llama', 'prompt', 64, false, false, null, 'normal');
        expect(normalParams.stopping_strings).toEqual(['\nUser:', '\nAlice:']);
        expect(normalParams.stop).toEqual(['\nUser:', '\nAlice:']);
        expect(normalParams.banned_strings).toEqual(['forbidden_word']);
        expect(textgenMod.textgenerationwebui_banned_in_macros).toEqual([]);
    });

    test('kai-settings omits main stopping strings on quiet requests unless customStoppingStrings is provided', () => {
        kaiMod.kai_flags.can_use_stop_sequence = true;

        const quietData = kaiMod.getKoboldGenerationData('prompt', {}, 64, 2048, false, 'quiet');
        expect(quietData.stop_sequence).toEqual([]);
        expect(getStoppingStringsMock).not.toHaveBeenCalled();

        const quietCustom = kaiMod.getKoboldGenerationData('prompt', {}, 64, 2048, false, 'quiet', {
            customStoppingStrings: ['END'],
        });
        expect(quietCustom.stop_sequence).toEqual(['END']);

        const normalData = kaiMod.getKoboldGenerationData('prompt', {}, 64, 2048, false, 'normal');
        expect(normalData.stop_sequence).toEqual(['\nUser:', '\nAlice:']);
    });

    test('nai-settings omits main stopping strings on quiet requests unless customStoppingStrings is provided', () => {
        naiMod.nai_settings.model_novel = 'kayra-v1';

        const quietData = naiMod.getNovelGenerationData('prompt', {}, 64, false, false, null, 'quiet');
        expect(quietData.stop_sequences).toEqual([]);
        expect(getStoppingStringsMock).not.toHaveBeenCalled();

        const quietCustom = naiMod.getNovelGenerationData('prompt', {}, 64, false, false, null, 'quiet', {
            customStoppingStrings: ['DONE'],
        });
        expect(quietCustom.stop_sequences).toEqual([[4]]);

        const normalData = naiMod.getNovelGenerationData('prompt', {}, 64, false, false, null, 'normal');
        expect(normalData.stop_sequences).toEqual([[6], [7]]);
    });
});
