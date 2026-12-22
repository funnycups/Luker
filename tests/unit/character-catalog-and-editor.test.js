/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import v8 from 'node:v8';

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
    characterToEntity,
    createCharacterCatalogController,
    groupToEntity,
    tagToEntity,
} from '../../public/scripts/character/catalog-controller.js';
import {
    CHARACTER_DATA_PATH_TO_FORM_DOM,
    createCharacterEditorController,
    getDotPath,
    setDotPath,
} from '../../public/scripts/character/editor-controller.js';
import { loadCharacterResource } from '../../public/scripts/character/resource-read.js';
import { event_types, eventSource } from '../../public/scripts/events.js';
import { resetResourceReads } from '../../public/scripts/resource-read.js';
import {
    appRuntimeState,
    resetAllRuntimeStores,
    setCharacters,
    setChat,
    setChatMetadata,
    setCreateSave,
    setFavChChecked,
    setIsCharacterDeletionInProgress,
    setIsGroupGenerating,
    setIsSendPress,
    setMenuTypeValue,
    setName1,
    setName2,
    setSelectedButton,
    setThisChid,
} from '../../public/scripts/state/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

globalThis.structuredClone ??= (value) => v8.deserialize(v8.serialize(value));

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

$.fn.pagination = function (opts) {
    if (opts && typeof opts === 'object' && typeof opts.callback === 'function') {
        void opts.callback(opts.dataSource || []);
    }
    return this;
};

function buildCharacterCatalogAndEditorDom() {
    document.body.className = '';
    document.body.innerHTML = `
        <div id="rm_info_avatar"></div>
        <button id="character_cross"></button>
        <div id="rm_button_selected_ch"><h2></h2></div>
        <button id="delete_button"></button>
        <div id="delete_button_div"></div>
        <button id="export_button"></button>
        <button id="rm_button_back"></button>
        <button id="dupe_button"></button>
        <span id="create_button_label"></span>
        <button id="char_connections_button"></button>
        <button id="set_chat_character_settings"></button>
        <button id="character_import_button"></button>
        <h3 id="character_popup-button-h3"></h3>
        <div id="creator_notes_spoiler"></div>
        <div id="avatar_div"></div>
        <img id="avatar_load_preview" />
        <button id="renameCharButton"></button>
        <div id="name_div"></div>
        <button class="open_alternate_greetings"></button>
        <button id="set_character_world"></button>
        <input type="checkbox" id="fav_checkbox" />
        <button id="favorite_button"></button>
        <div class="form_create_bottom_buttons_block"><button class="chat_lorebook_button"></button></div>
        <div id="character_open_media_overrides"></div>
        <span id="character_media_allowed_icon"></span>
        <span id="character_media_forbidden_icon"></span>
        <button id="character_source"></button>
        <input type="checkbox" id="card_app_enabled" />
        <input id="card_app_entry" />
        <input id="selected_chat_pole" />
        <input id="create_date_pole" />
        <input id="chat_import_avatar_url" />
        <input id="chat_import_character_name" />
        <input id="character_import_file_type" />
        <input id="character_search_bar" />
        <select id="character_sort_order">
            <option data-field="search" hidden></option>
            <option data-order="asc" data-field="name"></option>
        </select>
        <div id="rm_print_characters_pagination"></div>
        <div id="rm_print_characters_block"></div>
        <div id="character_template" style="display: none;">
            <div class="character_select">
                <div class="avatar"><img /></div>
                <span class="ch_name"></span>
                <span class="ch_avatar_url"></span>
                <span class="ch_fav_icon"></span>
                <input class="ch_fav" />
                <span class="ch_assistant"></span>
                <div class="ch_description"></div>
                <div class="character_version"></div>
                <div class="tags"></div>
            </div>
        </div>
        <div id="bogus_folder_back_template" style="display: none;">
            <div class="bogus_folder_select"></div>
        </div>
        <div id="inline_avatar_template" style="display: none;">
            <div class="avatar"><img /><input class="ch_fav" /></div>
        </div>
        <div id="alternate_greetings_template" style="display: none;">
            <div class="alternate_grettings">
                <div class="alternate_grettings_hint"></div>
                <div class="alternate_greetings_list"></div>
                <button class="add_alternate_greeting"></button>
            </div>
        </div>
        <div id="alternate_greeting_form_template" style="display: none;">
            <div class="alternate_greeting">
                <span class="greeting_index"></span>
                <textarea class="alternate_greeting_text"></textarea>
                <button class="editor_maximize"></button>
                <button class="delete_alternate_greeting"></button>
                <button class="move_up_alternate_greeting"></button>
                <button class="move_down_alternate_greeting"></button>
            </div>
        </div>
        <form id="form_create" actiontype="editcharacter">
            <input id="character_name_pole" name="ch_name" value="Alice" />
            <input id="avatar_url_pole" name="avatar_url" value="alice.png" />
            <input type="file" id="add_avatar_button" name="avatar" />
            <textarea id="description_textarea" name="description">Initial desc</textarea>
            <textarea id="personality_textarea" name="personality">Kind</textarea>
            <textarea id="firstmessage_textarea" name="first_mes">Hello</textarea>
            <input id="scenario_pole" name="scenario" value="" />
            <textarea id="mes_example_textarea" name="mes_example"></textarea>
            <textarea id="creator_notes_textarea" name="creator_notes"></textarea>
            <textarea id="system_prompt_textarea" name="system_prompt"></textarea>
            <textarea id="post_history_instructions_textarea" name="post_history_instructions"></textarea>
            <textarea id="tags_textarea" name="tags">fantasy</textarea>
            <textarea id="creator_textarea" name="creator"></textarea>
            <textarea id="character_version_textarea" name="character_version">1.0</textarea>
            <input id="talkativeness_slider" name="talkativeness" value="0.5" />
            <input id="character_world" name="world" value="" />
            <textarea id="depth_prompt_prompt" name="depth_prompt_prompt"></textarea>
            <input id="depth_prompt_depth" name="depth_prompt_depth" value="4" />
            <input id="depth_prompt_role" name="depth_prompt_role" value="system" />
            <input id="character_json_data" name="json_data" value="" />
            <input id="create_button" type="submit" value="Save" />
        </form>
    `;
    const addAvatarInput = document.getElementById('add_avatar_button');
    Object.defineProperty(addAvatarInput, 'files', {
        configurable: true,
        writable: true,
        value: [],
    });
}

function createResponse({ ok = true, status = 200, statusText = 'OK', jsonBody = {}, textBody = null, contentType = 'application/json', headers = {} } = {}) {
    const rawText = textBody !== null ? textBody : JSON.stringify(jsonBody);
    const normalizedHeaders = new Map(
        Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]),
    );
    if (!normalizedHeaders.has('content-type')) {
        normalizedHeaders.set('content-type', contentType);
    }
    return {
        ok,
        status,
        statusText,
        headers: {
            get(name) {
                return normalizedHeaders.get(String(name).toLowerCase()) ?? null;
            },
        },
        async text() {
            return rawText;
        },
        async json() {
            return jsonBody;
        },
        async blob() {
            return new Blob([rawText], { type: contentType });
        },
    };
}

