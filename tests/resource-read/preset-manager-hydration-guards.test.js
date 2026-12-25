/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals';
import lodash from 'lodash';
import { cloneAsJsonWire } from '../../public/scripts/util/json-clone.js';
import { areLookupNamesEqual, findCanonicalNameInList } from '../../public/scripts/util/lookup-name.js';
import { getTrackedPresetApplicationPromise, trackPresetApplication } from '../../public/scripts/util/preset-hydration.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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
globalThis.toastr = {
    info: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
};

const mockState = {
    oaiSettings: { extensions: {} },
    openaiSettings: [{ temperature: 0.7 }],
    openaiNames: { Active: 0 },
    koboldSettings: [null],
    koboldNames: { KoboldCold: 0 },
    novelSettings: [null],
    novelNames: { NovelCold: 0 },
    textgenPresets: [null],
    textgenNames: ['TextGenCold'],
    contextPresets: [{ name: 'ContextCold', _summary: true }],
    instructPresets: [{ name: 'InstructCold', _summary: true }],
    systemPrompts: [{ name: 'SysCold', _summary: true }],
    reasoningTemplates: [
        { name: 'Think XML', prefix: '<think>', suffix: '</think>', separator: '\n' },
        { name: 'DeepSeek', _summary: true },
    ],
    persistPreset: jest.fn(async () => ({ ok: true, data: { name: 'Saved' } })),
    saveSettings: jest.fn(async () => ({
        ok: true,
        status: 'saved',
        payload: { oai_settings: mockState.oaiSettings },
    })),
    readPresetDocument: jest.fn(async () => ({ prefix: '<ds>', suffix: '</ds>', separator: '\n' })),
    getPresetApplicationPromise: jest.fn(async () => {}),
};

