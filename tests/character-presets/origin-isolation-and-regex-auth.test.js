/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import lodash from 'lodash';
import { cloneAsJsonWire } from '../../public/scripts/util/json-clone.js';
import { areLookupNamesEqual, findCanonicalNameInList } from '../../public/scripts/util/lookup-name.js';
import { encodeCardBoundOptionValue } from '../../public/scripts/lib/preset-ref-codec.js';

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

const cardBody = {
    temperature: 0.21,
    extensions: {
        custom_ext: { source: 'card' },
        regex_scripts: [{ id: 'card-rx-1', scriptName: 'CardRx', findRegex: 'a', replaceString: 'b', placement: [2] }],
    },
};
const globalBody = {
    temperature: 0.88,
    extensions: {
        custom_ext: { source: 'global' },
        regex_scripts: [{ id: 'global-rx-1', scriptName: 'GlobalRx', findRegex: 'x', replaceString: 'y', placement: [2] }],
    },
};

const characterAlice = {
    avatar: 'Alice.png',
    name: 'Alice',
    data: {
        extensions: {
            luker: {
                chat_completion_preset: {
                    presets: [
                        { name: 'Shared', preset: structuredClone(cardBody) },
                        { name: 'CardOnly', preset: { temperature: 0.33, extensions: { custom_ext: { source: 'card-only' } } } },
                    ],
                    defaultPresetName: 'Shared',
                },
            },
        },
    },
};

