/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');

const jquerySource = readFileSync(resolve(REPO_ROOT, 'public/lib/jquery-3.5.1.min.js'), 'utf8');
const jQueryModule = { exports: {} };
new Function('window', 'document', 'module', 'exports', jquerySource)(window, document, jQueryModule, jQueryModule.exports);
const jq = typeof jQueryModule.exports === 'function' ? jQueryModule.exports : window.jQuery;
window.$ = jq;
window.jQuery = jq;
globalThis.$ = jq;
globalThis.jQuery = jq;
jq.fn.sortable = function sortableStub() {
    return this;
};

const settingsHtml = readFileSync(
    resolve(REPO_ROOT, 'public/scripts/extensions/quick-reply/html/settings.html'),
    'utf8',
);

const mockChatMetadata = {};
const mockExtensionSettings = {};
const mockCharacters = [{ avatar: 'alice.png', name: 'Alice' }];
let mockThisChid = 0;

const mockSaveSettingsDebounced = jest.fn();
const mockSaveMetadataDebounced = jest.fn();
const mockFlushPendingSettingsSave = jest.fn(async () => {});
const mockReconcileServerSettingsDelta = jest.fn();
const mockGetRequestHeaders = jest.fn(() => ({
    'Content-Type': 'application/json',
    'X-CSRF-Token': 'csrf-test',
}));

const mockPopupConfirm = jest.fn(async () => true);
const mockPopupInput = jest.fn(async () => '');

let activeToasts = [];
const mockToastr = {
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
globalThis.toastr = mockToastr;

jest.unstable_mockModule('fflate', () => ({
    gzipSync: () => new Uint8Array(),
    gzip: () => new Uint8Array(),
    unzlibSync: () => new Uint8Array(),
    strFromU8: () => '',
    strToU8: () => new Uint8Array(),
    default: {},
}));

jest.unstable_mockModule('../../public/script.js', () => ({
    animation_duration: 0,
    chat: [],
    chat_metadata: mockChatMetadata,
    characters: mockCharacters,
    get this_chid() {
        return mockThisChid;
    },
    eventSource: {
        on: jest.fn(),
        makeFirst: jest.fn(),
        emit: jest.fn(),
    },
    event_types: {
        APP_READY: 'app_ready',
        CHAT_CHANGED: 'chat_changed',
        CHARACTER_DELETED: 'character_deleted',
        CHARACTER_RENAMED: 'character_renamed',
        USER_MESSAGE_RENDERED: 'user_message_rendered',
        CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
        GROUP_MEMBER_DRAFTED: 'group_member_drafted',
        WORLD_INFO_ACTIVATED: 'world_info_activated',
        CHAT_CREATED: 'chat_created',
        GROUP_CHAT_CREATED: 'group_chat_created',
        GENERATION_AFTER_COMMANDS: 'generation_after_commands',
    },
    getRequestHeaders: mockGetRequestHeaders,
    flushPendingSettingsSave: mockFlushPendingSettingsSave,
    reconcileServerSettingsDelta: mockReconcileServerSettingsDelta,
    saveSettingsDebounced: mockSaveSettingsDebounced,
    substituteParams: (s) => String(s ?? ''),
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: mockExtensionSettings,
    saveMetadataDebounced: mockSaveMetadataDebounced,
}));

jest.unstable_mockModule('../../public/scripts/group-chats.js', () => ({
    selected_group: null,
}));

jest.unstable_mockModule('../../public/scripts/RossAscends-mods.js', () => ({
    dragElement: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    loadMovingUIState: jest.fn(),
    power_user: {},
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null },
    POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3 },
    Popup: class MockPopup {
        static show = {
            confirm: (...args) => mockPopupConfirm(...args),
            input: (...args) => mockPopupInput(...args),
        };
    },
}));