function makeToastrSpy() {
    return {
        info: jest.fn(),
        warning: jest.fn(),
        error: jest.fn(),
        success: jest.fn(),
    };
}

function makeJsonData(data) {
    return JSON.stringify({ data });
}

function makeCharacter(overrides = {}) {
    const { data: dataOverrides, json_data: jsonDataOverride, ...rest } = overrides;
    const data = {
        name: 'Alice',
        description: 'Initial desc',
        personality: 'Kind',
        scenario: '',
        first_mes: 'Hello',
        mes_example: '',
        creator_notes: '',
        system_prompt: '',
        post_history_instructions: '',
        tags: ['fantasy'],
        creator: '',
        character_version: '1.0',
        alternate_greetings: [],
        extensions: { talkativeness: 0.5, fav: false, world: '' },
        ...(dataOverrides || {}),
    };
    return {
        name: data.name,
        avatar: 'alice.png',
        chat: 'Alice - 2026-01-01',
        create_date: '2026-01-01',
        ...rest,
        data,
        json_data: jsonDataOverride ?? makeJsonData(data),
    };
}

function makeBaseEditorHost(overrides = {}) {
    resetAllRuntimeStores();
    buildCharacterCatalogAndEditorDom();
    const characters = overrides.characters ?? [makeCharacter()];
    const thisChid = overrides.this_chid !== undefined ? overrides.this_chid : '0';
    const menuType = overrides.menu_type ?? 'character_edit';
    const selectedButton = overrides.selected_button ?? 'character_edit';
    const favChChecked = overrides.fav_ch_checked ?? false;
    const isCharacterDeletionInProgress = overrides.isCharacterDeletionInProgress ?? false;
    const createSave = overrides.create_save ?? {
        name: '',
        description: '',
        creator_notes: '',
        character_version: '',
        post_history_instructions: '',
        system_prompt: '',
        tags: '',
        creator: '',
        personality: '',
        first_message: '',
        talkativeness: 0.5,
        scenario: '',
        depth_prompt_prompt: '',
        depth_prompt_depth: 4,
        depth_prompt_role: 'system',
        mes_example: '',
        alternate_greetings: [],
        world: '',
        extensions: {},
        extra_books: [],
        avatar: null,
    };
    setCharacters(characters);
    setThisChid(thisChid);
    setMenuTypeValue(menuType);
    setSelectedButton(selectedButton);
    setFavChChecked(favChChecked);
    setIsCharacterDeletionInProgress(isCharacterDeletionInProgress);
    setCreateSave(createSave);
    setIsGroupGenerating(overrides.is_group_generating ?? false);
    setIsSendPress(overrides.is_send_press ?? false);

    const toastr = overrides.toastr ?? makeToastrSpy();
    globalThis.toastr = toastr;

    const host = {
        setThisChid: (value) => { setThisChid(value); },
        setMenuType: (value) => { setMenuTypeValue(value); },
        setSelectedButton: (value) => { setSelectedButton(value); },
        setFavChChecked: (value) => { setFavChChecked(value); },
        getSelectedGroup: () => overrides.selected_group ?? null,
        getPowerUser: () => overrides.power_user ?? { never_resize_avatars: true },
        getWorldInfo: () => overrides.world_info ?? { charLore: [] },
        getWorldNames: () => overrides.world_names ?? [],
        Popup: overrides.Popup ?? class StubPopup {
            constructor() {
                this.cropData = undefined;
            }
            async show() {
                return null;
            }
        },
        POPUP_TYPE: { CROP: 'crop', TEXT: 'text', CONFIRM: 'confirm' },
        POPUP_RESULT: { AFFIRMATIVE: 1, CANCELLED: 0 },
        lodash: { isEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
        debounce: overrides.debounce ?? ((fn, _wait) => {
            let timer;
            return () => {
                clearTimeout(timer);
                timer = setTimeout(fn, overrides.defaultSaveEditTimeout ?? 20);
            };
        }),
        getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-token' }),
        getCharacterName: (char) => char?.data?.name || char?.name || '',
        getBase64Async: jest.fn(async () => 'data:image/png;base64,AAA'),
        getThumbnailUrl: (type, file) => `/thumbnail?type=${type}&file=${encodeURIComponent(file)}`,
        ensureImageFormatSupported: jest.fn(async (file) => file),
        getCharaFilename: () => 'alice',
        charUpdatePrimaryWorld: jest.fn(async () => true),
        charSetAuxWorlds: jest.fn(),
        saveSettingsDebounced: jest.fn(),
        favsToHotswap: jest.fn(),
        createTagMapFromList: jest.fn(),
        callGenericPopup: jest.fn(async () => true),
        getCharactersList: jest.fn(async () => {}),
        getOneCharacter: jest.fn(async () => true),
        unshallowCharacter: jest.fn(async () => {}),
        select_rm_info: jest.fn(),
        regenerateFirstCharacterMessageIfNeeded: jest.fn(async () => {}),
        ...overrides.host,
    };

    return { host, characters, createSave, toastr, getChid: () => appRuntimeState.characterCatalog.this_chid };
}

function makeBaseCatalogHost(overrides = {}) {
    resetAllRuntimeStores();
    buildCharacterCatalogAndEditorDom();
    const characters = overrides.characters ?? [];
    const groups = overrides.groups ?? [];
    const tags = overrides.tags ?? [];
    const chat = overrides.chat ?? [];
    const createSave = overrides.create_save ?? { avatar: null, name: '' };

    setCharacters(characters);
    setChat(chat);
    setThisChid(overrides.this_chid !== undefined ? overrides.this_chid : undefined);
    setMenuTypeValue(overrides.menu_type ?? 'characters');
    setSelectedButton(overrides.selected_button ?? 'characters');
    setChatMetadata(overrides.chat_metadata ?? {});
    setFavChChecked(overrides.fav_ch_checked ?? false);
    setIsCharacterDeletionInProgress(overrides.isCharacterDeletionInProgress ?? false);
    setCreateSave(createSave);
    setName1(overrides.name1 ?? 'User');
    setName2(overrides.name2 ?? 'Alice');
    setIsGroupGenerating(overrides.is_group_generating ?? false);
    setIsSendPress(overrides.is_send_press ?? false);

    const toastr = overrides.toastr ?? makeToastrSpy();
    globalThis.toastr = toastr;

    const accountMap = new Map(overrides.accountStorageEntries || []);
    const accountStorage = {
        getItem: (key) => accountMap.get(key) ?? null,
        setItem: (key, val) => accountMap.set(key, val),
        removeItem: (key) => accountMap.delete(key),
    };
    const entitiesFilter = overrides.entitiesFilter ?? {
        hasAnyFilter: () => false,
        getFilterData: () => undefined,
        applyFilters: (list) => list,
        clearFuzzySearchCaches: jest.fn(),
    };

    const host = {
        getGroups: () => groups,
        getTags: () => tags,
        setCharacterId: (value) => { setThisChid(value); },
        setCharacterName: jest.fn((value) => { setName2(value); }),
        setActiveCharacter: jest.fn(),
        resetSelectedGroup: jest.fn(),
        getSelectedGroup: () => overrides.selected_group ?? null,
        getSafetyChat: () => [],
        setMenuType: (value) => { setMenuTypeValue(value); },
        getPowerUser: () => overrides.power_user ?? { bogus_folders: false, charListGrid: false, tag_import_setting: 0 },
        getEntitiesFilter: () => entitiesFilter,
        getAccountStorage: () => accountStorage,
        DOMPurify: {
            sanitize: (val) => String(val ?? '').replace(/<[^>]*>/g, ''),
        },
        Popup: overrides.Popup ?? {
            show: {
                text: jest.fn(async () => 1),
                confirm: jest.fn(async () => 1),
            },
        },
        POPUP_TYPE: { CONFIRM: 'confirm', INPUT: 'input', TEXT: 'text' },
        POPUP_RESULT: { AFFIRMATIVE: 1, CANCELLED: 0 },
        FILTER_TYPES: { SEARCH: 'search', FOLDER: 'folder' },
        FILTER_STATES: { SELECTED: 'selected', UNDEFINED: 'undefined' },
        tag_filter_type: { character: 'character', group_members_list: 'gml', group_candidates_list: 'gcl' },
        tag_import_setting: { NONE: 0, ALL: 1 },
        PAGINATION_TEMPLATE: '<%= currentPage %>',
        INTERACTABLE_CONTROL_CLASS: 'interactable',
        getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-token' }),
        consumePrimedCharactersSnapshot: overrides.consumePrimedCharactersSnapshot ?? jest.fn(() => null),
        loadGroups: overrides.loadGroups ?? jest.fn(async () => {}),
        humanizedDateTime: () => '2026-01-01@00h00m00s',
        getCharacterName: (char) => char?.data?.name || char?.name || '',
        isCharacterFavorite: (char) => Boolean(char?.data?.extensions?.fav),
        getCharacterCreatorNotes: (char) => char?.data?.creator_notes || '',
        getCharacterDescription: (char) => char?.data?.description || '',
        getCharacterWorld: (char) => char?.data?.extensions?.world || '',
        getCharacterVersion: (char) => char?.data?.character_version || '',
        getCharacterSystemPrompt: (char) => char?.data?.system_prompt || '',
        getCharacterPostHistoryInstructions: (char) => char?.data?.post_history_instructions || '',
        getCharacterTags: (char) => char?.data?.tags || [],
        getCharacterCreator: (char) => char?.data?.creator || '',
        getCharacterPersonality: (char) => char?.data?.personality || '',
        getCharacterFirstMessage: (char) => char?.data?.first_mes || '',
        getCharacterScenario: (char) => char?.data?.scenario || '',
        getCharacterDepthPromptPrompt: (char) => char?.data?.extensions?.depth_prompt?.prompt || '',
        getCharacterDepthPromptDepth: (char) => char?.data?.extensions?.depth_prompt?.depth,
        getCharacterDepthPromptRole: (char) => char?.data?.extensions?.depth_prompt?.role,
        getCharacterTalkativeness: (char) => char?.data?.extensions?.talkativeness,
        getCharacterMesExample: (char) => char?.data?.mes_example || '',
        getThumbnailUrl: (type, file) => `/thumbnail?type=${type}&file=${encodeURIComponent(file)}`,
        getPermanentAssistantAvatar: () => '__assistant__.png',
        filterByTagState: (list) => list,
        isBogusFolder: () => false,
        isBogusFolderOpen: () => false,
        compareTagsForSort: () => 0,
        isFilterState: (val, expected) => val === expected,
        sortEntitiesList: jest.fn(),
        printTagList: jest.fn(),
        printTagFilters: jest.fn(),
        applyTagsOnCharacterSelect: jest.fn(),
        applyTagsOnGroupSelect: jest.fn(),
        getGroupBlock: jest.fn(),
        getGroupAvatar: jest.fn(),
        getTagBlock: jest.fn(),
        importTags: jest.fn(async () => {}),
        renderTemplateAsync: jest.fn(async () => '<div>confirm</div>'),
        callGenericPopup: overrides.callGenericPopup ?? jest.fn(async () => 1),
        favsToHotswap: jest.fn(),
        updatePersonaConnectionsAvatarList: jest.fn(),
        localizePagination: jest.fn(),
        renderPaginationDropdown: jest.fn(() => ''),
        paginationDropdownChangeHandler: jest.fn(),
        flashHighlight: jest.fn(),
        waitUntilCondition: jest.fn(async () => {}),
        delay: jest.fn(async () => {}),
        escapeHtml: (s) => String(s),
        cancelDebounce: jest.fn(),
        getSaveCharacterDebounced: () => jest.fn(),
        shouldBlockChatSwitchWhileSaving: () => false,
        confirmChatSwitchGuard: jest.fn(async () => true),
        waitForChatSwitchAvailability: jest.fn(async () => true),
        clearChat: jest.fn(async () => {}),
        getChatTransitionEpoch: () => 1,
        beginChatTransition: jest.fn(),
        endChatTransition: jest.fn(() => true),
        cancelTtsPlay: jest.fn(),
        loadChat: jest.fn(async () => {}),
        selectRightMenuWithAnimation: jest.fn(),
        formatCreatorNotes: (notes) => notes,
        timestampToMoment: () => ({ toISOString: () => '2026-01-01T00:00:00.000Z' }),
        setWorldInfoButtonClass: jest.fn(),
        checkEmbeddedWorld: jest.fn(),
        isExternalMediaAllowed: () => false,
        saveSettingsDebounced: jest.fn(),
        saveMetadata: jest.fn(async () => {}),
        flushPendingSettingsSave: jest.fn(async () => {}),
        reconcileServerSettingsDelta: jest.fn(),
        renameGroupMember: jest.fn(async () => {}),
        fetchMediaDeletionCandidates: jest.fn(async () => ({ candidates: [] })),
        promptMediaDeletion: jest.fn(async () => false),
        syncAfterBatchLorebooksMutated: jest.fn(async () => {}),
        maybeApplyCharacterBoundPreset: jest.fn(async () => {}),
        printMessages: jest.fn(async () => {}),
        getCurrentChatId: () => 'chat-1',
        read_avatar_load: jest.fn(async () => {}),
        ...overrides.host,
    };

    return {
        host,
        characters,
        groups,
        tags,
        toastr,
        getChid: () => appRuntimeState.characterCatalog.this_chid,
        getFavChChecked: () => appRuntimeState.characterCatalog.fav_ch_checked,
        getIsCharacterDeletionInProgress: () => appRuntimeState.characterCatalog.isCharacterDeletionInProgress,
        entitiesFilter,
    };
}

const originalFetch = globalThis.fetch;
const originalToastr = globalThis.toastr;

beforeEach(() => {
    resetAllRuntimeStores();
    localStorage.clear();
});

afterEach(() => {
    resetAllRuntimeStores();
    jest.useRealTimers();
    jest.restoreAllMocks();
    resetResourceReads();
    localStorage.clear();
    if (originalFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = originalFetch;
    if (originalToastr === undefined) delete globalThis.toastr;
    else globalThis.toastr = originalToastr;
});

describe('character editor pure helpers', () => {
    test('setDotPath creates intermediate objects and replaces non-plain values', () => {
        const target = { a: 'primitive', arr: [1, 2] };
        setDotPath(target, 'extensions.depth_prompt.depth', 6);
        setDotPath(target, 'a.nested', 'ok');
        setDotPath(target, 'arr.key', 'replaced');

        expect(target.extensions.depth_prompt.depth).toBe(6);
        expect(target.a).toEqual({ nested: 'ok' });
        expect(target.arr).toEqual({ key: 'replaced' });
    });

    test('getDotPath returns nested values or undefined for missing/primitive segments', () => {
        const target = { data: { extensions: { world: 'Lore' }, empty: null }, flag: true };
        expect(getDotPath(target, 'data.extensions.world')).toBe('Lore');
        expect(getDotPath(target, 'data.empty.child')).toBeUndefined();
        expect(getDotPath(target, 'flag.nested')).toBeUndefined();
        expect(getDotPath(target, 'missing.path')).toBeUndefined();
    });

    test('CHARACTER_DATA_PATH_TO_FORM_DOM is frozen and maps core form fields', () => {
        expect(Object.isFrozen(CHARACTER_DATA_PATH_TO_FORM_DOM)).toBe(true);
        expect(CHARACTER_DATA_PATH_TO_FORM_DOM.name).toBe('#character_name_pole');
        expect(CHARACTER_DATA_PATH_TO_FORM_DOM.tags).toBe('#tags_textarea');
        expect(CHARACTER_DATA_PATH_TO_FORM_DOM['extensions.depth_prompt.depth']).toBe('#depth_prompt_depth');
    });
});

describe('character catalog pure entity converters', () => {
    test('characterToEntity, groupToEntity, and tagToEntity convert items and clone tags', () => {
        const char = { name: 'Alice', avatar: 'alice.png' };
        const group = { id: 'g-1', name: 'Party' };
        const tag = { id: 't-1', name: 'Fav', meta: { color: 'red' } };

        expect(characterToEntity(char, 3)).toEqual({ item: char, id: 3, type: 'character' });
        expect(groupToEntity(group)).toEqual({ item: group, id: 'g-1', type: 'group' });

        const tagEntity = tagToEntity(tag);
        expect(tagEntity).toEqual({ item: tag, id: 't-1', type: 'tag', entities: [] });
        expect(tagEntity.item).not.toBe(tag);
        expect(tagEntity.item.meta).not.toBe(tag.meta);
    });
});

describe('createCharacterEditorController', () => {
    test('does not touch host properties during construction', () => {
        const tdzHost = new Proxy({}, {
            get(_t, prop) {
                throw new ReferenceError(`Cannot access '${String(prop)}' before initialization`);
            },
        });
        expect(() => createCharacterEditorController(tdzHost)).not.toThrow();
    });

    test('persistCharacterData falls back to persistCharacterDataLegacy when extensions changed and invalidates in-flight character reads', async () => {
        const fetchCalls = [];
        let markReadInFlight;
        const readInFlight = new Promise((resolve) => {
            markReadInFlight = resolve;
        });

        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const u = String(url);
            fetchCalls.push({ url: u, init });
            if (u.startsWith('/api/bootstrap/metadata')) {
                return createResponse({ jsonBody: { account: 'default-user' } });
            }
            if (u.startsWith('/api/characters/fields') || u.startsWith('/api/characters/meta')) {
                markReadInFlight();
                return new Promise((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () => {
                        reject(new DOMException('Aborted', 'AbortError'));
                    }, { once: true });
                });
            }
            return createResponse({ textBody: 'OK', contentType: 'text/plain' });
        });

        const char = makeCharacter();
        char.data.extensions.world = 'NewWorld';
        char.data.alternate_greetings = ['Hi there', 'Welcome'];
        const { host } = makeBaseEditorHost({ characters: [char] });
        const controller = createCharacterEditorController(host);

        const inFlightRead = loadCharacterResource('alice.png');
        await readInFlight;
        await controller.persistCharacterData(0);

        const editCall = fetchCalls.find((c) => c.url.startsWith('/api/characters/edit'));
        expect(editCall).toBeTruthy();
        expect(editCall.init.body.get('world')).toBe('NewWorld');
        expect(editCall.init.body.getAll('alternate_greetings')).toEqual(['Hi there', 'Welcome']);
        await expect(inFlightRead).rejects.toMatchObject({ name: 'AbortError' });
    });

    test('persistCharacterData forwards explicit options.data to legacy fallback without mutating character.data on failure', async () => {
        let shouldFail = true;
        const editPayloads = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            if (String(url).startsWith('/api/characters/edit')) {
                editPayloads.push(init.body);
                if (shouldFail) {
                    return createResponse({ ok: false, status: 500, statusText: 'Boom', textBody: 'save failed', contentType: 'text/plain' });
                }
                return createResponse({ textBody: 'OK', contentType: 'text/plain' });
            }
            return createResponse({ jsonBody: { account: 'default-user' } });
        });

        const char = makeCharacter();
        const originalData = char.data;
        const explicitData = {
            ...structuredClone(originalData),
            description: 'Explicit legacy desc',
            extensions: { ...originalData.extensions, world: 'ExplicitWorld' },
        };
        const { host } = makeBaseEditorHost({ characters: [char] });
        const controller = createCharacterEditorController(host);

        await expect(controller.persistCharacterData(0, { data: explicitData })).rejects.toThrow(/HTTP 500/);
        expect(char.data).toBe(originalData);
        expect(char.data.description).toBe('Initial desc');
        expect(editPayloads[0].get('description')).toBe('Explicit legacy desc');
        expect(editPayloads[0].get('world')).toBe('ExplicitWorld');
        expect(JSON.parse(editPayloads[0].get('json_data')).data.description).toBe('Explicit legacy desc');

        shouldFail = false;
        await controller.persistCharacterData(0, { data: explicitData });
        expect(char.data).toBe(explicitData);
        expect(editPayloads[1].get('description')).toBe('Explicit legacy desc');
        expect(editPayloads[1].get('world')).toBe('ExplicitWorld');
    });

    test('updateCharacterData rejects extensions writes, syncs active form DOM, emits event, and persists immediately', async () => {
        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            fetchCalls.push({ url: String(url), init });
            if (String(url).startsWith('/api/bootstrap/metadata')) {
                return createResponse({ jsonBody: { account: 'default-user' } });
            }
            return createResponse({ jsonBody: { ok: true } });
        });

        const { host, characters } = makeBaseEditorHost();
        const controller = createCharacterEditorController(host);
        const emitted = [];
        const listener = (payload) => emitted.push(payload);
        eventSource.on(event_types.CHARACTER_FIELDS_UPDATED, listener);

        try {
            await expect(controller.updateCharacterData(99, { description: 'x' })).rejects.toThrow(/no character at index 99/);
            await expect(controller.updateCharacterData(0, { extensions: {} })).rejects.toThrow(/refuses to write 'extensions'/);
            await expect(controller.updateCharacterData(0, { 'extensions.world': 'x' })).rejects.toThrow(/refuses to write 'extensions.world'/);

            await controller.updateCharacterData(0, { description: 'Updated', tags: ['a', 'b'] }, { persist: true, immediate: true });

            expect(characters[0].data.description).toBe('Updated');
            expect(characters[0].data.tags).toEqual(['a', 'b']);
            expect($('#description_textarea').val()).toBe('Updated');
            expect($('#tags_textarea').val()).toBe('a, b');
            expect(emitted).toEqual([{ charId: 0, keys: ['description', 'tags'] }]);

            const patchCall = fetchCalls.find((c) => c.url.startsWith('/api/characters/patch'));
            expect(patchCall).toBeTruthy();
            expect(JSON.parse(characters[0].json_data).data.description).toBe('Updated');
        } finally {
            eventSource.removeListener(event_types.CHARACTER_FIELDS_UPDATED, listener);
        }
    });

    test('persistCharacterDataDebounced isolates debounce queues per character', async () => {
        const patchedAvatars = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            const u = String(url);
            if (u.startsWith('/api/bootstrap/metadata')) {
                return createResponse({ jsonBody: { account: 'default-user' } });
            }
            if (u.startsWith('/api/characters/patch')) {
                patchedAvatars.push(JSON.parse(init.body).avatar_url ?? JSON.parse(init.body).avatar);
            }
            return createResponse({ jsonBody: { ok: true } });
        });

        const c0 = makeCharacter({ avatar: 'alice.png' });
        const c1 = makeCharacter({ avatar: 'bob.png', data: { name: 'Bob' } });
        c0.data.description = 'alice-v2';
        c1.data.description = 'bob-v2';
        const { host } = makeBaseEditorHost({ characters: [c0, c1], defaultSaveEditTimeout: 10 });
        const controller = createCharacterEditorController(host);

        controller.persistCharacterDataDebounced(0);
        controller.persistCharacterDataDebounced(1);
        await new Promise((resolve) => setTimeout(resolve, 60));

        expect(patchedAvatars.sort()).toEqual(['alice.png', 'bob.png']);
    });

    test('createOrEditCharacter handles create branch on real form DOM and delegates catalog refresh lazily', async () => {
        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            fetchCalls.push({ url: String(url), init });
            return createResponse({ textBody: 'newchar.png', contentType: 'text/plain' });
        });

        const { host, createSave } = makeBaseEditorHost({
            host: {
                getCharactersList: jest.fn(async () => {}),
                select_rm_info: jest.fn(),
            },
        });
        $('#form_create').attr('actiontype', 'createcharacter');
        $('#character_name_pole').val('New Hero');
        createSave.alternate_greetings = ['Hey!'];
        createSave.extensions = { foo: 'bar' };

        const controller = createCharacterEditorController(host);
        await controller.createOrEditCharacter();

        const createCall = fetchCalls.find((c) => c.url.startsWith('/api/characters/create'));
        expect(createCall).toBeTruthy();
        expect(createCall.init.body).toBeInstanceOf(FormData);
        expect(createCall.init.body.get('ch_name')).toBe('New Hero');
        expect(createCall.init.body.get('fav')).toBe('false');
        expect(createCall.init.body.getAll('alternate_greetings')).toEqual(['Hey!']);
        expect(host.getCharactersList).toHaveBeenCalledTimes(1);
        expect(host.select_rm_info).toHaveBeenCalledWith('char_create', 'newchar.png', 'alice.png');
    });

    test('read_avatar_load saves character, reloads avatar thumbnail and image URLs, and refreshes matching img nodes', async () => {
        const requestedUrls = [];
        globalThis.fetch = jest.fn(async (url) => {
            requestedUrls.push(String(url));
            return createResponse({ textBody: 'OK', contentType: 'text/plain' });
        });

        const { host } = makeBaseEditorHost({
            menu_type: 'character_edit',
            selected_button: 'character_edit',
        });
        const thumbImg = document.createElement('img');
        thumbImg.setAttribute('src', '/thumbnail?type=avatar&file=alice.png');
        document.body.appendChild(thumbImg);

        const controller = createCharacterEditorController(host);
        await controller.read_avatar_load({ files: [new File(['png'], 'pic.png', { type: 'image/png' })] });

        expect(requestedUrls).toContain('/thumbnail?type=avatar&file=alice.png');
        expect(requestedUrls).toContain('/characters/alice.png');
        expect($('#avatar_load_preview').attr('src')).toBe('data:image/png;base64,AAA');
    });

    test('updateCharacterData and persistCharacterData hydrate shallow characters first and fail closed when hydration fails', async () => {
        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            fetchCalls.push({ url: String(url), init });
            return createResponse({ jsonBody: { ok: true } });
        });

        const shallowEntry = {
            name: 'Alice',
            avatar: 'alice.png',
            shallow: true,
            chat: 'Alice - Chat',
            create_date: '2026-01-01',
            data: {
                name: 'Alice',
                extensions: { fav: false, luker: { dedicated_personas: ['p1'] } },
            },
        };
        const fullHydrated = makeCharacter({
            avatar: 'alice.png',
            chat: 'Alice - Chat',
            data: {
                name: 'Alice',
                description: 'Full on-disk description',
                first_mes: 'Full on-disk greeting',
                alternate_greetings: ['Greeting A', 'Greeting B'],
                extensions: {
                    fav: false,
                    talkativeness: 0.5,
                    world: 'BoundLore',
                    luker: {
                        dedicated_personas: ['p1'],
                        chat_completion_preset: { defaultPresetName: 'Main' },
                    },
                },
            },
        });

        // 1. Hydration fails (unshallowCharacter leaves shallow true) -> must throw + toastr.error once, zero write requests!
        const failingChars = [structuredClone(shallowEntry)];
        const failingEnv = makeBaseEditorHost({
            characters: failingChars,
            host: {
                unshallowCharacter: jest.fn(async () => {}),
            },
        });
        const failingController = createCharacterEditorController(failingEnv.host);

        await expect(
            failingController.updateCharacterData(0, { description: 'Should not write' }, { persist: true, immediate: true }),
        ).rejects.toThrow(/alice\.png/i);
        expect(failingEnv.toastr.error).toHaveBeenCalledTimes(1);
        expect(fetchCalls).toHaveLength(0);

        failingEnv.toastr.error.mockClear();
        await expect(failingController.persistCharacterData(0)).rejects.toThrow(/alice\.png/i);
        expect(failingEnv.toastr.error).toHaveBeenCalledTimes(1);
        expect(fetchCalls).toHaveLength(0);

        // 1b. If unshallowCharacter already toasted and flagged hydrationToastShown, editor-controller does not duplicate toastr.error
        const preToastedChars = [structuredClone(shallowEntry)];
        const preToastedEnv = makeBaseEditorHost({
            characters: preToastedChars,
            host: {
                unshallowCharacter: jest.fn(async () => {
                    const err = new Error('network failed');
                    err.hydrationToastShown = true;
                    throw err;
                }),
            },
        });
        const preToastedController = createCharacterEditorController(preToastedEnv.host);
        await expect(preToastedController.persistCharacterData(0)).rejects.toThrow(/alice\.png/i);
        expect(preToastedEnv.toastr.error).not.toHaveBeenCalled();

        // 2. Hydration succeeds -> replaces shallow entry with full card, applies patch onto hydrated card, and issues JSON Patch (never legacy empty overwrite)
        const hydratingChars = [structuredClone(shallowEntry)];
        const hydratingEnv = makeBaseEditorHost({
            characters: hydratingChars,
            host: {
                unshallowCharacter: jest.fn(async (charId) => {
                    expect(charId).toBe(0);
                    hydratingChars[0] = structuredClone(fullHydrated);
                }),
            },
        });
        const hydratingController = createCharacterEditorController(hydratingEnv.host);

        await hydratingController.updateCharacterData(0, { description: 'Updated after hydration' }, { persist: true, immediate: true });

        expect(hydratingEnv.host.unshallowCharacter).toHaveBeenCalledTimes(1);
        expect(hydratingChars[0].shallow).toBeUndefined();
        expect(hydratingChars[0].data.description).toBe('Updated after hydration');
        expect(hydratingChars[0].data.first_mes).toBe('Full on-disk greeting');
        expect(hydratingChars[0].data.alternate_greetings).toEqual(['Greeting A', 'Greeting B']);
        expect(hydratingChars[0].data.extensions.luker.chat_completion_preset).toEqual({ defaultPresetName: 'Main' });

        expect(fetchCalls.some((c) => c.url.startsWith('/api/characters/edit'))).toBe(false);
        const patchCall = fetchCalls.find((c) => c.url.startsWith('/api/characters/patch'));
        expect(patchCall).toBeTruthy();
        expect(JSON.parse(patchCall.init.body).operations).toEqual([
            { op: 'add', path: '/data/description', value: 'Updated after hydration' },
        ]);
    });

    test('persistCharacterDataDebounced surfaces errors via toastr.error and persistCharacterData keeps V1 json_data in sync', async () => {
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url).startsWith('/api/characters/patch')) {
                return createResponse({ ok: false, status: 500, statusText: 'Server Error', textBody: 'disk full' });
            }
            return createResponse({ jsonBody: { ok: true } });
        });

        const failingChar = makeCharacter({ avatar: 'alice.png' });
        failingChar.data.description = 'trigger-patch';
        const { host, toastr } = makeBaseEditorHost({ characters: [failingChar], defaultSaveEditTimeout: 10 });
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const controller = createCharacterEditorController(host);

        controller.persistCharacterDataDebounced(0);
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(errSpy).toHaveBeenCalled();
        expect(toastr.error).toHaveBeenCalledTimes(1);

        // V1 root-level json_data (without .data container) updates cleanly after PATCH without console.warn swallow
        globalThis.fetch = jest.fn(async () => createResponse({ jsonBody: { ok: true } }));
        const v1Char = makeCharacter({
            avatar: 'v1.png',
            json_data: JSON.stringify({ name: 'Alice', description: 'Initial desc', personality: 'Kind', first_mes: 'Hello', tags: ['fantasy'], character_version: '1.0', alternate_greetings: [], extensions: { talkativeness: 0.5, fav: false, world: '' } }),
        });
        v1Char.data.description = 'V1 updated desc';
        const v1Env = makeBaseEditorHost({ characters: [v1Char] });
        const v1Controller = createCharacterEditorController(v1Env.host);

        await v1Controller.persistCharacterData(0);
        expect(JSON.parse(v1Char.json_data).data.description).toBe('V1 updated desc');
    });
});

