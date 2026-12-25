/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import lodash from 'lodash';
import { cloneAsJsonWire } from '../public/scripts/util/json-clone.js';
import { areLookupNamesEqual, findCanonicalNameInList } from '../public/scripts/util/lookup-name.js';
import { getLazyPresetSlotName, installLazyPresetSlots, peekPresetSlot } from '../public/scripts/util/lazy-preset-slots.js';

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

const toastrMock = {
    info: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
};
globalThis.toastr = toastrMock;

const eventSourceMock = {
    emit: jest.fn(async () => {}),
    on: jest.fn(),
};

const flushPendingSettingsSaveMock = jest.fn(async () => {});
const showUndoToastMock = jest.fn();
const confirmPopupMock = jest.fn(async () => 1);
const maybeDeleteLinkedLorebookMock = jest.fn(async () => {});
const readPresetDocumentMock = jest.fn();

const mockPowerUser = {
    context: { preset: 'Default' },
    instruct: { preset: 'InstA' },
    sysprompt: { name: 'SysA' },
    reasoning: { name: 'ReasonA' },
    preset_groups: {},
};

const mockState = {
    oaiSettings: {
        preset_settings_openai: 'Alpha',
        global_preset_settings_openai: 'Alpha',
        extensions: { world_info: { name: 'LinkedBook', data: { entries: {} } } },
    },
    openaiSettings: [
        { temperature: 0.7, extensions: { world_info: { name: 'LinkedBook', data: { entries: {} } } } },
        { temperature: 0.8, extensions: {} },
        { temperature: 0.9, extensions: {} },
    ],
    openaiNames: { Alpha: 0, Beta: 1, Gamma: 2 },
    textgenNames: ['TG1', 'TG2'],
    textgenPresets: [{ temp: 0.7 }, { temp: 0.9 }],
    textgenSettings: { preset: 'TG1', extensions: {} },
    instructPresets: [{ name: 'InstA', input_sequence: 'User:' }, { name: 'InstB', input_sequence: 'Human:' }],
    systemPrompts: [{ name: 'SysA', content: 'Be helpful.' }, { name: 'SysB', content: 'Be concise.' }],
    reasoningPresets: [{ name: 'ReasonA', prefix: '<t>', suffix: '</t>', separator: '\n' }],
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

const invalidatePresetStateCacheMock = jest.fn(async () => {});

jest.unstable_mockModule('../public/script.js', async () => {
    const { event_types } = await import('../public/scripts/events.js');
    return {
        amount_gen: 120,
        buildObjectPatchOperationsAsync: jest.fn(async () => []),
        characters: [],
        chat: [],
        cloneAsJsonWire,
        closeMessageEditor: jest.fn(),
        eventSource: eventSourceMock,
        event_types,
        flushPendingSettingsSave: flushPendingSettingsSaveMock,
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        invalidatePresetStateCache: invalidatePresetStateCacheMock,
        koboldai_setting_names: {},
        koboldai_settings: [],
        main_api: 'openai',
        max_context: 4096,
        messageFormatting: jest.fn((s) => s),
        nai_settings: { extensions: {} },
        novelai_setting_names: {},
        novelai_settings: [],
        online_status: 'no_connection',
        reconcileServerSettingsDelta: (operations = []) => {
            for (const op of operations) {
                if (op?.path === '/oai_settings/preset_settings_openai') {
                    mockState.oaiSettings.preset_settings_openai = op.value;
                } else if (op?.path === '/oai_settings/global_preset_settings_openai') {
                    mockState.oaiSettings.global_preset_settings_openai = op.value;
                } else if (op?.path === '/textgenerationwebui_settings/preset') {
                    mockState.textgenSettings.preset = op.value;
                } else if (op?.path?.startsWith('/power_user/preset_groups/')) {
                    const parts = op.path.split('/').slice(3);
                    const api = parts[0];
                    if (parts.length === 3 && parts[2] === 'presets') {
                        const group = mockPowerUser.preset_groups?.[api]?.[Number(parts[1])];
                        if (group) group.presets = JSON.parse(JSON.stringify(op.value));
                    } else if (parts.length === 1) {
                        mockPowerUser.preset_groups[api] = JSON.parse(JSON.stringify(op.value));
                    }
                } else if (op?.path?.startsWith('/power_user/instruct/preset')) {
                    mockPowerUser.instruct.preset = op.value;
                }
            }
        },
        requestAsyncDiffForNextSettingsSave: jest.fn(),
        saveChatConditional: jest.fn(),
        saveChatDebounced: jest.fn(),
        saveSettings: jest.fn(async () => ({ ok: true, status: 'saved' })),
        saveSettingsDebounced: jest.fn(),
        substituteParams: (s) => s,
        syncMesToSwipe: jest.fn(),
        this_chid: undefined,
        updateMessageBlock: jest.fn(),
    };
});

jest.unstable_mockModule('../public/scripts/group-chats.js', () => ({ groups: [], selected_group: null }));
jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    getCurrentLocale: () => 'en',
    t: (strings, ...vals) => Array.isArray(strings) ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '') : String(strings),
    translate: (s) => s,
}));
jest.unstable_mockModule('../public/scripts/instruct-mode.js', () => ({ instruct_presets: mockState.instructPresets }));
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
    ensureOpenAIPresetHydrated: jest.fn(async () => null),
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
    persistPreset: jest.fn(async () => {
        throw new Error('persistPreset must NOT be called during trash undo restore!');
    }),
}));
jest.unstable_mockModule('../public/scripts/named-resource-read.js', () => ({
    isSummaryResourceEntry: (entry) => Boolean(entry && typeof entry === 'object' && entry._summary === true),
    readPresetDocument: (...args) => readPresetDocumentMock(...args),
}));
jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    POPUP_RESULT: { AFFIRMATIVE: 1 },
    POPUP_TYPE: { CONFIRM: 2 },
    Popup: { show: { input: jest.fn(), confirm: (...args) => confirmPopupMock(...args) } },
}));
jest.unstable_mockModule('../public/scripts/power-user.js', () => ({
    context_presets: [],
    getContextSettings: () => ({}),
    performFuzzySearch: jest.fn(),
    power_user: mockPowerUser,
}));
jest.unstable_mockModule('../public/scripts/sysprompt.js', () => ({
    checkForSystemPromptInInstructTemplate: jest.fn(async () => {}),
    system_prompts: mockState.systemPrompts,
}));
jest.unstable_mockModule('../public/scripts/reasoning.js', () => ({
    reasoning_templates: mockState.reasoningPresets,
}));
jest.unstable_mockModule('../public/scripts/textgen-settings.js', () => ({
    ensureTextGenPresetHydrated: jest.fn(),
    textgen_types: {},
    textgenerationwebui_preset_names: mockState.textgenNames,
    textgenerationwebui_presets: mockState.textgenPresets,
    textgenerationwebui_settings: mockState.textgenSettings,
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
    maybeDeleteLinkedLorebookForPresetDeletion: (...args) => maybeDeleteLinkedLorebookMock(...args),
    updateWorldInfoList: jest.fn(),
    world_names: [],
}));
jest.unstable_mockModule('../public/scripts/undo-toast.js', () => ({
    showUndoToast: (...args) => showUndoToastMock(...args),
}));

