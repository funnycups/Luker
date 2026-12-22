/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
    isChatLoading,
    setChatLoading,
} from '../../public/scripts/state/chat-session-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadRealJQuery() {
    const jqSource = fs.readFileSync(path.resolve(__dirname, '../../public/lib/jquery-3.5.1.min.js'), 'utf8');
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
}

globalThis.CSS ??= { supports: () => true };
loadRealJQuery();
$.fn.pagination = function () { return this; };
$.fn.sortable = function () { return this; };

document.body.innerHTML = '<div id="chat"></div><input id="selected_chat_pole" />';
const mockChatElement = $('#chat');

const mockCharacters = [];
const mockChat = [];
const mockEmittedEvents = [];
let mockChatMetadata = {};
let chatOpenCounter = 0;
let transitionEpoch = 0;
let transitionInProgress = false;

const watchChatOpens = jest.fn(() => {
    const openNumber = chatOpenCounter;
    return () => openNumber !== chatOpenCounter;
});
const startChatOpen = jest.fn(() => {
    chatOpenCounter++;
    return watchChatOpens();
});
const reloadAfterChatLoadError = jest.fn(async () => {});
const clearChatMock = jest.fn(async ({ clearData = false, isCurrent = undefined } = {}) => {
    if (isCurrent && !isCurrent()) {
        return null;
    }
    if (!clearData) {
        return null;
    }
    transitionInProgress = true;
    setChatLoading(true);
    return ++transitionEpoch;
});
const bumpChatTransitionEpochMock = jest.fn(() => ++transitionEpoch);
const ensureChatTransitionMock = jest.fn(() => {
    if (!transitionInProgress) {
        transitionInProgress = true;
        ++transitionEpoch;
    }
    return transitionEpoch;
});
const endChatTransitionMock = jest.fn((expectedEpoch = undefined) => {
    if (expectedEpoch !== undefined && expectedEpoch !== transitionEpoch) {
        return false;
    }
    transitionInProgress = false;
    return true;
});
const waitForChatSwitchAvailabilityMock = jest.fn(async () => true);
const confirmChatSwitchGuardMock = jest.fn(async () => true);
const unshallowCharacterMock = jest.fn(async () => {});
const flushPendingSettingsSaveMock = jest.fn(async () => {});
const executeDeleteGroupFlowMock = jest.fn();
const resetChatStateMock = jest.fn(() => {
    transitionInProgress = true;
    ++transitionEpoch;
    mockChatMetadata = {};
});
const addOneMessageMock = jest.fn();
const runSerializedChatWriteMock = jest.fn(async (fn) => await fn());
const updateChatMetadataMock = jest.fn((next) => {
    mockChatMetadata = next ? { ...next } : {};
});

