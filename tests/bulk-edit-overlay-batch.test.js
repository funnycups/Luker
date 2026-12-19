/**
 * @jest-environment jsdom
 */
import fs from 'node:fs';
import path from 'node:path';
import { TextDecoder, TextEncoder } from 'node:util';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

globalThis.TextEncoder ??= TextEncoder;
globalThis.TextDecoder ??= TextDecoder;
if (typeof globalThis.fetch !== 'function') {
    const nodeFetch = (await import('node-fetch')).default;
    globalThis.fetch = nodeFetch;
}

const { makeEndpointHarness } = await import('./storage/harness/endpoint-harness.js');
const { router: charactersRouter } = await import('../src/endpoints/characters.js');
const { getCharacter } = await import('../src/characters/service.js');
const { diskCache } = await import('../src/characters/cache.js');
const { write: writeCardChunk } = await import('../src/character-card-parser.js');
const { createIdempotencyMiddleware } = await import('../src/middleware/idempotency.js');
const { storageErrorHandler } = await import('../src/middleware/storage-errors.js');
const { setReadOnly } = await import('../src/storage/index.js');
const { syncWriteGateMiddleware } = await import('../src/sync/in-progress-gate.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_PNG = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
const SEED_BUFFER = fs.readFileSync(SEED_PNG);

function loadRealJQuery() {
    const jqSource = fs.readFileSync(path.resolve(__dirname, '../public/lib/jquery-3.5.1.min.js'), 'utf8');
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
}

loadRealJQuery();

function seedCard(charsDir, avatarFile, { name, fav = false } = {}) {
    fs.mkdirSync(charsDir, { recursive: true });
    const payload = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name,
        description: `Card for ${name}`,
        data: {
            name,
            description: `Card for ${name}`,
            extensions: { fav },
        },
    };
    fs.writeFileSync(path.join(charsDir, avatarFile), writeCardChunk(SEED_BUFFER, JSON.stringify(payload)));
}

const mockCharacters = [];
const mockTagMap = {};
const mockEmittedEvents = [];
const mockEventListeners = new Map();
const favsToHotswapMock = jest.fn(async () => {});
const getCharactersMock = jest.fn(async () => {});
const printCharactersMock = jest.fn(async () => {});
const printCharactersDebouncedMock = jest.fn();
const saveSettingsDebouncedMock = jest.fn();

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
    characterGroupOverlay: { bulkTagPopupHandler: { show: jest.fn() } },
    characters: mockCharacters,
    event_types: {
        CHARACTER_DUPLICATED: 'character_duplicated',
        CHARACTER_GROUP_OVERLAY_STATE_CHANGE_BEFORE: 'character_group_overlay_state_change_before',
        CHARACTER_GROUP_OVERLAY_STATE_CHANGE_AFTER: 'character_group_overlay_state_change_after',
    },
    eventSource: {
        on: jest.fn((event, handler) => {
            if (!mockEventListeners.has(event)) {
                mockEventListeners.set(event, []);
            }
            mockEventListeners.get(event).push(handler);
        }),
        emit: jest.fn(async (type, payload) => {
            mockEmittedEvents.push({ type, payload });
            const handlers = mockEventListeners.get(type) || [];
            for (const handler of handlers) {
                await handler(payload);
            }
        }),
    },
    getCharacters: getCharactersMock,
    getCharacterName: (c) => String(c?.data?.name ?? c?.name ?? ''),
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    isCharacterFavorite: (c) => Boolean(c?.data?.extensions?.fav ?? c?.fav),
    buildAvatarList: jest.fn(),
    characterToEntity: (item, id) => ({ item, id, type: 'character' }),
    printCharacters: printCharactersMock,
    printCharactersDebounced: printCharactersDebouncedMock,
    deleteCharacter: jest.fn(async () => true),
    saveSettingsDebounced: saveSettingsDebouncedMock,
}));

jest.unstable_mockModule('../public/scripts/RossAscends-mods.js', () => ({
    favsToHotswap: favsToHotswapMock,
    humanizedDateTime: () => '2026-12-17@12h00m00s',
}));

jest.unstable_mockModule('../public/scripts/action-loader.js', () => ({
    loader: { show: jest.fn(() => ({ hide: jest.fn() })), ToastMode: { STATIC: 'static' } },
}));

jest.unstable_mockModule('../public/scripts/personas.js', () => ({
    convertCharacterToPersona: jest.fn(async () => {}),
}));

jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    callGenericPopup: jest.fn(async () => 1),
    POPUP_TYPE: { CONFIRM: 2 },
}));

jest.unstable_mockModule('../public/scripts/tags.js', () => ({
    createTagInput: jest.fn(),
    getTagKeyForEntity: (id) => mockCharacters[id]?.avatar,
    getTagsList: () => [],
    printTagList: jest.fn(),
    tag_map: mockTagMap,
    compareTagsForSort: () => 0,
    removeTagFromMap: jest.fn(),
    importTags: jest.fn(async () => {}),
    tag_import_setting: { ONLY_EXISTING: 1, ALL: 2 },
}));

jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    t: (strings, ...vals) => (Array.isArray(strings)
        ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '')
        : String(strings)),
}));

let BulkEditOverlay;
let CharacterContextMenu;
let resetResourceReads;
let readResourceText;
let origFetch;

beforeAll(async () => {
    origFetch = globalThis.fetch;
    ({ BulkEditOverlay, CharacterContextMenu } = await import('../public/scripts/BulkEditOverlay.js'));
    ({ resetResourceReads, readResourceText } = await import('../public/scripts/resource-read.js'));
});

afterAll(() => {
    diskCache.dispose();
});

describe('BulkEditOverlay batch favorite, batch duplicate, and resetTags frontend migration', () => {
    let harness;
    let idempotency;
    let baseUrl;
    let networkCalls;

    beforeEach(async () => {
        mockCharacters.length = 0;
        for (const k of Object.keys(mockTagMap)) delete mockTagMap[k];
        mockEmittedEvents.length = 0;
        jest.clearAllMocks();
        new BulkEditOverlay().selectedCharacters.length = 0;

        document.body.innerHTML = `
            <button id="bulkEditButton"></button>
            <div id="bulkSelectedCount"></div>
            <div id="character_context_menu" class="hidden">
                <div id="character_context_menu_favorite"></div>
                <div id="character_context_menu_duplicate"></div>
                <div id="character_context_menu_delete"></div>
                <div id="character_context_menu_persona"></div>
                <div id="character_context_menu_tag"></div>
            </div>
            <div id="rm_print_characters_block">
                <div id="CharID0" class="character_select" data-chid="0"><input class="ch_fav" value="false" /></div>
                <div id="CharID1" class="character_select" data-chid="1"><input class="ch_fav" value="false" /></div>
            </div>
            <div id="bulkTagList"><span>tag</span></div>
        `;
        globalThis.toastr = { error: jest.fn(), warning: jest.fn(), info: jest.fn(), success: jest.fn() };

        idempotency = createIdempotencyMiddleware();
        harness = await makeEndpointHarness({
            mode: 'sqlite',
            mount: (app) => {
                app.use(syncWriteGateMiddleware());
                app.use(idempotency);
                app.get('/api/bootstrap/metadata', (req, res) => res.json({ account: req.user.profile.handle }));
                app.use('/api/characters', charactersRouter);
                app.use(storageErrorHandler);
            },
        });
        baseUrl = `http://127.0.0.1:${harness.server.address().port}`;
        networkCalls = [];
        globalThis.fetch = async (url, init) => {
            const urlStr = String(url);
            networkCalls.push({ url: urlStr, method: init?.method || 'GET', headers: init?.headers || {}, body: init?.body });
            const resolved = urlStr.startsWith('/') ? `${baseUrl}${urlStr}` : urlStr;
            return await origFetch(resolved, init);
        };
    });

    afterEach(() => {
        setReadOnly(false);
        resetResourceReads();
        globalThis.fetch = origFetch;
        idempotency?.dispose();
        document.body.innerHTML = '';
    });

    test('handleContextMenuFavorite calls batch-favorite once, updates DOM/characters in place without getCharacters', async () => {
        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', fav: false });
        seedCard(harness.dirs.characters, 'Bob.png', { name: 'Bob', fav: false });
        const owner = { handle: harness.handle, directories: harness.dirs };
        mockCharacters.push(await getCharacter(owner, 'Alice.png'), await getCharacter(owner, 'Bob.png'));

        const overlay = new BulkEditOverlay();
        overlay.selectedCharacters.push(0, 1);
        await overlay.handleContextMenuFavorite();

        expect(networkCalls).toHaveLength(1);
        expect(networkCalls[0].url).toBe('/api/characters/batch-favorite');
        expect(networkCalls[0].headers['X-Idempotency-Key']).toBeTruthy();
        expect(getCharactersMock).not.toHaveBeenCalled();

        expect(mockCharacters[0].fav).toBe(true);
        expect(mockCharacters[0].data.extensions.fav).toBe(true);
        expect(mockCharacters[1].fav).toBe(true);
        expect(document.getElementById('CharID0').classList.contains('is_fav')).toBe(true);
        expect(document.getElementById('CharID1').classList.contains('is_fav')).toBe(true);
        expect(/** @type {HTMLInputElement} */ (document.querySelector('#CharID0 .ch_fav')).value).toBe('true');
        expect(favsToHotswapMock).toHaveBeenCalledTimes(1);
        expect(printCharactersDebouncedMock).toHaveBeenCalled();
    });

    test('handleContextMenuDuplicate calls batch-duplicate once, appends created runtime characters, emits CHARACTER_DUPLICATED, and prints without getCharacters', async () => {
        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', fav: false });
        seedCard(harness.dirs.characters, 'Bob.png', { name: 'Bob', fav: true });
        const owner = { handle: harness.handle, directories: harness.dirs };
        mockCharacters.push(await getCharacter(owner, 'Alice.png'), await getCharacter(owner, 'Bob.png'));

        const overlay = new BulkEditOverlay();
        overlay.selectedCharacters.push(0, 0, 1);
        await overlay.handleContextMenuDuplicate();

        expect(networkCalls).toHaveLength(1);
        expect(networkCalls[0].url).toBe('/api/characters/batch-duplicate');
        expect(networkCalls[0].headers['X-Idempotency-Key']).toBeTruthy();
        expect(JSON.parse(networkCalls[0].body).avatars).toEqual(['Alice.png', 'Bob.png']);
        expect(getCharactersMock).not.toHaveBeenCalled();

        expect(mockCharacters).toHaveLength(4);
        expect(mockCharacters.map((c) => c.avatar)).toEqual(['Alice.png', 'Bob.png', 'Alice_1.png', 'Bob_1.png']);
        expect(mockEmittedEvents).toEqual([
            { type: 'character_duplicated', payload: { oldAvatar: 'Alice.png', newAvatar: 'Alice_1.png' } },
            { type: 'character_duplicated', payload: { oldAvatar: 'Bob.png', newAvatar: 'Bob_1.png' } },
        ]);
        expect(printCharactersMock).toHaveBeenCalledWith(false);
    });

    test('BulkTagPopupHandler.resetTags clears tag_map entries and calls saveSettingsDebounced', () => {
        mockCharacters.push({ avatar: 'Alice.png' }, { avatar: 'Bob.png' });
        mockTagMap['Alice.png'] = ['t1'];
        mockTagMap['Bob.png'] = ['t2'];

        const overlay = new BulkEditOverlay();
        overlay.bulkTagPopupHandler.characterIds = [0, 1];
        overlay.bulkTagPopupHandler.resetTags();

        expect(mockTagMap['Alice.png']).toEqual([]);
        expect(mockTagMap['Bob.png']).toEqual([]);
        expect(saveSettingsDebouncedMock).toHaveBeenCalledTimes(1);
        expect(printCharactersDebouncedMock).toHaveBeenCalled();
    });

    test('CharacterContextMenu.favorite surfaces 503 read-only cleanly without mutating favorite state and sends X-Idempotency-Key', async () => {
        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', fav: false });
        const owner = { handle: harness.handle, directories: harness.dirs };
        mockCharacters.push(await getCharacter(owner, 'Alice.png'));

        setReadOnly(true, 'Migration active');
        await CharacterContextMenu.favorite(0);

        expect(networkCalls).toHaveLength(1);
        expect(networkCalls[0].url).toBe('/api/characters/merge-attributes');
        expect(networkCalls[0].headers['X-Idempotency-Key']).toBeTruthy();
        expect(globalThis.toastr.error).toHaveBeenCalledWith('Storage is currently read-only.');
        expect(mockCharacters[0].fav).toBe(false);
        expect(mockCharacters[0].data.extensions.fav).toBe(false);
        expect(document.getElementById('CharID0').classList.contains('is_fav')).toBe(false);
    });

    test('CharacterContextMenu.favorite awaits structured 400 error toast without mutating favorite state', async () => {
        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', fav: false });
        const owner = { handle: harness.handle, directories: harness.dirs };
        mockCharacters.push(await getCharacter(owner, 'Alice.png'));

        globalThis.fetch = async (url, init) => {
            networkCalls.push({ url: String(url), method: init?.method || 'GET', headers: init?.headers || {}, body: init?.body });
            const payload = JSON.stringify({ message: 'Invalid field value', error: 'extensions.fav' });
            return {
                ok: false,
                status: 400,
                statusText: 'Bad Request',
                headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
                text: async () => payload,
                json: async () => JSON.parse(payload),
            };
        };

        await CharacterContextMenu.favorite(0);

        expect(networkCalls).toHaveLength(1);
        expect(networkCalls[0].headers['X-Idempotency-Key']).toBeTruthy();
        expect(globalThis.toastr.error).toHaveBeenCalledWith('Character not saved. Error: Invalid field value. Field: extensions.fav');
        expect(mockCharacters[0].fav).toBe(false);
        expect(mockCharacters[0].data.extensions.fav).toBe(false);
        expect(document.getElementById('CharID0').classList.contains('is_fav')).toBe(false);
    });

    test('CharacterContextMenu.favorite updates state and invalidates in-flight character resource reads on success', async () => {
        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', fav: false });
        const owner = { handle: harness.handle, directories: harness.dirs };
        mockCharacters.push(await getCharacter(owner, 'Alice.png'));

        const targetFieldsUrl = `/api/characters/fields?account=${encodeURIComponent(harness.handle)}&avatar=Alice.png&mode=grouped`;
        const abortSignalPromise = new Promise((resolve) => {
            globalThis.fetch = async (url, init) => {
                const urlStr = String(url);
                networkCalls.push({ url: urlStr, method: init?.method || 'GET', headers: init?.headers || {}, body: init?.body });
                if (urlStr === targetFieldsUrl) {
                    return await new Promise((_res, rej) => {
                        init.signal.addEventListener('abort', () => {
                            resolve(true);
                            rej(new DOMException('The operation was aborted.', 'AbortError'));
                        }, { once: true });
                    });
                }
                const resolved = urlStr.startsWith('/') ? `${baseUrl}${urlStr}` : urlStr;
                return await origFetch(resolved, init);
            };
        });

        const pendingRead = readResourceText(targetFieldsUrl);
        await CharacterContextMenu.favorite(0);

        await expect(pendingRead).rejects.toMatchObject({ name: 'AbortError' });
        expect(await abortSignalPromise).toBe(true);
        const mergeCall = networkCalls.find((call) => call.url === '/api/characters/merge-attributes');
        expect(mergeCall).toBeTruthy();
        expect(mergeCall.headers['X-Idempotency-Key']).toBeTruthy();
        expect(mockCharacters[0].fav).toBe(true);
        expect(mockCharacters[0].data.extensions.fav).toBe(true);
        expect(document.getElementById('CharID0').classList.contains('is_fav')).toBe(true);
    });

    test('CharacterContextMenu.duplicate sends X-Idempotency-Key and emits CHARACTER_DUPLICATED on success', async () => {
        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', fav: false });
        const owner = { handle: harness.handle, directories: harness.dirs };
        mockCharacters.push(await getCharacter(owner, 'Alice.png'));

        await CharacterContextMenu.duplicate(0);

        expect(networkCalls).toHaveLength(1);
        expect(networkCalls[0].url).toBe('/api/characters/duplicate');
        expect(networkCalls[0].headers['X-Idempotency-Key']).toBeTruthy();
        expect(mockEmittedEvents).toEqual([
            { type: 'character_duplicated', payload: { oldAvatar: 'Alice.png', newAvatar: 'Alice_1.png' } },
        ]);
    });

    test('CharacterContextMenu.duplicate throws CharacterWriteError on HTTP 200 { error: true } without emitting event', async () => {
        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', fav: false });
        const owner = { handle: harness.handle, directories: harness.dirs };
        mockCharacters.push(await getCharacter(owner, 'Alice.png'));

        globalThis.fetch = async (url, init) => {
            networkCalls.push({ url: String(url), method: init?.method || 'GET', headers: init?.headers || {}, body: init?.body });
            const payload = JSON.stringify({ error: true });
            return {
                ok: true,
                status: 200,
                statusText: 'OK',
                headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
                text: async () => payload,
                json: async () => JSON.parse(payload),
            };
        };

        await expect(CharacterContextMenu.duplicate(0)).rejects.toMatchObject({
            name: 'CharacterWriteError',
            status: 200,
            code: 'duplicate_failed',
        });
        expect(networkCalls[0].headers['X-Idempotency-Key']).toBeTruthy();
        expect(mockEmittedEvents).toEqual([]);
    });
});