let getPresetManager;
let event_types;
const origFetch = globalThis.fetch;

function createSelectElements() {
    document.body.innerHTML = `
        <select id="settings_preset_openai" data-preset-manager-for="openai"></select>
        <select id="settings_preset_textgenerationwebui" data-preset-manager-for="textgenerationwebui"></select>
        <select id="instruct_presets" data-preset-manager-for="instruct"></select>
        <select id="sysprompt_select" data-preset-manager-for="sysprompt"></select>
        <select id="reasoning_select" data-preset-manager-for="reasoning"></select>
        <select id="settings_preset" data-preset-manager-for="kobold"></select>
    `;
}

function resetSelectOptions() {
    const oaiSel = document.getElementById('settings_preset_openai');
    oaiSel.innerHTML = '';
    for (const [name, idx] of Object.entries(mockState.openaiNames)) {
        const opt = document.createElement('option');
        opt.value = String(idx);
        opt.textContent = name;
        if (name === 'Alpha') opt.selected = true;
        oaiSel.appendChild(opt);
    }
    oaiSel.value = String(mockState.openaiNames.Alpha);

    const tgSel = document.getElementById('settings_preset_textgenerationwebui');
    tgSel.innerHTML = '';
    for (const name of mockState.textgenNames) {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name;
        if (name === 'TG1') opt.selected = true;
        tgSel.appendChild(opt);
    }
    tgSel.value = 'TG1';

    const instSel = document.getElementById('instruct_presets');
    instSel.innerHTML = '';
    for (const item of mockState.instructPresets) {
        const opt = document.createElement('option');
        opt.value = item.name;
        opt.textContent = item.name;
        if (item.name === 'InstA') opt.selected = true;
        instSel.appendChild(opt);
    }
    instSel.value = 'InstA';

    const sysSel = document.getElementById('sysprompt_select');
    sysSel.innerHTML = '';
    for (const item of mockState.systemPrompts) {
        const opt = document.createElement('option');
        opt.value = item.name;
        opt.textContent = item.name;
        if (item.name === 'SysA') opt.selected = true;
        sysSel.appendChild(opt);
    }
    sysSel.value = 'SysA';

    const reasonSel = document.getElementById('reasoning_select');
    reasonSel.innerHTML = '';
    for (const item of mockState.reasoningPresets) {
        const opt = document.createElement('option');
        opt.value = item.name;
        opt.textContent = item.name;
        if (item.name === 'ReasonA') opt.selected = true;
        reasonSel.appendChild(opt);
    }
    reasonSel.value = 'ReasonA';

    const koboldSel = document.getElementById('settings_preset');
    koboldSel.innerHTML = '<option value="gui" selected>GUI KoboldAI Settings</option>';
    koboldSel.value = 'gui';
}