jest.unstable_mockModule('../../public/script.js', () => ({
    chat: mockChat,
    sendSystemMessage: jest.fn(),
    printMessages: jest.fn(async () => {}),
    substituteParams: (s) => String(s ?? ''),
    characters: mockCharacters,
    default_avatar: 'img/ai4.png',
    addOneMessage: addOneMessageMock,
    clearChat: clearChatMock,
    Generate: jest.fn(),
    select_rm_info: jest.fn(),
    setCharacterId: jest.fn(),
    setCharacterName: jest.fn(),
    setEditedMessageId: jest.fn(),
    is_send_press: false,
    resetChatState: resetChatStateMock,
    setSendButtonState: jest.fn(),
    getCharacters: jest.fn(async () => {}),
    system_message_types: {},
    online_status: 'connected',
    talkativeness_default: 0.5,
    selectRightMenuWithAnimation: jest.fn(),
    deleteLastMessage: jest.fn(),
    showSwipeButtons: jest.fn(),
    hideSwipeButtons: jest.fn(),
    get chat_metadata() { return mockChatMetadata; },
    updateChatMetadata: updateChatMetadataMock,
    getThumbnailUrl: jest.fn(() => '/thumb.png'),
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    setMenuType: jest.fn(),
    menu_type: 'default',
    select_selected_character: jest.fn(),
    cancelTtsPlay: jest.fn(),
    displayPastChats: jest.fn(),
    sendMessageAsUser: jest.fn(),
    getBiasStrings: jest.fn(),
    saveChatConditional: jest.fn(),
    deactivateSendButtons: jest.fn(),
    activateSendButtons: jest.fn(),
    eventSource: {
        on: jest.fn(),
        emit: jest.fn(async (type, ...args) => {
            mockEmittedEvents.push({ type, args });
        }),
    },
    event_types: {
        MESSAGE_RECEIVED: 'message_received',
        CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
        CHAT_CHANGED: 'chat_changed',
        GROUP_CHAT_CREATED: 'group_chat_created',
        GROUP_UPDATED: 'group_updated',
    },
    getCurrentChatId: jest.fn(() => 'current-chat-id'),
    setCharacterSettingsOverrides: jest.fn(),
    system_avatar: 'img/five.png',
    shouldBlockChatSwitchWhileSaving: () => false,
    waitForChatSwitchAvailability: waitForChatSwitchAvailabilityMock,
    setExternalAbortController: jest.fn(),
    baseChatReplace: jest.fn(),
    createLazyFields: jest.fn(),
    depth_prompt_depth_default: 4,
    loadItemizedPrompts: jest.fn(async () => {}),
    animation_duration: 0,
    depth_prompt_role_default: 'system',
    shouldAutoContinue: () => false,
    unshallowCharacter: unshallowCharacterMock,
    chatElement: mockChatElement,
    ensureMessageMediaIsArray: jest.fn(),
    seedChatMetadataSnapshot: jest.fn(),
    seedChatMessageSnapshot: jest.fn(),
    getChatMetadataSnapshot: jest.fn(() => null),
    getChatMessageSnapshot: jest.fn(() => null),
    buildChatMetadataPatchOperationsAsync: jest.fn(async () => []),
    buildChatMessagePatchOperations: jest.fn(() => []),
    applyIntegrityFromWritePayloadToTarget: jest.fn(),
    consumePendingForceOverwrite: jest.fn(),
    refreshSnapshotIntegrityFromActiveLive: jest.fn(),
    resolveChatWriteConflictForTarget: jest.fn(),
    runSerializedChatWrite: runSerializedChatWriteMock,
    getCharacterAlternateGreetings: jest.fn(() => []),
    getCharacterDescription: jest.fn(() => ''),
    getCharacterFirstMessage: (c) => String(c?.first_mes ?? c?.data?.first_mes ?? ''),
    isCharacterFavorite: jest.fn(() => false),
    getCharacterMesExample: jest.fn(() => ''),
    getCharacterName: (c) => String(c?.data?.name ?? c?.name ?? ''),
    getCharacterPersonality: jest.fn(() => ''),
    getCharacterScenario: jest.fn(() => ''),
    getCharacterTalkativeness: jest.fn(() => 0.5),
    cloneAsJsonWire: (x) => JSON.parse(JSON.stringify(x)),
    invalidateChatWriteSnapshot: jest.fn(),
    isChatTransitionInProgress: () => transitionInProgress,
    maybeApplyCharacterBoundPreset: jest.fn(async () => {}),
    stopGeneration: jest.fn(),
    confirmChatSwitchGuard: confirmChatSwitchGuardMock,
    getChatTransitionEpoch: () => transitionEpoch,
    bumpChatTransitionEpoch: bumpChatTransitionEpochMock,
    ensureChatTransition: ensureChatTransitionMock,
    endChatTransition: endChatTransitionMock,
    drainPendingReplayPersistedRecovery: jest.fn(),
    flushPendingSettingsSave: flushPendingSettingsSaveMock,
    printCharacters: jest.fn(async () => {}),
    reconcileServerSettingsDelta: jest.fn(),
    syncAfterBatchLorebooksMutated: jest.fn(async () => {}),
    this_chid: undefined,
    startChatOpen,
    watchChatOpens,
    reloadAfterChatLoadError,
    chatLoadFailed: false,
    saveSettingsDebounced: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    shuffle: (a) => a,
    onlyUnique: (v, i, a) => a.indexOf(v) === i,
    debounce: (fn) => fn,
    delay: async () => {},
    isDataURL: () => false,
    createThumbnail: jest.fn(),
    extractAllWords: () => [],
    saveBase64AsFile: jest.fn(),
    PAGINATION_TEMPLATE: '',
    getBase64Async: jest.fn(),
    resetScrollHeight: jest.fn(),
    initScrollHeight: jest.fn(),
    localizePagination: jest.fn(),
    renderPaginationDropdown: jest.fn(),
    paginationDropdownChangeHandler: jest.fn(),
    uuidv4: () => 'generated-integrity-uuid',
}));

