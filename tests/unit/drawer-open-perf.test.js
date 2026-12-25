/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

function loadRealJQuery() {
    const jqSource = fs.readFileSync(path.resolve(repoRoot, 'public/lib/jquery-3.5.1.min.js'), 'utf8');
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
    window.jQuery.fn.tabs = function () { return this; };
    window.jQuery.fn.pagination = function (options) {
        if (options && typeof options === 'object' && typeof options.callback === 'function') {
            const source = Array.isArray(options.dataSource) ? options.dataSource : [];
            const pageSize = Number(options.pageSize) || source.length || 1;
            const pageNumber = Number(options.pageNumber) || 1;
            const start = (pageNumber - 1) * pageSize;
            options.callback(source.slice(start, start + pageSize));
            if (typeof options.afterRender === 'function') {
                options.afterRender();
            }
        }
        return this;
    };
}

loadRealJQuery();
globalThis.structuredClone ??= (v) => JSON.parse(JSON.stringify(v));
globalThis.toastr = { info: jest.fn(), success: jest.fn(), warning: jest.fn(), error: jest.fn() };

const observedIoCalls = [];
globalThis.IntersectionObserver = class MockIntersectionObserver {
    constructor(cb, options = {}) {
        this.cb = cb;
        this.options = options;
        this.observed = [];
        this.disconnected = false;
        observedIoCalls.push(this);
    }
    observe(el) { this.observed.push(el); }
    unobserve() {}
    disconnect() { this.disconnected = true; }
};

const mockChatMetadata = {};
const mockCharacters = [];
const mockEventListeners = new Map();
const mockPowerUser = {
    personas: {
        'p1.png': 'Alice',
        'p2.png': 'Bob',
        'p3.png': 'Cara',
    },
    persona_descriptions: {},
    persona_sort_order: 'asc',
    default_persona: 'p1.png',
    persona_show_notifications: false,
};
const tIdentity = (strings, ...vals) => (
    Array.isArray(strings)
        ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '')
        : String(strings)
);

jest.unstable_mockModule('../../public/script.js', () => ({
    buildAvatarList: jest.fn(),
    characterToEntity: (item, id) => ({ item, id, type: 'character' }),
    characters: mockCharacters,
    chat: [],
    chat_metadata: mockChatMetadata,
    event_types: {
        APP_READY: 'app_ready',
        CHARACTER_MANAGEMENT_DROPDOWN: 'character_management_dropdown',
        CHARACTER_PAGE_LOADED: 'character_page_loaded',
        CHAT_CHANGED: 'chat_changed',
        FORCE_SET_BACKGROUND: 'force_set_background',
        PERSONA_CREATED: 'persona_created',
        PERSONA_RENAMED: 'persona_renamed',
        PERSONA_UPDATED: 'persona_updated',
    },
    eventSource: {
        on: jest.fn((event, handler) => {
            if (!mockEventListeners.has(event)) mockEventListeners.set(event, []);
            mockEventListeners.get(event).push(handler);
        }),
        emit: jest.fn(async () => {}),
    },
    generateQuietPrompt: jest.fn(async () => ''),
    getCharacterDescription: () => '',
    getCharacterName: (c) => String(c?.name ?? ''),
    getCurrentChatId: () => 'chat-perf-1',
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    getThumbnailUrl: (type, file) => `/thumbnail?type=${type}&file=${encodeURIComponent(file)}`,
    groupToEntity: (item, id) => ({ item, id, type: 'group' }),
    menu_type: '',
    name1: 'User',
    name2: 'Char',
    refreshFirstMessageOnEmptyCharacterChat: jest.fn(),
    reloadCurrentChat: jest.fn(),
    saveChatConditional: jest.fn(),
    saveMetadata: jest.fn(async () => {}),
    saveSettingsDebounced: jest.fn(),
    setUserName: jest.fn(),
    this_chid: undefined,
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: tIdentity,
    translate: (s) => s,
    getCurrentLocale: () => 'en',
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: {},
    getContext: () => ({ characters: mockCharacters, chat: [], chatMetadata: mockChatMetadata }),
    openThirdPartyExtensionMenu: jest.fn(),
    saveMetadataDebounced: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    power_user: mockPowerUser,
    fuzzySearchCharacters: (list) => list,
    fuzzySearchGroups: (list) => list,
    fuzzySearchPersonas: (list) => list,
    fuzzySearchTags: (list) => list,
    fuzzySearchWorldInfo: (list) => list,
    collapseNewlines: (s) => s,
    sort_orders: { ASCENDING: 'asc', DESCENDING: 'desc' },
    sort_fields: { NAME: 'name', DATE: 'date' },
}));

