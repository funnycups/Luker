/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');

function makeScript(id, name, extra = {}) {
    const script = {
        scriptName: name,
        findRegex: '/lantern/g',
        replaceString: 'beacon',
        trimStrings: [],
        placement: [1],
        disabled: false,
        markdownOnly: false,
        promptOnly: false,
        pluginLanes: [],
        runOnEdit: false,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null,
        ...extra,
    };
    if (id !== undefined) {
        script.id = id;
    }
    return script;
}

function flushAsync() {
    return new Promise(resolvePromise => setTimeout(resolvePromise, 40));
}

const jquerySource = readFileSync(resolve(REPO_ROOT, 'public/lib/jquery-3.5.1.min.js'), 'utf8');
const jQueryModule = { exports: {} };
new Function('window', 'document', 'module', 'exports', jquerySource)(window, document, jQueryModule, jQueryModule.exports);
const jq = typeof jQueryModule.exports === 'function' ? jQueryModule.exports : window.jQuery;
window.$ = jq;
window.jQuery = jq;
globalThis.$ = jq;
globalThis.jQuery = jq;
jq.fn.sortable = function sortableStub(arg) {
    if (arg === 'instance') {
        return undefined;
    }
    return this;
};
jq.fn.disableSelection = function disableSelectionStub() {
    return this;
};

const dropdownHtml = readFileSync(resolve(REPO_ROOT, 'public/scripts/extensions/regex/dropdown.html'), 'utf8');
const scriptTemplateHtml = readFileSync(resolve(REPO_ROOT, 'public/scripts/extensions/regex/scriptTemplate.html'), 'utf8');

const characters = [];
let activeChid = 0;
let saveSettingsNowImpl = async () => ({ ok: true, status: 'saved' });
let writeExtensionFieldImpl = async (characterId, key, value) => {
    const card = characters[characterId];
    if (!card) return false;
    card.data ??= {};
    card.data.extensions ??= {};
    card.data.extensions[key] = typeof value === 'function'
        ? await value(structuredClone(card.data.extensions[key]))
        : structuredClone(value);
    return true;
};
let presetScripts = [];
let writePresetExtensionFieldImpl = async ({ value }) => {
    presetScripts = structuredClone(value);
};
let nextUuid = 1;

const extensionSettings = {
    disabledExtensions: [],
    regex: [],
    regex_presets: [],
    regex_perf_detection: true,
    character_allowed_regex: [],
    preset_allowed_regex: {},
};

const mockPresetManager = {
    apiId: 'openai',
    getSelectedPresetName: () => 'DefaultPreset',
    readPresetExtensionField: ({ path } = {}) => (path === 'regex_scripts' ? presetScripts : null),
    writePresetExtensionField: (...args) => writePresetExtensionFieldImpl(...args),
};

jest.unstable_mockModule('../../public/script.js', () => ({
    characters,
    chat: [],
    chatElement: globalThis.jQuery('<div></div>'),
    eventSource: {
        on: () => {},
        emit: () => {},
    },
    event_types: {
        MAIN_API_CHANGED: 'main_api_changed',
        CHAT_CHANGED: 'chat_changed',
        CHARACTER_DELETED: 'character_deleted',
        PRESET_RENAMED: 'preset_renamed',
        PRESET_RENAMED_BEFORE: 'preset_renamed_before',
        PRESET_CHANGED: 'preset_changed',
        PRESET_DELETED: 'preset_deleted',
        APP_READY: 'app_ready',
        CHARACTER_EDITOR_OPENED: 'character_editor_opened',
        CHAT_LOADED: 'chat_loaded',
    },
    generateRaw: jest.fn(async () => ''),
    getCurrentChatId: () => null,
    messageFormatting: (s) => s,
    redisplayChat: async () => {},
    reloadCurrentChat: async () => {},
    saveSettings: (...args) => saveSettingsNowImpl(...args),
    saveSettingsDebounced: jest.fn(),
    substituteParams: (s) => s,
    substituteParamsExtended: (s) => s,
    get this_chid() {
        return activeChid;
    },
    unshallowCharacter: async () => {},
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: extensionSettings,
    renderExtensionTemplateAsync: async (_ext, name) => {
        if (name === 'dropdown') return dropdownHtml;
        if (name === 'scriptTemplate') return scriptTemplateHtml;
        return '<div></div>';
    },
    writeExtensionField: (...args) => writeExtensionFieldImpl(...args),
}));