beforeAll(async () => {
    createSelectElements();
    resetSelectOptions();
    ({ event_types } = await import('../public/scripts/events.js'));
    const pmMod = await import('../public/scripts/preset-manager.js');
    ({ getPresetManager } = pmMod);
    await pmMod.initPresetManager();
});

beforeEach(() => {
    mockState.oaiSettings.preset_settings_openai = 'Alpha';
    mockState.oaiSettings.global_preset_settings_openai = 'Alpha';
    mockState.oaiSettings.extensions = { world_info: { name: 'LinkedBook', data: { entries: {} } } };
    mockState.openaiSettings.splice(
        0,
        mockState.openaiSettings.length,
        { temperature: 0.7, extensions: { world_info: { name: 'LinkedBook', data: { entries: {} } } } },
        { temperature: 0.8, extensions: {} },
        { temperature: 0.9, extensions: {} },
    );
    for (const key of Object.keys(mockState.openaiNames)) {
        delete mockState.openaiNames[key];
    }
    Object.assign(mockState.openaiNames, { Alpha: 0, Beta: 1, Gamma: 2 });
    mockState.textgenNames.splice(0, mockState.textgenNames.length, 'TG1', 'TG2');
    mockState.textgenPresets.splice(0, mockState.textgenPresets.length, { temp: 0.7 }, { temp: 0.9 });
    mockState.textgenSettings.preset = 'TG1';
    mockState.instructPresets.splice(
        0,
        mockState.instructPresets.length,
        { name: 'InstA', input_sequence: 'User:' },
        { name: 'InstB', input_sequence: 'Human:' },
    );
    mockPowerUser.instruct.preset = 'InstA';
    mockState.systemPrompts.splice(
        0,
        mockState.systemPrompts.length,
        { name: 'SysA', content: 'Be helpful.' },
        { name: 'SysB', content: 'Be concise.' },
    );
    mockPowerUser.sysprompt.name = 'SysA';
    delete mockPowerUser.sysprompt.preset;
    mockState.reasoningPresets.splice(
        0,
        mockState.reasoningPresets.length,
        { name: 'ReasonA', prefix: '<t>', suffix: '</t>', separator: '\n' },
    );
    mockPowerUser.reasoning.name = 'ReasonA';
    delete mockPowerUser.reasoning.preset;
    mockPowerUser.preset_groups = {
        openai: [{ id: 'g1', name: 'Folder', presets: ['Alpha', 'Beta'] }],
    };

    resetSelectOptions();
    jest.clearAllMocks();
    confirmPopupMock.mockResolvedValue(1);
    readPresetDocumentMock.mockReset();
});