describe('createCharacterCatalogController', () => {
    test('does not touch host properties during construction', () => {
        const tdzHost = new Proxy({}, {
            get(_t, prop) {
                throw new ReferenceError(`Cannot access '${String(prop)}' before initialization`);
            },
        });
        expect(() => createCharacterCatalogController(tdzHost)).not.toThrow();
    });

    test('sanitizeDefaultChatPrefix strips HTML tags and falls back to neutralCharacterName', () => {
        const { host } = makeBaseCatalogHost();
        const controller = createCharacterCatalogController(host);

        expect(controller.sanitizeDefaultChatPrefix('<b>Hero</b>')).toBe('Hero');
        expect(controller.sanitizeDefaultChatPrefix('  <script></script>  ')).toBe('Assistant');
    });

    test('getEntitiesList combines entities, applies folder fallback, sorts, and clears fuzzy cache', () => {
        const filterCalls = [];
        const entitiesFilter = {
            hasAnyFilter: () => true,
            getFilterData: (type) => (type === 'folder' ? 'selected' : undefined),
            applyFilters: jest.fn((list, opts) => {
                filterCalls.push(opts?.tempOverrides?.folder);
                if (opts?.tempOverrides?.folder === 'undefined') return list;
                return [];
            }),
            clearFuzzySearchCaches: jest.fn(),
        };
        const { host } = makeBaseCatalogHost({
            characters: [{ name: 'Alice', avatar: 'alice.png' }],
            groups: [{ id: 'g1', name: 'Party' }],
            entitiesFilter,
        });
        const controller = createCharacterCatalogController(host);

        const entities = controller.getEntitiesList({ doFilter: true, doSort: true });

        expect(entities).toHaveLength(2);
        expect(filterCalls).toContain('undefined');
        expect(host.sortEntitiesList).toHaveBeenCalled();
        expect(entitiesFilter.clearFuzzySearchCaches).toHaveBeenCalledTimes(1);
    });

    test('getCharacters consumes primed snapshot, preserves live chat pointers, and re-selects active character', async () => {
        const fetchMock = jest.fn();
        globalThis.fetch = fetchMock;

        const primed = [
            { name: 'Alice', avatar: 'alice.png', chat: '' },
            { name: '<b>Bob</b>', avatar: 'bob.png', chat: '' },
        ];
        const { host, characters, getChid } = makeBaseCatalogHost({
            characters: [{ name: 'Alice', avatar: 'alice.png', chat: 'Alice - Live Chat' }],
            this_chid: 0,
            consumePrimedCharactersSnapshot: jest.fn(() => primed),
        });
        const controller = createCharacterCatalogController(host);

        await controller.getCharacters({ selectActiveCharacter: true });

        expect(fetchMock).not.toHaveBeenCalled();
        expect(characters).toHaveLength(2);
        expect(characters[0].chat).toBe('Alice - Live Chat');
        expect(characters[1].name).toBe('Bob');
        expect(characters[1].chat).toBe('Bob - 2026-01-01@00h00m00s');
        expect(getChid()).toBe('0');
        expect(host.loadGroups).toHaveBeenCalledTimes(1);
    });

    test('selectCharacterById calls host.loadChat when switching to another character without colliding with live chat array', async () => {
        const liveChat = [{ mes: 'hello' }];
        const { host, getChid } = makeBaseCatalogHost({
            characters: [
                { name: 'Alice', avatar: 'alice.png', chat: 'c1' },
                { name: 'Bob', avatar: 'bob.png', chat: 'c2' },
            ],
            this_chid: 0,
            chat: liveChat,
        });
        const controller = createCharacterCatalogController(host);

        const switched = await controller.selectCharacterById(1);

        expect(switched).toBe(true);
        expect(getChid()).toBe('1');
        expect(appRuntimeState.chatSession.chat).toBe(liveChat);
        expect(host.loadChat).toHaveBeenCalledTimes(1);
    });

    test('selectCharacterById flushes pending settings save before mutating this_chid', async () => {
        const callOrder = [];
        let chidSeenDuringFlush = null;
        const { host, getChid } = makeBaseCatalogHost({
            characters: [
                { name: 'Alice', avatar: 'alice.png', chat: 'c1' },
                { name: 'Bob', avatar: 'bob.png', chat: 'c2' },
            ],
            this_chid: 0,
        });
        const origSetCharacterId = host.setCharacterId;
        host.setCharacterId = jest.fn((nextId) => {
            callOrder.push(`setCharacterId:${String(nextId)}`);
            return origSetCharacterId(nextId);
        });
        host.flushPendingSettingsSave = jest.fn(async () => {
            chidSeenDuringFlush = getChid();
            callOrder.push('flushPendingSettingsSave');
        });
        const controller = createCharacterCatalogController(host);

        const switched = await controller.selectCharacterById(1);

        expect(switched).toBe(true);
        expect(host.flushPendingSettingsSave).toHaveBeenCalledTimes(1);
        expect(chidSeenDuringFlush).toBe('0');
        expect(callOrder.indexOf('flushPendingSettingsSave')).toBeLessThan(callOrder.indexOf('setCharacterId:undefined'));
        expect(getChid()).toBe('1');
    });

    test('selectCharacterById aborts switch when chat transition epoch changes during pending settings flush', async () => {
        let epoch = 1;
        const { host, getChid } = makeBaseCatalogHost({
            characters: [
                { name: 'Alice', avatar: 'alice.png', chat: 'c1' },
                { name: 'Bob', avatar: 'bob.png', chat: 'c2' },
            ],
            this_chid: 0,
        });
        host.getChatTransitionEpoch = jest.fn(() => epoch);
        host.flushPendingSettingsSave = jest.fn(async () => {
            epoch += 1;
        });
        const controller = createCharacterCatalogController(host);

        const switched = await controller.selectCharacterById(1);

        expect(switched).toBe(false);
        expect(getChid()).toBe('0');
        expect(host.loadChat).not.toHaveBeenCalled();
    });

    test('duplicateCharacter posts request, emits event, reloads characters, and returns new path', async () => {
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url) === '/api/characters/duplicate') {
                return createResponse({ jsonBody: { path: 'alice-copy.png' } });
            }
            if (String(url) === '/api/characters/all') {
                return createResponse({
                    jsonBody: [
                        { name: 'Alice', avatar: 'alice.png' },
                        { name: 'Alice Copy', avatar: 'alice-copy.png' },
                    ],
                });
            }
            return createResponse({ jsonBody: {} });
        });

        const { host, toastr } = makeBaseCatalogHost({
            characters: [{ name: 'Alice', avatar: 'alice.png' }],
            this_chid: 0,
        });
        const controller = createCharacterCatalogController(host);
        const events = [];
        const listener = (payload) => events.push(payload);
        eventSource.on(event_types.CHARACTER_DUPLICATED, listener);

        try {
            const newPath = await controller.duplicateCharacter({ silent: true });
            expect(newPath).toBe('alice-copy.png');
            expect(events).toEqual([{ oldAvatar: 'alice.png', newAvatar: 'alice-copy.png' }]);
            expect(toastr.success).toHaveBeenCalled();
        } finally {
            eventSource.removeListener(event_types.CHARACTER_DUPLICATED, listener);
        }
    });

    test('renameCharacter validates inputs and invokes atomic rename flow', async () => {
        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            fetchCalls.push({ url: String(url), init });
            if (String(url).startsWith('/api/bootstrap/metadata')) {
                return createResponse({ jsonBody: { account: 'default-user' } });
            }
            if (String(url) === '/api/characters/rename-atomic') {
                return createResponse({
                    jsonBody: {
                        newAvatar: 'alicia.png',
                        character: { name: 'Alicia', avatar: 'alicia.png', chat: 'Alice - Chat' },
                        settingsDelta: { operations: [] },
                        updatedGroups: [],
                    },
                });
            }
            return createResponse({ jsonBody: {} });
        });

        const { host, characters } = makeBaseCatalogHost({
            characters: [{ name: 'Alice', avatar: 'alice.png', chat: 'Alice - Chat' }],
            this_chid: 0,
        });
        const controller = createCharacterCatalogController(host);

        expect(await controller.renameCharacter('', { silent: true })).toBe(false);
        expect(await controller.renameCharacter('Alice', { silent: true })).toBe(false);
        expect(await controller.renameCharacter('Alicia', { silent: true, renameChats: false })).toBe(true);
        expect(fetchCalls.some((c) => c.url === '/api/characters/rename-atomic')).toBe(true);
        expect(characters[0].avatar).toBe('alicia.png');
    });

    test('deleteCharacter executes real delete flow via globalThis.fetch', async () => {
        const seenReceivers = [];
        globalThis.fetch = function fakeFetch(url) {
            seenReceivers.push(this);
            const u = String(url);
            if (u.startsWith('/api/bootstrap/metadata')) {
                return Promise.resolve(createResponse({ jsonBody: { account: 'default-user' } }));
            }
            if (u === '/api/characters/delete-batch') {
                return Promise.resolve(createResponse({
                    jsonBody: {
                        deleted: ['alice.png'],
                        failed: [],
                        undoToken: null,
                        updatedGroups: [],
                        settingsDelta: { operations: [] },
                    },
                }));
            }
            return Promise.resolve(createResponse({ jsonBody: {} }));
        };

        const { host, characters } = makeBaseCatalogHost({
            characters: [
                { name: 'Alice', avatar: 'alice.png', chat: 'c1' },
                { name: 'Bob', avatar: 'bob.png', chat: 'c2' },
            ],
            this_chid: 1,
        });
        const controller = createCharacterCatalogController(host);

        const deleted = await controller.deleteCharacter('alice.png', { deleteChats: false, mediaPrompt: false });
        expect(deleted).toBe(true);
        expect(characters.map((c) => c.avatar)).toEqual(['bob.png']);
        expect(seenReceivers.length).toBeGreaterThan(0);
        for (const receiver of seenReceivers) {
            expect(receiver).toBe(globalThis);
        }
    });

    test('processDroppedFiles routes allowed files, warns unsupported ones, and emits CHARACTER_IMPORTED', async () => {
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url) === '/api/characters/import') {
                return createResponse({ jsonBody: { file_name: 'imported_hero' } });
            }
            if (String(url) === '/api/characters/all') {
                return createResponse({ jsonBody: [{ name: 'Imported', avatar: 'imported_hero.png' }] });
            }
            return createResponse({ jsonBody: {} });
        });

        const { host, toastr } = makeBaseCatalogHost({ characters: [] });
        const controller = createCharacterCatalogController(host);
        const importedEvents = [];
        const listener = (payload) => importedEvents.push(payload);
        eventSource.on(event_types.CHARACTER_IMPORTED, listener);

        try {
            const validFile = new File(['card-bytes'], 'hero.charx', { type: '' });
            const badFile = new File(['text'], 'notes.txt', { type: 'text/plain' });
            const result = await controller.processDroppedFiles([validFile, badFile]);

            expect(result).toEqual(['imported_hero.png']);
            expect(toastr.warning).toHaveBeenCalledTimes(1);
            expect(importedEvents).toEqual([{ avatar: 'imported_hero.png' }]);
        } finally {
            eventSource.removeListener(event_types.CHARACTER_IMPORTED, listener);
        }
    });

    test('select_rm_info schedules highlight timer cleanly and select_rm_create bridges read_avatar_load lazily', () => {
        jest.useFakeTimers();
        const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
        const clearTimeoutSpy = jest.spyOn(globalThis, 'clearTimeout');

        const { host } = makeBaseCatalogHost({
            selected_button: 'create',
            create_save: { avatar: ['file1'], name: '' },
        });
        const domInput = document.getElementById('add_avatar_button');
        const controller = createCharacterCatalogController(host);

        controller.select_rm_info('char_create', 'alice.png');
        controller.select_rm_info('char_import', 'bob.png');
        expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 250);
        expect(clearTimeoutSpy).toHaveBeenCalledTimes(2);

        controller.select_rm_create({ switchMenu: false });
        expect(domInput.files).toEqual(['file1']);
        expect(host.read_avatar_load).toHaveBeenCalledWith(domInput);
    });

    test('unshallowCharacter throws and notifies toastr.error when hydration fails or avatar is missing, blocking empty editor population', async () => {
        globalThis.fetch = jest.fn(async (url) => {
            const u = String(url);
            if (u.startsWith('/api/bootstrap/metadata')) {
                return createResponse({ jsonBody: { account: 'default-user' } });
            }
            if (u.startsWith('/api/characters/fields') || u.startsWith('/api/characters/meta')) {
                return createResponse({ ok: false, status: 500, statusText: 'Internal Server Error' });
            }
            throw new Error(`Unexpected URL: ${u}`);
        });

        const shallowChar = {
            name: 'Alice',
            avatar: 'alice.png',
            shallow: true,
            chat: 'Alice - Chat',
            create_date: '2026-01-01',
            data: { name: 'Alice', extensions: { fav: false } },
        };
        const missingAvatarShallow = {
            name: 'Ghost',
            avatar: '',
            shallow: true,
            data: { name: 'Ghost', extensions: {} },
        };

        const { host, toastr } = makeBaseCatalogHost({
            characters: [shallowChar, missingAvatarShallow],
            this_chid: 0,
            selected_button: 'characters',
        });
        $('#description_textarea').val('KEEP_EXISTING_DOM');
        $('#firstmessage_textarea').val('KEEP_FIRST_MES');

        const controller = createCharacterCatalogController(host);

        await expect(controller.unshallowCharacter(1)).rejects.toThrow(/avatar/i);
        expect(toastr.error).toHaveBeenCalledTimes(1);

        toastr.error.mockClear();
        await expect(controller.selectCharacterById(0)).rejects.toThrow(/alice\.png/i);
        expect(toastr.error).toHaveBeenCalledTimes(1);
        expect($('#description_textarea').val()).toBe('KEEP_EXISTING_DOM');
        expect($('#firstmessage_textarea').val()).toBe('KEEP_FIRST_MES');
        expect(appRuntimeState.uiShell.selected_button).toBe('characters');
    });

    test('importFromURL downloads valid URI entries into File objects and reports fetch failures via toastr.error', async () => {
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url).includes('ok.example')) {
                return createResponse({
                    textBody: 'png-data',
                    contentType: 'image/png',
                    headers: { 'Content-Disposition': 'attachment; filename="sera.png"' },
                });
            }
            throw new Error('ECONNREFUSED');
        });

        const { host, toastr } = makeBaseCatalogHost();
        const controller = createCharacterCatalogController(host);
        const files = [];
        const items = [{
            type: 'text/uri-list',
            getAsString: (cb) => cb('https://ok.example/card\nhttps://bad.example/card.png'),
        }];

        await controller.importFromURL(items, files);

        expect(files).toHaveLength(1);
        expect(files[0]).toBeInstanceOf(File);
        expect(files[0].name).toBe('sera.png');
        expect(errSpy).toHaveBeenCalled();
        expect(toastr.error).toHaveBeenCalledWith(
            expect.stringContaining('ECONNREFUSED'),
            'Could not import character',
        );
    });

    test('deleteCharacter teardownActiveChatUI closes chatTransitionInProgress and isChatLoading on completion and preemption', async () => {
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url).startsWith('/api/characters/delete-batch')) {
                return createResponse({
                    jsonBody: {
                        deleted: ['alice.png'],
                        failed: [],
                        deletedChats: {},
                        updatedGroups: [],
                        settingsDelta: { operations: [] },
                    },
                });
            }
            return createResponse({ jsonBody: {} });
        });

        let epoch = 0;
        let inProgress = false;
        let openCounter = 0;
        const watchChatOpens = () => {
            const num = openCounter;
            return () => num !== openCounter;
        };
        const startChatOpen = () => {
            openCounter++;
            return watchChatOpens();
        };

        const { host } = makeBaseCatalogHost({
            characters: [{ name: 'Alice', avatar: 'alice.png', chat: 'c1' }],
            this_chid: 0,
            host: {
                startChatOpen,
                watchChatOpens,
                getChatTransitionEpoch: () => epoch,
                beginChatTransition: () => {
                    inProgress = true;
                    epoch += 1;
                },
                endChatTransition: (expectedEpoch) => {
                    if (expectedEpoch !== undefined && expectedEpoch !== epoch) {
                        return false;
                    }
                    inProgress = false;
                    return true;
                },
                clearChat: jest.fn(async () => {
                    inProgress = true;
                    appRuntimeState.chatSession.isChatLoading = true;
                    epoch += 1;
                    return epoch;
                }),
            },
        });
        const controller = createCharacterCatalogController(host);

        expect(await controller.deleteCharacter('alice.png', { deleteChats: true, mediaPrompt: false })).toBe(true);
        expect(inProgress).toBe(false);
        expect(appRuntimeState.chatSession.isChatLoading).toBe(false);
    });

    test('selectCharacterById updates active_character and persists settings only after switch guard succeeds', async () => {
        const setActiveCharacter = jest.fn();
        const saveSettingsDebounced = jest.fn();
        let allowSwitch = false;
        const { host } = makeBaseCatalogHost({
            characters: [
                { name: 'Alice', avatar: 'alice.png', chat: 'c1' },
                { name: 'Bob', avatar: 'bob.png', chat: 'c2' },
            ],
            this_chid: 0,
            host: {
                setActiveCharacter,
                saveSettingsDebounced,
                confirmChatSwitchGuard: jest.fn(async () => allowSwitch),
            },
        });
        const controller = createCharacterCatalogController(host);

        // Cancelled switch guard must NOT mutate active_character or save settings
        expect(await controller.selectCharacterById(1)).toBe(false);
        expect(setActiveCharacter).not.toHaveBeenCalled();
        expect(saveSettingsDebounced).not.toHaveBeenCalled();

        // Confirmed switch updates active_character to target avatar and triggers saveSettingsDebounced
        allowSwitch = true;
        expect(await controller.selectCharacterById(1)).toBe(true);
        expect(setActiveCharacter).toHaveBeenCalledWith('bob.png');
        expect(saveSettingsDebounced).toHaveBeenCalledTimes(1);
    });
});
