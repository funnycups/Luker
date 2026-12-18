/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createToastEngine } from '../public/scripts/luker-toast.js';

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

const mockCharacters = [];
const mockSlots = [{ name: 'SlotA', preset: { temperature: 0.7 }, isDefault: true }];
const mockAccountStorage = new Map();

jest.unstable_mockModule('../public/lib.js', () => ({
    default: {},
    lodash: {},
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

jest.unstable_mockModule('../public/script.js', () => ({
    getCharacterName: (char) => String(char?.data?.name ?? char?.name ?? ''),
    saveSettingsDebounced: jest.fn(),
    substituteParams: (s) => s,
    getRequestHeaders: () => ({}),
    chat_metadata: {},
    this_chid: 0,
    characters: mockCharacters,
    saveCharacterDebounced: jest.fn(),
    menu_type: '',
    eventSource: { emit: jest.fn(async () => {}), on: jest.fn(), events: {} },
    event_types: { WORLDINFO_UPDATED: 'worldinfo_updated' },
    getExtensionPromptByName: jest.fn(),
    saveMetadata: jest.fn(),
    getCurrentChatId: jest.fn(),
    extension_prompt_roles: {},
    create_save: jest.fn(),
    name1: 'User',
    buildObjectPatchOperationsAsync: jest.fn(async () => []),
    requestAsyncDiffForNextSettingsSave: jest.fn(),
    getOneCharacter: jest.fn(async () => {}),
    select_selected_character: jest.fn(),
    flushPendingSettingsSave: jest.fn(async () => {}),
    reconcileServerSettingsDelta: jest.fn(),
}));

jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    t: (strings, ...vals) => Array.isArray(strings) ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '') : String(strings),
    translate: (s) => s,
}));

jest.unstable_mockModule('../public/scripts/popup.js', () => {
    class MockPopup {
        constructor(html) {
            this.dlg = document.createElement('dialog');
            this.dlg.innerHTML = html;
            document.body.appendChild(this.dlg);
        }
        async show() {
            this.dlg.remove();
            return 1;
        }
    }
    MockPopup.show = {
        confirm: jest.fn(async () => 1),
    };
    return {
        callGenericPopup: jest.fn(async () => 1),
        Popup: MockPopup,
        POPUP_TYPE: { CONFIRM: 2 },
        POPUP_RESULT: { AFFIRMATIVE: 1, CUSTOM1: 100 },
    };
});

jest.unstable_mockModule('../public/scripts/st-context.js', () => ({
    getContext: () => ({
        characters: mockCharacters,
        getPresetManager: () => ({
            select: document.createElement('select'),
            getPresetListRaw: () => ({ presets: [], preset_names: {}, settings: {} }),
            savePreset: jest.fn(async () => {}),
        }),
    }),
}));

jest.unstable_mockModule('../public/scripts/character/presets.js', () => ({
    listCharacterBoundPresets: () => mockSlots,
    addCharacterBoundPreset: jest.fn(async () => {}),
    updateCharacterBoundPreset: jest.fn(async () => {}),
    removeCharacterBoundPreset: jest.fn(async () => {}),
    setCharacterBoundDefault: jest.fn(async () => {}),
    renameCharacterBoundPreset: jest.fn(async () => {}),
    getCharacterBoundPreset: (_char, name) => mockSlots.find((s) => s.name === name) || null,
    clearAllCharacterBoundPresets: jest.fn(async () => {}),
}));

jest.unstable_mockModule('../public/scripts/openai.js', () => ({
    getCurrentPresetBodyForBinding: () => ({}),
    maybeApplyCharacterBoundPreset: jest.fn(async () => {}),
}));

jest.unstable_mockModule('../public/scripts/util/AccountStorage.js', () => ({
    accountStorage: {
        getItem: (k) => mockAccountStorage.get(k) ?? null,
        setItem: (k, v) => mockAccountStorage.set(k, v),
    },
}));

jest.unstable_mockModule('../public/scripts/power-user.js', () => ({
    power_user: { world_import_dialog: false },
}));

jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    areLookupNamesEqual: (a, b) => a === b,
    download: jest.fn(),
    debounce: (fn) => Object.assign((...a) => fn(...a), { cancel: () => {} }),
    findCanonicalIndexInList: () => -1,
    findCanonicalNameInList: () => '',
    initScrollHeight: jest.fn(),
    resetScrollHeight: jest.fn(),
    parseJsonFile: jest.fn(),
    extractDataFromPng: jest.fn(),
    getFileBuffer: jest.fn(),
    getCharaFilename: jest.fn(),
    PAGINATION_TEMPLATE: '',
    navigation_option: {},
    waitUntilCondition: jest.fn(),
    isTrueBoolean: (v) => v === true,
    setValueByPath: jest.fn(),
    flashHighlight: jest.fn(),
    select2ModifyOptions: jest.fn(),
    getSelect2OptionId: jest.fn(),
    dynamicSelect2DataViaAjax: jest.fn(),
    highlightRegex: jest.fn(),
    select2ChoiceClickSubscribe: jest.fn(),
    isFalseBoolean: () => false,
    getSanitizedFilename: (s) => s,
    checkOverwriteExistingData: jest.fn(),
    getStringHash: () => 0,
    parseStringArray: () => [],
    cancelDebounce: jest.fn(),
    findChar: jest.fn(),
    onlyUnique: () => true,
    equalsIgnoreCaseAndAccents: (a, b) => a === b,
    uuidv4: () => 'uuid',
    normalizeArray: (x) => x,
    getUniqueName: (x) => x,
    logSlashCommandWarn: jest.fn(),
    addLongPressEvent: jest.fn(),
    escapeHtml: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c])),
    setInfoBlock: jest.fn(),
    clearInfoBlock: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/extensions.js', () => ({
    extension_settings: {},
    getContext: () => ({ characters: mockCharacters }),
    writeExtensionField: jest.fn(async () => {}),
}));
jest.unstable_mockModule('../public/scripts/authors-note.js', () => ({
    NOTE_MODULE_NAME: 'note',
    metadata_keys: {},
    shouldWIAddPrompt: () => false,
}));
jest.unstable_mockModule('../public/scripts/RossAscends-mods.js', () => ({ isMobile: () => false }));
jest.unstable_mockModule('../public/scripts/filters.js', () => ({
    FILTER_TYPES: {},
    FilterHelper: class {},
    WORLD_INFO_SEARCH_MODES: {},
    keywordSearchWorldInfo: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/tokenizers.js', () => ({
    getTokenCountAsync: jest.fn(async () => 0),
    getTokenCountFramingOverheadAsync: jest.fn(async () => 0),
}));
jest.unstable_mockModule('../public/scripts/tags.js', () => ({ getTagKeyForEntity: jest.fn() }));
jest.unstable_mockModule('../public/scripts/constants.js', () => ({
    debounce_timeout: { relaxed: 10 },
    GENERATION_TYPE_TRIGGERS: {},
}));
jest.unstable_mockModule('../public/scripts/extensions/regex/engine.js', () => ({
    getRegexedString: (s) => s,
    regex_placement: {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandParser.js', () => ({ SlashCommandParser: { addCommandObject: jest.fn() } }));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommand.js', () => ({ SlashCommand: { fromProps: () => ({}) } }));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: {},
    SlashCommandArgument: { fromProps: () => ({}) },
    SlashCommandNamedArgument: { fromProps: () => ({}) },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    SlashCommandEnumValue: class {},
    enumTypes: {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    commonEnumProviders: {},
    enumIcons: {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandClosure.js', () => ({ SlashCommandClosure: class {} }));
jest.unstable_mockModule('../public/scripts/templates.js', () => ({ renderTemplateAsync: jest.fn(async () => '') }));
jest.unstable_mockModule('../public/scripts/personas.js', () => ({
    getOrCreatePersonaDescriptor: jest.fn(),
    setPersonaDescription: jest.fn(),
    user_avatar: '',
}));
jest.unstable_mockModule('../public/scripts/select2-actionable-single.js', () => ({
    initActionableSingleSelect: jest.fn(),
    refreshOpenDropdown: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/select2-multiselect.js', () => ({ buildBulkDeleteConfirmBody: jest.fn() }));
jest.unstable_mockModule('../public/scripts/zip-export.js', () => ({ downloadTextFilesAsZip: jest.fn() }));
jest.unstable_mockModule('../public/scripts/undo-toast.js', () => ({ showUndoToast: jest.fn() }));
jest.unstable_mockModule('../public/scripts/named-resource-read.js', () => ({ readWorldInfoDocument: jest.fn(async () => null) }));

let openClearWithSalvageDialog;
let checkEmbeddedWorld;
let engine;

beforeAll(async () => {
    ({ openClearWithSalvageDialog } = await import('../public/scripts/character/manage-bound-presets-dialog.js'));
    ({ checkEmbeddedWorld } = await import('../public/scripts/world-info.js'));
});

beforeEach(() => {
    document.body.innerHTML = '<div id="import_character_info"></div>';
    mockCharacters.length = 0;
    mockAccountStorage.clear();
    engine = createToastEngine();
    globalThis.toastr = engine.toastr;
    window.toastr = engine.toastr;
});

afterEach(() => {
    engine.toastr.remove();
    document.body.innerHTML = '';
});

describe('Unsanitized character data.name toast XSS protection', () => {
    test('openClearWithSalvageDialog escapes raw data.name even when global toastr.options.escapeHtml is false and does not double-escape when true', async () => {
        const maliciousName = 'Alice <img src=x onerror=alert(1)> & Co';
        const character = {
            avatar: 'Alice.png',
            name: 'Alice',
            data: { name: maliciousName, extensions: {} },
        };

        // Default engine has escapeHtml: false — raw HTML would inject an <img> node!
        globalThis.toastr.options.escapeHtml = false;
        const ok = await openClearWithSalvageDialog(character);
        expect(ok).toBe(true);
        expect(document.querySelectorAll('#toast-container img')).toHaveLength(0);
        expect(document.querySelector('#toast-container .toast-message')?.textContent).toContain(maliciousName);

        // When global escapeHtml: true (production app), must not double-escape '&' to '&amp;'.
        engine.toastr.remove();
        globalThis.toastr.options.escapeHtml = true;
        await openClearWithSalvageDialog(character);
        const msgText = document.querySelector('#toast-container .toast-message')?.textContent || '';
        expect(msgText).toContain(maliciousName);
        expect(msgText).not.toContain('&amp;');
    });

    test('checkEmbeddedWorld escapes raw data.name in toast title even when global toastr.options.escapeHtml is false', () => {
        const maliciousName = 'Bob <img src=x onerror=alert(1)> & Friends';
        mockCharacters.push({
            avatar: 'Bob.png',
            name: 'Bob',
            data: {
                name: maliciousName,
                character_book: { entries: [] },
                extensions: {},
            },
        });

        globalThis.toastr.options.escapeHtml = false;
        const found = checkEmbeddedWorld(0);
        expect(found).toBe(true);
        expect(document.querySelectorAll('#toast-container img')).toHaveLength(0);
        const titleText = document.querySelector('#toast-container .toast-title')?.textContent || '';
        expect(titleText).toContain(maliciousName);
    });
});
