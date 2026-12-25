/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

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
globalThis.structuredClone ??= (v) => JSON.parse(JSON.stringify(v));

const toastrMock = {
    info: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
};
globalThis.toastr = toastrMock;

const flushPendingSettingsSaveMock = jest.fn(async () => {});
const showUndoToastMock = jest.fn();
const mockCharacters = [];
const mockEventSource = { emit: jest.fn(async () => {}), on: jest.fn(), events: {} };
const mockChatMetadata = {};
let mockChatStateTarget = null;
const popupConfirmMock = jest.fn(async () => 1);
const popupInputMock = jest.fn();
const applyIntegrityFromWritePayloadToTargetMock = jest.fn((payload, target, metadata) => {
    if (metadata && typeof payload?.integrity === 'string') {
        metadata.integrity = payload.integrity;
    }
});
const resolveChatStateTargetMock = jest.fn(() => mockChatStateTarget);
const seedChatMetadataSnapshotMock = jest.fn();

const mockServerWorlds = new Map();
const mockWorldInfoSettings = {
    charLore: [{ name: 'char1.png', extraBooks: ['BookA', 'KeepBook'] }],
    pinnedWorlds: ['BookA'],
    globalSelect: ['BookA', 'KeepBook'],
};
const mockPowerUser = {
    world_import_dialog: false,
    persona_description_lorebook: 'BookA',
    personas: { 'user.png': 'User' },
    persona_descriptions: { 'user.png': { lorebook: 'BookA' } },
};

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
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    chat_metadata: mockChatMetadata,
    this_chid: 0,
    characters: mockCharacters,
    saveCharacterDebounced: jest.fn(),
    menu_type: '',
    eventSource: mockEventSource,
    event_types: {
        WORLDINFO_UPDATED: 'worldinfo_updated',
        WORLDINFO_SETTINGS_UPDATED: 'worldinfo_settings_updated',
    },
    getExtensionPromptByName: jest.fn(),
    saveMetadata: jest.fn(),
    getCurrentChatId: jest.fn(() => 'chat-1'),
    extension_prompt_roles: {},
    create_save: jest.fn(),
    name1: 'User',
    buildObjectPatchOperationsAsync: jest.fn(async () => []),
    requestAsyncDiffForNextSettingsSave: jest.fn(),
    getOneCharacter: jest.fn(async () => {}),
    select_selected_character: jest.fn(),
    flushPendingSettingsSave: flushPendingSettingsSaveMock,
    resolveChatStateTarget: resolveChatStateTargetMock,
    applyIntegrityFromWritePayloadToTarget: applyIntegrityFromWritePayloadToTargetMock,
    seedChatMetadataSnapshot: seedChatMetadataSnapshotMock,
    reconcileServerSettingsDelta: (operations = []) => {
        for (const op of operations) {
            if (op?.path === '/world_info_settings/world_info/charLore' || op?.path === '/world_info/charLore') {
                mockWorldInfoSettings.charLore = JSON.parse(JSON.stringify(op.value));
            } else if (op?.path === '/world_info_settings/world_info/pinnedWorlds' || op?.path === '/world_info/pinnedWorlds') {
                mockWorldInfoSettings.pinnedWorlds = JSON.parse(JSON.stringify(op.value));
            } else if (op?.path === '/world_info_settings/world_info/globalSelect' || op?.path === '/world_info/globalSelect') {
                mockWorldInfoSettings.globalSelect = JSON.parse(JSON.stringify(op.value));
            } else if (op?.path === '/power_user/persona_description_lorebook') {
                mockPowerUser.persona_description_lorebook = op.value;
            }
        }
    },
}));

jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    t: (strings, ...vals) => Array.isArray(strings) ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '') : String(strings),
    translate: (s) => s,
}));
jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    callGenericPopup: jest.fn(async () => 1),
    Popup: { show: { confirm: (...args) => popupConfirmMock(...args), input: popupInputMock } },
    POPUP_TYPE: { CONFIRM: 2 },
    POPUP_RESULT: { AFFIRMATIVE: 1, CUSTOM1: 100 },
}));
jest.unstable_mockModule('../public/scripts/st-context.js', () => ({
    getContext: () => ({ characters: mockCharacters, groupId: '' }),
}));
jest.unstable_mockModule('../public/scripts/power-user.js', () => ({
    power_user: mockPowerUser,
}));
jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    areLookupNamesEqual: (a, b) => a === b,
    download: jest.fn(),
    debounce: (fn) => Object.assign((...a) => fn(...a), { cancel: () => {} }),
    findCanonicalIndexInList: (list, name) => list.indexOf(name),
    findCanonicalNameInList: (list, name) => (list.includes(name) ? name : ''),
    initScrollHeight: jest.fn(),
    resetScrollHeight: jest.fn(),
    parseJsonFile: jest.fn(async (file) => JSON.parse(await file.text())),
    extractDataFromPng: jest.fn(),
    getFileBuffer: jest.fn(),
    getCharaFilename: jest.fn(),
    PAGINATION_TEMPLATE: '',
    navigation_option: {},
    waitUntilCondition: jest.fn(),
    isTrueBoolean: (v) => v === true,
    setValueByPath: jest.fn(),
    flashHighlight: jest.fn(),
    getSelect2OptionId: jest.fn(),
    highlightRegex: jest.fn(),
    isFalseBoolean: () => false,
    getSanitizedFilename: (s) => s,
    checkOverwriteExistingData: jest.fn(async () => true),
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
    escapeHtml: (s) => String(s ?? ''),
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
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandArgument.js', () => {
    class MockSlashCommandArgument {
        static fromProps() { return {}; }
    }
    class MockSlashCommandNamedArgument {
        static fromProps() { return {}; }
    }
    return {
        ARGUMENT_TYPE: {},
        SlashCommandArgument: MockSlashCommandArgument,
        SlashCommandNamedArgument: MockSlashCommandNamedArgument,
    };
});
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    SlashCommandEnumValue: class {},
    enumTypes: {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    commonEnumProviders: {
        boolean: () => () => [],
        worlds: () => [],
        numbers: () => [],
        characters: () => () => [],
    },
    enumIcons: {
        getDataTypeIcon: () => '',
    },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandClosure.js', () => ({ SlashCommandClosure: class {} }));
jest.unstable_mockModule('../public/scripts/templates.js', () => ({ renderTemplateAsync: jest.fn(async () => '') }));
jest.unstable_mockModule('../public/scripts/personas.js', () => ({
    getDedicatedPersonaEntriesFromCharacter: (character) => character?.data?.extensions?.luker?.dedicated_personas ?? [],
    getOrCreatePersonaDescriptor: jest.fn(),
    setPersonaDescription: jest.fn(),
    user_avatar: 'user.png',
}));
jest.unstable_mockModule('../public/scripts/zip-export.js', () => ({ downloadTextFilesAsZip: jest.fn() }));
jest.unstable_mockModule('../public/scripts/undo-toast.js', () => ({ showUndoToast: (...args) => showUndoToastMock(...args) }));
jest.unstable_mockModule('../public/scripts/named-resource-read.js', () => ({
    readWorldInfoDocument: jest.fn(async (name) => mockServerWorlds.get(name) ?? null),
}));

let worldInfoMod;
let deleteWorldInfoWithUndo;
let updateWorldInfoList;
let renameWorldInfo;
const origFetch = globalThis.fetch;

beforeAll(async () => {
    document.body.innerHTML = `
        <select id="world_info"></select>
        <select id="world_editor_select"></select>
        <input id="character_world" value="" />
        <button id="persona_lore_button"></button>
        <div id="world_info_manager_list"></div>
    `;
    worldInfoMod = await import('../public/scripts/world-info.js');
    ({ deleteWorldInfoWithUndo, updateWorldInfoList, renameWorldInfo } = worldInfoMod);
});

beforeEach(async () => {
    mockServerWorlds.clear();
    mockServerWorlds.set('BookA', { entries: { 0: { uid: 0, content: 'A' } } });
    mockServerWorlds.set('KeepBook', { entries: { 0: { uid: 0, content: 'Keep' } } });
    mockServerWorlds.set('BadBook', { entries: { 0: { uid: 0, content: 'Bad' } } });

    mockWorldInfoSettings.charLore = [{ name: 'char1.png', extraBooks: ['BookA', 'KeepBook'] }];
    mockWorldInfoSettings.pinnedWorlds = ['BookA'];
    mockWorldInfoSettings.globalSelect = ['BookA', 'KeepBook'];
    mockPowerUser.persona_description_lorebook = 'BookA';
    mockPowerUser.persona_descriptions = { 'user.png': { lorebook: 'BookA' } };
    mockCharacters.length = 0;
    for (const key of Object.keys(mockChatMetadata)) {
        delete mockChatMetadata[key];
    }
    mockChatStateTarget = null;

    document.getElementById('character_world').value = 'BookA';

    globalThis.fetch = jest.fn(async (url) => {
        if (url === '/api/worldinfo/list') {
            return {
                ok: true,
                status: 200,
                json: async () => [...mockServerWorlds.keys()].map((name) => ({ file_id: name })),
            };
        }
        throw new Error(`Unexpected fetch in setup: ${url}`);
    });
    await updateWorldInfoList();
    jest.clearAllMocks();
});

afterEach(() => {
    globalThis.fetch = origFetch;
});

describe('WorldInfo atomic delete-batch and server trash undo frontend flow', () => {
    test('deleteWorldInfoWithUndo warns and keeps unreadable books when permanent delete is declined, while reconciling delta and supporting trash undo for valid books', async () => {
        popupConfirmMock.mockResolvedValueOnce(0);
        const trashBucket = new Map();
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            if (url === '/api/worldinfo/delete-batch') {
                expect(init.headers['X-Idempotency-Key']).toBeTruthy();
                expect(JSON.parse(init.body)).toEqual({ names: ['BookA', 'BadBook'], undoable: true });
                trashBucket.set('trash-wi-1', { BookA: mockServerWorlds.get('BookA') });
                mockServerWorlds.delete('BookA');
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        undoToken: 'trash-wi-1',
                        deleted: ['BookA'],
                        failed: [{ name: 'BadBook', code: 'invalid_resource', error: 'Invalid JSON' }],
                        settingsDelta: {
                            operations: [
                                { op: 'replace', path: '/world_info_settings/world_info/charLore', value: [{ name: 'char1.png', extraBooks: ['KeepBook'] }] },
                                { op: 'replace', path: '/world_info_settings/world_info/pinnedWorlds', value: [] },
                                { op: 'replace', path: '/power_user/persona_description_lorebook', value: '' },
                            ],
                        },
                    }),
                };
            }
            if (url === '/api/worldinfo/list') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => [...mockServerWorlds.keys()].map((name) => ({ file_id: name })),
                };
            }
            if (url === '/api/trash/restore') {
                const body = JSON.parse(init.body);
                const saved = trashBucket.get(body.tokenId);
                if (!saved) {
                    return {
                        ok: false,
                        status: 404,
                        text: async () => JSON.stringify({ code: 'trash_not_found', error: 'Expired' }),
                        json: async () => ({ code: 'trash_not_found', error: 'Expired' }),
                    };
                }
                mockServerWorlds.set('BookA', saved.BookA);
                trashBucket.delete(body.tokenId);
                return {
                    ok: true,
                    status: 200,
                    text: async () => JSON.stringify({
                        ok: true,
                        kind: 'world_info',
                        restored: { repoRecords: [{ kind: 'world_info', name: 'BookA' }] },
                        settingsDelta: {
                            operations: [
                                { op: 'replace', path: '/world_info_settings/world_info/charLore', value: [{ name: 'char1.png', extraBooks: ['BookA', 'KeepBook'] }] },
                                { op: 'replace', path: '/power_user/persona_description_lorebook', value: 'BookA' },
                            ],
                        },
                    }),
                    json: async () => ({ ok: true }),
                };
            }
            if (url === '/api/trash/commit') {
                trashBucket.delete(JSON.parse(init.body).tokenId);
                return {
                    ok: true,
                    status: 200,
                    text: async () => JSON.stringify({ ok: true }),
                    json: async () => ({ ok: true }),
                };
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const ok = await deleteWorldInfoWithUndo(['BookA', 'BadBook']);
        expect(ok).toBe(true);
        expect(popupConfirmMock).toHaveBeenCalledTimes(1);
        expect(flushPendingSettingsSaveMock).toHaveBeenCalled();
        expect(toastrMock.warning).toHaveBeenCalledWith('BadBook', 'Some World/Lorebooks could not be read and were not deleted');
        expect(worldInfoMod.world_names).toEqual(['KeepBook', 'BadBook']);
        expect(document.getElementById('character_world').value).toBe('');
        expect(mockPowerUser.persona_description_lorebook).toBe('');
        expect(mockWorldInfoSettings.pinnedWorlds).toEqual([]);
        expect(showUndoToastMock).toHaveBeenCalledTimes(1);

        // Trigger Undo
        const { onUndo, onCommit } = showUndoToastMock.mock.calls[0][0];
        await onUndo();
        expect(worldInfoMod.world_names).toContain('BookA');
        expect(document.getElementById('character_world').value).toBe('BookA');
        expect(mockPowerUser.persona_description_lorebook).toBe('BookA');
        expect(mockWorldInfoSettings.charLore[0].extraBooks).toEqual(['BookA', 'KeepBook']);

        // Expired token or commit works cleanly
        await onCommit();
        expect(globalThis.fetch).toHaveBeenCalledWith('/api/trash/commit', expect.any(Object));
    });

    test('deleteWorldInfoWithUndo retries invalid_resource items with undoable: false upon confirmation and scopes undo to trash-staged books', async () => {
        popupConfirmMock.mockResolvedValueOnce(1);
        const deleteRequests = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            if (url === '/api/worldinfo/delete-batch') {
                const body = JSON.parse(init.body);
                deleteRequests.push({ body, idempotencyKey: init.headers['X-Idempotency-Key'] });
                if (body.undoable === true) {
                    mockServerWorlds.delete('BookA');
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            ok: true,
                            undoToken: 'trash-wi-mixed',
                            deleted: ['BookA'],
                            failed: [{ name: 'BadBook', code: 'invalid_resource', error: 'Invalid JSON' }],
                            settingsDelta: { operations: [] },
                        }),
                    };
                }
                mockServerWorlds.delete('BadBook');
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        undoToken: null,
                        deleted: ['BadBook'],
                        failed: [],
                        settingsDelta: { operations: [] },
                    }),
                };
            }
            if (url === '/api/worldinfo/list') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => [...mockServerWorlds.keys()].map((name) => ({ file_id: name })),
                };
            }
            if (url === '/api/trash/restore') {
                mockServerWorlds.set('BookA', { entries: { 0: { uid: 0, content: 'A' } } });
                return {
                    ok: true,
                    status: 200,
                    text: async () => JSON.stringify({
                        ok: true,
                        restored: { repoRecords: [{ kind: 'world_info', name: 'BookA' }] },
                        settingsDelta: { operations: [] },
                    }),
                    json: async () => ({ ok: true }),
                };
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const ok = await deleteWorldInfoWithUndo(['BookA', 'BadBook']);
        expect(ok).toBe(true);
        expect(popupConfirmMock).toHaveBeenCalledTimes(1);
        expect(deleteRequests).toHaveLength(2);
        expect(deleteRequests[0].body).toEqual({ names: ['BookA', 'BadBook'], undoable: true });
        expect(deleteRequests[1].body).toEqual({ names: ['BadBook'], undoable: false });
        expect(deleteRequests[1].idempotencyKey).not.toBe(deleteRequests[0].idempotencyKey);
        expect(worldInfoMod.world_names).toEqual(['KeepBook']);
        expect(toastrMock.warning).not.toHaveBeenCalled();
        expect(showUndoToastMock).toHaveBeenCalledTimes(1);

        const { onUndo } = showUndoToastMock.mock.calls[0][0];
        await onUndo();
        expect(worldInfoMod.world_names).toEqual(['KeepBook', 'BookA']);
    });

    test('deleteWorldInfoWithUndo handles 503 storage_read_only without clearing state, and restore surfaces 409 restore_collision', async () => {
        globalThis.fetch = jest.fn(async () => ({
            ok: false,
            status: 503,
            json: async () => ({ error: 'storage_read_only' }),
        }));
        const roResult = await deleteWorldInfoWithUndo('BookA');
        expect(roResult).toBe(false);
        expect(toastrMock.error).toHaveBeenCalledWith('Storage is currently read-only.');
        expect(worldInfoMod.world_names).toContain('BookA');

        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/worldinfo/delete-batch') {
                mockServerWorlds.delete('BookA');
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ ok: true, undoToken: 'tok-conflict', deleted: ['BookA'], failed: [], settingsDelta: { operations: [] } }),
                };
            }
            if (url === '/api/worldinfo/list') {
                return { ok: true, status: 200, json: async () => [...mockServerWorlds.keys()].map((name) => ({ file_id: name })) };
            }
            if (url === '/api/trash/restore') {
                return {
                    ok: false,
                    status: 409,
                    text: async () => JSON.stringify({ code: 'restore_collision', conflicts: [{ target: 'BookA' }] }),
                    json: async () => ({ code: 'restore_collision', conflicts: [{ target: 'BookA' }] }),
                };
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        await deleteWorldInfoWithUndo('BookA');
        const { onUndo } = showUndoToastMock.mock.calls[0][0];
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await onUndo();
        } finally {
            errSpy.mockRestore();
        }
        expect(toastrMock.error).toHaveBeenCalledWith('Cannot undo deletion because BookA already exists.');
    });

    test('onCommit logs console.error with HTTP status on non-404 trash commit failure and ignores 404', async () => {
        let commitStatus = 500;
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/worldinfo/delete-batch') {
                mockServerWorlds.delete('BookA');
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ ok: true, undoToken: 'tok-wi-commit', deleted: ['BookA'], failed: [], settingsDelta: { operations: [] } }),
                };
            }
            if (url === '/api/worldinfo/list') {
                return { ok: true, status: 200, json: async () => [...mockServerWorlds.keys()].map((name) => ({ file_id: name })) };
            }
            if (url === '/api/trash/commit') {
                return {
                    ok: false,
                    status: commitStatus,
                    statusText: commitStatus === 404 ? 'Not Found' : 'Internal Server Error',
                    text: async () => JSON.stringify({
                        code: commitStatus === 404 ? 'trash_not_found' : 'commit_error',
                        message: commitStatus === 404 ? 'Already expired' : 'World info trash purge failed',
                    }),
                };
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        await deleteWorldInfoWithUndo('BookA');
        const { onCommit } = showUndoToastMock.mock.calls[0][0];
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await onCommit();
            expect(errSpy).toHaveBeenCalledWith(
                expect.stringMatching(/HTTP 500.*World info trash purge failed/),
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

    test('updateWorldInfoList({ evictCache: true }) evicts stale worldInfoCache entries so reloaded lorebooks reflect synced disk state', async () => {
        const initialLoaded = await worldInfoMod.loadWorldInfo('BookA');
        expect(initialLoaded?.entries?.[0]?.content).toBe('A');
        expect(worldInfoMod.worldInfoCache.has('BookA')).toBe(true);

        mockServerWorlds.set('BookA', { entries: { 0: { uid: 0, content: 'A-synced-from-remote' } } });
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/worldinfo/list') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => [...mockServerWorlds.keys()].map((name) => ({ file_id: name })),
                };
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        // Plain list refresh leaves worldInfoCache untouched.
        await updateWorldInfoList();
        const stillCached = await worldInfoMod.loadWorldInfo('BookA');
        expect(stillCached?.entries?.[0]?.content).toBe('A');

        // Explicit cache eviction drops stale entries and reloads fresh content from disk.
        await updateWorldInfoList({ evictCache: true });
        expect(worldInfoMod.worldInfoCache.has('BookA')).toBe(false);
        const refreshed = await worldInfoMod.loadWorldInfo('BookA');
        expect(refreshed?.entries?.[0]?.content).toBe('A-synced-from-remote');
    });

    test('evicts worldInfoSnapshotCache on updateWorldInfoList({ evictCache: true }), delete undo restore, and importWorldInfo', async () => {
        const requests = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            requests.push({ url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : null });
            if (url === '/api/worldinfo/list') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => [...mockServerWorlds.keys()].map((name) => ({ file_id: name })),
                };
            }
            if (url === '/api/worldinfo/edit') {
                return { ok: true, status: 200 };
            }
            if (url === '/api/worldinfo/patch') {
                return { ok: true, status: 200 };
            }
            if (url === '/api/worldinfo/delete-batch') {
                mockServerWorlds.delete('BookA');
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        undoToken: 'trash-wi-evict',
                        deleted: ['BookA'],
                        failed: [],
                        settingsDelta: { operations: [] },
                    }),
                };
            }
            if (url === '/api/trash/restore') {
                mockServerWorlds.set('BookA', { entries: { 0: { uid: 0, content: 'A-restored-from-trash' } } });
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ ok: true, settingsDelta: { operations: [] } }),
                };
            }
            if (url === '/api/worldinfo/import') {
                mockServerWorlds.set('ImportedBook', { entries: { 0: { uid: 0, content: 'Imported-content' } } });
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ name: 'ImportedBook' }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        // 1. updateWorldInfoList({ evictCache: true }) must clear worldInfoSnapshotCache so identical save issues /edit
        await updateWorldInfoList({ evictCache: true });
        const loadedA = await worldInfoMod.loadWorldInfo('BookA');
        expect(loadedA?.entries?.[0]?.content).toBe('A');
        await updateWorldInfoList({ evictCache: true });
        requests.length = 0;
        await worldInfoMod.saveWorldInfo('BookA', loadedA, true);
        expect(requests.map((r) => r.url)).toContain('/api/worldinfo/edit');

        // 2. deleteWorldInfoWithUndo onUndo must evict any stale { entries: {} } cache before re-read
        mockServerWorlds.delete('BookA');
        await deleteWorldInfoWithUndo(['BookA']);
        const undoOptions = showUndoToastMock.mock.calls.at(-1)[0];
        mockServerWorlds.set('BookA', { entries: {} });
        const emptyWhileDeleted = await worldInfoMod.loadWorldInfo('BookA');
        expect(emptyWhileDeleted).toEqual({ entries: {} });
        await undoOptions.onUndo();
        const reloadedAfterUndo = await worldInfoMod.loadWorldInfo('BookA');
        expect(reloadedAfterUndo?.entries?.[0]?.content).toBe('A-restored-from-trash');

        // 3. importWorldInfo must evict any stale { entries: {} } cache for the imported book name
        mockServerWorlds.set('ImportedBook', { entries: {} });
        const emptyBeforeImport = await worldInfoMod.loadWorldInfo('ImportedBook');
        expect(emptyBeforeImport).toEqual({ entries: {} });
        mockServerWorlds.delete('ImportedBook');
        const file = {
            name: 'ImportedBook.json',
            text: async () => JSON.stringify({ entries: { 0: { uid: 0, content: 'Imported-content' } } }),
        };
        await worldInfoMod.importWorldInfo(file);
        expect(toastrMock.error).not.toHaveBeenCalled();
        const reloadedAfterImport = await worldInfoMod.loadWorldInfo('ImportedBook');
        expect(reloadedAfterImport?.entries?.[0]?.content).toBe('Imported-content');
    });

    test('renameWorldInfo reconciles dedicated persona lorebooks and active chat integrity snapshot', async () => {
        const activeChatTarget = { is_group: false, avatar_url: 'char.png', file_name: 'chat-1', char_name: 'Char' };
        mockChatStateTarget = activeChatTarget;
        mockChatMetadata.world_info = 'BookA';
        mockCharacters.push({
            avatar: 'char.png',
            data: {
                name: 'Char',
                extensions: {
                    world: 'BookA',
                    luker: {
                        dedicated_personas: [
                            { avatar: 'p1.png', name: 'P1', lorebook: 'BookA' },
                            { avatar: 'p2.png', name: 'P2', lorebook: 'KeepBook' },
                        ],
                    },
                },
            },
        });
        popupInputMock.mockResolvedValueOnce('BookB');
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            if (url === '/api/worldinfo/rename') {
                expect(JSON.parse(init.body)).toEqual({
                    oldName: 'BookA',
                    newName: 'BookB',
                    updateBoundCharacters: true,
                    activeChat: { isGroup: false, avatarUrl: 'char.png', chatFile: 'chat-1' },
                });
                mockServerWorlds.delete('BookA');
                mockServerWorlds.set('BookB', { entries: { 0: { uid: 0, content: 'A' } } });
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        oldName: 'BookA',
                        newName: 'BookB',
                        updatedAvatars: ['char.png'],
                        updatedActiveChat: true,
                        activeChatIntegrity: 'integrity-new',
                        settingsDelta: {
                            operations: [
                                { op: 'replace', path: '/power_user/persona_description_lorebook', value: 'BookB' },
                                { op: 'replace', path: '/power_user/persona_descriptions/user.png/lorebook', value: 'BookB' },
                            ],
                        },
                    }),
                };
            }
            if (url === '/api/worldinfo/list') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => [...mockServerWorlds.keys()].map((name) => ({ file_id: name })),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        await renameWorldInfo('BookA', null);

        expect(mockCharacters[0].data.extensions.luker.dedicated_personas.map((entry) => entry.lorebook)).toEqual(['BookB', 'KeepBook']);
        expect(applyIntegrityFromWritePayloadToTargetMock).toHaveBeenCalledWith(
            { integrity: 'integrity-new' },
            activeChatTarget,
            mockChatMetadata,
        );
        expect(mockChatMetadata.integrity).toBe('integrity-new');
        expect(seedChatMetadataSnapshotMock).toHaveBeenCalledWith(activeChatTarget, mockChatMetadata);
        expect(mockChatMetadata.world_info).toBe('BookB');
        expect(mockPowerUser.persona_description_lorebook).toBe('BookB');
    });

    test('setWorldInfoSettings is idempotent across sync rehydrations without reviving deactivated global books or duplicating options/listeners', () => {
        const previousBodyHtml = document.body.innerHTML;
        try {
            document.body.innerHTML = `
                <select id="world_info" multiple></select>
                <select id="world_editor_select"><option value="">--- Pick to Edit ---</option></select>
                <div id="world_info_manager_list"></div>
            `;
            $('#world_info').off('change').on('change', () => worldInfoMod.onWorldInfoChange('__notSlashCommand__'));
            mockEventSource.on.mockClear();

            worldInfoMod.setWorldInfoSettings(
                { world_info: { globalSelect: ['BookA', 'KeepBook'] } },
                { world_names: ['BookA', 'KeepBook'], world_info_items: [] },
            );
            const firstListenerCount = mockEventSource.on.mock.calls.length;
            expect(firstListenerCount).toBeGreaterThan(0);
            expect(worldInfoMod.selected_world_info).toEqual(['BookA', 'KeepBook']);
            expect($('#world_editor_select option').length).toBe(3);

            // Second hydration after remote sync deactivated BookA: must NOT revive BookA or double options/listeners
            mockEventSource.on.mockClear();
            worldInfoMod.setWorldInfoSettings(
                { world_info: { globalSelect: ['KeepBook'] } },
                { world_names: ['BookA', 'KeepBook'], world_info_items: [] },
            );
            expect(worldInfoMod.selected_world_info).toEqual(['KeepBook']);
            expect($('#world_editor_select option').length).toBe(3);
            expect(mockEventSource.on).not.toHaveBeenCalled();

            // Sync deleted all worldbooks: #world_info must also empty cleanly
            worldInfoMod.setWorldInfoSettings(
                { world_info: { globalSelect: [] } },
                { world_names: [], world_info_items: [] },
            );
            expect(worldInfoMod.selected_world_info).toEqual([]);
            expect($('#world_info option').length).toBe(0);
            expect($('#world_editor_select option').length).toBe(1);
        } finally {
            document.body.innerHTML = previousBodyHtml;
        }
    });

    test('deleteWorldInfoWithUndo clears dedicated_personas lorebooks, refreshes updatedAvatars, and restores on undo', async () => {
        mockServerWorlds.clear();
        mockServerWorlds.set('BookA', { entries: {} });
        mockServerWorlds.set('KeepBook', { entries: {} });
        mockCharacters.length = 0;
        mockCharacters.push({
            avatar: 'char.png',
            data: {
                name: 'Char',
                extensions: {
                    luker: {
                        dedicated_personas: [
                            { avatar: 'p1.png', name: 'P1', lorebook: 'BookA' },
                            { avatar: 'p2.png', name: 'P2', lorebook: 'KeepBook' },
                        ],
                    },
                },
            },
        });
        showUndoToastMock.mockClear();

        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/worldinfo/delete-batch') {
                mockServerWorlds.delete('BookA');
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        undoToken: 'trash-wi-dp-1',
                        deleted: ['BookA'],
                        failed: [],
                        updatedAvatars: ['char.png'],
                        settingsDelta: { operations: [] },
                    }),
                };
            }
            if (url === '/api/trash/restore') {
                mockServerWorlds.set('BookA', { entries: {} });
                return {
                    ok: true,
                    status: 200,
                    text: async () => JSON.stringify({
                        ok: true,
                        kind: 'world_info',
                        updatedCharacters: [{ avatar: 'char.png', dedicatedPersonaLorebooksRestored: true }],
                        settingsDelta: { operations: [] },
                    }),
                    json: async () => ({
                        ok: true,
                        kind: 'world_info',
                        updatedCharacters: [{ avatar: 'char.png', dedicatedPersonaLorebooksRestored: true }],
                        settingsDelta: { operations: [] },
                    }),
                };
            }
            if (url === '/api/worldinfo/list') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => [...mockServerWorlds.keys()].map((name) => ({ file_id: name })),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        await worldInfoMod.updateWorldInfoList();
        const deletedOk = await worldInfoMod.deleteWorldInfoWithUndo('BookA');
        expect(deletedOk).toBe(true);
        expect(mockCharacters[0].data.extensions.luker.dedicated_personas.map((e) => e.lorebook)).toEqual(['', 'KeepBook']);

        const scriptMocks = await import('../public/script.js');
        expect(scriptMocks.getOneCharacter).toHaveBeenCalledWith('char.png', { preserveChat: true });

        scriptMocks.getOneCharacter.mockClear();
        const personasMocks = await import('../public/scripts/personas.js');
        personasMocks.setPersonaDescription.mockClear();
        const toastArgs = showUndoToastMock.mock.calls[0][0];
        await toastArgs.onUndo();
        expect(scriptMocks.getOneCharacter).toHaveBeenCalledWith('char.png', { preserveChat: true });
    });
});