jest.unstable_mockModule('../../public/scripts/RossAscends-mods.js', () => ({
    RA_CountCharTokens: jest.fn(),
    humanizedDateTime: () => '2026-12-22@04h00m00s',
    dragElement: jest.fn(),
    favsToHotswap: jest.fn(),
    getMessageTimeStamp: () => '2026-12-22T04:00:00Z',
}));

jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    power_user: {},
    loadMovingUIState: jest.fn(),
    sortEntitiesList: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/constants.js', () => ({
    debounce_timeout: { short: 1, standard: 1, relaxed: 1 },
}));

jest.unstable_mockModule('../../public/scripts/floor-state.js', () => ({
    settleChatChanged: jest.fn(async () => {}),
}));

jest.unstable_mockModule('../../public/scripts/tags.js', () => ({
    printTagList: jest.fn(),
    createTagMapFromList: jest.fn(),
    applyTagsOnCharacterSelect: jest.fn(),
    tag_map: {},
    applyTagsOnGroupSelect: jest.fn(),
    printTagFilters: jest.fn(),
    tag_filter_type: {},
}));

jest.unstable_mockModule('../../public/scripts/filters.js', () => ({
    FILTER_TYPES: {},
    FilterHelper: class {
        applyFilters(items) {
            return items;
        }
        clearFuzzySearchCaches() {}
    },
}));

jest.unstable_mockModule('../../public/scripts/chats.js', () => ({
    isExternalMediaAllowed: () => false,
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    POPUP_TYPE: { CONFIRM: 2 },
    POPUP_RESULT: { AFFIRMATIVE: 1 },
    Popup: { show: { confirm: jest.fn(async () => 1) } },
    callGenericPopup: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...vals) => (Array.isArray(strings)
        ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '')
        : String(strings)),
}));

jest.unstable_mockModule('../../public/scripts/util/AccountStorage.js', () => ({
    accountStorage: { getItem: () => null, setItem: jest.fn(), removeItem: jest.fn() },
}));

jest.unstable_mockModule('../../public/scripts/preset-manager.js', () => ({
    autoSelectPreset: jest.fn(async () => {}),
}));

jest.unstable_mockModule('../../public/scripts/undo-toast.js', () => ({
    showUndoToast: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/request-compression.js', () => ({
    compressRequest: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/media-deletion-dialog.js', () => ({
    fetchMediaDeletionCandidates: jest.fn(),
    promptMediaDeletion: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/character/delete-character-flow.js', () => ({
    buildBoundLorebooksPromptHtml: jest.fn(() => ''),
}));

jest.unstable_mockModule('../../public/scripts/chats/lifecycle-flows.js', () => ({
    executeDeleteGroupChatFlow: jest.fn(),
    executeDeleteGroupFlow: executeDeleteGroupFlowMock,
    fetchGroupChatList: jest.fn(async () => []),
}));

jest.unstable_mockModule('../../public/scripts/chats/persistence.js', () => ({
    executeGroupChatSaveAttempt: jest.fn(async () => ({ ok: true, integrity: 'saved-int' })),
}));

