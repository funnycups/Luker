/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import lodash from 'lodash';
import { cloneAsJsonWire } from '../public/scripts/util/json-clone.js';
import { areLookupNamesEqual, findCanonicalNameInList } from '../public/scripts/util/lookup-name.js';
import { encodeCardBoundOptionValue } from '../public/scripts/lib/preset-ref-codec.js';

globalThis.structuredClone ??= (v) => JSON.parse(JSON.stringify(v));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const capturedSelect2Configs = new Map();

function loadRealJQuery() {
    const jqSource = fs.readFileSync(
        path.resolve(__dirname, '../public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
    window.jQuery.fn.select2 = function (arg) {
        if (arg && typeof arg === 'object') {
            this.each((_, el) => {
                capturedSelect2Configs.set(el.id, arg);
                window.jQuery(el).data('select2', { $dropdown: null });
            });
        }
        return this;
    };
}

loadRealJQuery();
globalThis.toastr = {
    info: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
};

const eventListeners = new Map();
const eventSourceMock = {
    emit: jest.fn(async (eventName, payload) => {
        const handlers = eventListeners.get(eventName) || [];
        for (const fn of handlers) {
            await fn(payload);
        }
    }),
    on: jest.fn((eventName, fn) => {
        if (!eventListeners.has(eventName)) eventListeners.set(eventName, []);
        eventListeners.get(eventName).push(fn);
    }),
};

const mockPowerUser = {
    context: {},
    instruct: {},
    sysprompt: {},
    reasoning: {},
    preset_groups: {},
};

const mockState = {
    oaiSettings: { extensions: {} },
    openaiSettings: [{ temperature: 0.7 }, { temperature: 0.8 }, { temperature: 0.9 }],
    openaiNames: { Alpha: 0, Beta: 1, SharedName: 2 },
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
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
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
    ensureOpenAIPresetHydrated: jest.fn(async () => null),
    getActiveCardBoundGhostSnapshot: () => null,
    getChatCompletionModel: jest.fn(),
    getChatCompletionPreset: () => ({}),
    getPresetApplicationPromise: jest.fn(async () => {}),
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
    power_user: mockPowerUser,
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
let event_types;

function resetDomOptions({ includeCardBound = false } = {}) {
    const select = document.getElementById('settings_preset_openai');
    select.innerHTML = '';
    if (includeCardBound) {
        const og = document.createElement('optgroup');
        og.label = 'Card-bound';
        og.setAttribute('data-luker-card-bound', '1');
        const ghost = document.createElement('option');
        ghost.value = encodeCardBoundOptionValue('alice.png', 'SharedName');
        ghost.textContent = 'SharedName';
        ghost.setAttribute('data-luker-char-bound', '1');
        og.appendChild(ghost);
        select.appendChild(og);
    }
    for (const [name, idx] of Object.entries(mockState.openaiNames)) {
        const opt = document.createElement('option');
        opt.value = String(idx);
        opt.textContent = name;
        if (idx === 0) opt.selected = true;
        select.appendChild(opt);
    }
}

beforeAll(async () => {
    document.body.innerHTML = `
        <select id="settings_preset_openai" data-preset-manager-for="openai"></select>
        <select id="settings_preset" data-preset-manager-for="kobold">
            <option value="gui" selected>GUI KoboldAI Settings</option>
            <option value="0">KoboldOne</option>
        </select>
    `;
    resetDomOptions();
    ({ event_types } = await import('../public/scripts/events.js'));
    const pmMod = await import('../public/scripts/preset-manager.js');
    ({ getPresetManager } = pmMod);
    await pmMod.initPresetManager();
});

beforeEach(() => {
    mockPowerUser.preset_groups = {};
    eventSourceMock.emit.mockClear();
    resetDomOptions();
});

describe('PresetManager preset group fixes', () => {
    test('getAllPresets, findPreset, and canDeletePreset exclude group header options', () => {
        const pm = getPresetManager('openai');
        const parentId = pm.createPresetGroup('Alpha');
        const childId = pm.createPresetGroup('RP Folder', parentId);
        pm.addPresetToGroup('Beta', childId);
        pm.rebuildSelectWithGroups();

        const headerOptions = Array.from(document.querySelectorAll('#settings_preset_openai option[data-preset-group-header="true"]'));
        expect(headerOptions.map(o => o.textContent)).toEqual(['Alpha', 'RP Folder']);

        expect(pm.getAllPresets()).toEqual(['Alpha', 'SharedName', 'Beta']);
        expect(pm.findPreset('Alpha')).toBe('0');
        expect(pm.findPreset('RP Folder')).toBeUndefined();
        expect(pm.canDeletePreset('RP Folder')).toBe(false);
        expect(pm.canDeletePreset('Alpha', headerOptions[0])).toBe(false);
    });

    test('rebuildSelectWithGroups preserves card-bound optgroup and same-named global preset inside a group', () => {
        resetDomOptions({ includeCardBound: true });
        const pm = getPresetManager('openai');
        const gid = pm.createPresetGroup('GlobalGroup');
        pm.addPresetToGroup('SharedName', gid);
        pm.rebuildSelectWithGroups();

        const select = document.getElementById('settings_preset_openai');
        const cardGroup = select.querySelector('optgroup[data-luker-card-bound="1"]');
        expect(cardGroup).not.toBeNull();
        expect(select.firstElementChild).toBe(cardGroup);

        const cardOpts = Array.from(cardGroup.querySelectorAll('option'));
        expect(cardOpts).toHaveLength(1);
        expect(cardOpts[0].getAttribute('data-luker-char-bound')).toBe('1');
        expect(cardOpts[0].value).toBe(encodeCardBoundOptionValue('alice.png', 'SharedName'));

        const memberOpts = Array.from(select.querySelectorAll(`option[data-preset-group-id="${gid}"][data-preset-group-member="true"]`));
        expect(memberOpts).toHaveLength(1);
        expect(memberOpts[0].value).toBe('2');
        expect(memberOpts[0].textContent).toBe('SharedName');
        expect(memberOpts[0].getAttribute('data-luker-char-bound')).toBeNull();
    });

    test('deleting the last preset group cleans stale header and member DOM attributes', () => {
        const pm = getPresetManager('openai');
        const gid = pm.createPresetGroup('OnlyGroup');
        pm.addPresetToGroup('Beta', gid);
        pm.rebuildSelectWithGroups();

        expect(document.querySelectorAll('#settings_preset_openai option[data-preset-group-header="true"]')).toHaveLength(1);

        pm.deletePresetGroup(gid);
        pm.rebuildSelectWithGroups();

        expect(document.querySelectorAll('#settings_preset_openai option[data-preset-group-header="true"]')).toHaveLength(0);
        expect(document.querySelectorAll('#settings_preset_openai option[data-preset-group-member="true"]')).toHaveLength(0);
        expect(pm.getAllPresets()).toEqual(['Alpha', 'SharedName', 'Beta']);
    });

    test('orphaned and cyclic parentId groups render without losing member presets', () => {
        const pm = getPresetManager('openai');
        mockPowerUser.preset_groups.openai = [
            { id: 'orphan', name: 'Orphan', parentId: 'missing-parent', presets: ['Alpha'] },
            { id: 'cyc-a', name: 'Cycle A', parentId: 'cyc-b', presets: ['Beta'] },
            { id: 'cyc-b', name: 'Cycle B', parentId: 'cyc-a', presets: ['SharedName'] },
        ];

        pm.rebuildSelectWithGroups();

        const names = pm.getAllPresets();
        expect(names).toEqual(expect.arrayContaining(['Alpha', 'Beta', 'SharedName']));
        expect(names).toHaveLength(3);
    });

    test('group mutations and PRESET_DELETED emit PRESET_GROUPS_CHANGED', async () => {
        const pm = getPresetManager('openai');
        expect(event_types.PRESET_GROUPS_CHANGED).toBe('preset_groups_changed');

        const gid = pm.createPresetGroup('Writers');
        expect(eventSourceMock.emit).toHaveBeenCalledWith('preset_groups_changed', { apiId: 'openai' });

        eventSourceMock.emit.mockClear();
        pm.renamePresetGroup(gid, 'Storytellers');
        expect(eventSourceMock.emit).toHaveBeenCalledWith('preset_groups_changed', { apiId: 'openai' });

        eventSourceMock.emit.mockClear();
        pm.addPresetToGroup('Beta', gid);
        expect(eventSourceMock.emit).toHaveBeenCalledWith('preset_groups_changed', { apiId: 'openai' });

        eventSourceMock.emit.mockClear();
        pm.updatePresetNameInGroups('Beta', 'BetaRenamed');
        expect(eventSourceMock.emit).toHaveBeenCalledWith('preset_groups_changed', { apiId: 'openai' });

        // Simulate openai.js direct deletion emitting PRESET_DELETED
        eventSourceMock.emit.mockClear();
        await eventSourceMock.emit(event_types.PRESET_DELETED, { apiId: 'openai', name: 'BetaRenamed' });
        expect(pm.getGroupForPreset('BetaRenamed')).toBeNull();
        expect(eventSourceMock.emit).toHaveBeenCalledWith('preset_groups_changed', { apiId: 'openai' });

        eventSourceMock.emit.mockClear();
        pm.deletePresetGroup(gid);
        expect(eventSourceMock.emit).toHaveBeenCalledWith('preset_groups_changed', { apiId: 'openai' });
    });

    test('primary select2 templateResult hides group button on card-bound and gui options and matcher skips headers during search', () => {
        const openaiCfg = capturedSelect2Configs.get('settings_preset_openai');
        const koboldCfg = capturedSelect2Configs.get('settings_preset');
        expect(openaiCfg).toBeDefined();
        expect(typeof openaiCfg.matcher).toBe('function');

        const cardOpt = document.createElement('option');
        cardOpt.value = encodeCardBoundOptionValue('alice.png', 'SharedName');
        cardOpt.textContent = 'SharedName';
        cardOpt.setAttribute('data-luker-char-bound', '1');
        const cardRendered = openaiCfg.templateResult({ id: cardOpt.value, text: 'SharedName', element: cardOpt });
        expect(cardRendered.find('.luker-action-select2-option__group')).toHaveLength(0);

        const guiOpt = document.querySelector('#settings_preset option[value="gui"]');
        const guiRendered = koboldCfg.templateResult({ id: 'gui', text: 'GUI KoboldAI Settings', element: guiOpt });
        expect(guiRendered.find('.luker-action-select2-option__group')).toHaveLength(0);

        const headerOpt = document.createElement('option');
        headerOpt.value = '__group_header__g1';
        headerOpt.textContent = 'Story Group';
        headerOpt.dataset.presetGroupHeader = 'true';
        headerOpt.dataset.presetGroupId = 'g1';

        const memberOpt = document.createElement('option');
        memberOpt.value = '1';
        memberOpt.textContent = 'Story Draft';
        memberOpt.dataset.presetGroupMember = 'true';
        memberOpt.dataset.presetGroupId = 'g1';

        const headerDatum = { id: headerOpt.value, text: headerOpt.textContent, element: headerOpt };
        const memberDatum = { id: memberOpt.value, text: memberOpt.textContent, element: memberOpt };

        // Empty search keeps headers and members
        expect(openaiCfg.matcher({ term: '' }, headerDatum)).toBe(headerDatum);
        expect(openaiCfg.matcher({ term: '' }, memberDatum)).toBe(memberDatum);

        // Non-empty search skips headers even when text matches, and keeps matching member
        expect(openaiCfg.matcher({ term: 'Story' }, headerDatum)).toBeNull();
        expect(openaiCfg.matcher({ term: 'story' }, memberDatum)).toBe(memberDatum);
        expect(openaiCfg.matcher({ term: 'nomatch' }, memberDatum)).toBeNull();
    });

    test('primary select2 unhides collapsed group members during search and restores collapse when cleared', () => {
        const pm = getPresetManager('openai');
        const gid = pm.createPresetGroup('Story Group');
        pm.addPresetToGroup('Beta', gid);
        pm.rebuildSelectWithGroups();

        const $select = window.jQuery('#settings_preset_openai');
        const $dropdown = window.jQuery(`
            <span class="select2-dropdown">
                <span class="select2-search"><input class="select2-search__field" value=""></span>
                <span class="select2-results">
                    <ul class="select2-results__options">
                        <li class="select2-results__option">
                            <div class="luker-preset-group-header" data-preset-group-id="${gid}" data-preset-group-parent-id="">
                                <i class="luker-preset-group-chevron"></i>
                            </div>
                        </li>
                        <li class="select2-results__option">
                            <div class="luker-preset-group-member" data-preset-group-id="${gid}">Beta</div>
                        </li>
                    </ul>
                </span>
            </span>
        `);
        $select.data('select2', { $dropdown });

        const origRaf = globalThis.requestAnimationFrame;
        globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };
        try {
            $select.trigger('select2:open');
            const $memberLi = $dropdown.find('.luker-preset-group-member').closest('.select2-results__option');
            expect($memberLi.hasClass('luker-preset-group-member--hidden')).toBe(true);

            const $search = $dropdown.find('.select2-search__field');
            $search.val('Beta').trigger('input');
            expect($memberLi.hasClass('luker-preset-group-member--hidden')).toBe(false);

            $search.val('').trigger('input');
            expect($memberLi.hasClass('luker-preset-group-member--hidden')).toBe(true);
        } finally {
            globalThis.requestAnimationFrame = origRaf;
        }
    });

    test('updateList with { select: false } emits PRESET_GROUPS_CHANGED without changing active selection', () => {
        const pm = getPresetManager('openai');
        const select = document.getElementById('settings_preset_openai');
        expect(select.value).toBe('0');
        eventSourceMock.emit.mockClear();

        pm.updateList('SilentImported', { temp: 1 }, { select: false });

        expect(select.value).toBe('0');
        expect(pm.getAllPresets()).toContain('SilentImported');
        expect(eventSourceMock.emit).toHaveBeenCalledWith('preset_groups_changed', {
            apiId: 'openai',
            name: 'SilentImported',
        });
    });
});