jest.unstable_mockModule('../../public/lib.js', () => ({
    default: {},
    lodash,
    Fuse: class {},
    DOMPurify: { sanitize: (s) => String(s ?? '') },
    hljs: {},
    localforage: {},
    Handlebars: {},
    css: {},
    Bowser: { parse: () => ({ browser: {}, os: {}, platform: {} }) },
    DiffMatchPatch: class {},
    SVGInject: () => {},
    showdown: {},
    moment: () => ({}),
    seedrandom: () => Math.random,
    Popper: {},
    droll: {},
    morphdom: () => {},
    slideToggle: () => {},
    chalk: {},
    yaml: {},
    chevrotain: {},
    gzipSync: () => new Uint8Array(),
    gzip: () => {},
    sha256: () => '',
}));
jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    areLookupNamesEqual,
    copyText: jest.fn(),
    download: jest.fn(),
    ensurePlainObject: (val) => (val && typeof val === 'object' && !Array.isArray(val) ? val : {}),
    equalsIgnoreCaseAndAccents: (a, b) => areLookupNamesEqual(a, b, { caseInsensitive: true }),
    escapeRegex: (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    findCanonicalNameInList,
    getSanitizedFilename: (s) => String(s),
    isFalseBoolean: () => false,
    isTrueBoolean: (v) => v === true || v === 'true',
    parseJsonFile: jest.fn(),
    setDatasetProperty: jest.fn(),
    stringToRange: jest.fn(),
    trimSpaces: (s) => String(s).trim(),
    waitUntilCondition: jest.fn(),
}));
jest.unstable_mockModule('../../public/script.js', () => ({
    amount_gen: 120,
    buildObjectPatchOperationsAsync: jest.fn(async () => []),
    characters: [],
    chat: [],
    cloneAsJsonWire,
    closeMessageEditor: jest.fn(),
    eventSource: { emit: jest.fn(async () => {}), on: jest.fn() },
    event_types: { PRESET_CHANGED: 'preset_changed', CHAT_CHANGED: 'chat_id_changed' },
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    invalidatePresetStateCache: jest.fn(async () => {}),
    koboldai_setting_names: mockState.koboldNames,
    koboldai_settings: mockState.koboldSettings,
    main_api: 'openai',
    max_context: 4096,
    messageFormatting: jest.fn((s) => s),
    nai_settings: { extensions: {} },
    novelai_setting_names: mockState.novelNames,
    novelai_settings: mockState.novelSettings,
    online_status: 'no_connection',
    renamePresetStateTarget: jest.fn(),
    requestAsyncDiffForNextSettingsSave: jest.fn(),
    saveChatConditional: jest.fn(),
    saveChatDebounced: jest.fn(),
    saveSettings: (...args) => mockState.saveSettings(...args),
    saveSettingsDebounced: jest.fn(),
    flushPendingSettingsSave: jest.fn(async () => {}),
    reconcileServerSettingsDelta: jest.fn(),
    substituteParams: (s) => s,
    addCopyToCodeBlocks: jest.fn(),
    syncMesToSwipe: jest.fn(),
    this_chid: undefined,
    updateMessageBlock: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/group-chats.js', () => ({ groups: [], selected_group: null }));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    getCurrentLocale: () => 'en',
    t: (strings, ...vals) => Array.isArray(strings) ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '') : String(strings),
    translate: (s) => s,
}));
jest.unstable_mockModule('../../public/scripts/instruct-mode.js', () => ({ instruct_presets: mockState.instructPresets }));
jest.unstable_mockModule('../../public/scripts/kai-settings.js', () => ({
    ensureKoboldPresetHydrated: jest.fn(),
    kai_settings: { extensions: {} },
}));
jest.unstable_mockModule('../../public/scripts/nai-settings.js', () => ({
    convertNovelPreset: (x) => x,
    ensureNovelPresetHydrated: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    applyPresetBodyChangesToSettings: jest.fn(),
    captureCharacterBoundSettingsSave: jest.fn(),
    chat_completion_sources: {},
    ensureOpenAIPresetHydrated: jest.fn(),
    getActiveCardBoundGhostSnapshot: () => null,
    getChatCompletionModel: jest.fn(),
    getChatCompletionPreset: () => ({}),
    getPresetApplicationPromise: () => mockState.getPresetApplicationPromise(),
    isCustomConnectionTransition: () => false,
    maybeApplyCharacterBoundPreset: jest.fn(),
    oai_settings: mockState.oaiSettings,
    openai_setting_names: mockState.openaiNames,
    openai_settings: mockState.openaiSettings,
    persistCapturedCharacterBoundSettings: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/character/presets.js', () => ({
    readCharacterBoundStateRaw: () => null,
    renameCharacterBoundPreset: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/st-context.js', () => ({ getContext: () => ({ characters: [] }) }));
jest.unstable_mockModule('../../public/scripts/preset-persistence.js', () => ({
    persistPreset: (...args) => mockState.persistPreset(...args),
}));
jest.unstable_mockModule('../../public/scripts/named-resource-read.js', () => ({
    isSummaryResourceEntry: (entry) => Boolean(entry && typeof entry === 'object' && entry._summary === true),
    readPresetDocument: (...args) => mockState.readPresetDocument(...args),
}));
jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    POPUP_RESULT: { AFFIRMATIVE: 1 },
    POPUP_TYPE: { CONFIRM: 2 },
    Popup: { show: { input: jest.fn(), confirm: jest.fn() } },
}));
jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    context_presets: mockState.contextPresets,
    getContextSettings: () => ({}),
    performFuzzySearch: jest.fn(),
    power_user: {
        context: { preset: '' },
        instruct: { preset: '' },
        sysprompt: { name: '' },
        reasoning: { name: 'Think XML', prefix: '<think>', suffix: '</think>', separator: '\n' },
    },
}));
jest.unstable_mockModule('../../public/scripts/sysprompt.js', () => ({
    checkForSystemPromptInInstructTemplate: jest.fn(async () => {}),
    system_prompts: mockState.systemPrompts,
}));
jest.unstable_mockModule('../../public/scripts/textgen-settings.js', () => ({
    ensureTextGenPresetHydrated: jest.fn(),
    textgen_types: {},
    textgenerationwebui_preset_names: mockState.textgenNames,
    textgenerationwebui_presets: mockState.textgenPresets,
    textgenerationwebui_settings: { extensions: {} },
}));
jest.unstable_mockModule('../../public/scripts/templates.js', () => ({ renderTemplateAsync: jest.fn() }));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommand.js', () => ({ SlashCommand: { fromProps: () => ({}) } }));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: {},
    SlashCommandArgument: { fromProps: () => ({}) },
    SlashCommandNamedArgument: { fromProps: () => ({}) },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    commonEnumProviders: {},
    enumIcons: {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    SlashCommandEnumValue: class {},
    enumTypes: {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: { addCommandObject: jest.fn() },
}));
jest.unstable_mockModule('../../public/scripts/extensions/regex/engine.js', () => ({
    getRegexedString: (s) => s,
    regex_placement: {},
}));
jest.unstable_mockModule('../../public/scripts/macros/macro-system.js', () => ({
    MacroCategory: {},
    macros: { register: jest.fn() },
}));
jest.unstable_mockModule('../../public/scripts/util/stream-fadein.js', () => ({
    applyStreamFadeIn: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/world-info.js', () => ({
    PRESET_LINKED_LOREBOOK_KEY: 'world_info',
    createPresetLinkedLorebookPayload: jest.fn(),
    getPresetLinkedLorebookFromExtensions: jest.fn(),
    importPresetLinkedLorebookPayload: jest.fn(),
    loadWorldInfo: jest.fn(),
    maybeDeleteLinkedLorebookForPresetDeletion: jest.fn(),
    updateWorldInfoList: jest.fn(),
    world_names: [],
}));