let groupChats;
const originalFetch = globalThis.fetch;
const originalToastr = globalThis.toastr;

beforeAll(async () => {
    groupChats = await import('../../public/scripts/group-chats.js');
});

beforeEach(() => {
    mockChatElement.empty();
    $('#selected_chat_pole').val('');
    mockCharacters.length = 0;
    mockChat.length = 0;
    mockEmittedEvents.length = 0;
    mockChatMetadata = {};
    chatOpenCounter = 0;
    transitionEpoch = 0;
    transitionInProgress = false;
    setChatLoading(false);
    clearChatMock.mockReset().mockImplementation(async ({ clearData = false, isCurrent = undefined } = {}) => {
        if (isCurrent && !isCurrent()) {
            return null;
        }
        if (!clearData) {
            return null;
        }
        transitionInProgress = true;
        setChatLoading(true);
        return ++transitionEpoch;
    });
    confirmChatSwitchGuardMock.mockReset().mockResolvedValue(true);
    waitForChatSwitchAvailabilityMock.mockReset().mockResolvedValue(true);
    unshallowCharacterMock.mockReset().mockResolvedValue(undefined);
    flushPendingSettingsSaveMock.mockReset().mockResolvedValue(undefined);
    groupChats.groups.length = 0;
    groupChats.resetSelectedGroup();
    globalThis.toastr = {
        info: jest.fn(),
        warning: jest.fn(),
        error: jest.fn(),
        success: jest.fn(),
    };
    jest.clearAllMocks();
});