jest.unstable_mockModule('../../public/scripts/slash-commands.js', () => ({
    executeSlashCommandsOnChatInput: jest.fn(),
    executeSlashCommandsWithOptions: jest.fn(),
    setSlashCommandAutoComplete: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: class MockSlashCommandParser {
        static addCommandObject = jest.fn();
    },
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: { fromProps: (props) => props },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: { STRING: 'string', NUMBER: 'number', BOOLEAN: 'boolean', LIST: 'list', DICTIONARY: 'dictionary' },
    SlashCommandArgument: { fromProps: (props) => props },
    SlashCommandNamedArgument: { fromProps: (props) => props },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    commonEnumProviders: {
        boolean: () => () => [],
        characters: () => () => [],
        messages: () => () => [],
        worlds: () => [],
    },
    enumIcons: { qr: '', preset: '', getStateIcon: () => '' },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    SlashCommandEnumValue: class MockSlashCommandEnumValue {},
    enumTypes: { enum: 'enum', name: 'name', qr: 'qr' },
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandScope.js', () => ({
    SlashCommandScope: class MockSlashCommandScope {},
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandAbortController.js', () => ({
    SlashCommandAbortController: class MockAbortController {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandBreakPoint.js', () => ({
    SlashCommandBreakPoint: class MockBreakPoint {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandClosure.js', () => ({
    SlashCommandClosure: class MockClosure {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandClosureResult.js', () => ({
    SlashCommandClosureResult: class MockClosureResult {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandDebugController.js', () => ({
    SlashCommandDebugController: class MockDebugController {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandExecutor.js', () => ({
    SlashCommandExecutor: class MockExecutor {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParserError.js', () => ({
    SlashCommandParserError: class MockParserError extends Error {},
}));

jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    debounce: (fn) => fn,
    debounceAsync: (fn) => fn,
    delay: async () => {},
    escapeHtml: (s) => String(s ?? ''),
    getSortableDelay: () => 0,
    isFalseBoolean: (v) => v === false || v === 'false',
    isTrueBoolean: (v) => v === true || v === 'true',
    onlyUnique: (v, i, a) => a.indexOf(v) === i,
    showFontAwesomePicker: async () => '',
    uuidv4: () => `qr-uuid-${Math.random().toString(36).slice(2)}`,
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => (Array.isArray(strings)
        ? strings.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '')
        : String(strings ?? '')),
    translate: (s) => String(s ?? ''),
    getCurrentLocale: () => 'en',
    addLocaleData: () => {},
    createScopedI18n: () => ({ t: (s) => s, translate: (s) => s }),
    applyLocale: () => {},
    initLocales: async () => {},
}));

let QuickReply;
let QuickReplySet;
let QuickReplyConfig;
let QuickReplySettings;
let SettingsUi;
let enhanceLukerSelect;
let destroyLukerSelect;

beforeAll(async () => {
    ({ QuickReply } = await import('../../public/scripts/extensions/quick-reply/src/QuickReply.js'));
    ({ QuickReplySet } = await import('../../public/scripts/extensions/quick-reply/src/QuickReplySet.js'));
    ({ QuickReplyConfig } = await import('../../public/scripts/extensions/quick-reply/src/QuickReplyConfig.js'));
    ({ QuickReplySettings } = await import('../../public/scripts/extensions/quick-reply/src/QuickReplySettings.js'));
    ({ SettingsUi } = await import('../../public/scripts/extensions/quick-reply/src/ui/SettingsUi.js'));
    ({ enhanceLukerSelect, destroyLukerSelect } = await import('../../public/scripts/lens-shared/select.js'));
});

function buildSet(name, items = [{ id: 1, label: 'Greet', message: 'Hello!' }]) {
    const qrs = QuickReplySet.from({
        version: 2,
        name,
        disableSend: false,
        placeBeforeInput: false,
        injectInput: false,
        color: 'transparent',
        onlyBorderColor: false,
        idIndex: items.length + 1,
    });
    qrs.qrList = items.map((item) => QuickReply.from({ ...item }));
    qrs.init();
    return qrs;
}

async function mountSettingsUiWithSets(sets, {
    globalLinks = [],
    chatLinks = [],
    charLinks = [],
} = {}) {
    QuickReplySet.list.splice(0, QuickReplySet.list.length, ...sets);

    const settings = QuickReplySettings.from({
        isEnabled: true,
        isCombined: false,
        showPopoutButton: true,
        config: { setList: globalLinks },
        characterConfigs: {
            'alice.png': { setList: charLinks },
        },
    });
    settings.chatConfig = QuickReplyConfig.from({ setList: chatLinks });
    settings.charConfig = settings.characterConfigs['alice.png'];

    const ui = new SettingsUi(settings);
    const prevFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async (url) => {
        if (String(url).includes('settings.html')) {
            return {
                ok: true,
                status: 200,
                text: async () => settingsHtml,
            };
        }
        throw new Error(`Unexpected template fetch: ${url}`);
    });
    const dom = await ui.render();
    document.body.appendChild(dom);
    globalThis.fetch = prevFetch;

    return { ui, settings, dom };
}

describe('Quick Reply atomic rename, delete failure protection, and trash/item undo', () => {
    let originalFetch;

    beforeEach(() => {
        originalFetch = globalThis.fetch;
        document.body.innerHTML = '';
        activeToasts = [];
        QuickReplySet.list.splice(0, QuickReplySet.list.length);
        for (const key of Object.keys(mockChatMetadata)) delete mockChatMetadata[key];
        for (const key of Object.keys(mockExtensionSettings)) delete mockExtensionSettings[key];

        mockSaveSettingsDebounced.mockClear();
        mockSaveMetadataDebounced.mockClear();
        mockFlushPendingSettingsSave.mockClear();
        mockReconcileServerSettingsDelta.mockClear();
        mockPopupConfirm.mockReset().mockResolvedValue(true);
        mockPopupInput.mockReset();
        mockToastr.error.mockClear();
        mockToastr.warning.mockClear();
        mockToastr.success.mockClear();
        mockToastr.info.mockClear();
        mockToastr.clear.mockClear();
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        for (const selectEl of document.querySelectorAll('select')) {
            destroyLukerSelect(selectEl);
        }
        document.body.innerHTML = '';
    });

    test('renameQrSet calls POST /api/quick-replies/rename atomically, escapes special chars in option matching, syncs luker-select, and reconciles settingsDelta', async () => {
        const specialOldName = 'Combat "Alpha" [v1]';
        const newName = 'Combat "Beta" [v2]';
        const targetSet = buildSet(specialOldName);
        const otherSet = buildSet('Utility');

        const { ui, settings } = await mountSettingsUiWithSets(
            [targetSet, otherSet],
            {
                globalLinks: [{ set: specialOldName, isVisible: true }],
                chatLinks: [{ set: specialOldName, isVisible: false }],
                charLinks: [{ set: specialOldName, isVisible: true }],
            },
        );

        ui.selectQrSet(targetSet);
        enhanceLukerSelect(ui.currentSet);
        expect(document.querySelector('.luker-select-trigger')?.textContent).toContain(specialOldName);

        const deltaOps = [
            { op: 'replace', path: '/extension_settings/quickReplyV2/config/setList/0/set', value: newName },
        ];
        const fetchCalls = [];
        const fetchMock = jest.fn(async (url, init = {}) => {
            if (url === '/api/quick-replies/rename') {
                fetchCalls.push({ url, body: JSON.parse(init.body), headers: init.headers });
                return {
                    ok: true,
                    status: 200,
                    text: async () => JSON.stringify({
                        ok: true,
                        oldName: specialOldName,
                        newName,
                        settingsDelta: deltaOps,
                    }),
                    json: async () => ({
                        ok: true,
                        oldName: specialOldName,
                        newName,
                        settingsDelta: deltaOps,
                    }),
                };
            }
            throw new Error(`Unexpected URL during atomic rename: ${url}`);
        });
        globalThis.fetch = fetchMock;
        mockPopupInput.mockResolvedValue(newName);

        await ui.renameQrSet();

        expect(fetchCalls).toHaveLength(1);
        expect(fetchCalls[0].url).toBe('/api/quick-replies/rename');
        expect(fetchCalls[0].body).toEqual({ oldName: specialOldName, newName });
        expect(fetchCalls[0].headers['X-Idempotency-Key']).toEqual(expect.any(String));
        expect(mockReconcileServerSettingsDelta).toHaveBeenCalledWith(deltaOps);
        expect(targetSet.name).toBe(newName);
        expect(settings.config.setList[0].set.name).toBe(newName);
        expect(settings.chatConfig.setList[0].set.name).toBe(newName);
        expect(settings.charConfig.setList[0].set.name).toBe(newName);
        expect(JSON.parse(JSON.stringify(mockChatMetadata.quickReply)).setList[0].set).toBe(newName);

        // Option updated without CSS selector crash and enhanced luker-select trigger synced
        const optionValues = Array.from(ui.currentSet.options).map((o) => o.value);
        expect(optionValues).toContain(newName);
        expect(optionValues).not.toContain(specialOldName);
        expect(ui.currentSet.value).toBe(newName);
        expect(document.querySelector('.luker-select-trigger')?.textContent).toContain(newName);
    });

    test('renameQrSet surfaces server error via toastr.error and leaves local name and setList untouched on 409/503', async () => {
        const oldName = 'Primary Set';
        const targetSet = buildSet(oldName);
        const { ui, settings } = await mountSettingsUiWithSets(
            [targetSet],
            {
                globalLinks: [{ set: oldName, isVisible: true }],
                chatLinks: [{ set: oldName, isVisible: true }],
                charLinks: [{ set: oldName, isVisible: false }],
            },
        );

        globalThis.fetch = jest.fn(async (url) => {
            expect(url).toBe('/api/quick-replies/rename');
            return {
                ok: false,
                status: 503,
                text: async () => JSON.stringify({ error: 'Storage is currently read-only.', code: 'storage_read_only' }),
                json: async () => ({ error: 'Storage is currently read-only.', code: 'storage_read_only' }),
            };
        });
        mockPopupInput.mockResolvedValue('Renamed Under ReadOnly');

        await ui.renameQrSet();

        expect(mockToastr.error).toHaveBeenCalledTimes(1);
        expect(mockToastr.error.mock.calls[0][0]).toContain('read-only');
        expect(targetSet.name).toBe(oldName);
        expect(settings.config.setList[0].set.name).toBe(oldName);
        expect(settings.chatConfig.setList[0].set.name).toBe(oldName);
        expect(settings.charConfig.setList[0].set.name).toBe(oldName);
        expect(ui.currentSet.value).toBe(oldName);
    });

    test('delete failure surfaces toastr.error, throws from QuickReplySet.delete, and preserves global/chat/character setList bindings', async () => {
        const setA = buildSet('Alpha');
        const setB = buildSet('Beta');
        const { ui, settings } = await mountSettingsUiWithSets(
            [setA, setB],
            {
                globalLinks: [{ set: 'Alpha', isVisible: true }, { set: 'Beta', isVisible: true }],
                chatLinks: [{ set: 'Alpha', isVisible: false }],
                charLinks: [{ set: 'Alpha', isVisible: true }],
            },
        );

        globalThis.fetch = jest.fn(async (url) => {
            expect(url).toBe('/api/quick-replies/delete');
            return {
                ok: false,
                status: 500,
                text: async () => JSON.stringify({ error: 'Disk I/O failure while deleting QR set' }),
                json: async () => ({ error: 'Disk I/O failure while deleting QR set' }),
            };
        });

        await expect(ui.doDeleteQrSet(setA, { undoable: true })).rejects.toThrow(/Disk I\/O failure/);

        expect(mockToastr.error).toHaveBeenCalledTimes(1);
        expect(setA.isDeleted).toBe(false);
        expect(QuickReplySet.list).toContain(setA);
        expect(settings.config.setList.map((l) => l.set.name)).toEqual(['Alpha', 'Beta']);
        expect(settings.chatConfig.setList.map((l) => l.set.name)).toEqual(['Alpha']);
        expect(settings.charConfig.setList.map((l) => l.set.name)).toEqual(['Alpha']);
    });

    test('doDeleteQrSet stages undoable server delete and restores QR set, setList positions/visibility, and dropdown option on Undo', async () => {
        const setA = buildSet('Alpha');
        const setB = buildSet('Beta');
        const setC = buildSet('Gamma');
        const { ui, settings } = await mountSettingsUiWithSets(
            [setA, setB, setC],
            {
                globalLinks: [
                    { set: 'Alpha', isVisible: true },
                    { set: 'Beta', isVisible: false },
                    { set: 'Gamma', isVisible: true },
                ],
                chatLinks: [
                    { set: 'Beta', isVisible: true },
                    { set: 'Gamma', isVisible: false },
                ],
                charLinks: [
                    { set: 'Alpha', isVisible: false },
                    { set: 'Beta', isVisible: true },
                ],
            },
        );

        ui.selectQrSet(setB);
        enhanceLukerSelect(ui.currentSet);

        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const body = init.body ? JSON.parse(init.body) : null;
            fetchCalls.push({ url, body, headers: init.headers });
            if (url === '/api/quick-replies/delete') {
                return {
                    ok: true,
                    status: 200,
                    text: async () => JSON.stringify({ ok: true, trashToken: 'qr-trash-token-1', expiresAt: Date.now() + 60000 }),
                    json: async () => ({ ok: true, trashToken: 'qr-trash-token-1', expiresAt: Date.now() + 60000 }),
                };
            }
            if (url === '/api/trash/restore') {
                return {
                    ok: true,
                    status: 200,
                    text: async () => JSON.stringify({
                        ok: true,
                        restored: { repoRecords: [{ kind: 'quickReplies', name: 'Beta' }] },
                        settingsDelta: { operations: [] },
                    }),
                    json: async () => ({
                        ok: true,
                        restored: { repoRecords: [{ kind: 'quickReplies', name: 'Beta' }] },
                        settingsDelta: { operations: [] },
                    }),
                };
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        await ui.deleteQrSet();
        expect(fetchCalls[0].body).toEqual({ name: 'Beta', undoable: true });

        // Deleted state verified
        expect(setB.isDeleted).toBe(true);
        expect(QuickReplySet.get('Beta')).toBeUndefined();
        expect(settings.config.setList.map((l) => l.set.name)).toEqual(['Alpha', 'Gamma']);
        expect(settings.chatConfig.setList.map((l) => l.set.name)).toEqual(['Gamma']);
        expect(settings.charConfig.setList.map((l) => l.set.name)).toEqual(['Alpha']);
        expect(Array.from(ui.currentSet.options).map((o) => o.value)).toEqual(['Alpha', 'Gamma']);

        // Undo toast was rendered with an Undo button
        expect(activeToasts.length).toBe(1);
        const undoBtn = activeToasts[0].find('button');
        expect(undoBtn.length).toBe(1);
        undoBtn.trigger('click');

        // Wait for async onUndo completion
        await new Promise((r) => setTimeout(r, 20));

        expect(fetchCalls.map((c) => c.url)).toEqual(['/api/quick-replies/delete', '/api/trash/restore']);
        expect(fetchCalls[1].body).toEqual({ tokenId: 'qr-trash-token-1' });
        expect(fetchCalls[1].headers['X-Idempotency-Key']).toEqual(expect.any(String));
        expect(setB.isDeleted).toBe(false);
        expect(QuickReplySet.list.map((s) => s.name)).toEqual(['Alpha', 'Beta', 'Gamma']);
        expect(settings.config.setList.map((l) => ({ name: l.set.name, isVisible: l.isVisible }))).toEqual([
            { name: 'Alpha', isVisible: true },
            { name: 'Beta', isVisible: false },
            { name: 'Gamma', isVisible: true },
        ]);
        expect(settings.chatConfig.setList.map((l) => ({ name: l.set.name, isVisible: l.isVisible }))).toEqual([
            { name: 'Beta', isVisible: true },
            { name: 'Gamma', isVisible: false },
        ]);
        expect(settings.charConfig.setList.map((l) => ({ name: l.set.name, isVisible: l.isVisible }))).toEqual([
            { name: 'Alpha', isVisible: false },
            { name: 'Beta', isVisible: true },
        ]);
        expect(Array.from(ui.currentSet.options).map((o) => o.value)).toEqual(['Alpha', 'Beta', 'Gamma']);
        expect(ui.currentSet.value).toBe('Beta');
        expect(ui.currentQrSet).toBe(setB);
    });

    test('single Quick Reply item deletion shows in-memory undo toast and restores item in place on Undo', async () => {
        const set = buildSet('Actions', [
            { id: 10, label: 'First', message: '/echo 1' },
            { id: 20, label: 'Middle', message: '/echo 2', icon: 'fa-bolt', showLabel: true },
            { id: 30, label: 'Last', message: '/echo 3' },
        ]);
        set.render();
        set.renderSettings();

        const savedPayloads = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            if (url === '/api/quick-replies/save') {
                savedPayloads.push(JSON.parse(init.body));
                return { ok: true, status: 200, text: async () => 'OK' };
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const middleQr = set.qrList[1];
        middleQr.delete();

        await new Promise((r) => setTimeout(r, 10));
        expect(set.qrList.map((q) => q.label)).toEqual(['First', 'Last']);
        expect(set.settingsDom.querySelectorAll('.qr--set-item')).toHaveLength(2);
        expect(savedPayloads.at(-1).qrList.map((q) => q.label)).toEqual(['First', 'Last']);

        // Click Undo on the item deletion toast
        expect(activeToasts.length).toBe(1);
        activeToasts[0].find('button').trigger('click');
        await new Promise((r) => setTimeout(r, 20));

        expect(set.qrList.map((q) => ({ id: q.id, label: q.label, message: q.message, icon: q.icon }))).toEqual([
            { id: 10, label: 'First', message: '/echo 1', icon: undefined },
            { id: 20, label: 'Middle', message: '/echo 2', icon: 'fa-bolt' },
            { id: 30, label: 'Last', message: '/echo 3', icon: undefined },
        ]);
        const domItems = Array.from(set.settingsDom.querySelectorAll('.qr--set-item'));
        expect(domItems).toHaveLength(3);
        expect(domItems.map((el) => el.getAttribute('data-id'))).toEqual(['10', '20', '30']);
        expect(domItems.map((el) => el.getAttribute('data-order'))).toEqual(['0', '1', '2']);
        expect(savedPayloads.at(-1).qrList.map((q) => q.label)).toEqual(['First', 'Middle', 'Last']);
    });

    test('undo toast expiration commits QR trash token via POST /api/trash/commit and surfaces commit errors', async () => {
        jest.useFakeTimers();
        try {
            const setA = buildSet('Ephemeral');
            const { ui } = await mountSettingsUiWithSets([setA]);

            const commitCalls = [];
            globalThis.fetch = jest.fn(async (url, init = {}) => {
                if (url === '/api/quick-replies/delete') {
                    return {
                        ok: true,
                        status: 200,
                        text: async () => JSON.stringify({ ok: true, trashToken: 'qr-trash-commit-err' }),
                    };
                }
                if (url === '/api/trash/commit') {
                    commitCalls.push(JSON.parse(init.body));
                    return {
                        ok: false,
                        status: 503,
                        text: async () => JSON.stringify({ error: 'Storage is currently read-only.', code: 'storage_read_only' }),
                    };
                }
                throw new Error(`Unexpected fetch URL: ${url}`);
            });

            await ui.deleteQrSet();
            expect(activeToasts.length).toBe(1);

            await jest.advanceTimersByTimeAsync(5500);

            expect(commitCalls).toEqual([{ tokenId: 'qr-trash-commit-err' }]);
            expect(mockToastr.error).toHaveBeenCalledWith('Storage is currently read-only.');
        } finally {
            jest.useRealTimers();
        }
    });

    test('deleteQrSet prompts to permanently delete on 422 invalid_resource and retries with undoable: false upon confirmation', async () => {
        const corruptSet = buildSet('CorruptQR');
        const { ui } = await mountSettingsUiWithSets([corruptSet]);
        ui.selectQrSet(corruptSet);

        const requests = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            if (url === '/api/quick-replies/delete') {
                const body = JSON.parse(init.body);
                requests.push(body);
                if (body.undoable === true) {
                    return {
                        ok: false,
                        status: 422,
                        text: async () => JSON.stringify({ code: 'invalid_resource', error: 'Quick Reply set is not a valid JSON object.' }),
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    text: async () => 'OK',
                };
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        // First: user confirms initial delete, declines permanent delete -> set stays intact
        mockPopupConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        await ui.deleteQrSet();
        expect(requests).toEqual([{ name: 'CorruptQR', undoable: true }]);
        expect(corruptSet.isDeleted).toBe(false);
        expect(QuickReplySet.get('CorruptQR')).toBe(corruptSet);
        expect(activeToasts).toHaveLength(0);

        // Second: user confirms initial delete AND confirms permanent delete -> retries with undoable: false
        requests.length = 0;
        mockPopupConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
        await ui.deleteQrSet();
        expect(requests).toEqual([
            { name: 'CorruptQR', undoable: true },
            { name: 'CorruptQR', undoable: false },
        ]);
        expect(corruptSet.isDeleted).toBe(true);
        expect(QuickReplySet.get('CorruptQR')).toBeUndefined();
        expect(activeToasts).toHaveLength(0);
    });
});
