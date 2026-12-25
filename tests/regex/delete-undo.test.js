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
const mockSaveSettingsDebounced = jest.fn();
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
    getSelectedPresetOrigin: () => ({ kind: 'global' }),
    readPresetExtensionField: ({ path } = {}) => (path === 'regex_scripts' ? presetScripts : null),
    writePresetExtensionField: (...args) => writePresetExtensionFieldImpl(...args),
};

const mockPopupConfirm = jest.fn(async () => true);
const mockCallGenericPopup = jest.fn(async () => 1);

let activeToasts = [];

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
    saveSettingsDebounced: mockSaveSettingsDebounced,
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
            confirm: (...args) => mockPopupConfirm(...args),
            input: jest.fn(async () => ''),
        },
    },
    callGenericPopup: (...args) => mockCallGenericPopup(...args),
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
    uuidv4: () => `undo-uuid-${nextUuid++}`,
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

describe('Regex single delete, bulk delete, and preset delete with showUndoToast', () => {
    beforeAll(async () => {
        globalThis.toastr = {
            error: jest.fn(),
            warning: jest.fn(),
            success: jest.fn(),
            info: jest.fn((message, title) => {
                const $el = jq('<div class="toast"><div class="toast-title"></div><div class="toast-message"></div></div>');
                $el.find('.toast-title').text(title || '');
                $el.find('.toast-message').text(message || '');
                document.body.appendChild($el[0]);
                activeToasts.push($el);
                return $el;
            }),
            clear: jest.fn(($toast) => {
                if ($toast?.remove) {
                    $toast.remove();
                }
            }),
        };
        ({ init: initRegexExtension } = await import('../../public/scripts/extensions/regex/index.js'));
    });

    beforeEach(() => {
        nextUuid = 1;
        activeChid = 0;
        activeToasts = [];
        globalThis.toastr.error.mockClear();
        globalThis.toastr.warning.mockClear();
        globalThis.toastr.success.mockClear();
        globalThis.toastr.info.mockClear();
        globalThis.toastr.clear.mockClear();
        mockSaveSettingsDebounced.mockClear();
        mockPopupConfirm.mockReset().mockResolvedValue(true);
        mockCallGenericPopup.mockReset().mockResolvedValue(1);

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

    test('single script delete in GLOBAL and SCOPED scopes shows undo toast and restores script at original index plus character_allowed_regex bit', async () => {
        extensionSettings.regex = [
            makeScript('g-1', 'Global First'),
            makeScript('g-2', 'Global Middle', { replaceString: 'restored-middle' }),
            makeScript('g-3', 'Global Last'),
        ];
        characters[0].data.extensions.regex_scripts = [
            makeScript('s-1', 'Scoped First'),
            makeScript('s-2', 'Scoped Target', { findRegex: '/scoped-target/g' }),
            makeScript('s-3', 'Scoped Last'),
        ];

        await initRegexExtension();

        // 1. Delete middle GLOBAL script
        const globalDeleteBtns = document.querySelectorAll('#saved_regex_scripts .delete_regex');
        expect(globalDeleteBtns).toHaveLength(3);
        jq(globalDeleteBtns[1]).trigger('click');
        await flushAsync();

        expect(extensionSettings.regex.map(s => s.id)).toEqual(['g-1', 'g-3']);
        expect(activeToasts).toHaveLength(1);
        activeToasts[0].find('button').trigger('click');
        await flushAsync();

        expect(extensionSettings.regex.map(s => s.id)).toEqual(['g-1', 'g-2', 'g-3']);
        expect(extensionSettings.regex[1].replaceString).toBe('restored-middle');
        expect(
            Array.from(document.querySelectorAll('#saved_regex_scripts .regex_script_name')).map(el => el.textContent),
        ).toEqual(['Global First', 'Global Middle', 'Global Last']);

        // 2. Delete middle SCOPED script, simulate character_allowed_regex cleared, then Undo
        activeToasts = [];
        const scopedDeleteBtns = document.querySelectorAll('#saved_scoped_scripts .delete_regex');
        expect(scopedDeleteBtns).toHaveLength(3);
        jq(scopedDeleteBtns[1]).trigger('click');
        await flushAsync();

        expect(characters[0].data.extensions.regex_scripts.map(s => s.id)).toEqual(['s-1', 's-3']);
        expect(activeToasts).toHaveLength(1);

        // Clear character_allowed_regex before clicking Undo to verify authorization bit restoration
        extensionSettings.character_allowed_regex = [];
        activeToasts[0].find('button').trigger('click');
        await flushAsync();

        expect(characters[0].data.extensions.regex_scripts.map(s => s.id)).toEqual(['s-1', 's-2', 's-3']);
        expect(characters[0].data.extensions.regex_scripts[1].findRegex).toBe('/scoped-target/g');
        expect(extensionSettings.character_allowed_regex).toContain('alice.png');
        expect(document.querySelector('#regex_scoped_toggle').checked).toBe(true);
    });

    test('bulk delete across GLOBAL, SCOPED, and PRESET scopes restores every script at its original index and restores authorization bits on Undo', async () => {
        extensionSettings.regex = [
            makeScript('g-0', 'G0'),
            makeScript('g-1', 'G1'),
            makeScript('g-2', 'G2'),
            makeScript('g-3', 'G3'),
        ];
        characters[0].data.extensions.regex_scripts = [
            makeScript('s-0', 'S0'),
            makeScript('s-1', 'S1'),
            makeScript('s-2', 'S2'),
        ];
        presetScripts = [
            makeScript('p-0', 'P0'),
            makeScript('p-1', 'P1'),
        ];

        await initRegexExtension();

        const globalBoxes = document.querySelectorAll('#saved_regex_scripts .regex_bulk_checkbox');
        const scopedBoxes = document.querySelectorAll('#saved_scoped_scripts .regex_bulk_checkbox');
        const presetBoxes = document.querySelectorAll('#saved_preset_scripts .regex_bulk_checkbox');

        globalBoxes[0].checked = true;
        globalBoxes[2].checked = true;
        scopedBoxes[1].checked = true;
        presetBoxes[0].checked = true;

        jq('#bulk_delete_regex').trigger('click');
        await flushAsync();

        expect(extensionSettings.regex.map(s => s.id)).toEqual(['g-1', 'g-3']);
        expect(characters[0].data.extensions.regex_scripts.map(s => s.id)).toEqual(['s-0', 's-2']);
        expect(presetScripts.map(s => s.id)).toEqual(['p-1']);
        expect(activeToasts).toHaveLength(1);

        // Clear authorization bits before Undo to verify full restoration
        extensionSettings.character_allowed_regex = [];
        extensionSettings.preset_allowed_regex = {};

        activeToasts[0].find('button').trigger('click');
        await flushAsync();

        expect(extensionSettings.regex.map(s => s.id)).toEqual(['g-0', 'g-1', 'g-2', 'g-3']);
        expect(characters[0].data.extensions.regex_scripts.map(s => s.id)).toEqual(['s-0', 's-1', 's-2']);
        expect(presetScripts.map(s => s.id)).toEqual(['p-0', 'p-1']);
        expect(extensionSettings.character_allowed_regex).toContain('alice.png');
        expect(extensionSettings.preset_allowed_regex.openai).toContain('DefaultPreset');
        expect(document.querySelector('#regex_scoped_toggle').checked).toBe(true);
        expect(document.querySelector('#regex_preset_toggle').checked).toBe(true);
    });

    test('regex preset deletion skips mutation on cancel and restores preset at original index with selection on Undo', async () => {
        extensionSettings.regex = [
            makeScript('g-1', 'G1', { disabled: false }),
            makeScript('g-2', 'G2', { disabled: true }),
        ];
        extensionSettings.regex_presets = [
            {
                id: 'preset-a',
                name: 'Preset Alpha',
                isSelected: false,
                global: [{ id: 'g-2' }],
                scoped: [],
                preset: [],
            },
            {
                id: 'preset-b',
                name: 'Preset Beta',
                isSelected: true,
                global: [{ id: 'g-1' }],
                scoped: [],
                preset: [],
            },
        ];

        await initRegexExtension();

        const presetSelect = /** @type {HTMLSelectElement} */ (document.getElementById('regex_presets'));
        expect(presetSelect.value).toBe('preset-b');

        // Cancel confirmation -> nothing deleted, no toast, no preset switch
        mockPopupConfirm.mockResolvedValueOnce(false);
        document.getElementById('regex_preset_delete').click();
        await flushAsync();

        expect(extensionSettings.regex_presets.map(p => p.id)).toEqual(['preset-a', 'preset-b']);
        expect(presetSelect.value).toBe('preset-b');
        expect(extensionSettings.regex.find(s => s.id === 'g-1')?.disabled).toBe(false);
        expect(activeToasts).toHaveLength(0);

        // Confirm deletion -> Preset Beta removed, undo toast displayed
        mockPopupConfirm.mockResolvedValueOnce(true);
        document.getElementById('regex_preset_delete').click();
        await flushAsync();

        expect(extensionSettings.regex_presets.map(p => p.id)).toEqual(['preset-a']);
        expect(presetSelect.value).toBe('preset-a');
        expect(activeToasts).toHaveLength(1);

        // Click Undo -> Preset Beta restored to index 1, selected, applied, and dropdown synced
        activeToasts[0].find('button').trigger('click');
        await flushAsync();

        expect(extensionSettings.regex_presets.map(p => ({ id: p.id, isSelected: p.isSelected }))).toEqual([
            { id: 'preset-a', isSelected: false },
            { id: 'preset-b', isSelected: true },
        ]);
        expect(presetSelect.value).toBe('preset-b');
        expect(extensionSettings.regex.find(s => s.id === 'g-1')?.disabled).toBe(false);
        expect(extensionSettings.regex.find(s => s.id === 'g-2')?.disabled).toBe(true);
    });
});