afterEach(() => {
    globalThis.fetch = origFetch;
});

describe('PresetManager atomic rename, delete-batch & trash undo', () => {
    test('renamePreset flushes settings, sends POST /api/presets/rename with idempotency key, reconciles delta, and updates keyed & indexed lists in-place', async () => {
        const fetchMock = jest.fn(async (url) => {
            if (url === '/api/presets/rename') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        apiId: 'openai',
                        oldName: 'Alpha',
                        newName: 'AlphaRenamed',
                        settingsDelta: {
                            operations: [
                                { op: 'replace', path: '/oai_settings/preset_settings_openai', value: 'AlphaRenamed' },
                                { op: 'replace', path: '/oai_settings/global_preset_settings_openai', value: 'AlphaRenamed' },
                                { op: 'replace', path: '/power_user/preset_groups/openai/0/presets', value: ['AlphaRenamed', 'Beta'] },
                            ],
                        },
                    }),
                };
            }
            if (url.startsWith('/api/presets/rename')) {
                return { ok: true, status: 200, json: async () => ({}) };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });
        globalThis.fetch = fetchMock;

        const pm = getPresetManager('openai');
        await pm.renamePreset('AlphaRenamed');

        expect(flushPendingSettingsSaveMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('/api/presets/rename');
        expect(init.headers['X-Idempotency-Key']).toBeTruthy();
        expect(JSON.parse(init.body)).toEqual({ apiId: 'openai', oldName: 'Alpha', newName: 'AlphaRenamed' });
        expect(pm.getSelectedPresetName()).toBe('AlphaRenamed');
        expect(mockState.openaiNames).toEqual({ Beta: 1, Gamma: 2, AlphaRenamed: 0 });
        expect(mockPowerUser.preset_groups.openai[0].presets).toEqual(['AlphaRenamed', 'Beta']);

        // Also test keyed advanced formatting API (`instruct`)
        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => ({
                ok: true,
                apiId: 'instruct',
                oldName: 'InstA',
                newName: 'InstRenamed',
                settingsDelta: {
                    operations: [{ op: 'replace', path: '/power_user/instruct/preset', value: 'InstRenamed' }],
                },
            }),
        });
        const instPm = getPresetManager('instruct');
        await instPm.renamePreset('InstRenamed');
        expect(instPm.getSelectedPresetName()).toBe('InstRenamed');
        expect(mockState.instructPresets[0].name).toBe('InstRenamed');
        expect(mockPowerUser.instruct.preset).toBe('InstRenamed');

        // sysprompt and reasoning store active template in `.name` (NOT `.preset`)
        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => ({
                ok: true,
                apiId: 'sysprompt',
                oldName: 'SysA',
                newName: 'SysRenamed',
                settingsDelta: { operations: [] },
            }),
        });
        const sysPm = getPresetManager('sysprompt');
        await sysPm.renamePreset('SysRenamed');
        expect(sysPm.getSelectedPresetName()).toBe('SysRenamed');
        expect(mockState.systemPrompts[0].name).toBe('SysRenamed');
        expect(mockPowerUser.sysprompt.name).toBe('SysRenamed');
        expect(mockPowerUser.sysprompt.preset).toBeUndefined();

        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => ({
                ok: true,
                apiId: 'reasoning',
                oldName: 'ReasonA',
                newName: 'ReasonRenamed',
                settingsDelta: { operations: [] },
            }),
        });
        const reasonPm = getPresetManager('reasoning');
        await reasonPm.renamePreset('ReasonRenamed');
        expect(reasonPm.getSelectedPresetName()).toBe('ReasonRenamed');
        expect(mockState.reasoningPresets[0].name).toBe('ReasonRenamed');
        expect(mockPowerUser.reasoning.name).toBe('ReasonRenamed');
        expect(mockPowerUser.reasoning.preset).toBeUndefined();
    });

    test('renamePreset surfaces 409 collision and 503 storage_read_only without mutating selection', async () => {
        globalThis.fetch = jest.fn()
            .mockResolvedValueOnce({
                ok: false,
                status: 409,
                json: async () => ({ code: 'rename_target_exists', error: 'Exists' }),
            })
            .mockResolvedValueOnce({
                ok: false,
                status: 503,
                json: async () => ({ error: 'storage_read_only' }),
            });

        const pm = getPresetManager('openai');
        await expect(pm.renamePreset('Beta')).rejects.toThrow('Preset could not be renamed');
        expect(toastrMock.error).toHaveBeenCalledWith('A preset with that name already exists.');
        expect(pm.getSelectedPresetName()).toBe('Alpha');

        await expect(pm.renamePreset('AlphaNew')).rejects.toThrow('Preset could not be renamed');
        expect(toastrMock.error).toHaveBeenCalledWith('Storage is currently read-only.');
        expect(pm.getSelectedPresetName()).toBe('Alpha');
    });

    test('deletePresetInteractive defers PRESET_DELETED + linked lorebook check until onCommit and restores via trash token + readPresetDocument', async () => {
        const trashDocs = new Map();
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : {};
            if (url === '/api/presets/delete-batch') {
                expect(init.headers['X-Idempotency-Key']).toBeTruthy();
                expect(body).toEqual({ apiId: 'openai', names: ['Alpha'], undoable: true });
                trashDocs.set('trash-p-1', {
                    Alpha: { temperature: 0.77, fromTrash: true, extensions: { world_info: { name: 'LinkedBook', data: { entries: {} } } } },
                });
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        apiId: 'openai',
                        undoToken: 'trash-p-1',
                        deleted: ['Alpha'],
                        failed: [],
                        settingsDelta: {
                            operations: [
                                { op: 'replace', path: '/oai_settings/preset_settings_openai', value: '' },
                                { op: 'replace', path: '/power_user/preset_groups/openai/0/presets', value: ['Beta'] },
                            ],
                        },
                    }),
                };
            }
            if (url === '/api/trash/restore') {
                return {
                    ok: true,
                    status: 200,
                    text: async () => JSON.stringify({
                        ok: true,
                        kind: 'preset',
                        restored: { repoRecords: [{ kind: 'preset', apiId: 'openai', name: 'Alpha' }] },
                        settingsDelta: {
                            operations: [{ op: 'replace', path: '/power_user/preset_groups/openai/0/presets', value: ['Alpha', 'Beta'] }],
                        },
                    }),
                    json: async () => ({
                        ok: true,
                        kind: 'preset',
                        restored: { repoRecords: [{ kind: 'preset', apiId: 'openai', name: 'Alpha' }] },
                        settingsDelta: {
                            operations: [{ op: 'replace', path: '/power_user/preset_groups/openai/0/presets', value: ['Alpha', 'Beta'] }],
                        },
                    }),
                };
            }
            if (url === '/api/trash/commit') {
                return {
                    ok: true,
                    status: 200,
                    text: async () => JSON.stringify({ ok: true }),
                    json: async () => ({ ok: true }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        readPresetDocumentMock.mockImplementation(async (_apiId, name) => trashDocs.get('trash-p-1')?.[name] || null);

        invalidatePresetStateCacheMock.mockClear();
        const pm = getPresetManager('openai');
        const deletedOk = await pm.deletePresetInteractive('Alpha');
        expect(deletedOk).toBe(true);
        expect(flushPendingSettingsSaveMock).toHaveBeenCalled();

        // PRESET_DELETED must NOT have fired before commit, yet presetStateRequestCache must already be evicted
        expect(eventSourceMock.emit).not.toHaveBeenCalledWith(event_types.PRESET_DELETED, expect.anything());
        expect(invalidatePresetStateCacheMock).toHaveBeenCalledWith({ target: { apiId: 'openai', name: 'Alpha' } });
        expect(maybeDeleteLinkedLorebookMock).not.toHaveBeenCalled();
        expect(showUndoToastMock).toHaveBeenCalledTimes(1);
        expect(pm.getAllPresets()).not.toContain('Alpha');
        expect(pm.getSelectedPresetName()).toBe('Beta');

        // Run Undo: must re-read from server (`readPresetDocument`), evict preset state cache, and never keep RAM snapshot
        invalidatePresetStateCacheMock.mockClear();
        const toastArgs = showUndoToastMock.mock.calls[0][0];
        await toastArgs.onUndo();
        expect(invalidatePresetStateCacheMock).toHaveBeenCalledWith({ target: { apiId: 'openai', name: 'Alpha' } });
        expect(readPresetDocumentMock).toHaveBeenCalledWith('openai', 'Alpha');
        expect(pm.getAllPresets()).toContain('Alpha');
        expect(pm.getSelectedPresetName()).toBe('Alpha');
        expect(mockState.openaiSettings[mockState.openaiNames.Alpha]).toMatchObject({ temperature: 0.77, fromTrash: true });
        expect(mockPowerUser.preset_groups.openai[0].presets).toEqual(['Alpha', 'Beta']);

        // Subsequent deletion settled with commit emits PRESET_DELETED + linked lorebook check
        await toastArgs.onCommit();
        expect(globalThis.fetch).toHaveBeenCalledWith('/api/trash/commit', expect.any(Object));
        expect(eventSourceMock.emit).toHaveBeenCalledWith(event_types.PRESET_DELETED, { apiId: 'openai', name: 'Alpha' });
        expect(maybeDeleteLinkedLorebookMock).toHaveBeenCalledWith({
            presetName: 'Alpha',
            extensions: { world_info: { name: 'LinkedBook', data: { entries: {} } } },
        });
    });

    test('deletePresetsInteractive keeps currently active preset active when restoring inactive batch presets', async () => {
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            if (url === '/api/presets/delete-batch') {
                expect(JSON.parse(init.body)).toEqual({ apiId: 'openai', names: ['Beta', 'Gamma'], undoable: true });
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        apiId: 'openai',
                        undoToken: 'trash-batch-1',
                        deleted: ['Beta', 'Gamma'],
                        failed: [],
                        settingsDelta: { operations: [] },
                    }),
                };
            }
            if (url === '/api/trash/restore') {
                return {
                    ok: true,
                    status: 200,
                    text: async () => JSON.stringify({
                        ok: true,
                        kind: 'preset',
                        restored: {
                            repoRecords: [
                                { kind: 'preset', apiId: 'openai', name: 'Beta' },
                                { kind: 'preset', apiId: 'openai', name: 'Gamma' },
                            ],
                        },
                        settingsDelta: { operations: [] },
                    }),
                    json: async () => ({
                        ok: true,
                        kind: 'preset',
                        restored: {
                            repoRecords: [
                                { kind: 'preset', apiId: 'openai', name: 'Beta' },
                                { kind: 'preset', apiId: 'openai', name: 'Gamma' },
                            ],
                        },
                        settingsDelta: { operations: [] },
                    }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });
        readPresetDocumentMock.mockImplementation(async (_apiId, name) => ({ temperature: name === 'Beta' ? 0.8 : 0.9 }));

        const pm = getPresetManager('openai');
        expect(pm.getSelectedPresetName()).toBe('Alpha');
        await pm.deletePresetsInteractive(['Beta', 'Gamma']);
        expect(pm.getAllPresets()).toEqual(['Alpha']);
        expect(pm.getSelectedPresetName()).toBe('Alpha');

        const { onUndo } = showUndoToastMock.mock.calls[0][0];
        await onUndo();
        expect(new Set(pm.getAllPresets())).toEqual(new Set(['Alpha', 'Beta', 'Gamma']));
        expect(pm.getSelectedPresetName()).toBe('Alpha');
    });

    test('deletePreset (non-undoable) calls /api/presets/delete-batch with undoable:false and preserves active selection on inactive delete', async () => {
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                ok: true,
                apiId: 'openai',
                undoToken: null,
                deleted: ['Beta'],
                failed: [],
                settingsDelta: { operations: [] },
            }),
        }));

        const pm = getPresetManager('openai');
        const ok = await pm.deletePreset('Beta');
        expect(ok).toBe(true);
        const [url, init] = globalThis.fetch.mock.calls[0];
        expect(url).toBe('/api/presets/delete-batch');
        expect(JSON.parse(init.body)).toEqual({ apiId: 'openai', names: ['Beta'], undoable: false });
        expect(pm.getSelectedPresetName()).toBe('Alpha');
        expect(showUndoToastMock).not.toHaveBeenCalled();
        expect(eventSourceMock.emit).toHaveBeenCalledWith(event_types.PRESET_DELETED, { apiId: 'openai', name: 'Beta' });

        // Deleting GUI preset on kobold remains blocked
        const koboldPm = getPresetManager('kobold');
        await expect(koboldPm.deletePreset()).resolves.toBeUndefined();
        expect(toastrMock.info).toHaveBeenCalledWith('Cannot delete GUI preset');
    });

    test('onCommit logs console.error with HTTP status on non-404 trash commit failure and ignores 404', async () => {
        let commitStatus = 500;
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/presets/delete-batch') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        apiId: 'openai',
                        undoToken: 'tok-preset-commit',
                        deleted: ['Beta'],
                        failed: [],
                        settingsDelta: { operations: [] },
                    }),
                };
            }
            if (url === '/api/trash/commit') {
                return {
                    ok: false,
                    status: commitStatus,
                    statusText: commitStatus === 404 ? 'Not Found' : 'Internal Server Error',
                    text: async () => JSON.stringify({
                        code: commitStatus === 404 ? 'trash_not_found' : 'commit_error',
                        message: commitStatus === 404 ? 'Already expired' : 'Preset trash purge failed',
                    }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const pm = getPresetManager('openai');
        await pm.deletePresetsInteractive(['Beta']);
        const { onCommit } = showUndoToastMock.mock.calls[0][0];

        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await onCommit();
            expect(errSpy).toHaveBeenCalledWith(
                expect.stringMatching(/HTTP 500.*Preset trash purge failed/),
                expect.any(Error),
            );

            errSpy.mockClear();
            commitStatus = 404;
            await onCommit();
            expect(errSpy).not.toHaveBeenCalled();
        } finally {
            errSpy.mockRestore();
        }
    });

    test('renamePreset updates unhydrated lazy slots in place without triggering sync hydration for old names', async () => {
        const loadSync = jest.fn((apiId, name) => ({ apiId, name, loaded: true }));

        mockState.openaiSettings.splice(0, mockState.openaiSettings.length, { temperature: 0.7 }, null);
        for (const k of Object.keys(mockState.openaiNames)) delete mockState.openaiNames[k];
        Object.assign(mockState.openaiNames, { Alpha: 0, OldOai: 1 });
        installLazyPresetSlots(mockState.openaiSettings, {
            apiId: 'openai',
            nameForIndex: (i) => (i === 1 ? 'OldOai' : 'Alpha'),
            loadSync,
        });

        mockState.textgenNames.splice(0, mockState.textgenNames.length, 'TG1', 'OldTg');
        mockState.textgenPresets.splice(0, mockState.textgenPresets.length, { temp: 0.7 }, null);
        installLazyPresetSlots(mockState.textgenPresets, {
            apiId: 'textgenerationwebui',
            nameForIndex: (i) => mockState.textgenNames[i],
            loadSync,
        });
        resetSelectOptions();

        globalThis.fetch = jest.fn(async (url, init) => {
            if (url === '/api/presets/rename') {
                const payload = JSON.parse(init.body);
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        oldName: payload.oldName,
                        newName: payload.newName,
                        renamedStates: 2,
                        settingsDelta: { operations: [] },
                    }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const oaiPm = getPresetManager('openai');
        eventSourceMock.emit.mockClear();
        invalidatePresetStateCacheMock.mockClear();
        await oaiPm.renamePreset('NewOai', { oldName: 'OldOai' });
        expect(invalidatePresetStateCacheMock).toHaveBeenCalledWith({ target: { apiId: 'openai', name: 'OldOai' } });
        expect(invalidatePresetStateCacheMock).toHaveBeenCalledWith({ target: { apiId: 'openai', name: 'NewOai' } });
        expect(eventSourceMock.emit).toHaveBeenCalledWith(event_types.PRESET_RENAMED_BEFORE, { apiId: 'openai', oldName: 'OldOai', newName: 'NewOai' });
        expect(eventSourceMock.emit).toHaveBeenCalledWith(event_types.PRESET_RENAMED, { apiId: 'openai', oldName: 'OldOai', newName: 'NewOai' });
        expect(loadSync).not.toHaveBeenCalled();
        expect(mockState.openaiNames.OldOai).toBeUndefined();
        expect(mockState.openaiNames.NewOai).toBe(1);
        expect(peekPresetSlot(mockState.openaiSettings, 1)).toBeNull();
        expect(getLazyPresetSlotName(mockState.openaiSettings, 1)).toBe('NewOai');
        expect(mockState.openaiSettings[1]).toEqual({ apiId: 'openai', name: 'NewOai', loaded: true });
        expect(loadSync).toHaveBeenCalledTimes(1);
        expect(loadSync).toHaveBeenCalledWith('openai', 'NewOai');

        loadSync.mockClear();
        const tgPm = getPresetManager('textgenerationwebui');
        await tgPm.renamePreset('NewTg', { oldName: 'OldTg' });
        expect(loadSync).not.toHaveBeenCalled();
        expect(mockState.textgenNames[1]).toBe('NewTg');
        expect(peekPresetSlot(mockState.textgenPresets, 1)).toBeNull();
        expect(getLazyPresetSlotName(mockState.textgenPresets, 1)).toBe('NewTg');
        expect(mockState.textgenPresets[1]).toEqual({ apiId: 'textgenerationwebui', name: 'NewTg', loaded: true });
        expect(loadSync).toHaveBeenCalledTimes(1);
        expect(loadSync).toHaveBeenCalledWith('textgenerationwebui', 'NewTg');
    });

    test('_collectLinkedLorebookExtensions skips corrupt presets whose async hydration fails instead of triggering sync XHR', async () => {
        const pm = getPresetManager('openai');
        const hydrateSpy = jest.spyOn(pm, 'ensurePresetHydrated').mockRejectedValueOnce(new Error('HTTP 422 corrupt preset'));
        const readExtSpy = jest.spyOn(pm, 'readPresetExtensionField');
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const byName = await pm._collectLinkedLorebookExtensions(['Alpha']);
            expect(byName.size).toBe(0);
            expect(readExtSpy).not.toHaveBeenCalled();
        } finally {
            hydrateSpy.mockRestore();
            readExtSpy.mockRestore();
            warnSpy.mockRestore();
        }
    });
});