jest.unstable_mockModule('../../public/scripts/world-info.js', () => ({
    openWorldInfoEditor: jest.fn(),
    world_names: [],
}));

jest.unstable_mockModule('../../public/scripts/world-info/lorebook-binding-dialogs.js', () => ({
    openPersonaLorebookDialog: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/browser-fixes.js', () => ({
    isFirefox: () => false,
}));

jest.unstable_mockModule('../../public/scripts/filters.js', () => ({
    FILTER_TYPES: { PERSONA_SEARCH: 'persona_search' },
    FILTER_STATES: { UNDEFINED: { key: 'undefined' }, SELECTED: { key: 'selected' } },
    FilterHelper: class {
        applyFilters(list) { return list; }
        getFilterData() { return ''; }
        setFilterData() {}
    },
}));

jest.unstable_mockModule('../../public/scripts/group-chats.js', () => ({
    groups: [],
    selected_group: null,
}));

jest.unstable_mockModule('../../public/scripts/RossAscends-mods.js', () => ({
    humanizedDateTime: () => '2026-01-01',
}));

jest.unstable_mockModule('../../public/scripts/chats.js', () => ({
    deleteMediaFromServer: jest.fn(async () => {}),
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    POPUP_RESULT: { AFFIRMATIVE: 1 },
    POPUP_TYPE: { CONFIRM: 1, INPUT: 2, TEXT: 3 },
    Popup: { show: { confirm: jest.fn(async () => 1), input: jest.fn(async () => '') } },
    callGenericPopup: jest.fn(async () => 1),
}));

jest.unstable_mockModule('../../public/scripts/tokenizers.js', () => ({
    getTokenCountAsync: jest.fn(async () => 0),
}));

jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    PAGINATION_TEMPLATE: '',
    addLongPressEvent: jest.fn(),
    clearInfoBlock: jest.fn(),
    createThumbnail: jest.fn(),
    debounce: (fn) => fn,
    delay: async () => {},
    download: jest.fn(),
    ensureImageFormatSupported: jest.fn(async (f) => f),
    equalsIgnoreCaseAndAccents: (a, b) => String(a).toLowerCase() === String(b).toLowerCase(),
    escapeHtml: (s) => String(s ?? ''),
    findPersona: () => null,
    flashHighlight: jest.fn(),
    getBase64Async: jest.fn(async () => ''),
    getCharIndex: () => -1,
    getFileExtension: (name) => String(name || '').split('.').pop() || '',
    getStringHash: () => 0,
    isFalseBoolean: () => false,
    isFirefox: () => false,
    isMobile: () => false,
    isTrueBoolean: () => false,
    localizePagination: jest.fn(),
    onlyUnique: (v, i, a) => a.indexOf(v) === i,
    paginationDropdownChangeHandler: jest.fn(),
    parseJsonFile: jest.fn(async () => ({})),
    renderPaginationDropdown: () => '',
    resolveAvatarData: jest.fn(async () => null),
    saveBase64AsFile: jest.fn(async () => ''),
    setInfoBlock: jest.fn(),
    setupScrollToTop: jest.fn(),
    sortIgnoreCaseAndAccents: (a, b) => String(a).localeCompare(String(b)),
    stringFormat: (s) => String(s),
    stringToRange: () => null,
    timestampToMoment: () => ({ valueOf: () => 0 }),
    waitUntilCondition: async () => true,
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: { addCommandObject: jest.fn() },
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: { fromProps: (props) => props },
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: { STRING: 'string', BOOLEAN: 'boolean', LIST: 'list', NUMBER: 'number' },
    SlashCommandArgument: { fromProps: (props) => props },
    SlashCommandNamedArgument: { fromProps: (props) => props },
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    SlashCommandEnumValue: class {},
    enumTypes: { enum: 'enum', name: 'name' },
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    commonEnumMatchProviders: {},
    commonEnumProviders: { personas: () => [], characters: () => [] },
    enumIcons: {},
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandReturnHelper.js', () => ({
    slashCommandReturnHelper: { enumList: () => [], doReturn: async (_t, v) => v },
}));

