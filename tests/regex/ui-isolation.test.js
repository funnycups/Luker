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
    return new Promise(resolvePromise => setTimeout(resolvePromise, 20));
}

// Install real jQuery from public/lib against jsdom window so DOM/selector behavior matches production.
const jquerySource = readFileSync(resolve(REPO_ROOT, 'public/lib/jquery-3.5.1.min.js'), 'utf8');
const jQueryModule = { exports: {} };
new Function('window', 'document', 'module', 'exports', jquerySource)(window, document, jQueryModule, jQueryModule.exports);
const jq = typeof jQueryModule.exports === 'function' ? jQueryModule.exports : window.jQuery;
window.$ = jq;
window.jQuery = jq;
globalThis.$ = jq;
globalThis.jQuery = jq;
// Minimal jQuery UI sortable stub (not part of the tested logic).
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
const editorHtml = readFileSync(resolve(REPO_ROOT, 'public/scripts/extensions/regex/editor.html'), 'utf8');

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
const eventHandlers = new Map();
const accountStorageMap = new Map();
const saveSettingsDebouncedMock = jest.fn();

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
        on: (evt, fn) => {
            if (!eventHandlers.has(evt)) eventHandlers.set(evt, []);
            eventHandlers.get(evt).push(fn);
        },
        emit: () => {},
    },
    event_types: {
        MAIN_API_CHANGED: 'main_api_changed',
        CHAT_CHANGED: 'chat_changed',
        CHARACTER_DELETED: 'character_deleted',
        CHARACTER_RENAMED: 'character_renamed',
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
    saveSettingsDebounced: saveSettingsDebouncedMock,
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
        if (name === 'editor') return editorHtml;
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
    uuidv4: () => `generated-uuid-${nextUuid++}`,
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
        getItem: (key) => (accountStorageMap.has(key) ? accountStorageMap.get(key) : null),
        setItem: (key, value) => { accountStorageMap.set(key, String(value)); },
        removeItem: (key) => { accountStorageMap.delete(key); },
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

describe('regex UI write isolation with reference-preserving getScriptsByType', () => {
    beforeAll(async () => {
        globalThis.toastr = {
            error: jest.fn(),
            warning: jest.fn(),
            success: jest.fn(),
            info: jest.fn(),
        };
        ({ init: initRegexExtension } = await import('../../public/scripts/extensions/regex/index.js'));
    });

    beforeEach(async () => {
        nextUuid = 1;
        activeChid = 0;
        eventHandlers.clear();
        accountStorageMap.clear();
        saveSettingsDebouncedMock.mockClear();
        globalThis.toastr.error.mockClear();
        globalThis.toastr.warning.mockClear();
        globalThis.toastr.success.mockClear();
        globalThis.toastr.info.mockClear();

        document.body.innerHTML = '<div id="rm_extensions_block"></div><div id="regex_container"></div>';

        characters.splice(0, characters.length, {
            avatar: 'alice.png',
            data: {
                extensions: {
                    regex_scripts: [makeScript(undefined, 'Scoped Without ID')],
                },
            },
        });
        extensionSettings.regex = [makeScript(undefined, 'Global Without ID')];
        extensionSettings.regex_presets = [];
        extensionSettings.character_allowed_regex = ['alice.png'];
        extensionSettings.preset_allowed_regex = { openai: ['DefaultPreset'] };
        presetScripts = [makeScript(undefined, 'Preset Without ID')];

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

    test('rendering scripts without persisted IDs never mutates live backing global, scoped, or preset objects', async () => {
        await initRegexExtension();

        // Replace lists after startup migrateSettings() to test loadRegexScripts() directly
        const liveGlobal = makeScript(undefined, 'Global Without ID');
        const liveScoped = makeScript(undefined, 'Scoped Without ID');
        const livePreset = makeScript(undefined, 'Preset Without ID');
        extensionSettings.regex = [liveGlobal];
        characters[0].data.extensions.regex_scripts = [liveScoped];
        presetScripts = [livePreset];

        for (const handler of eventHandlers.get('character_editor_opened') || []) {
            await handler();
        }

        expect(liveGlobal.id).toBeUndefined();
        expect(liveScoped.id).toBeUndefined();
        expect(livePreset.id).toBeUndefined();
        expect(document.querySelectorAll('#saved_regex_scripts .regex-script-label')).toHaveLength(1);
        expect(document.querySelectorAll('#saved_scoped_scripts .regex-script-label')).toHaveLength(1);
        expect(document.querySelectorAll('#saved_preset_scripts .regex-script-label')).toHaveLength(1);
    });

    test('failed UI toggle and bulk toggle never mutate live scoped or preset backing records', async () => {
        characters[0].data.extensions.regex_scripts = [makeScript('s-1', 'Scoped Rule', { disabled: false })];
        presetScripts = [makeScript('p-1', 'Preset Rule', { disabled: false })];
        await initRegexExtension();

        const liveScoped = characters[0].data.extensions.regex_scripts[0];
        const livePreset = presetScripts[0];

        writeExtensionFieldImpl = async () => false;
        writePresetExtensionFieldImpl = async () => {
            throw new Error('preset disk error');
        };

        // Single scoped toggle fails -> live backing script stays untouched
        const scopedDisableBox = globalThis.jQuery('#saved_scoped_scripts .disable_regex');
        scopedDisableBox.prop('checked', true).trigger('input');
        await flushAsync();

        expect(liveScoped.disabled).toBe(false);
        expect(characters[0].data.extensions.regex_scripts[0]).toBe(liveScoped);

        // Single preset toggle fails -> live backing preset script stays untouched
        const presetDisableBox = globalThis.jQuery('#saved_preset_scripts .disable_regex');
        presetDisableBox.prop('checked', true).trigger('input');
        await flushAsync();

        expect(livePreset.disabled).toBe(false);
        expect(presetScripts[0]).toBe(livePreset);

        // Bulk disable on both scoped and preset fails -> live records stay untouched
        globalThis.jQuery('#saved_scoped_scripts .regex_bulk_checkbox').prop('checked', true);
        globalThis.jQuery('#saved_preset_scripts .regex_bulk_checkbox').prop('checked', true);
        globalThis.jQuery('#bulk_disable_regex').trigger('click');
        await flushAsync();

        expect(liveScoped.disabled).toBe(false);
        expect(livePreset.disabled).toBe(false);
    });

    test('binds preset regex authorization migration to PRESET_RENAMED (not PRESET_RENAMED_BEFORE) and migrates character-origin allowlist keys in isolation', async () => {
        await initRegexExtension();

        // Security invariant: PRESET_RENAMED_BEFORE must never register a listener
        // so failed renames (409 collision / 503 read-only) cannot strip authorization
        // from the source preset or grant execution permission to a colliding target.
        expect(eventHandlers.get('preset_renamed_before') || []).toHaveLength(0);
        const renamedHandlers = eventHandlers.get('preset_renamed') || [];
        expect(renamedHandlers).toHaveLength(1);

        extensionSettings.preset_allowed_regex = {
            openai: [
                'TrustedPreset',
                'character::alice.png::CardOld',
                'CardOld',
            ],
        };
        accountStorageMap.set('AlertRegex_openai_TrustedPreset', 'true');
        accountStorageMap.set('AlertRegex_openai_character::alice.png::CardOld', 'true');
        accountStorageMap.set('AlertRegex_openai_CardOld', 'true');
        saveSettingsDebouncedMock.mockClear();

        // Global preset rename after server confirmation migrates only the global key
        for (const handler of renamedHandlers) {
            handler({ apiId: 'openai', oldName: 'TrustedPreset', newName: 'RenamedPreset' });
        }
        expect(extensionSettings.preset_allowed_regex.openai).toContain('RenamedPreset');
        expect(extensionSettings.preset_allowed_regex.openai).not.toContain('TrustedPreset');
        expect(accountStorageMap.get('AlertRegex_openai_TrustedPreset')).toBeUndefined();
        expect(accountStorageMap.get('AlertRegex_openai_RenamedPreset')).toBe('true');
        expect(saveSettingsDebouncedMock).toHaveBeenCalled();

        // Card-bound preset rename migrates only the character-scoped allowlist & alert keys
        // without touching a same-named global preset's authorization.
        saveSettingsDebouncedMock.mockClear();
        for (const handler of renamedHandlers) {
            handler({
                apiId: 'openai',
                oldName: 'CardOld',
                newName: 'CardNew',
                origin: { kind: 'character', avatar: 'alice.png' },
            });
        }
        expect(extensionSettings.preset_allowed_regex.openai).toContain('character::alice.png::CardNew');
        expect(extensionSettings.preset_allowed_regex.openai).not.toContain('character::alice.png::CardOld');
        expect(extensionSettings.preset_allowed_regex.openai).toContain('CardOld');
        expect(accountStorageMap.get('AlertRegex_openai_character::alice.png::CardOld')).toBeUndefined();
        expect(accountStorageMap.get('AlertRegex_openai_character::alice.png::CardNew')).toBe('true');
        expect(accountStorageMap.get('AlertRegex_openai_CardOld')).toBe('true');
    });
});
