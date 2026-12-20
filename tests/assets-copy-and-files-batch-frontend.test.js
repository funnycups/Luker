/**
 * @jest-environment jsdom
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { clearImmediate, setImmediate } from 'node:timers';
import { TextDecoder, TextEncoder } from 'node:util';
import { fileURLToPath } from 'node:url';

import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

globalThis.setImmediate ??= setImmediate;
globalThis.clearImmediate ??= clearImmediate;
globalThis.TextEncoder ??= TextEncoder;
globalThis.TextDecoder ??= TextDecoder;
if (typeof globalThis.fetch !== 'function') {
    const nodeFetch = (await import('node-fetch')).default;
    globalThis.fetch = nodeFetch;
}
globalThis.structuredClone ??= (v) => JSON.parse(JSON.stringify(v));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_PNG = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
const SEED_PNG_BUFFER = fs.readFileSync(SEED_PNG);

function loadRealJQuery() {
    const jqSource = fs.readFileSync(path.resolve(__dirname, '../public/lib/jquery-3.5.1.min.js'), 'utf8');
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
    window.jQuery.fn.tabs = function () { return this; };
    window.jQuery.fn.pagination = function () { return this; };
}

loadRealJQuery();

globalThis.matchMedia ??= () => ({
    matches: false,
    media: '',
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
});

globalThis.IntersectionObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
};

const toastrMock = {
    info: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
};
globalThis.toastr = toastrMock;

const { router: avatarsRouter } = await import('../src/endpoints/avatars.js');
const { router: backgroundsRouter } = await import('../src/endpoints/backgrounds.js');
const { router: filesRouter } = await import('../src/endpoints/files.js');
const { createIdempotencyMiddleware } = await import('../src/middleware/idempotency.js');
const { storageErrorHandler } = await import('../src/middleware/storage-errors.js');
const { setReadOnly } = await import('../src/storage/read-only-mode.js');
const { syncWriteGateMiddleware } = await import('../src/sync/in-progress-gate.js');
const { write: writeCardChunk, read: readCardChunk } = await import('../src/character-card-parser.js');

const thumbnailStoreMap = new Map();
const mockCharacters = [];
const mockChatMetadata = {};
const mockExtensionSettings = { attachments: [], disabled_attachments: [], character_attachments: {} };
const mockPowerUser = {
    personas: {},
    persona_descriptions: {},
    persona_sort_order: 'asc',
    never_resize_avatars: true,
    persona_show_notifications: false,
};
const mockEventListeners = new Map();
const mockEmittedEvents = [];
const mockPopupInput = jest.fn(async () => 'Copied Glade');
const mockPopupConfirm = jest.fn(async () => 1);
const mockCallGenericPopup = jest.fn(async () => 1);
const mockSaveMetadataDebounced = jest.fn();
const mockSaveSettingsDebounced = jest.fn();

const tIdentity = (strings, ...vals) => (
    Array.isArray(strings)
        ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '')
        : String(strings)
);

jest.unstable_mockModule('../public/lib.js', () => ({
    default: {},
    lodash: { debounce: (fn) => Object.assign((...a) => fn(...a), { cancel: () => {} }) },
    Fuse: class { search() { return []; } },
    DOMPurify: { sanitize: (s) => String(s ?? '') },
    hljs: {},
    Handlebars: {},
    Bowser: { parse: () => ({ browser: {}, os: {}, platform: {} }) },
    DiffMatchPatch: class {},
    SVGInject: () => {},
    showdown: {},
    moment: () => ({}),
    seedrandom: () => Math.random,
    Popper: { createPopper: () => ({ update: () => {}, destroy: () => {} }) },
    droll: {},
    morphdom: () => {},
    slideToggle: () => {},
    chalk: {},
    yaml: {},
    chevrotain: {},
    gzipSync: () => new Uint8Array(),
    gzip: () => {},
    sha256: () => '',
    css: {},
    getReadability: async () => ({ Readability: null, isProbablyReaderable: () => false }),
    localforage: {
        createInstance: () => ({
            getItem: async (k) => thumbnailStoreMap.get(k) ?? null,
            setItem: async (k, v) => { thumbnailStoreMap.set(k, v); },
            removeItem: async (k) => { thumbnailStoreMap.delete(k); },
        }),
    },
}));

jest.unstable_mockModule('../public/script.js', () => ({
    addCopyToCodeBlocks: jest.fn(),
    appendMediaToMessage: jest.fn(),
    buildAvatarList: jest.fn(),
    characterToEntity: (item, id) => ({ item, id, type: 'character' }),
    characters: mockCharacters,
    chat: [],
    chat_metadata: mockChatMetadata,
    chatElement: jQuery('<div></div>'),
    clearChat: jest.fn(),
    converter: {},
    default_user_avatar: 'img/user-default.png',
    event_types: {
        APP_READY: 'app_ready',
        CHARACTER_MANAGEMENT_DROPDOWN: 'character_management_dropdown',
        CHARACTER_PAGE_LOADED: 'character_page_loaded',
        CHAT_CHANGED: 'chat_changed',
        FILE_ATTACHMENT_DELETED: 'file_attachment_deleted',
        FORCE_SET_BACKGROUND: 'force_set_background',
        MEDIA_ATTACHMENT_DELETED: 'media_attachment_deleted',
        PERSONA_CREATED: 'persona_created',
        PERSONA_RENAMED: 'persona_renamed',
        PERSONA_UPDATED: 'persona_updated',
    },
    eventSource: {
        on: jest.fn((event, handler) => {
            if (!mockEventListeners.has(event)) mockEventListeners.set(event, []);
            mockEventListeners.get(event).push(handler);
        }),
        emit: jest.fn(async (type, payload) => {
            mockEmittedEvents.push({ type, payload });
        }),
    },
    generateQuietPrompt: jest.fn(async () => ''),
    getCharacterCreatorNotes: jest.fn(() => ''),
    getCharacterDescription: (c) => String(c?.data?.description ?? c?.description ?? ''),
    getCharacterName: (c) => String(c?.data?.name ?? c?.name ?? ''),
    getCurrentChatId: () => 'chat-1',
    getMediaDisplay: jest.fn(),
    getMediaIndex: jest.fn(),
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    getSystemMessageByType: jest.fn(),
    getThumbnailUrl: (type, file) => `/thumbnail?type=${type}&file=${encodeURIComponent(file)}`,
    groupToEntity: (item, id) => ({ item, id, type: 'group' }),
    menu_type: '',
    name1: 'User',
    name2: 'Seraphina',
    neutralCharacterName: 'Neutral',
    patchChatMessages: jest.fn(),
    printMessages: jest.fn(),
    refreshFirstMessageOnEmptyCharacterChat: jest.fn(),
    refreshSwipeButtons: jest.fn(),
    reloadCurrentChat: jest.fn(),
    saveChatConditional: jest.fn(),
    saveMetadata: jest.fn(async () => {}),
    saveSettingsDebounced: mockSaveSettingsDebounced,
    setUserName: jest.fn(),
    substituteParams: (s) => s,
    system_message_types: {},
    this_chid: 0,
    updateChatMetadata: jest.fn(),
    animation_duration: 0,
    processDroppedFiles: jest.fn(),
    user_avatar: '',
    extension_prompt_roles: {},
    extension_prompt_types: {},
    sendSystemMessage: jest.fn(),
    DEFAULT_PRINT_TIMEOUT: 0,
}));

jest.unstable_mockModule('../public/scripts/filters.js', () => ({
    FILTER_TYPES: { PERSONA_SEARCH: 'persona_search' },
    FILTER_STATES: { UNDEFINED: { key: 'undefined' }, SELECTED: { key: 'selected' } },
    DEFAULT_FILTER_STATE: 'undefined',
    isFilterState: () => false,
    FilterHelper: class {
        applyFilters(list) { return list; }
        getFilterData() { return ''; }
        setFilterData() {}
    },
}));

jest.unstable_mockModule('../public/scripts/tags.js', () => ({
    getTagsList: () => [],
}));

jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    t: tIdentity,
    translate: (s) => s,
    getCurrentLocale: () => 'en',
}));

jest.unstable_mockModule('../public/scripts/extensions.js', () => ({
    extension_settings: mockExtensionSettings,
    getContext: () => ({
        characters: mockCharacters,
        chat: [],
        chatMetadata: mockChatMetadata,
        extensionSettings: mockExtensionSettings,
    }),
    openThirdPartyExtensionMenu: jest.fn(),
    renderExtensionTemplateAsync: jest.fn(async (_ext, name) => {
        if (name === 'manager') {
            return fs.readFileSync(path.resolve(__dirname, '../public/scripts/extensions/attachments/manager.html'), 'utf8');
        }
        return '<div></div>';
    }),
    saveMetadataDebounced: mockSaveMetadataDebounced,
}));

jest.unstable_mockModule('../public/scripts/world-info.js', () => ({
    openWorldInfoEditor: jest.fn(),
    importWorldInfo: jest.fn(),
    world_names: [],
}));

jest.unstable_mockModule('../public/scripts/power-user.js', () => ({
    power_user: mockPowerUser,
    fuzzySearchCharacters: (list) => list,
    fuzzySearchGroups: (list) => list,
    fuzzySearchPersonas: (list) => list,
    fuzzySearchTags: (list) => list,
    fuzzySearchWorldInfo: (list) => list,
    collapseNewlines: (s) => s,
}));
jest.unstable_mockModule('../public/scripts/RossAscends-mods.js', () => ({
    humanizedDateTime: () => '2026-12-17@12h00m00s',
    isMobile: () => false,
}));
jest.unstable_mockModule('../public/scripts/group-chats.js', () => ({
    groups: [],
    selected_group: null,
}));
jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    POPUP_RESULT: { AFFIRMATIVE: 1 },
    POPUP_TYPE: { CONFIRM: 2, TEXT: 1, CROP: 3, INPUT: 4 },
    Popup: {
        show: {
            confirm: mockPopupConfirm,
            input: mockPopupInput,
        },
    },
    callGenericPopup: mockCallGenericPopup,
}));
jest.unstable_mockModule('../public/scripts/scrapers.js', () => ({
    ScraperManager: {
        getDataBankScrapers: () => [],
        isScraperAvailable: async () => false,
        runDataBankScraper: async () => [],
    },
}));
jest.unstable_mockModule('../public/scripts/dragdrop.js', () => ({
    DragAndDropHandler: class { destroy() {} },
}));
jest.unstable_mockModule('../public/scripts/templates.js', () => ({
    renderTemplateAsync: jest.fn(async () => ''),
}));
jest.unstable_mockModule('../public/scripts/tokenizers.js', () => ({
    getTokenCountAsync: async () => 0,
}));
jest.unstable_mockModule('../public/scripts/browser-fixes.js', () => ({
    isFirefox: () => false,
}));
jest.unstable_mockModule('../public/scripts/util/AccountStorage.js', () => ({
    accountStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
    },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: { addCommandObject: jest.fn() },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: { fromProps: (props) => props },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    SlashCommandNamedArgument: { fromProps: (p) => p },
    SlashCommandArgument: { fromProps: (p) => p },
    ARGUMENT_TYPE: { STRING: 'string', BOOLEAN: 'boolean', NUMBER: 'number' },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    commonEnumMatchProviders: {},
    commonEnumProviders: {},
    enumIcons: {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    SlashCommandEnumValue: class {},
    enumTypes: {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandReturnHelper.js', () => ({
    slashCommandReturnHelper: { makeType: () => ({}) },
}));

let personasMod;
let backgroundsMod;
let chatsMod;
let origFetch;

function buildUserDirs(root) {
    const dirs = {
        root,
        avatars: path.join(root, 'User Avatars'),
        characters: path.join(root, 'characters'),
        backgrounds: path.join(root, 'backgrounds'),
        userImages: path.join(root, 'user', 'images'),
        files: path.join(root, 'user', 'files'),
        thumbnails: path.join(root, 'thumbnails'),
        thumbnailsBg: path.join(root, 'thumbnails', 'bg'),
        thumbnailsAvatar: path.join(root, 'thumbnails', 'avatar'),
        thumbnailsPersona: path.join(root, 'thumbnails', 'persona'),
    };
    for (const dir of Object.values(dirs)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return dirs;
}

function listenOnLoopback(app) {
    return new Promise((resolve, reject) => {
        const server = http.createServer(app);
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({
                server,
                baseUrl: `http://127.0.0.1:${addr.port}`,
                close: () => new Promise((done) => {
                    server.closeIdleConnections?.();
                    server.closeAllConnections?.();
                    server.close(() => done());
                }),
            });
        });
    });
}

async function waitUntil(predicate, { timeoutMs = 5000, intervalMs = 10 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise(r => setTimeout(r, intervalMs));
    }
    if (!predicate()) {
        throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
    }
}

beforeAll(async () => {
    origFetch = globalThis.fetch;
    personasMod = await import('../public/scripts/personas.js');
    backgroundsMod = await import('../public/scripts/backgrounds.js');
    chatsMod = await import('../public/scripts/chats.js');
});

afterAll(() => {
    globalThis.fetch = origFetch;
});

describe('Frontend migrations: personas.js, backgrounds.js, chats.js', () => {
    let tempRoot;
    let dirs;
    let idempotency;
    let listener;
    let fetchCalls;
    let inFlightFetches;

    beforeEach(async () => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-assets-fe-'));
        dirs = buildUserDirs(tempRoot);
        idempotency = createIdempotencyMiddleware();

        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: 'alice', admin: true },
                directories: dirs,
            };
            next();
        });
        app.use(syncWriteGateMiddleware());
        app.use(idempotency);
        app.use('/api/avatars', avatarsRouter);
        app.use('/api/backgrounds', backgroundsRouter);
        app.use('/api/files', filesRouter);
        app.use(storageErrorHandler);
        listener = await listenOnLoopback(app);

        fetchCalls = [];
        inFlightFetches = new Set();
        globalThis.fetch = async (url, init = {}) => {
            const rawUrl = String(url);
            fetchCalls.push({
                url: rawUrl,
                method: String(init.method || 'GET').toUpperCase(),
                headers: init.headers ? { ...init.headers } : {},
                body: init.body,
            });
            const resolvedUrl = rawUrl.startsWith('http://') || rawUrl.startsWith('https://')
                ? rawUrl
                : `${listener.baseUrl}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
            const p = origFetch(resolvedUrl, init);
            inFlightFetches.add(p);
            try {
                return await p;
            } finally {
                inFlightFetches.delete(p);
            }
        };

        document.body.innerHTML = '';
        thumbnailStoreMap.clear();
        mockCharacters.length = 0;
        for (const k of Object.keys(mockChatMetadata)) delete mockChatMetadata[k];
        mockExtensionSettings.attachments = [];
        mockExtensionSettings.disabled_attachments = [];
        mockExtensionSettings.character_attachments = {};
        mockPowerUser.personas = {};
        mockPowerUser.persona_descriptions = {};
        mockEmittedEvents.length = 0;
        jest.clearAllMocks();
        setReadOnly(false);
    });

    afterEach(async () => {
        setReadOnly(false);
        globalThis.fetch = origFetch;
        try {
            await listener?.close();
            await Promise.allSettled([...inFlightFetches]);
        } finally {
            listener = null;
            idempotency?.dispose();
            idempotency = null;
            if (tempRoot) {
                fs.rmSync(tempRoot, { recursive: true, force: true });
                tempRoot = null;
            }
        }
    });

    test('personas.js uses POST /api/avatars/copy with idempotency headers instead of download-then-reupload', async () => {
        // 1. ensureGlobalPersonaAvatarExists materializes from thumbnail when available
        fs.writeFileSync(path.join(dirs.thumbnailsPersona, 'restored-thumb.png'), SEED_PNG_BUFFER);
        const createdFromThumb = await personasMod.ensureGlobalPersonaAvatarExists('restored-thumb.png');
        expect(createdFromThumb).toBe(true);
        expect(fs.existsSync(path.join(dirs.avatars, 'restored-thumb.png'))).toBe(true);

        // 2. ensureGlobalPersonaAvatarExists materializes from default avatar when neither file nor thumbnail exists
        const createdFromDefault = await personasMod.ensureGlobalPersonaAvatarExists('restored-default.png');
        expect(createdFromDefault).toBe(true);
        expect(fs.existsSync(path.join(dirs.avatars, 'restored-default.png'))).toBe(true);

        // 3. convertCharacterToPersona copies character PNG via /api/avatars/copy (stripping card metadata)
        const cardBytes = writeCardChunk(SEED_PNG_BUFFER, JSON.stringify({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Seraphina', description: 'Heroine' },
        }));
        fs.writeFileSync(path.join(dirs.characters, 'Seraphina.png'), cardBytes);
        mockCharacters.push({
            avatar: 'Seraphina.png',
            name: 'Seraphina',
            description: 'Heroine',
            data: { name: 'Seraphina', description: 'Heroine' },
        });
        const converted = await personasMod.convertCharacterToPersona(0);
        expect(converted).toBe(true);
        const personaPath = path.join(dirs.avatars, 'Seraphina (Persona).png');
        expect(fs.existsSync(personaPath)).toBe(true);
        expect(() => readCardChunk(fs.readFileSync(personaPath))).toThrow();

        // 4. duplicatePersona copies existing avatar via /api/avatars/copy
        const dupId = await personasMod.duplicatePersona('Seraphina (Persona).png', { silent: true });
        expect(dupId).toBeTruthy();
        expect(fs.existsSync(path.join(dirs.avatars, dupId))).toBe(true);

        // 5. Verify zero /api/avatars/upload or Blob GET fetches occurred, and every /api/avatars/copy has X-Idempotency-Key
        const uploadCalls = fetchCalls.filter(c => c.url.includes('/api/avatars/upload'));
        const blobGetCalls = fetchCalls.filter(c => c.method === 'GET');
        const copyCalls = fetchCalls.filter(c => c.url.includes('/api/avatars/copy'));
        expect(uploadCalls).toHaveLength(0);
        expect(blobGetCalls).toHaveLength(0);
        expect(copyCalls.length).toBeGreaterThanOrEqual(4);
        for (const call of copyCalls) {
            expect(call.headers['X-Idempotency-Key']).toEqual(expect.stringMatching(/^[\x21-\x7e]{1,128}$/));
        }
    });

    test('backgrounds.js copies chat background via POST /api/backgrounds/copy and surfaces errors on failed delBackground', async () => {
        document.body.innerHTML = `
            <div id="bg1"></div>
            <div id="bg_tabs"></div>
            <div id="bg_menu_content"></div>
            <div id="bg_custom_content"></div>
            <div id="bg_chat_hint"></div>
            <div id="background_template">
                <div class="bg_example">
                    <div class="BGSampleTitle"></div>
                    <div class="jg-button" data-action="copy"></div>
                    <div class="jg-button" data-action="delete"></div>
                </div>
            </div>
        `;
        backgroundsMod.initBackgrounds();

        const charImgDir = path.join(dirs.userImages, 'Seraphina');
        fs.mkdirSync(charImgDir, { recursive: true });
        fs.writeFileSync(path.join(charImgDir, 'glade view.png'), SEED_PNG_BUFFER);
        const oldBgPath = 'user/images/Seraphina/glade%20view.png';
        mockChatMetadata.chat_backgrounds = [oldBgPath];
        mockPopupInput.mockResolvedValueOnce('Copied Glade');

        backgroundsMod.renderChatBackgrounds?.();
        // Trigger CHAT_CHANGED to populate #bg_custom_content cleanly
        const chatChangedHandlers = mockEventListeners.get('chat_changed') || [];
        for (const handler of chatChangedHandlers) {
            await handler();
        }

        const customTile = document.querySelector('#bg_custom_content .bg_example');
        expect(customTile).not.toBeNull();
        customTile.querySelector('.jg-button[data-action="copy"]').click();

        await waitUntil(() => mockChatMetadata.chat_backgrounds.length === 0 && mockSaveMetadataDebounced.mock.calls.length > 0);

        expect(fs.existsSync(path.join(dirs.backgrounds, 'Copied Glade.png'))).toBe(true);
        expect(mockChatMetadata.chat_backgrounds).toEqual([]);
        const bgCopyCalls = fetchCalls.filter(c => c.url.includes('/api/backgrounds/copy'));
        const bgUploadCalls = fetchCalls.filter(c => c.url.includes('/api/backgrounds/upload'));
        expect(bgUploadCalls).toHaveLength(0);
        expect(bgCopyCalls).toHaveLength(1);
        expect(bgCopyCalls[0].headers['X-Idempotency-Key']).toEqual(expect.stringMatching(/^[\x21-\x7e]{1,128}$/));

        // Now test delBackground failure handling on read-only mode (503 storage_read_only)
        await backgroundsMod.getBackgrounds();
        const sysTile = document.querySelector('#bg_menu_content .bg_example');
        expect(sysTile).not.toBeNull();
        expect(sysTile.getAttribute('bgfile')).toBe('Copied Glade.png');
        thumbnailStoreMap.set('Copied Glade.png', new Blob(['cached']));

        setReadOnly(true);
        mockPopupConfirm.mockResolvedValueOnce(1);
        sysTile.querySelector('.jg-button[data-action="delete"]').click();
        await waitUntil(() => toastrMock.error.mock.calls.length > 0);

        // Must surface error once, keep tile in DOM, keep thumbnail storage, and keep file on disk!
        expect(toastrMock.error).toHaveBeenCalledTimes(1);
        expect(thumbnailStoreMap.has('Copied Glade.png')).toBe(true);
        expect(fs.existsSync(path.join(dirs.backgrounds, 'Copied Glade.png'))).toBe(true);
        expect(document.querySelector('#bg_menu_content .bg_example[bgfile="Copied Glade.png"]')).not.toBeNull();

        // Also surface toastr.error when fetch itself rejects with a network failure
        setReadOnly(false);
        toastrMock.error.mockClear();
        const prevFetch = globalThis.fetch;
        globalThis.fetch = jest.fn(async (url, init) => {
            if (String(url).includes('/api/backgrounds/delete')) {
                throw new TypeError('Network connection lost');
            }
            return await prevFetch(url, init);
        });
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            mockPopupConfirm.mockResolvedValueOnce(1);
            sysTile.querySelector('.jg-button[data-action="delete"]').click();
            await waitUntil(() => toastrMock.error.mock.calls.length > 0);
            expect(toastrMock.error).toHaveBeenCalledTimes(1);
            expect(toastrMock.error).toHaveBeenCalledWith(
                expect.stringContaining('Network connection lost'),
                'Failed to delete background',
            );
            expect(document.querySelector('#bg_menu_content .bg_example[bgfile="Copied Glade.png"]')).not.toBeNull();
        } finally {
            errSpy.mockRestore();
            globalThis.fetch = prevFetch;
        }
    });

    test('chats.js bulk attachment delete awaits POST /api/files/delete-batch before renderAttachments and reports failures', async () => {
        const file1 = path.join(dirs.files, 'doc1.txt');
        const file2 = path.join(dirs.files, 'doc2.txt');
        fs.writeFileSync(file1, 'one');
        fs.writeFileSync(file2, 'two');

        mockExtensionSettings.attachments = [
            { url: 'user/files/doc1.txt', name: 'doc1.txt', size: 3, created: 1000 },
            { url: 'user/files/doc2.txt', name: 'doc2.txt', size: 3, created: 2000 },
        ];

        let capturedPopupEl = null;
        let closePopup = null;
        mockCallGenericPopup.mockImplementation(async (el, type) => {
            if (type === 1) {
                capturedPopupEl = el;
                document.body.appendChild(el.get(0));
                return await new Promise((resolve) => {
                    closePopup = () => resolve(1);
                });
            }
            return 1;
        });

        const managerPromise = chatsMod.openAttachmentManager();
        try {
            await waitUntil(() => capturedPopupEl !== null && document.querySelectorAll('.attachmentsList .attachmentListItemCheckboxContainer .attachmentListItemCheckbox').length === 2);

            expect(capturedPopupEl).not.toBeNull();
            const checkboxes = Array.from(document.querySelectorAll('.attachmentsList .attachmentListItemCheckboxContainer .attachmentListItemCheckbox'));
            expect(checkboxes).toHaveLength(2);

            // First test read-only mode failure: attachments and files must stay intact and error must be reported
            setReadOnly(true);
            for (const cb of checkboxes) cb.checked = true;
            document.querySelector('.bulkActionDelete').click();
            await waitUntil(() => toastrMock.error.mock.calls.length > 0 && inFlightFetches.size === 0);

            expect(toastrMock.error).toHaveBeenCalled();
            expect(fs.existsSync(file1)).toBe(true);
            expect(fs.existsSync(file2)).toBe(true);
            expect(mockExtensionSettings.attachments).toHaveLength(2);

            // Now test partial failure (doc2 missing on disk -> failed[] reported while doc1 is deleted) & full cleanup
            fs.unlinkSync(file2);
            setReadOnly(false);
            toastrMock.error.mockClear();
            const partialCheckboxes = Array.from(document.querySelectorAll('.attachmentsList .attachmentListItemCheckboxContainer .attachmentListItemCheckbox'));
            for (const cb of partialCheckboxes) cb.checked = true;
            document.querySelector('.bulkActionDelete').click();
            await waitUntil(() => !fs.existsSync(file1) && toastrMock.error.mock.calls.length > 0 && document.querySelectorAll('.attachmentsList .attachmentListItemCheckboxContainer .attachmentListItemCheckbox').length === 1);

            expect(fs.existsSync(file1)).toBe(false);
            expect(toastrMock.error).toHaveBeenCalled();
            expect(mockExtensionSettings.attachments.map(a => a.url)).toEqual(['user/files/doc2.txt']);
            expect(document.querySelectorAll('.attachmentsList .attachmentListItemCheckboxContainer .attachmentListItemCheckbox')).toHaveLength(1);

            // Recreate doc2 and delete remaining attachment cleanly
            fs.writeFileSync(file2, 'two');
            toastrMock.error.mockClear();
            const currentCheckboxes = Array.from(document.querySelectorAll('.attachmentsList .attachmentListItemCheckboxContainer .attachmentListItemCheckbox'));
            for (const cb of currentCheckboxes) cb.checked = true;
            document.querySelector('.bulkActionDelete').click();
            await waitUntil(() => !fs.existsSync(file2) && document.querySelectorAll('.attachmentsList .attachmentListItemCheckboxContainer .attachmentListItemCheckbox').length === 0);

            const batchCalls = fetchCalls.filter(c => c.url.includes('/api/files/delete-batch'));
            const singleDeleteCalls = fetchCalls.filter(c => c.url.endsWith('/api/files/delete'));
            expect(singleDeleteCalls).toHaveLength(0);
            expect(batchCalls.length).toBe(3);
            for (const call of batchCalls) {
                expect(call.headers['X-Idempotency-Key']).toEqual(expect.stringMatching(/^[\x21-\x7e]{1,128}$/));
            }

            expect(fs.existsSync(file1)).toBe(false);
            expect(fs.existsSync(file2)).toBe(false);
            expect(mockExtensionSettings.attachments).toEqual([]);
            expect(document.querySelectorAll('.attachmentsList .attachmentListItemCheckboxContainer .attachmentListItemCheckbox')).toHaveLength(0);
        } finally {
            closePopup?.();
            await managerPromise;
        }
    });
});