const mockState = {
    characters: [characterAlice],
    thisChid: 0,
    oaiSettings: {
        preset_settings_openai: 'Shared',
        extensions: structuredClone(cardBody.extensions),
    },
    openaiSettings: [structuredClone(globalBody)],
    openaiNames: { Shared: 0 },
    ghostActive: true,
    ghostName: 'Shared',
    ghostAvatar: 'Alice.png',
    ghostBody: structuredClone(cardBody),
    persistPreset: jest.fn(async ({ name }) => ({ ok: true, data: { name } })),
    deletePresetsBatch: jest.fn(async ({ names }) => ({
        ok: true,
        isReadOnly: false,
        deleted: names,
        failed: [],
        undoToken: null,
    })),
    downloadTextFilesAsZip: jest.fn(async () => {}),
    ensureOpenAIPresetHydrated: jest.fn(async (name) => {
        const idx = mockState.openaiNames[name];
        if (idx !== undefined && !mockState.openaiSettings[idx]) {
            mockState.openaiSettings[idx] = structuredClone(globalBody);
        }
        return idx !== undefined ? mockState.openaiSettings[idx] : null;
    }),
    saveSettings: jest.fn(async () => ({
        ok: true,
        status: 'saved',
        payload: { oai_settings: mockState.oaiSettings },
    })),
    writeExtensionField: jest.fn(async (id, ns, updater) => {
        const c = mockState.characters[id];
        if (!c) return false;
        const next = typeof updater === 'function'
            ? await updater(structuredClone(c.data.extensions[ns]))
            : updater;
        c.data.extensions[ns] = next;
        return true;
    }),
    popupConfirmResult: true,
    readPresetDocument: jest.fn(async () => structuredClone(globalBody)),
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
    get characters() { return mockState.characters; },
    chat: [],
    cloneAsJsonWire,
    closeMessageEditor: jest.fn(),
    eventSource: { emit: jest.fn(async () => {}), on: jest.fn() },
    event_types: { PRESET_CHANGED: 'preset_changed', CHAT_CHANGED: 'chat_id_changed', PRESET_DELETED: 'preset_deleted' },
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
    saveSettings: (...args) => mockState.saveSettings(...args),
    saveSettingsDebounced: jest.fn(),
    flushPendingSettingsSave: jest.fn(async () => {}),
    reconcileServerSettingsDelta: jest.fn(),
    substituteParams: (s) => s,
    addCopyToCodeBlocks: jest.fn(),
    syncMesToSwipe: jest.fn(),
    get this_chid() { return mockState.thisChid; },
    updateMessageBlock: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/group-chats.js', () => ({ groups: [], selected_group: null }));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    getCurrentLocale: () => 'en',
    t: (strings, ...vals) => Array.isArray(strings) ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '') : String(strings),
    translate: (s) => s,
}));
jest.unstable_mockModule('../../public/scripts/instruct-mode.js', () => ({ instruct_presets: [] }));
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
    captureCharacterBoundSettingsSave: jest.fn(() => null),
    chat_completion_sources: {},
    ensureOpenAIPresetHydrated: (...args) => mockState.ensureOpenAIPresetHydrated(...args),
    getActiveCardBoundGhostSnapshot: () => (mockState.ghostActive
        ? {
            name: mockState.ghostName,
            ghostValue: encodeCardBoundOptionValue(mockState.ghostAvatar, mockState.ghostName),
            body: mockState.ghostBody,
        }
        : null),
    getChatCompletionModel: jest.fn(),
    getChatCompletionPreset: () => ({}),
    getPresetApplicationPromise: () => Promise.resolve(),
    isCustomConnectionTransition: () => false,
    maybeApplyCharacterBoundPreset: jest.fn(),
    oai_settings: mockState.oaiSettings,
    openai_setting_names: mockState.openaiNames,
    openai_settings: mockState.openaiSettings,
    persistCapturedCharacterBoundSettings: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/character/presets.js', () => ({
    readCharacterBoundStateRaw: (char) => char?.data?.extensions?.luker?.chat_completion_preset ?? { presets: [], defaultPresetName: null },
    renameCharacterBoundPreset: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/st-context.js', () => ({
    getContext: () => ({
        characters: mockState.characters,
        writeExtensionField: mockState.writeExtensionField,
    }),
}));
jest.unstable_mockModule('../../public/scripts/preset-persistence.js', () => ({
    persistPreset: (...args) => mockState.persistPreset(...args),
}));
jest.unstable_mockModule('../../public/scripts/presets/batch-delete-client.js', () => ({
    deletePresetsBatch: (...args) => mockState.deletePresetsBatch(...args),
}));
jest.unstable_mockModule('../../public/scripts/zip-export.js', () => ({
    downloadTextFilesAsZip: (...args) => mockState.downloadTextFilesAsZip(...args),
}));
jest.unstable_mockModule('../../public/scripts/named-resource-read.js', () => ({
    isSummaryResourceEntry: (entry) => Boolean(entry && typeof entry === 'object' && entry._summary === true),
    readPresetDocument: (...args) => mockState.readPresetDocument(...args),
}));
jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    POPUP_RESULT: { AFFIRMATIVE: 1 },
    POPUP_TYPE: { CONFIRM: 2 },
    Popup: {
        show: {
            input: jest.fn(),
            confirm: jest.fn(async () => mockState.popupConfirmResult),
        },
    },
}));
jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    context_presets: [],
    getContextSettings: () => ({}),
    performFuzzySearch: jest.fn(),
    power_user: {
        context: { preset: '' },
        instruct: { preset: '' },
        sysprompt: { name: '' },
        reasoning: { name: '' },
    },
}));
jest.unstable_mockModule('../../public/scripts/sysprompt.js', () => ({
    checkForSystemPromptInInstructTemplate: jest.fn(async () => {}),
    system_prompts: [],
}));
jest.unstable_mockModule('../../public/scripts/textgen-settings.js', () => ({
    ensureTextGenPresetHydrated: jest.fn(),
    textgen_types: {},
    textgenerationwebui_preset_names: [],
    textgenerationwebui_presets: [],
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
let createRegexEngine;

function renderOpenAiSelect({ cardSelected = true } = {}) {
    const ghostVal = encodeCardBoundOptionValue('Alice.png', 'Shared');
    const cardOnlyVal = encodeCardBoundOptionValue('Alice.png', 'CardOnly');
    const sel = document.getElementById('settings_preset_openai');
    sel.innerHTML = `
        <optgroup label="Card-bound" data-luker-card-bound="1">
            <option value="${ghostVal}" data-luker-char-bound="1" ${cardSelected ? 'selected' : ''}>Shared</option>
            <option value="${cardOnlyVal}" data-luker-char-bound="1">CardOnly</option>
        </optgroup>
        <option value="0" ${cardSelected ? '' : 'selected'}>Shared</option>
    `;
    sel.value = cardSelected ? ghostVal : '0';
}

beforeAll(async () => {
    document.body.innerHTML = `
        <select id="settings_preset_openai" data-preset-manager-for="openai"></select>
    `;
    renderOpenAiSelect({ cardSelected: true });
    const pmMod = await import('../../public/scripts/preset-manager.js');
    ({ getPresetManager } = pmMod);
    await pmMod.initPresetManager();

    const regexCore = await import('../../public/scripts/extensions/regex/engine-core.js');
    ({ createRegexEngine } = regexCore);
});

beforeEach(() => {
    mockState.openaiSettings.length = 0;
    mockState.openaiSettings.push(structuredClone(globalBody));
    for (const k of Object.keys(mockState.openaiNames)) delete mockState.openaiNames[k];
    mockState.openaiNames.Shared = 0;
    mockState.ghostActive = true;
    mockState.ghostName = 'Shared';
    mockState.ghostAvatar = 'Alice.png';
    mockState.ghostBody = structuredClone(cardBody);
    mockState.oaiSettings.preset_settings_openai = 'Shared';
    mockState.oaiSettings.extensions = structuredClone(cardBody.extensions);
    characterAlice.data.extensions.luker.chat_completion_preset = {
        presets: [
            { name: 'Shared', preset: structuredClone(cardBody) },
            { name: 'CardOnly', preset: { temperature: 0.33, extensions: { custom_ext: { source: 'card-only' } } } },
        ],
        defaultPresetName: 'Shared',
    };
    renderOpenAiSelect({ cardSelected: true });
    mockState.persistPreset.mockClear();
    mockState.deletePresetsBatch.mockClear();
    mockState.downloadTextFilesAsZip.mockClear();
    mockState.ensureOpenAIPresetHydrated.mockClear();
    mockState.saveSettings.mockClear();
    mockState.writeExtensionField.mockClear();
    mockState.popupConfirmResult = true;
});

describe('2.1 PresetManager origin isolation when same-name card-bound ghost is active', () => {
    test('getStoredPreset returns the global preset body rather than the active card-bound ghost', () => {
        const pm = getPresetManager('openai');
        const stored = pm.getStoredPreset('Shared');
        expect(stored.temperature).toBe(0.88);
        expect(stored.extensions.custom_ext.source).toBe('global');
        expect(pm.getStoredPreset('CardOnly')).toBeUndefined();
    });

    test('exportPresetsAsZip hydrates and exports the global preset instead of the colliding card-bound ghost', async () => {
        mockState.openaiSettings[0] = null;
        const pm = getPresetManager('openai');
        await pm.exportPresetsAsZip(['Shared']);

        expect(mockState.ensureOpenAIPresetHydrated).toHaveBeenCalledWith('Shared', { signal: undefined });
        expect(mockState.downloadTextFilesAsZip).toHaveBeenCalledTimes(1);
        const [files] = mockState.downloadTextFilesAsZip.mock.calls[0];
        expect(files).toHaveLength(1);
        const exported = JSON.parse(files[0].content);
        expect(exported.temperature).toBe(0.88);
        expect(exported.extensions.custom_ext.source).toBe('global');
    });

    test('findPreset targets the global option rather than the prepended card-bound ghost option', () => {
        const pm = getPresetManager('openai');
        expect(pm.findPreset('Shared')).toBe('0');
        expect(pm.findPreset('CardOnly')).toBeUndefined();
    });

    test('deletePresetInteractive and deletePresetsInteractive delete colliding global presets, while toolbar delete refuses active card-bound', async () => {
        const pm = getPresetManager('openai');

        // Toolbar delete with no explicit name while card-bound option is selected must refuse.
        const toolbarDeleted = await pm.deletePresetInteractive();
        expect(toolbarDeleted).toBe(false);
        expect(mockState.deletePresetsBatch).not.toHaveBeenCalled();

        // Explicit global preset delete by name (e.g. from dropdown item or bulk delete) must succeed.
        const explicitDeleted = await pm.deletePresetInteractive('Shared');
        expect(explicitDeleted).toBe(true);
        expect(mockState.deletePresetsBatch).toHaveBeenCalledWith(expect.objectContaining({
            apiId: 'openai',
            names: ['Shared'],
        }));

        // Re-populate and verify bulk delete also works on colliding global names.
        mockState.openaiSettings[0] = structuredClone(globalBody);
        mockState.openaiNames.Shared = 0;
        renderOpenAiSelect({ cardSelected: true });
        mockState.deletePresetsBatch.mockClear();

        const bulkDeleted = await pm.deletePresetsInteractive(['Shared']);
        expect(bulkDeleted).toBe(true);
        expect(mockState.deletePresetsBatch).toHaveBeenCalledWith(expect.objectContaining({
            apiId: 'openai',
            names: ['Shared'],
        }));
    });

    test('readPresetExtensionField and writePresetExtensionField isolate global origin from active card-bound ghost', async () => {
        const pm = getPresetManager('openai');

        expect(pm.readPresetExtensionField({
            name: 'Shared',
            path: 'custom_ext.source',
            origin: { kind: 'global' },
        })).toBe('global');

        expect(pm.readPresetExtensionField({
            name: 'CardOnly',
            path: 'custom_ext.source',
            origin: { kind: 'character', avatar: 'Alice.png' },
        })).toBe('card-only');

        // Writing to global 'Shared' while card-bound 'Shared' is active must persist global only and leave oai_settings untouched.
        await pm.writePresetExtensionField({
            name: 'Shared',
            path: 'custom_ext.updated',
            value: 'global-write',
            origin: { kind: 'global' },
        });
        expect(mockState.persistPreset).toHaveBeenCalledTimes(1);
        expect(mockState.openaiSettings[0].extensions.custom_ext.updated).toBe('global-write');
        expect(mockState.oaiSettings.extensions.custom_ext.updated).toBeUndefined();
        expect(mockState.writeExtensionField).not.toHaveBeenCalled();

        // Writing to inactive card-bound 'CardOnly' must update the character card only without touching global or oai_settings.
        mockState.persistPreset.mockClear();
        await pm.writePresetExtensionField({
            name: 'CardOnly',
            path: 'custom_ext.updated',
            value: 'card-only-write',
            origin: { kind: 'character', avatar: 'Alice.png' },
        });
        expect(mockState.persistPreset).not.toHaveBeenCalled();
        expect(mockState.writeExtensionField).toHaveBeenCalledTimes(1);
        const updatedSlot = characterAlice.data.extensions.luker.chat_completion_preset.presets.find(p => p.name === 'CardOnly');
        expect(updatedSlot.preset.extensions.custom_ext.updated).toBe('card-only-write');
        expect(mockState.oaiSettings.extensions.custom_ext.updated).toBeUndefined();
    });
});

describe('2.1 Regex preset security authorization isolates card-bound presets from global allowlist', () => {
    test('authorizing global Default does not authorize a card-bound preset named Default', () => {
        const pm = getPresetManager('openai');
        const extensionSettings = {
            disabledExtensions: [],
            regex: [],
            character_allowed_regex: [],
            preset_allowed_regex: {
                openai: ['Shared'],
            },
        };

        const engine = createRegexEngine({
            getCharacters: () => mockState.characters,
            getThisChid: () => 0,
            getExtensionSettings: () => extensionSettings,
            saveSettingsDebounced: jest.fn(),
            substituteParams: (s) => s,
            substituteParamsExtended: (s) => s,
            writeExtensionField: mockState.writeExtensionField,
            getPresetManager: () => pm,
            regexFromString: (s) => new RegExp(s),
            isRegexScriptPaused: () => false,
            recordRegexExecution: jest.fn(),
            resetRegexScriptState: jest.fn(),
        });

        // Active selection is card-bound Alice.png::Shared, while only global 'Shared' is authorized.
        expect(engine.isPresetScriptsAllowed('openai', 'Shared', { kind: 'global' })).toBe(true);
        expect(engine.isPresetScriptsAllowed('openai', 'Shared', { kind: 'character', avatar: 'Alice.png' })).toBe(false);
        expect(engine.getScriptsByType(engine.SCRIPT_TYPES.PRESET, { allowedOnly: true })).toEqual([]);

        const capturedCard = engine.captureRegexScripts({
            includeCharacter: false,
            preset: {
                apiId: 'openai',
                name: 'Shared',
                origin: { kind: 'character', avatar: 'Alice.png' },
                settings: cardBody,
            },
        });
        expect(capturedCard).toEqual([]);

        // Authorizing Alice.png::Shared allows Alice's card-bound preset, but NOT Bob.png::Shared.
        engine.allowPresetScripts('openai', 'Shared', { kind: 'character', avatar: 'Alice.png' });
        expect(engine.isPresetScriptsAllowed('openai', 'Shared', { kind: 'character', avatar: 'Alice.png' })).toBe(true);
        expect(engine.isPresetScriptsAllowed('openai', 'Shared', { kind: 'character', avatar: 'Bob.png' })).toBe(false);
        expect(engine.getScriptsByType(engine.SCRIPT_TYPES.PRESET, { allowedOnly: true }).map(s => s.id)).toEqual(['card-rx-1']);

        const capturedAllowedCard = engine.captureRegexScripts({
            includeCharacter: false,
            preset: {
                apiId: 'openai',
                name: 'Shared',
                origin: { kind: 'character', avatar: 'Alice.png' },
                settings: cardBody,
            },
        });
        expect(capturedAllowedCard.map(s => s.id)).toEqual(['card-rx-1']);
    });
});