jest.unstable_mockModule('../../public/scripts/util/AccountStorage.js', () => ({
    accountStorage: {
        getItem: jest.fn(() => null),
        setItem: jest.fn(),
    },
}));

const backgroundsMod = await import('../../public/scripts/backgrounds.js');
const personasMod = await import('../../public/scripts/personas.js');

const flushTick = () => new Promise(resolve => setTimeout(resolve, 0));

describe('drawer-open performance invariants (#117)', () => {
    let origRaf;
    let origCancelRaf;
    let origFetch;
    let queuedFrames;

    beforeEach(() => {
        document.body.innerHTML = '';
        observedIoCalls.length = 0;
        mockEventListeners.clear();
        for (const k of Object.keys(mockChatMetadata)) delete mockChatMetadata[k];
        queuedFrames = [];
        origRaf = globalThis.requestAnimationFrame;
        origCancelRaf = globalThis.cancelAnimationFrame;
        origFetch = globalThis.fetch;
        globalThis.requestAnimationFrame = (cb) => {
            const id = queuedFrames.push(cb);
            return id;
        };
        globalThis.cancelAnimationFrame = (id) => {
            if (id >= 1 && id <= queuedFrames.length) {
                queuedFrames[id - 1] = null;
            }
        };
    });

    afterEach(() => {
        globalThis.requestAnimationFrame = origRaf;
        globalThis.cancelAnimationFrame = origCancelRaf;
        globalThis.fetch = origFetch;
        jest.restoreAllMocks();
    });

    function runNextFrame() {
        const batch = queuedFrames.splice(0, queuedFrames.length);
        for (const cb of batch) {
            if (typeof cb === 'function') cb(performance.now());
        }
    }

    test('character list drawer open does not trigger synchronous #rm_print_characters_block scroll and avatar templates opt into lazy async decoding', () => {
        const scriptSrc = fs.readFileSync(path.resolve(repoRoot, 'public/script.js'), 'utf8');
        expect(scriptSrc).not.toContain('rm_print_characters_block\').trigger(\'scroll\')');

        const htmlSrc = fs.readFileSync(path.resolve(repoRoot, 'public/index.html'), 'utf8');
        const parsed = new DOMParser().parseFromString(htmlSrc, 'text/html');
        for (const templateId of ['character_template', 'inline_avatar_template', 'user_avatar_template']) {
            const img = parsed.querySelector(`#${templateId} img`);
            expect(img).not.toBeNull();
            expect(img.getAttribute('loading')).toBe('lazy');
            expect(img.getAttribute('decoding')).toBe('async');
        }
    });

    test('backgrounds drawer defers chat-background rendering while closed, schedules drawer load on next frame, chunks across frames, and scopes IntersectionObserver to tab scroll roots', async () => {
        document.body.innerHTML = `
            <div id="Backgrounds" class="drawer-content closedDrawer">
                <div id="bg_tabs">
                    <div id="bg_global_tab">
                        <div id="bg_folder_grid"></div>
                        <div id="bg_menu_content"></div>
                    </div>
                    <div id="bg_chat_tab">
                        <div id="bg_chat_hint"></div>
                        <div id="bg_custom_content"></div>
                    </div>
                </div>
            </div>
            <input id="bg-filter" value="" />
            <div id="background_template">
                <div class="bg_example"><div class="BGSampleTitle"></div></div>
            </div>
        `;

        const fetchMock = jest.fn(async (url) => {
            if (url === '/api/backgrounds/all') {
                return {
                    ok: true,
                    json: async () => ({
                        images: [
                            { filename: 'bg1.png', isAnimated: false },
                            { filename: 'bg2.png', isAnimated: false },
                            { filename: 'bg3.png', isAnimated: false },
                        ],
                        config: { width: 160, height: 90 },
                    }),
                };
            }
            if (url === '/api/backgrounds/folders') {
                return { ok: true, json: async () => ({ folders: [], imageFolderMap: {} }) };
            }
            if (url === '/api/image-metadata/all') {
                return { ok: true, json: async () => ({ images: {} }) };
            }
            throw new Error(`Unexpected fetch ${url}`);
        });
        globalThis.fetch = fetchMock;

        backgroundsMod.initBackgrounds();
        mockChatMetadata.chat_backgrounds = ['chat/bg-a.png'];
        for (const handler of mockEventListeners.get('chat_changed') || []) {
            await handler();
        }

        // Closed Backgrounds drawer must not build hidden chat background tiles or fetch global gallery yet
        expect(document.querySelectorAll('#bg_custom_content .bg_example')).toHaveLength(0);
        expect(fetchMock).not.toHaveBeenCalled();

        // Simulate slow frame budget (each createThumbnailElement step crosses 8ms) to prove frame chunking
        let fakeClock = 0;
        jest.spyOn(performance, 'now').mockImplementation(() => {
            fakeClock += 10;
            return fakeClock;
        });

        // Open drawer -> load is deferred to requestAnimationFrame, not synchronous inside the class toggle
        const drawer = document.getElementById('Backgrounds');
        drawer.classList.replace('closedDrawer', 'openDrawer');
        await flushTick();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(queuedFrames.length).toBeGreaterThan(0);

        // First animation frame kicks off fetches and renders dirty chat background + first chunk of system backgrounds
        runNextFrame();
        await flushTick();
        await flushTick();

        expect(document.querySelectorAll('#bg_custom_content .bg_example')).toHaveLength(1);
        expect(document.querySelectorAll('#bg_menu_content .bg_example')).toHaveLength(1);

        // Subsequent animation frames mount the remaining system thumbnails cleanly
        runNextFrame();
        expect(document.querySelectorAll('#bg_menu_content .bg_example')).toHaveLength(2);
        runNextFrame();
        expect(document.querySelectorAll('#bg_menu_content .bg_example')).toHaveLength(3);

        // IntersectionObservers are scoped to #bg_global_tab and #bg_chat_tab scroll roots
        const observerRoots = observedIoCalls.map(io => io.options.root?.id);
        expect(observerRoots).toContain('bg_global_tab');
        expect(observerRoots).toContain('bg_chat_tab');
    });

    test('persona drawer defers list DOM rendering while closed and renders on next frame without double-appending when opened', async () => {
        document.body.innerHTML = `
            <div id="persona-management-button" class="drawer">
                <div class="drawer-content closedDrawer">
                    <div id="persona_pagination_container"></div>
                    <div id="user_avatar_block" no_desc_text="No description"></div>
                </div>
            </div>
            <div id="user_avatar_template">
                <div class="avatar-container">
                    <div class="avatar"><img src="" loading="lazy" decoding="async"></div>
                    <span class="ch_name"></span>
                    <small class="ch_additional_info"></small>
                    <div class="ch_description"></div>
                </div>
            </div>
        `;

        personasMod.primeUserAvatarsSnapshot(['p1.png', 'p2.png', 'p3.png']);

        // Calling getUserAvatars(true) while closed returns data without mounting hidden DOM nodes
        const avatars = await personasMod.getUserAvatars(true, 'p1.png');
        expect(avatars).toEqual(['p1.png', 'p2.png', 'p3.png']);
        expect(document.querySelectorAll('#user_avatar_block .avatar-container')).toHaveLength(0);

        const listEl = document.getElementById('user_avatar_block');
        const appendSpy = jest.spyOn(listEl, 'appendChild');

        // Opening drawer schedules render for the next animation frame
        const drawer = document.querySelector('#persona-management-button .drawer-content');
        drawer.classList.replace('closedDrawer', 'openDrawer');
        await flushTick();
        expect(document.querySelectorAll('#user_avatar_block .avatar-container')).toHaveLength(0);
        expect(queuedFrames.length).toBeGreaterThan(0);

        // Next animation frame mounts all 3 cards in a single DocumentFragment appendChild call (no double-append)
        runNextFrame();
        await flushTick();

        const rendered = document.querySelectorAll('#user_avatar_block .avatar-container');
        expect(rendered).toHaveLength(3);
        expect(appendSpy).toHaveBeenCalledTimes(1);
    });
});