let getPresetManager;
let reasoningModule;

const ALL_APIS = ['openai', 'kobold', 'novel', 'textgenerationwebui', 'context', 'instruct', 'sysprompt', 'reasoning'];

beforeAll(async () => {
    document.body.innerHTML = ALL_APIS.map((apiId) => `
        <select id="select_${apiId}" data-preset-manager-for="${apiId}">
            <option value="0" selected>Active</option>
            <option value="ColdTarget">ColdTarget</option>
            <option value="Think XML">Think XML</option>
            <option value="DeepSeek">DeepSeek</option>
        </select>
    `).join('');

    reasoningModule = await import('../../public/scripts/reasoning.js');
    reasoningModule.reasoning_templates.splice(0, reasoningModule.reasoning_templates.length, ...mockState.reasoningTemplates);
    const pmMod = await import('../../public/scripts/preset-manager.js');
    ({ getPresetManager } = pmMod);
    await pmMod.initPresetManager();
});

afterEach(() => {
    for (const apiId of ALL_APIS) {
        globalThis.$(`#select_${apiId}`).off('change.testHydration');
    }
    mockState.persistPreset.mockClear();
    mockState.readPresetDocument.mockClear();
    mockState.saveSettings.mockClear();
});

describe('PresetManager lazy hydration guards and selectPreset awaits', () => {
    test.each(['kobold', 'koboldhorde', 'novel', 'textgenerationwebui', 'context', 'instruct', 'sysprompt', 'reasoning'])(
        'selectPreset awaits tracked async hydration for %s',
        async (apiId) => {
            const normalized = apiId === 'koboldhorde' ? 'kobold' : apiId;
            const pm = getPresetManager(apiId);
            expect(pm).toBeTruthy();
            let hydrated = false;
            let release;
            const gate = new Promise((r) => { release = r; });

            globalThis.$(`#select_${normalized}`).on('change.testHydration', () => {
                trackPresetApplication(normalized, gate.then(() => {
                    hydrated = true;
                }));
            });

            let resolved = false;
            const pending = pm.selectPreset('ColdTarget').then(() => { resolved = true; });
            await Promise.resolve();
            await Promise.resolve();
            expect(resolved).toBe(false);
            expect(hydrated).toBe(false);

            release();
            await pending;
            expect(resolved).toBe(true);
            expect(hydrated).toBe(true);
            await expect(getTrackedPresetApplicationPromise(apiId)).resolves.toBeUndefined();
        },
    );

    test('savePreset rejects unhydrated _summary stubs before touching persistence', async () => {
        const pm = getPresetManager('context');
        await expect(pm.savePreset('ContextCold', { name: 'ContextCold', _summary: true }))
            .rejects.toThrow(/summary|hydrated/i);
        expect(mockState.persistPreset).not.toHaveBeenCalled();
    });

    test('readPresetExtensionField returns null instead of empty object for unhydrated _summary stubs', () => {
        globalThis.$('#select_reasoning').val('Think XML');
        const pm = getPresetManager('reasoning');
        expect(pm.readPresetExtensionField({ name: 'DeepSeek', path: '' })).toBeNull();
        expect(pm.readPresetExtensionField({ name: 'DeepSeek', path: 'custom.flag' })).toBeNull();
    });

    test('getReasoningTemplateByName rejects unhydrated summary stubs and returns full template after ensureAllReasoningTemplatesHydrated', async () => {
        reasoningModule.reasoning_templates.splice(
            0,
            reasoningModule.reasoning_templates.length,
            { name: 'Think XML', prefix: '<think>', suffix: '</think>', separator: '\n' },
            { name: 'DeepSeek', _summary: true },
        );

        expect(() => reasoningModule.getReasoningTemplateByName('DeepSeek')).toThrow(/not hydrated/i);
        expect(reasoningModule.getReasoningTemplateByName('Think XML')).toEqual({
            name: 'Think XML',
            prefix: '<think>',
            suffix: '</think>',
            separator: '\n',
        });

        await reasoningModule.ensureAllReasoningTemplatesHydrated({ concurrency: 2 });

        expect(mockState.readPresetDocument).toHaveBeenCalledTimes(1);
        expect(mockState.readPresetDocument).toHaveBeenCalledWith('reasoning', 'DeepSeek', expect.any(Object));
        expect(reasoningModule.getReasoningTemplateByName('DeepSeek')).toEqual({
            name: 'DeepSeek',
            prefix: '<ds>',
            suffix: '</ds>',
            separator: '\n',
        });
    });
});