jest.unstable_mockModule('../../public/scripts/group-chats.js', () => ({
    selected_group: null,
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null },
    POPUP_TYPE: { TEXT: 1, CONFIRM: 2 },
    Popup: {
        show: {
            confirm: jest.fn(async () => true),
            input: jest.fn(async () => ''),
        },
    },
    callGenericPopup: jest.fn(async () => 1),
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: { fromProps: (props) => props },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: { STRING: 'string', BOOLEAN: 'boolean' },
    SlashCommandArgument: class SlashCommandArgument {
        static fromProps(props) { return props; }
    },
    SlashCommandNamedArgument: { fromProps: (props) => props },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    commonEnumProviders: { boolean: () => () => [] },
    enumIcons: { preset: '', getStateIcon: () => '' },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    SlashCommandEnumValue: class SlashCommandEnumValue {},
    enumTypes: { enum: 'enum', name: 'name', variable: 'variable' },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: { addCommandObject: jest.fn() },
}));

jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    download: jest.fn(),
    equalsIgnoreCaseAndAccents: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
    escapeHtml: (s) => String(s ?? ''),
    getFileText: async () => '{}',
    getSortableDelay: () => 0,
    isFalseBoolean: (v) => v === false || v === 'false',
    isTrueBoolean: (v) => v === true || v === 'true',
    regexFromString: (input) => {
        if (typeof input !== 'string') return null;
        const m = input.match(/\/(.+)\/([gimsuy]*)/s);
        return m ? new RegExp(m[1], m[2]) : new RegExp(input);
    },
    setInfoBlock: jest.fn(),
    uuidv4: () => `move-uuid-${nextUuid++}`,
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    getCurrentLocale: () => 'en',
    t: (strings, ...values) => (Array.isArray(strings)
        ? strings.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '')
        : String(strings ?? '')),
    translate: (text) => String(text ?? ''),
}));

jest.unstable_mockModule('../../public/scripts/util/AccountStorage.js', () => ({
    accountStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
    },
}));

jest.unstable_mockModule('../../public/scripts/preset-manager.js', () => ({
    getPresetManager: () => mockPresetManager,
}));

jest.unstable_mockModule('../../public/scripts/lens-shared/behavior-summary.js', () => ({
    mountBehaviorSummary: () => ({ refresh: () => {}, destroy: () => {} }),
}));

jest.unstable_mockModule('../../public/scripts/extensions/shared.js', () => ({
    ConnectionManagerRequestService: {
        getSupportedProfiles: () => [],
        sendRequest: jest.fn(),
        constructPrompt: jest.fn(),
    },
}));

jest.unstable_mockModule('../../public/scripts/iteration-library/text-diff.js', () => ({
    ensureStylesheetInjected: jest.fn(),
    renderInlineTextDiffElement: () => document.createElement('div'),
}));

let initRegexExtension;

