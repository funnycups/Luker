/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals';
import lodash from 'lodash';
import { cloneAsJsonWire } from '../public/scripts/util/json-clone.js';
import { areLookupNamesEqual, findCanonicalNameInList } from '../public/scripts/util/lookup-name.js';

globalThis.structuredClone ??= (v) => JSON.parse(JSON.stringify(v));

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadRealJQuery() {
    const jqSource = fs.readFileSync(
        path.resolve(__dirname, '../public/lib/jquery-3.5.1.min.js'),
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
    ensureOpenAIPresetHydrated: jest.fn(async () => null),
};

jest.unstable_mockModule('../public/lib.js', () => ({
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
jest.unstable_mockModule('../public/scripts/utils.js', () => ({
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
jest.unstable_mockModule('../public/script.js', () => ({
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
    koboldai_setting_names: {},
    koboldai_settings: [],
    main_api: 'openai',
    max_context: 4096,
    messageFormatting: jest.fn((s) => s),
    nai_settings: { extensions: {} },
    novelai_setting_names: {},
    novelai_settings: [],
    online_status: 'no_connection',
    renamePresetStateTarget: jest.fn(),
    requestAsyncDiffForNextSettingsSave: jest.fn(),
    saveChatConditional: jest.fn(),
    saveChatDebounced: jest.fn(),
    saveSettings: jest.fn(async () => ({ ok: true, status: 'saved' })),
    saveSettingsDebounced: jest.fn(),
    flushPendingSettingsSave: jest.fn(async () => {}),
    reconcileServerSettingsDelta: jest.fn(),
    substituteParams: (s) => s,
    addCopyToCodeBlocks: jest.fn(),
    syncMesToSwipe: jest.fn(),
    this_chid: undefined,
    updateMessageBlock: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/group-chats.js', () => ({ groups: [], selected_group: null }));
jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    getCurrentLocale: () => 'en',
    t: (strings, ...vals) => Array.isArray(strings) ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '') : String(strings),
    translate: (s) => s,
}));
jest.unstable_mockModule('../public/scripts/instruct-mode.js', () => ({ instruct_presets: [] }));
jest.unstable_mockModule('../public/scripts/kai-settings.js', () => ({
    ensureKoboldPresetHydrated: jest.fn(),
    kai_settings: { extensions: {} },
}));
jest.unstable_mockModule('../public/scripts/nai-settings.js', () => ({
    convertNovelPreset: (x) => x,
    ensureNovelPresetHydrated: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/openai.js', () => ({
    applyPresetBodyChangesToSettings: jest.fn(),
    captureCharacterBoundSettingsSave: jest.fn(),
    chat_completion_sources: {},
    ensureOpenAIPresetHydrated: (...args) => mockState.ensureOpenAIPresetHydrated(...args),
    getActiveCardBoundGhostSnapshot: () => null,
    getChatCompletionModel: jest.fn(),
    getChatCompletionPreset: () => ({}),
    getPresetApplicationPromise: jest.fn(async () => {}),
    isCustomConnectionTransition: () => false,
    maybeApplyCharacterBoundPreset: jest.fn(),
    get oai_settings() { return mockState.oaiSettings; },
    get openai_setting_names() { return mockState.openaiNames; },
    get openai_settings() { return mockState.openaiSettings; },
    persistCapturedCharacterBoundSettings: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/character/presets.js', () => ({
    readCharacterBoundStateRaw: () => null,
    renameCharacterBoundPreset: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/st-context.js', () => ({ getContext: () => ({ characters: [] }) }));
jest.unstable_mockModule('../public/scripts/preset-persistence.js', () => ({
    persistPreset: jest.fn(async () => ({ ok: true, data: { name: 'Saved' } })),
}));
jest.unstable_mockModule('../public/scripts/named-resource-read.js', () => ({
    isSummaryResourceEntry: (entry) => Boolean(entry && typeof entry === 'object' && entry._summary === true),
    readPresetDocument: jest.fn(async () => ({})),
}));
jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    POPUP_RESULT: { AFFIRMATIVE: 1 },
    POPUP_TYPE: { CONFIRM: 2 },
    Popup: { show: { input: jest.fn(), confirm: jest.fn() } },
}));
jest.unstable_mockModule('../public/scripts/power-user.js', () => ({
    context_presets: [],
    getContextSettings: () => ({}),
    performFuzzySearch: jest.fn(),
    power_user: { context: {}, instruct: {}, sysprompt: {}, reasoning: {} },
}));
jest.unstable_mockModule('../public/scripts/sysprompt.js', () => ({
    checkForSystemPromptInInstructTemplate: jest.fn(async () => {}),
    system_prompts: [],
}));
jest.unstable_mockModule('../public/scripts/textgen-settings.js', () => ({
    ensureTextGenPresetHydrated: jest.fn(),
    textgen_types: {},
    textgenerationwebui_preset_names: [],
    textgenerationwebui_presets: [],
    textgenerationwebui_settings: { extensions: {} },
}));
jest.unstable_mockModule('../public/scripts/templates.js', () => ({ renderTemplateAsync: jest.fn() }));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommand.js', () => ({ SlashCommand: { fromProps: () => ({}) } }));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: {},
    SlashCommandArgument: { fromProps: () => ({}) },
    SlashCommandNamedArgument: { fromProps: () => ({}) },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    commonEnumProviders: {},
    enumIcons: {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    SlashCommandEnumValue: class {},
    enumTypes: {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: { addCommandObject: jest.fn() },
}));
jest.unstable_mockModule('../public/scripts/extensions/regex/engine.js', () => ({
    getRegexedString: (s) => s,
    regex_placement: {},
}));
jest.unstable_mockModule('../public/scripts/macros/macro-system.js', () => ({
    MacroCategory: {},
    macros: { register: jest.fn() },
}));
jest.unstable_mockModule('../public/scripts/util/stream-fadein.js', () => ({
    applyStreamFadeIn: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/world-info.js', () => ({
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
let builtinPresetsModule;
const origFetch = globalThis.fetch;

beforeAll(async () => {
    document.body.innerHTML = `
        <select id="select_openai" data-preset-manager-for="openai">
            <option value="0" selected>Active</option>
        </select>
    `;
    builtinPresetsModule = await import('../public/scripts/lib/builtin-presets.js');
    const pmMod = await import('../public/scripts/preset-manager.js');
    ({ getPresetManager } = pmMod);
    await pmMod.initPresetManager();
});

afterEach(() => {
    globalThis.fetch = origFetch;
    builtinPresetsModule.clearBuiltinPresetCache();
    mockState.ensureOpenAIPresetHydrated.mockClear();
    mockState.openaiSettings.splice(0, mockState.openaiSettings.length, { temperature: 0.7 });
    for (const key of Object.keys(mockState.openaiNames)) {
        delete mockState.openaiNames[key];
    }
    mockState.openaiNames.Active = 0;
    document.getElementById('select_openai').innerHTML = '<option value="0" selected>Active</option>';
});

describe('PresetManager built-in preset refs', () => {
    test('hydrates and reads built-in refs on openai while keeping getAllPresets and getPresetList user-only', async () => {
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => ({ temperature: 0.9, stream_openai: false, prompts: [] }),
        }));

        const pm = getPresetManager('openai');
        const allBefore = pm.getAllPresets();

        expect(pm.getCompletionPresetByName(builtinPresetsModule.BUILTIN_PRESET_REFS.pluginOnly)).toBeNull();
        expect(pm.getStoredPreset(builtinPresetsModule.BUILTIN_PRESET_REFS.pluginOnly)).toBeNull();
        expect(() => pm.getCompletionPresetByName('luker:builtin:unknown')).toThrow(/Unknown built-in preset/);
        expect(() => pm.getStoredPreset('luker:builtin:unknown')).toThrow(/Unknown built-in preset/);

        await expect(pm.ensurePresetHydrated(builtinPresetsModule.CURRENT_PRESET_SENTINEL)).resolves.toBeNull();
        await expect(pm.ensurePresetHydrated('luker:builtin:unknown')).rejects.toThrow(/Unknown built-in preset/);

        const hydrated = await pm.ensurePresetHydrated(builtinPresetsModule.BUILTIN_PRESET_REFS.pluginOnly);
        expect(hydrated).toEqual({ temperature: 0.9, stream_openai: false, prompts: [] });
        expect(mockState.ensureOpenAIPresetHydrated).not.toHaveBeenCalled();

        expect(pm.getCompletionPresetByName(builtinPresetsModule.BUILTIN_PRESET_REFS.pluginOnly)).toEqual({
            temperature: 0.9,
            stream_openai: false,
            prompts: [],
        });
        expect(pm.getStoredPreset(builtinPresetsModule.BUILTIN_PRESET_REFS.pluginOnly)).toEqual({
            temperature: 0.9,
            stream_openai: false,
            prompts: [],
        });
        expect(pm.getAllPresets()).toEqual(allBefore);
        expect(Object.keys(pm.getPresetList().preset_names)).not.toContain(builtinPresetsModule.BUILTIN_PRESET_REFS.pluginOnly);
        expect(pm.findPreset(builtinPresetsModule.BUILTIN_PRESET_REFS.pluginOnly)).toBeUndefined();

        // Literal 'plugin-only' must stay distinct and never resolve from built-in cache
        expect(pm.getStoredPreset('plugin-only')).toBeUndefined();
    });

    test('resolves literal "plugin-only" strictly from user presets when present in user library', async () => {
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => ({ temperature: 1.0, stream_openai: false, prompts: [{ identifier: 'main', content: 'builtin' }] }),
        }));
        await builtinPresetsModule.ensureBuiltinPresetLoaded(builtinPresetsModule.BUILTIN_PRESET_REFS.pluginOnly);

        mockState.openaiNames['plugin-only'] = 1;
        mockState.openaiSettings.push({ temperature: 0.25, prompts: [{ identifier: 'main', content: 'user-custom' }] });
        document.getElementById('select_openai').innerHTML = '<option value="0" selected>Active</option><option value="1">plugin-only</option>';

        const pm = getPresetManager('openai');
        expect(pm.getStoredPreset('plugin-only').temperature).toBe(0.25);
        expect(pm.getCompletionPresetByName('plugin-only').temperature).toBe(0.25);
        expect(pm.getStoredPreset(builtinPresetsModule.BUILTIN_PRESET_REFS.pluginOnly).temperature).toBe(1.0);
    });
});