describe('PresetManager.writePresetExtensionField', () => {
    test('accepts reactive Proxy values without DataCloneError and detaches stored wire copies', async () => {
        globalThis.$('#select_openai').val('0');
        mockState.oaiSettings.extensions = {};
        mockState.openaiSettings[0] = { temperature: 0.7, extensions: {} };
        mockState.saveSettings.mockImplementation(async () => ({
            ok: true,
            status: 'saved',
            payload: { oai_settings: cloneAsJsonWire(mockState.oaiSettings) },
        }));
        mockState.persistPreset.mockImplementation(async ({ name }) => ({ ok: true, data: { name } }));

        const rawTarget = { enabled: true, items: ['a', 'b'] };
        const reactiveProxy = new Proxy(rawTarget, {});
        const pm = getPresetManager('openai');

        await pm.writePresetExtensionField({ name: 'Active', path: 'ext.state', value: reactiveProxy });

        rawTarget.items.push('mutated-after-write');
        expect(mockState.oaiSettings.extensions.ext.state).toEqual({ enabled: true, items: ['a', 'b'] });
        expect(mockState.openaiSettings[0].extensions.ext.state).toEqual({ enabled: true, items: ['a', 'b'] });
    });

    test('accepts deferred saveSettings outcomes without rolling back or throwing while still rejecting failed saves', async () => {
        globalThis.$('#select_openai').val('0');
        mockState.oaiSettings.extensions = { existing: 1 };
        mockState.openaiSettings[0] = { temperature: 0.7, extensions: { existing: 1 } };
        mockState.saveSettings.mockResolvedValueOnce({
            ok: false,
            status: 'deferred',
            reason: 'temporary_response_length',
        });
        mockState.persistPreset.mockImplementation(async ({ name }) => ({ ok: true, data: { name } }));

        const pm = getPresetManager('openai');
        await pm.writePresetExtensionField({ name: 'Active', path: 'ext.flag', value: true });

        expect(mockState.oaiSettings.extensions).toEqual({ existing: 1, ext: { flag: true } });
        expect(mockState.openaiSettings[0].extensions).toEqual({ existing: 1, ext: { flag: true } });
        expect(mockState.persistPreset).toHaveBeenCalledTimes(1);

        // Real save failure must still roll back settings.extensions and throw.
        mockState.saveSettings.mockResolvedValueOnce({ ok: false, status: 'failed', error: 'HTTP 500' });
        await expect(pm.writePresetExtensionField({ name: 'Active', path: 'ext.flag', value: false }))
            .rejects.toThrow(/could not be saved/i);
        expect(mockState.oaiSettings.extensions).toEqual({ existing: 1, ext: { flag: true } });
    });
});