describe('bulkMoveRegexScript ascending order preservation and safe source removal', () => {
    beforeAll(async () => {
        globalThis.toastr = {
            error: jest.fn(),
            warning: jest.fn(),
            success: jest.fn(),
            info: jest.fn(),
        };
        ({ init: initRegexExtension } = await import('../../public/scripts/extensions/regex/index.js'));
    });

    beforeEach(() => {
        nextUuid = 1;
        activeChid = 0;
        globalThis.toastr.error.mockClear();
        globalThis.toastr.warning.mockClear();
        globalThis.toastr.success.mockClear();
        globalThis.toastr.info.mockClear();

        document.body.innerHTML = '<div id="rm_extensions_block"></div><div id="regex_container"></div>';

        characters.splice(0, characters.length, {
            avatar: 'alice.png',
            data: {
                extensions: {
                    regex_scripts: [],
                },
            },
        });
        extensionSettings.regex = [];
        extensionSettings.regex_presets = [];
        extensionSettings.character_allowed_regex = ['alice.png'];
        extensionSettings.preset_allowed_regex = { openai: ['DefaultPreset'] };
        presetScripts = [];

        saveSettingsNowImpl = async () => ({ ok: true, status: 'saved' });
        writeExtensionFieldImpl = async (characterId, key, value) => {
            const card = characters[characterId];
            if (!card) return false;
            card.data.extensions[key] = typeof value === 'function'
                ? await value(structuredClone(card.data.extensions[key]))
                : structuredClone(value);
            return true;
        };
        writePresetExtensionFieldImpl = async ({ value }) => {
            presetScripts = structuredClone(value);
        };
    });

    test('preserves ascending execution order when moving multiple scripts from one scope', async () => {
        extensionSettings.regex = [
            makeScript('g-1', 'Global 1'),
            makeScript('g-2', 'Global 2'),
            makeScript('g-3', 'Global 3'),
            makeScript('g-4', 'Global 4'),
        ];
        characters[0].data.extensions.regex_scripts = [makeScript('s-0', 'Scoped 0')];

        await initRegexExtension();

        const globalCheckboxes = document.querySelectorAll('#saved_regex_scripts .regex_bulk_checkbox');
        globalCheckboxes[0].checked = true;
        globalCheckboxes[1].checked = true;
        globalCheckboxes[3].checked = true;

        globalThis.jQuery('#bulk_regex_move_to_scoped').trigger('click');
        await flushAsync();

        expect(characters[0].data.extensions.regex_scripts.map(s => s.scriptName)).toEqual([
            'Scoped 0',
            'Global 1',
            'Global 2',
            'Global 4',
        ]);
        expect(extensionSettings.regex.map(s => s.scriptName)).toEqual(['Global 3']);
    });

    test('preserves ascending order and safely removes scripts lacking persisted IDs', async () => {
        characters[0].data.extensions.regex_scripts = [
            makeScript(undefined, 'NoId A'),
            makeScript(undefined, 'Keep B'),
            makeScript(undefined, 'NoId C'),
            makeScript('with-id-d', 'WithId D'),
            makeScript(undefined, 'NoId E'),
        ];
        presetScripts = [makeScript('p-0', 'Preset 0')];

        await initRegexExtension();

        const scopedCheckboxes = document.querySelectorAll('#saved_scoped_scripts .regex_bulk_checkbox');
        scopedCheckboxes[0].checked = true;
        scopedCheckboxes[2].checked = true;
        scopedCheckboxes[3].checked = true;
        scopedCheckboxes[4].checked = true;

        globalThis.jQuery('#bulk_regex_move_to_preset').trigger('click');
        await flushAsync();

        expect(presetScripts.map(s => s.scriptName)).toEqual([
            'Preset 0',
            'NoId A',
            'NoId C',
            'WithId D',
            'NoId E',
        ]);
        expect(characters[0].data.extensions.regex_scripts.map(s => s.scriptName)).toEqual(['Keep B']);
    });

    test('preserves scope grouping and ascending order across cross-scope selections without interleaving', async () => {
        extensionSettings.regex = [
            makeScript('g-1', 'Global 1'),
            makeScript('g-2', 'Global 2'),
        ];
        presetScripts = [
            makeScript('p-1', 'Preset 1'),
            makeScript('p-2', 'Preset 2'),
        ];
        characters[0].data.extensions.regex_scripts = [makeScript('s-0', 'Scoped 0')];

        await initRegexExtension();

        document.querySelectorAll('#saved_regex_scripts .regex_bulk_checkbox, #saved_preset_scripts .regex_bulk_checkbox')
            .forEach(box => {
                box.checked = true;
            });

        globalThis.jQuery('#bulk_regex_move_to_scoped').trigger('click');
        await flushAsync();

        expect(characters[0].data.extensions.regex_scripts.map(s => s.scriptName)).toEqual([
            'Scoped 0',
            'Global 1',
            'Global 2',
            'Preset 1',
            'Preset 2',
        ]);
        expect(extensionSettings.regex).toEqual([]);
        expect(presetScripts).toEqual([]);
    });

    test('keeps source index tracking accurate for later un-IDd scripts when an earlier move fails', async () => {
        characters[0].data.extensions.regex_scripts = [
            makeScript(undefined, 'NoId A'),
            makeScript(undefined, 'Keep B'),
            makeScript(undefined, 'NoId C'),
        ];
        presetScripts = [];

        let presetWriteAttempts = 0;
        writePresetExtensionFieldImpl = async ({ value }) => {
            presetWriteAttempts += 1;
            if (presetWriteAttempts === 1) {
                throw new Error('transient preset error');
            }
            presetScripts = structuredClone(value);
        };

        await initRegexExtension();

        const scopedCheckboxes = document.querySelectorAll('#saved_scoped_scripts .regex_bulk_checkbox');
        scopedCheckboxes[0].checked = true;
        scopedCheckboxes[2].checked = true;

        globalThis.jQuery('#bulk_regex_move_to_preset').trigger('click');
        await flushAsync();

        expect(presetScripts.map(s => s.scriptName)).toEqual(['NoId C']);
        expect(characters[0].data.extensions.regex_scripts.map(s => s.scriptName)).toEqual(['NoId A', 'Keep B']);
    });
});