afterEach(() => {
    if (originalFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = originalFetch;
    if (originalToastr === undefined) delete globalThis.toastr;
    else globalThis.toastr = originalToastr;
});

describe('group-chats empty chat_id recovery and createNewGroupChat open-guard', () => {
    test('opening a group whose chat_id is empty initializes a fresh default chat without calling /api/chats/group/get or reloadAfterChatLoadError', async () => {
        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const u = String(url);
            fetchCalls.push({ url: u, body: init.body ? JSON.parse(init.body) : null });
            if (u === '/api/groups/edit') {
                return { ok: true, status: 200, json: async () => ({}) };
            }
            if (u === '/api/chats/group/get') {
                return { ok: false, status: 400, json: async () => ({ error: 'missing id' }) };
            }
            return { ok: true, status: 200, json: async () => ({}) };
        });

        mockCharacters.push({
            name: 'Alice',
            avatar: 'alice.png',
            first_mes: 'Welcome to the party!',
            data: { name: 'Alice', first_mes: 'Welcome to the party!' },
        });
        const group = {
            id: 'grp-empty',
            name: 'Empty Group',
            members: ['alice.png'],
            chat_id: '',
            chats: [],
        };
        groupChats.groups.push(group);

        const opened = await groupChats.openGroupById('grp-empty', { skipSwitchGuard: true });

        expect(opened).toBe(true);
        expect(reloadAfterChatLoadError).not.toHaveBeenCalled();
        expect(fetchCalls.some((c) => c.url === '/api/chats/group/get')).toBe(false);
        expect(group.chat_id).toBe('2026-12-22@04h00m00s');
        expect(group.chats).toContain('2026-12-22@04h00m00s');
        const editCall = fetchCalls.find((c) => c.url === '/api/groups/edit');
        expect(editCall).toBeTruthy();
        expect(editCall.body.chat_id).toBe('2026-12-22@04h00m00s');
        expect(mockChat).toHaveLength(1);
        expect(mockChat[0].mes).toBe('Welcome to the party!');
        expect(mockEmittedEvents.some((e) => e.type === 'chat_changed')).toBe(true);
        expect(mockEmittedEvents.some((e) => e.type === 'group_chat_created')).toBe(true);
        expect(transitionInProgress).toBe(false);
        expect(isChatLoading).toBe(false);
    });

    test('createNewGroupChat aborts before editing group when superseded by another startChatOpen during clearChat', async () => {
        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url) => {
            const u = String(url);
            fetchCalls.push(u);
            if (u === '/api/chats/group/get') {
                return { ok: true, status: 200, json: async () => [{ chat_metadata: { integrity: 'init-int' } }] };
            }
            return { ok: true, status: 200, json: async () => ({}) };
        });

        const group = {
            id: 'grp-race',
            name: 'Race Group',
            members: [],
            chat_id: 'initial-chat',
            chats: ['initial-chat'],
        };
        groupChats.groups.push(group);
        await groupChats.openGroupById('grp-race', { skipSwitchGuard: true });
        fetchCalls.length = 0;

        let releaseClear;
        clearChatMock.mockImplementationOnce(async () => {
            transitionInProgress = true;
            setChatLoading(true);
            const epoch = ++transitionEpoch;
            await new Promise((resolve) => { releaseClear = resolve; });
            return epoch;
        });

        const createPromise = groupChats.createNewGroupChat('grp-race');
        // Another chat open arrives while clearChat is suspended
        startChatOpen();
        releaseClear();
        await createPromise;

        expect(group.chat_id).toBe('initial-chat');
        expect(group.chats).toEqual(['initial-chat']);
        expect(fetchCalls).not.toContain('/api/groups/edit');
        expect(transitionInProgress).toBe(false);
        expect(isChatLoading).toBe(false);
    });

    test('preempting getGroupChat on an empty group during unshallowGroupMembers leaves chat_id empty, skips default editGroup, and releases transition and loading flags', async () => {
        const editPayloads = [];
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const u = String(url);
            if (u === '/api/groups/edit') {
                editPayloads.push(JSON.parse(init.body));
                return { ok: true, status: 200, json: async () => ({}) };
            }
            return { ok: true, status: 200, json: async () => ({}) };
        });

        mockCharacters.push({
            name: 'Alice',
            avatar: 'alice.png',
            shallow: true,
            first_mes: 'Hello!',
            data: { name: 'Alice', first_mes: 'Hello!' },
        });
        const group = {
            id: 'grp-empty-preempt',
            name: 'Preempted Empty Group',
            // Include a stale missing member so validateGroup runs editGroup while chat_id must still be untouched
            members: ['alice.png', 'missing.png'],
            chat_id: '',
            chats: [],
        };
        groupChats.groups.push(group);

        let markUnshallowStarted;
        const unshallowStarted = new Promise((resolve) => { markUnshallowStarted = resolve; });
        let releaseUnshallow;
        unshallowCharacterMock.mockImplementationOnce(async () => {
            markUnshallowStarted();
            await new Promise((resolve) => { releaseUnshallow = resolve; });
        });

        const openPromise = groupChats.openGroupById('grp-empty-preempt', { skipSwitchGuard: true });
        await unshallowStarted;

        // While suspended in unshallowGroupMembers, group.chat_id and group.chats must not be mutated yet,
        // and any dirty-member editGroup during validateGroup must not persist an unconfirmed chat_id.
        expect(group.chat_id).toBe('');
        expect(group.chats).toEqual([]);
        expect(editPayloads).toHaveLength(1);
        expect(editPayloads[0].chat_id).toBe('');
        expect(editPayloads[0].chats).toEqual([]);
        editPayloads.length = 0;

        // Another chat entry (e.g. selectCharacterById suspended in flushPendingSettingsSave) claims startChatOpen
        // before selected_group or transitionEpoch changes.
        startChatOpen();
        releaseUnshallow();

        const opened = await openPromise;
        expect(opened).toBe(false);
        expect(group.chat_id).toBe('');
        expect(group.chats).toEqual([]);
        expect(editPayloads).toHaveLength(0);
        expect(mockEmittedEvents.some((e) => e.type === 'chat_changed' || e.type === 'group_chat_created')).toBe(false);
        expect(transitionInProgress).toBe(false);
        expect(isChatLoading).toBe(false);
    });

    test('invalid group chat entries and cancelled switch confirmations do not bump startChatOpen or kill an in-flight group load', async () => {
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url) === '/api/chats/group/get') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => [{ chat_metadata: { integrity: 'grp-int' } }, { mes: 'Loaded group message' }],
                };
            }
            return { ok: true, status: 200, json: async () => ({}) };
        });

        mockCharacters.push({
            name: 'Alice',
            avatar: 'alice.png',
            shallow: true,
            first_mes: 'Hi!',
            data: { name: 'Alice', first_mes: 'Hi!' },
        });
        const activeGroup = {
            id: 'grp-active',
            name: 'Active Group',
            members: ['alice.png'],
            chat_id: 'chat-a',
            chats: ['chat-a', 'chat-b'],
        };
        const otherGroup = {
            id: 'grp-other',
            name: 'Other Group',
            members: [],
            chat_id: 'other-a',
            chats: ['other-a'],
        };
        groupChats.groups.push(activeGroup, otherGroup);

        let markUnshallowStarted;
        const unshallowStarted = new Promise((resolve) => { markUnshallowStarted = resolve; });
        let releaseUnshallow;
        unshallowCharacterMock.mockImplementationOnce(async () => {
            markUnshallowStarted();
            await new Promise((resolve) => { releaseUnshallow = resolve; });
        });

        const inFlightOpen = groupChats.openGroupById('grp-active', { skipSwitchGuard: true });
        await unshallowStarted;
        const openCountAfterInFlightStart = chatOpenCounter;

        // 1. Synchronous validation failures on unselected/invalid targets must not call startChatOpen
        await groupChats.createNewGroupChat('grp-other');
        expect(await groupChats.openGroupChat('grp-other', 'other-a')).toBe(false);
        expect(await groupChats.openGroupChat('grp-active', 'non-existent')).toBe(false);
        expect(chatOpenCounter).toBe(openCountAfterInFlightStart);

        // 2. Cancelling confirmChatSwitchGuard on a valid openGroupChat or openGroupById must not kill the in-flight load
        confirmChatSwitchGuardMock.mockResolvedValueOnce(false);
        expect(await groupChats.openGroupChat('grp-active', 'chat-b')).toBe(false);
        confirmChatSwitchGuardMock.mockResolvedValueOnce(false);
        expect(await groupChats.openGroupById('grp-other')).toBe(false);
        expect(chatOpenCounter).toBe(openCountAfterInFlightStart);

        // Let the original in-flight group load finish and verify it succeeded cleanly
        releaseUnshallow();
        expect(await inFlightOpen).toBe(true);
        expect(groupChats.selected_group).toBe('grp-active');
        expect(activeGroup.chat_id).toBe('chat-a');
        expect(mockChat).toHaveLength(1);
        expect(mockChat[0].mes).toBe('Loaded group message');
        expect(transitionInProgress).toBe(false);
        expect(isChatLoading).toBe(false);
    });

    test('openGroupById and openGroupChat release transition and isChatLoading on clearChat early exit without clobbering newer epochs', async () => {
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url) === '/api/chats/group/get') {
                return { ok: true, status: 200, json: async () => [{ chat_metadata: { integrity: 'g-int' } }] };
            }
            return { ok: true, status: 200, json: async () => ({}) };
        });

        const g1 = { id: 'g1', name: 'G1', members: [], chat_id: 'c1', chats: ['c1', 'c2'] };
        const g2 = { id: 'g2', name: 'G2', members: [], chat_id: 'c3', chats: ['c3'] };
        groupChats.groups.push(g1, g2);

        // 1. openGroupById preempted during clearChat (no newer epoch yet) releases both flags
        let releaseOpenByIdClear;
        clearChatMock.mockImplementationOnce(async () => {
            transitionInProgress = true;
            setChatLoading(true);
            const epoch = ++transitionEpoch;
            await new Promise((resolve) => { releaseOpenByIdClear = resolve; });
            return epoch;
        });
        const openByIdPromise = groupChats.openGroupById('g1', { skipSwitchGuard: true });
        await Promise.resolve();
        await Promise.resolve();
        expect(transitionInProgress).toBe(true);
        expect(isChatLoading).toBe(true);
        startChatOpen();
        releaseOpenByIdClear();
        expect(await openByIdPromise).toBe(false);
        expect(transitionInProgress).toBe(false);
        expect(isChatLoading).toBe(false);

        // Establish active g1
        expect(await groupChats.openGroupById('g1', { skipSwitchGuard: true })).toBe(true);
        expect(transitionInProgress).toBe(false);
        expect(isChatLoading).toBe(false);

        // 2. openGroupChat preempted during clearChat by a newer epoch does NOT clear newer epoch's flags
        let releaseOpenChatClear;
        clearChatMock.mockImplementationOnce(async () => {
            transitionInProgress = true;
            setChatLoading(true);
            const epoch = ++transitionEpoch;
            await new Promise((resolve) => { releaseOpenChatClear = resolve; });
            return epoch;
        });
        const openChatPromise = groupChats.openGroupChat('g1', 'c2', { skipSwitchGuard: true });
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        // Simulate a newer transition taking over before openChatClear resolves
        startChatOpen();
        transitionInProgress = true;
        setChatLoading(true);
        const newerEpoch = ++transitionEpoch;

        releaseOpenChatClear();
        expect(await openChatPromise).toBe(false);
        expect(transitionEpoch).toBe(newerEpoch);
        expect(transitionInProgress).toBe(true);
        expect(isChatLoading).toBe(true);
    });

    test('createNewGroupChat and openGroupChat release bumped transition epoch when clearChat returns null, and deleteGroup teardown closes active transition', async () => {
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url) === '/api/chats/group/get') {
                return { ok: true, status: 200, json: async () => [{ chat_metadata: { integrity: 'g-int' } }] };
            }
            return { ok: true, status: 200, json: async () => ({}) };
        });

        const g1 = { id: 'g1', name: 'G1', members: [], chat_id: 'c1', chats: ['c1', 'c2'] };
        groupChats.groups.push(g1);
        expect(await groupChats.openGroupById('g1', { skipSwitchGuard: true })).toBe(true);

        // Simulate an active prior transition when createNewGroupChat starts and clearChat returns null on isCurrent check
        transitionInProgress = true;
        setChatLoading(true);
        clearChatMock.mockImplementationOnce(async ({ isCurrent } = {}) => {
            // Another open claims startChatOpen before clearChat reaches beginChatTransition
            startChatOpen();
            expect(isCurrent?.()).toBe(false);
            return null;
        });
        expect(await groupChats.createNewGroupChat('g1')).toBe(false);
        expect(transitionInProgress).toBe(false);
        expect(isChatLoading).toBe(false);

        // Same for openGroupChat when clearChat returns null after bumpChatTransitionEpoch
        transitionInProgress = true;
        setChatLoading(true);
        clearChatMock.mockImplementationOnce(async ({ isCurrent } = {}) => {
            startChatOpen();
            expect(isCurrent?.()).toBe(false);
            return null;
        });
        expect(await groupChats.openGroupChat('g1', 'c2', { skipSwitchGuard: true })).toBe(false);
        expect(transitionInProgress).toBe(false);
        expect(isChatLoading).toBe(false);

        // Deleting the currently selected group closes resetChatState's transition cleanly
        executeDeleteGroupFlowMock.mockImplementationOnce(async (deps, id) => {
            deps.bumpChatTransitionEpoch();
            const idx = deps.groups.findIndex((x) => x.id === id);
            if (idx >= 0) deps.groups.splice(idx, 1);
            await deps.teardownDeletedGroupUI({ groupId: id, wasSelectedGroup: true });
            return true;
        });
        await groupChats.deleteGroup('g1');
        expect(groupChats.selected_group).toBeNull();
        expect(transitionInProgress).toBe(false);
        expect(isChatLoading).toBe(false);
    });
});
