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
    CHAT_RENAME_FAILURE_REASONS,
    createChatSessionController,
    describeChatRenameFailure,
} from '../../public/scripts/chats/session-controller.js';
import { loadCharacterResource } from '../../public/scripts/character/resource-read.js';
import { event_types, eventSource } from '../../public/scripts/events.js';
import { createChatTransitionCoordinator } from '../../public/scripts/lib/chat-transition-coordinator.js';
import { resetResourceReads } from '../../public/scripts/resource-read.js';
import {
    appRuntimeState,
    resetAllRuntimeStores,
    setCharacters,
    setChat,
    setChatMetadata,
    setExtensionPrompts,
    setIsDeleteMode,
    setMenuTypeValue,
    setName2,
    setSelectedButton,
    setThisChid,
    setThisEditMesId,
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

function buildSessionDomFixture() {
    document.body.innerHTML = `
        <div id="chat"></div>
        <button id="dialogue_del_mes_cancel"></button>
        <input id="selected_chat_pole" />
        <input id="avatar_url_pole" />
        <div id="rm_button_selected_ch"><h2></h2></div>
        <textarea id="send_textarea"></textarea>
        <div id="select_chat_popup" style="display: none;">
            <input id="select_chat_search" />
            <div id="select_chat_div"></div>
        </div>
        <div id="past_chat_template" style="display: none;">
            <div class="select_chat_block_wrapper">
                <div class="select_chat_block">
                    <div class="avatar"><img /></div>
                    <span class="select_chat_block_filename"></span>
                    <span class="chat_file_size"></span>
                    <span class="chat_messages_num"></span>
                    <span class="select_chat_block_mes"></span>
                    <button class="PastChat_cross"></button>
                    <span class="chat_messages_date"></span>
                </div>
            </div>
        </div>
    `;
    return $('#chat');
}

function appendChatDomRow(mesid) {
    const div = document.createElement('div');
    div.className = 'mes';
    div.setAttribute('mesid', String(mesid));
    document.getElementById('chat').appendChild(div);
    return div;
}

function makeResponse({ ok = true, status = 200, jsonData = {}, textData = '', contentType = 'application/json' } = {}) {
    return {
        ok,
        status,
        statusText: ok ? 'OK' : 'Error',
        headers: {
            get(name) {
                if (String(name).toLowerCase() === 'content-type') return contentType;
                return null;
            },
        },
        async json() {
            return jsonData;
        },
        async text() {
            return textData || (typeof jsonData === 'string' ? jsonData : JSON.stringify(jsonData));
        },
    };
}

function createHarness(overrides = {}) {
    resetAllRuntimeStores();
    const { fetch: fetchOverride, ...hostOverrides } = overrides;
    const chatElement = hostOverrides.chatElement ?? buildSessionDomFixture();

    setChat([]);
    setCharacters([
        {
            name: 'Alice',
            avatar: 'alice.png',
            chat: 'Alice - Initial',
            first_mes: 'Hello from Alice',
            data: {
                name: 'Alice',
                first_mes: 'Hello from Alice',
                alternate_greetings: [],
            },
        },
    ]);
    setThisChid('0');
    setMenuTypeValue('characters');
    setName2('Alice');
    setChatMetadata({ integrity: 'init-int' });
    setExtensionPrompts({ foo: { value: 'bar' } });
    setIsDeleteMode(false);
    setThisEditMesId(undefined);
    setSelectedButton('');

    const state = {
        get chat() { return appRuntimeState.chatSession.chat; },
        set chat(v) { setChat(v); },
        get characters() { return appRuntimeState.characterCatalog.characters; },
        set characters(v) { setCharacters(v); },
        groups: [],
        get this_chid() { return appRuntimeState.characterCatalog.this_chid; },
        set this_chid(v) { setThisChid(v); },
        selected_group: null,
        get menu_type() { return appRuntimeState.uiShell.menu_type; },
        set menu_type(v) { setMenuTypeValue(v); },
        get name2() { return appRuntimeState.chatSession.name2; },
        set name2(v) { setName2(v); },
        get chat_metadata() { return appRuntimeState.chatSession.chat_metadata; },
        set chat_metadata(v) { setChatMetadata(v); },
        get extension_prompts() { return appRuntimeState.generationRuntime.extension_prompts; },
        set extension_prompts(v) { setExtensionPrompts(v); },
        get is_delete_mode() { return appRuntimeState.chatSession.is_delete_mode; },
        set is_delete_mode(v) { setIsDeleteMode(v); },
        get this_edit_mes_id() { return appRuntimeState.chatSession.this_edit_mes_id; },
        set this_edit_mes_id(v) { setThisEditMesId(v); },
        get selected_button() { return appRuntimeState.uiShell.selected_button; },
        set selected_button(v) { setSelectedButton(v); },
        itemizedPrompts: [{ id: 1 }],
        saveCharacterDebounced: { __debounced: true },
    };

    const toastr = {
        error: jest.fn(),
        warning: jest.fn(),
        success: jest.fn(),
    };
    globalThis.toastr = toastr;
    const fetchMock = fetchOverride ?? jest.fn(async () => makeResponse({ jsonData: [] }));
    globalThis.fetch = fetchMock;

    const loaderHandle = { hide: jest.fn(async () => {}) };
    const loader = {
        show: jest.fn(() => loaderHandle),
        ToastMode: { STATIC: 'static' },
    };

    const coordinator = createChatTransitionCoordinator({
        isGenerating: () => false,
        hasActiveMessageEdit: () => false,
        getStreamingProcessor: () => null,
        clearStreamingProcessorIfSame: () => {},
        stopGeneration: () => {},
        confirmPopup: async () => 1,
        escapeHtml: (s) => String(s ?? ''),
        t: (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), ''),
        translate: (s) => s,
        negativePopupResult: 0,
    });

    const host = {
        loader,
        DOMPurify: { sanitize: (v) => String(v ?? '') },
        POPUP_TYPE: { CONFIRM: 2, TEXT: 1 },
        POPUP_RESULT: { AFFIRMATIVE: 1, CANCELLED: 0 },
        regex_placement: { AI_OUTPUT: 2 },
        system_message_types: { ASSISTANT_NOTE: 'assistant_note' },
        getGroups: () => state.groups,
        getSelectedGroup: () => state.selected_group,
        getChatElement: () => chatElement,
        getItemizedPrompts: () => state.itemizedPrompts,
        getSaveCharacterDebounced: () => state.saveCharacterDebounced,
        getChatTransitionCoordinator: () => coordinator,
        beginChatTransition: () => coordinator.beginChatTransition(),
        ensureChatTransition: () => coordinator.ensureChatTransition(),
        endChatTransition: (epoch) => coordinator.endChatTransition(epoch),
        getChatTransitionEpoch: () => coordinator.getChatTransitionEpoch(),
        confirmChatSwitchGuard: jest.fn(async () => true),
        waitForChatSwitchAvailability: jest.fn(async () => true),
        getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok' })),
        getCurrentChatId: jest.fn(() => {
            if (state.selected_group) {
                return state.groups.find((g) => g.id === state.selected_group)?.chat_id;
            }
            return state.this_chid !== undefined ? state.characters[state.this_chid]?.chat : undefined;
        }),
        getCharacterName: jest.fn((c) => c?.name ?? ''),
        getCharacterFirstMessage: jest.fn((c) => c?.first_mes ?? c?.data?.first_mes ?? ''),
        getCharacterAlternateGreetings: jest.fn((c) => c?.data?.alternate_greetings ?? []),
        getMessageTimeStamp: jest.fn(() => '2026-12-20T00:00:00Z'),
        getRegexedString: jest.fn((s) => s),
        getThumbnailUrl: jest.fn((type, file) => `/thumb/${type}/${file}`),
        getContext: jest.fn(() => ({ characterId: state.this_chid })),
        unshallowCharacter: jest.fn(async () => {}),
        fetchMediaDeletionCandidates: jest.fn(async () => ({ groups: [], boundLorebooks: [] })),
        promptMediaDeletion: jest.fn(async () => ({ action: 'skip' })),
        callGenericPopup: jest.fn(async () => 1),
        flushPendingSettingsSave: jest.fn(async () => {}),
        reconcileServerSettingsDelta: jest.fn(),
        syncAfterBatchLorebooksMutated: jest.fn(async () => {}),
        sanitizeDefaultChatPrefix: jest.fn((name) => String(name || 'Chat')),
        humanizedDateTime: jest.fn(() => '2026-12-20@10h00m00s'),
        openWelcomeScreen: jest.fn(async () => {}),
        sortMoments: jest.fn((a, b) => b.value - a.value),
        timestampToMoment: jest.fn((ts) => ({
            value: Number(ts) || 0,
            format: () => String(ts),
        })),
        saveItemizedPrompts: jest.fn(async () => {}),
        loadItemizedPrompts: jest.fn(async () => {}),
        deleteItemizedPromptForMessage: jest.fn(),
        stopLukerGenerationRecovery: jest.fn(),
        cancelDebouncedChatSave: jest.fn(),
        cancelDebouncedMetadataSave: jest.fn(),
        closeMessageEditor: jest.fn(),
        getFirstDisplayedMessageId: jest.fn(() => 0),
        deleteSwipe: jest.fn(async () => {}),
        updateViewMessageIds: jest.fn(),
        patchChatMessages: jest.fn(async () => true),
        saveChatConditional: jest.fn(async () => {}),
        refreshSwipeButtons: jest.fn(),
        preserveNeutralChat: jest.fn(),
        restoreNeutralChat: jest.fn(),
        getGroupChat: jest.fn(async () => {}),
        resetChatState: jest.fn(),
        loadCharacters: jest.fn(async () => {}),
        maybeApplyCharacterBoundPreset: jest.fn(async () => {}),
        autoSelectPreset: jest.fn(async () => {}),
        printMessages: jest.fn(async () => {}),
        select_selected_character: jest.fn(),
        extractMessageById: jest.fn(),
        ensureMessageMediaIsArray: jest.fn(),
        uuidv4: jest.fn(() => 'generated-uuid'),
        consumePendingForceOverwrite: jest.fn(),
        resolveChatStateTarget: jest.fn(() => ({ kind: 'character', id: '0' })),
        rememberChatMetadataSnapshot: jest.fn(),
        rememberChatMessageSnapshot: jest.fn(),
        delay: jest.fn(async () => {}),
        debounce: jest.fn((fn) => fn),
        flashHighlight: jest.fn(),
        addChatBackupsBrowser: jest.fn(),
        createNewGroupChat: jest.fn(async () => {}),
        editGroup: jest.fn(async () => {}),
        deleteGroupChat: jest.fn(async () => {}),
        renameGroupChat: jest.fn(),
        buildActiveChatSaveContext: jest.fn(() => ({ kind: 'character', chatId: 'Alice - Initial' })),
        saveGroupChat: jest.fn(async () => {}),
        saveChatInternal: jest.fn(async () => {}),
        finishActiveChatSaveContext: jest.fn(),
        equalsIgnoreCaseAndAccents: jest.fn((a, b) => String(a).toLowerCase() === String(b).toLowerCase()),
        reloadCurrentChat: jest.fn(async () => {}),
        escapeHtml: jest.fn((s) => String(s ?? '')),
        cancelDebounce: jest.fn(),
        resetSelectedGroup: jest.fn(() => { state.selected_group = null; }),
        setCharacterId: jest.fn((id) => { state.this_chid = id; }),
        setCharacterName: jest.fn((name) => { state.name2 = name; }),
        setActiveCharacter: jest.fn(),
        setActiveGroup: jest.fn(),
        select_rm_characters: jest.fn(),
        openPermanentAssistantChat: jest.fn(async () => true),
        sendSystemMessage: jest.fn(),
        ...hostOverrides,
    };

    const controller = createChatSessionController(host);
    return { controller, host, state, chatElement, toastr, fetchMock, coordinator, loader, loaderHandle };
}

describe('chat session controller', () => {
    const originalFetch = globalThis.fetch;
    const originalToastr = globalThis.toastr;
    const emitted = [];
    const listeners = [];

    beforeEach(() => {
        resetAllRuntimeStores();
        resetResourceReads();
        localStorage.clear();
        emitted.length = 0;
        listeners.length = 0;
        for (const key of [
            event_types.MESSAGE_DELETED,
            event_types.CHAT_CHANGED,
            event_types.CHAT_CREATED,
            event_types.CHAT_LOADED,
            event_types.MESSAGE_RECEIVED,
            event_types.CHARACTER_MESSAGE_RENDERED,
            event_types.CHAT_RENAMED,
            event_types.CHAT_DELETED,
        ]) {
            const fn = (...args) => emitted.push({ type: key, args });
            listeners.push([key, fn]);
            eventSource.on(key, fn);
        }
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
        for (const [key, fn] of listeners) {
            eventSource.removeListener(key, fn);
        }
    });

    test('describeChatRenameFailure maps every known server reason, unreachable status 0, and unknown HTTP errors', () => {
        for (const [code, getMessage] of Object.entries(CHAT_RENAME_FAILURE_REASONS)) {
            expect(describeChatRenameFailure(400, { error: code })).toBe(getMessage());
        }
        expect(describeChatRenameFailure(0, null)).toBe('Could not reach the server.');
        expect(describeChatRenameFailure(500, { error: 'unexpected_code' })).toBe('The server refused the rename.');
    });

    test('clearChat cancels active work, resets prompts and delete mode, and clears chat and metadata when clearData is true', async () => {
        const { controller, host, state } = createHarness();
        state.chat.push({ mes: 'hi', is_user: true });
        state.is_delete_mode = true;
        appendChatDomRow(0);
        const delCancelClicked = jest.fn();
        $('#dialogue_del_mes_cancel').on('click', delCancelClicked);

        const clearEpoch = await controller.clearChat({ clearData: true });

        expect(clearEpoch).toBe(host.getChatTransitionEpoch());
        expect(host.stopLukerGenerationRecovery).toHaveBeenCalledTimes(1);
        expect(host.cancelDebouncedChatSave).toHaveBeenCalledTimes(1);
        expect(host.cancelDebouncedMetadataSave).toHaveBeenCalledTimes(1);
        expect(host.closeMessageEditor).toHaveBeenCalledTimes(1);
        expect(state.extension_prompts).toEqual({});
        expect(delCancelClicked).toHaveBeenCalledTimes(1);
        expect(host.saveItemizedPrompts).toHaveBeenCalledWith('Alice - Initial');
        expect(state.itemizedPrompts).toHaveLength(0);
        expect(state.chat).toHaveLength(0);
        expect(state.chat_metadata).toEqual({});
    });

    test('clearChat aborts without clearing when isCurrent returns false after saving itemized prompts', async () => {
        const { controller, host, state } = createHarness();
        state.chat.push({ mes: 'keep me', is_user: true });
        const result = await controller.clearChat({ clearData: true, isCurrent: () => false });

        expect(result).toBeNull();
        expect(host.saveItemizedPrompts).toHaveBeenCalledTimes(1);
        expect(state.chat).toHaveLength(1);
        expect(state.chat_metadata).toEqual({ integrity: 'init-int' });
    });

    test('deleteLastMessage pops final message, removes DOM row, settles floor state, and emits MESSAGE_DELETED', async () => {
        const { controller, state, chatElement } = createHarness();
        state.chat.push(
            { mes: 'user turn', is_user: true, is_system: false },
            { mes: 'assistant reply', is_user: false, is_system: false },
        );
        appendChatDomRow(0);
        appendChatDomRow(1);

        await controller.deleteLastMessage();

        expect(state.chat).toHaveLength(1);
        expect(chatElement.children('.mes')).toHaveLength(1);
        const delEvent = emitted.find((e) => e.type === event_types.MESSAGE_DELETED);
        expect(delEvent).toEqual({
            type: event_types.MESSAGE_DELETED,
            args: [
                1,
                {
                    kind: 'delete',
                    deletedFromIndex: 1,
                    deletedPlayableSeqFrom: 2,
                    deletedPlayableSeqTo: 2,
                    deletedAssistantSeqFrom: 1,
                    deletedAssistantSeqTo: 1,
                },
            ],
        });
    });

    test('getMessageDeletionStartId walks back across preceding tool-invocation summaries unless disabled', () => {
        const { controller, state } = createHarness();
        state.chat.push(
            { mes: 'user', is_user: true, is_system: false },
            { mes: 'tool1', is_user: false, is_system: true, extra: { tool_invocations: [{}] } },
            { mes: 'tool2', is_user: false, is_system: true, extra: { tool_invocations: [{}] } },
            { mes: 'reply', is_user: false, is_system: false },
        );

        expect(controller.getMessageDeletionStartId(3, true)).toBe(1);
        expect(controller.getMessageDeletionStartId(3, false)).toBe(3);
        expect(controller.getMessageDeletionStartId(0, true)).toBe(0);
    });

    test('deleteMessage removes tool-call span, forces saveChatConditional on patch failure, clears edit id, and emits MESSAGE_DELETED', async () => {
        const { controller, host, state, chatElement } = createHarness({
            patchChatMessages: jest.fn(async () => false),
        });
        state.chat.push(
            { mes: 'user', is_user: true, is_system: false },
            { mes: 'tool', is_user: false, is_system: true, extra: { tool_invocations: [{}] } },
            { mes: 'reply', is_user: false, is_system: false },
        );
        state.this_edit_mes_id = 2;
        appendChatDomRow(0);
        appendChatDomRow(1);
        appendChatDomRow(2);

        await controller.deleteMessage(2, undefined, false, true);

        expect(state.chat).toHaveLength(1);
        expect(chatElement.children('.mes')).toHaveLength(1);
        expect(state.chat_metadata.tainted).toBe(true);
        expect(host.deleteItemizedPromptForMessage).toHaveBeenCalledWith(2);
        expect(host.deleteItemizedPromptForMessage).toHaveBeenCalledWith(1);
        expect(host.patchChatMessages).toHaveBeenCalledWith([
            { op: 'remove', path: '/2' },
            { op: 'remove', path: '/1' },
        ]);
        expect(host.saveChatConditional).toHaveBeenCalledTimes(1);
        expect(state.this_edit_mes_id).toBeUndefined();
        expect(host.refreshSwipeButtons).toHaveBeenCalledTimes(1);
        const delEvent = emitted.find((e) => e.type === event_types.MESSAGE_DELETED);
        expect(delEvent.args).toEqual([
            1,
            {
                kind: 'delete',
                deletedFromIndex: 1,
                deletedPlayableSeqFrom: 2,
                deletedPlayableSeqTo: 2,
                deletedAssistantSeqFrom: 1,
                deletedAssistantSeqTo: 1,
            },
        ]);
    });

    test('deleteMessage validates swipe index bounds and delegates swipe-only deletion to deleteSwipe', async () => {
        const { controller, host, state } = createHarness();
        state.chat.push({ mes: 'reply', is_user: false, is_system: false, swipes: ['a', 'b'] });
        appendChatDomRow(0);

        await expect(controller.deleteMessage(0, -1)).rejects.toThrow('Swipe index cannot be negative');
        await expect(controller.deleteMessage(0, 2)).rejects.toThrow('Swipe index out of bounds');

        await controller.deleteMessage(0, 1);
        expect(host.deleteSwipe).toHaveBeenCalledWith(1, 0);
    });

    test('getChat loads empty chat with alternate greetings, saves, extracts message 0, emits lifecycle events', async () => {
        const { controller, host, state } = createHarness({
            fetch: jest.fn(async () => makeResponse({ jsonData: { new_chat: true } })),
            getCharacterAlternateGreetings: jest.fn(() => ['Alt greeting 1']),
        });

        await controller.getChat();

        expect(state.chat).toHaveLength(1);
        expect(state.chat[0].mes).toBe('Hello from Alice');
        expect(state.chat[0].swipes).toEqual(['Hello from Alice', 'Alt greeting 1']);
        expect(state.chat_metadata.integrity).toBe('generated-uuid');
        expect(host.maybeApplyCharacterBoundPreset).toHaveBeenCalledWith({ preserveSelectionForSameContext: true });
        expect(host.autoSelectPreset).toHaveBeenCalledTimes(1);
        expect(host.saveChatConditional).toHaveBeenCalledTimes(1);
        expect(host.extractMessageById).toHaveBeenCalledWith(0);
        expect(host.loadItemizedPrompts).toHaveBeenCalledWith('Alice - Initial');
        expect(host.printMessages).toHaveBeenCalledTimes(1);
        expect(host.select_selected_character).toHaveBeenCalledWith('0');
        expect(emitted.map((e) => e.type)).toEqual([
            event_types.CHAT_CHANGED,
            event_types.CHAT_CREATED,
            event_types.MESSAGE_RECEIVED,
            event_types.CHARACTER_MESSAGE_RENDERED,
            event_types.CHAT_LOADED,
        ]);
    });

    test('getChat protects existing data on corrupted response and surfaces error toast on unexpected payload', async () => {
        const corruptedHarness = createHarness({
            fetch: jest.fn(async () => makeResponse({ jsonData: { corrupted: true } })),
        });
        corruptedHarness.state.chat.push({ mes: 'existing' });
        await corruptedHarness.controller.getChat();
        expect(corruptedHarness.state.chat).toHaveLength(1);
        expect(corruptedHarness.toastr.error).toHaveBeenCalledWith(
            'Chat data is corrupted. Reload the page to retry.',
            'Chat load failed',
        );

        const unexpectedHarness = createHarness({
            fetch: jest.fn(async () => makeResponse({ jsonData: { unexpected: true } })),
        });
        await unexpectedHarness.controller.getChat();
        expect(unexpectedHarness.coordinator.isChatTransitionInProgress()).toBe(false);
        expect(unexpectedHarness.toastr.error).toHaveBeenCalledWith(
            'Chat could not be loaded. Reload the page to retry.',
            'Chat load failed',
        );
    });

    test('openCharacterChat normalizes .jsonl suffix, updates pointer, loads chat, and syncs remote name', async () => {
        const fetchMock = jest.fn(async (url) => {
            if (url === '/api/chats/get') {
                return makeResponse({ jsonData: [{ chat_metadata: { integrity: 'loaded-int' } }, { mes: 'hi', is_user: true }] });
            }
            if (url === '/api/characters/merge-attributes') {
                return makeResponse({ jsonData: { ok: true } });
            }
            if (String(url).includes('/api/bootstrap/metadata')) {
                return makeResponse({ jsonData: { account: 'default' } });
            }
            return makeResponse({ jsonData: {} });
        });
        globalThis.fetch = fetchMock;

        const { controller, host, state } = createHarness({ fetch: fetchMock });

        const opened = await controller.openCharacterChat('Saved Chat.jsonl');

        expect(opened).toBe(true);
        expect(state.characters[0].chat).toBe('Saved Chat');
        expect($('#selected_chat_pole').val()).toBe('Saved Chat');
        expect(host.confirmChatSwitchGuard).toHaveBeenCalledWith({ skipConfirmation: false });
        expect(host.waitForChatSwitchAvailability).toHaveBeenCalledTimes(1);
        expect(state.chat).toEqual([{ mes: 'hi', is_user: true }]);
        expect(state.chat_metadata).toEqual({ integrity: 'loaded-int' });
        const mergeCall = fetchMock.mock.calls.find(([url]) => url === '/api/characters/merge-attributes');
        expect(mergeCall).toBeTruthy();
        expect(JSON.parse(mergeCall[1].body)).toMatchObject({
            avatar: 'alice.png',
            chat: 'Saved Chat',
        });
    });

    test('regenerateFirstCharacterMessageIfNeeded updates untainted first message and respects tainted/isNewChat guards', async () => {
        const { controller, host, state } = createHarness();
        state.chat.push({ mes: 'Old greeting', is_user: false, is_system: false });
        state.chat_metadata.tainted = false;

        expect(await controller.regenerateFirstCharacterMessageIfNeeded({ isNewChat: true })).toBe(false);
        state.chat_metadata.tainted = true;
        expect(await controller.regenerateFirstCharacterMessageIfNeeded()).toBe(false);

        state.chat_metadata.tainted = false;
        expect(await controller.refreshFirstMessageOnEmptyCharacterChat()).toBe(true);
        expect(state.chat[0].mes).toBe('Hello from Alice');
        expect(host.extractMessageById).toHaveBeenCalledWith(0);
        expect(host.printMessages).toHaveBeenCalledTimes(1);
        expect(host.saveChatConditional).toHaveBeenCalledTimes(1);
    });

    test('doNewChat guards create mode and creates plus deletes old solo chat when deleteCurrentChat is true', async () => {
        const createHarnessObj = createHarness();
        createHarnessObj.state.menu_type = 'create';
        expect(await createHarnessObj.controller.doNewChat()).toBe(false);

        const fetchMock = jest.fn(async (url) => {
            if (url === '/api/chats/get') return makeResponse({ jsonData: { new_chat: true } });
            if (url === '/api/characters/merge-attributes') return makeResponse({ jsonData: { ok: true } });
            if (url === '/api/chats/delete-atomic') return makeResponse({ jsonData: { ok: true } });
            if (String(url).includes('/api/bootstrap/metadata')) return makeResponse({ jsonData: { account: 'default' } });
            return makeResponse({ jsonData: {} });
        });
        globalThis.fetch = fetchMock;

        const { controller, host, state } = createHarness({ fetch: fetchMock });
        const result = await controller.doNewChat({ deleteCurrentChat: true, skipSwitchGuard: true });

        expect(result).toBe(true);
        expect(host.saveChatInternal).toHaveBeenCalledTimes(1);
        expect(host.finishActiveChatSaveContext).toHaveBeenCalledTimes(1);
        expect(state.characters[0].chat).toBe('Alice - 2026-12-20@10h00m00s');
        const deleteCall = fetchMock.mock.calls.find(([url]) => url === '/api/chats/delete-atomic');
        expect(deleteCall).toBeTruthy();
        expect(JSON.parse(deleteCall[1].body).chatFile).toBe('Alice - Initial');
    });

    test('doNewChat closes chat transition when the active character disappears during clearChat', async () => {
        const { controller, coordinator, host, state } = createHarness();
        host.saveItemizedPrompts.mockImplementationOnce(async () => {
            state.characters.length = 0;
        });

        await controller.doNewChat({ skipSwitchGuard: true });

        expect(coordinator.isChatTransitionInProgress()).toBe(false);
    });

    test('closeCurrentChat resets selection, metadata, edit state, and emits CHAT_CHANGED', async () => {
        const { controller, host, state } = createHarness();
        state.this_edit_mes_id = 3;
        $('#avatar_url_pole').val('alice.png');
        $('#rm_button_selected_ch h2').text('Alice');

        const closed = await controller.closeCurrentChat({ skipSwitchGuard: true });

        expect(closed).toBe(true);
        expect(host.cancelDebounce).toHaveBeenCalledWith(state.saveCharacterDebounced);
        expect($('#avatar_url_pole').val()).toBe('');
        expect(state.this_chid).toBeUndefined();
        expect(state.name2).toBe('');
        expect(state.this_edit_mes_id).toBeUndefined();
        expect(state.chat_metadata).toEqual({});
        expect(state.selected_button).toBe('characters');
        expect(host.select_rm_characters).toHaveBeenCalledTimes(1);
        expect(emitted.some((e) => e.type === event_types.CHAT_CHANGED)).toBe(true);
    });

    test('newAssistantChat delegates permanent chats and initializes temporary assistant chats cleanly', async () => {
        const { controller, host, state } = createHarness();

        expect(await controller.newAssistantChat({ temporary: false, skipSwitchGuard: true })).toBe(true);
        expect(host.openPermanentAssistantChat).toHaveBeenCalledWith({ skipSwitchGuard: true });

        state.chat.push({ mes: 'old' });
        expect(await controller.newAssistantChat({ temporary: true, skipSwitchGuard: true })).toBe(true);
        expect(state.this_chid).toBeUndefined();
        expect(state.name2).toBe('Assistant');
        expect(state.chat).toHaveLength(0);
        expect(state.chat_metadata).toEqual({});
        expect(host.sendSystemMessage).toHaveBeenCalledWith('assistant_note');
    });

    test('updateRemoteChatName rolls back on write failure and invalidates in-flight character resource reads on success', async () => {
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            // Case 1: Read-only CharacterWriteError rolls back local chat name and notifies user
            const roFetch = jest.fn(async () => makeResponse({
                ok: false,
                status: 503,
                jsonData: { error: 'storage_read_only' },
            }));
            const roHarness = createHarness({ fetch: roFetch });
            await roHarness.controller.updateRemoteChatName('0', 'New Name');
            expect(roHarness.state.characters[0].chat).toBe('Alice - Initial');
            expect(roHarness.toastr.error).toHaveBeenCalledWith('Storage is currently read-only.');

            // Case 2: Non-HTTP error rolls back and rethrows
            const netErr = new TypeError('network down');
            const netHarness = createHarness({ fetch: jest.fn(async () => { throw netErr; }) });
            await expect(netHarness.controller.updateRemoteChatName('0', 'New Name')).rejects.toBe(netErr);
            expect(netHarness.state.characters[0].chat).toBe('Alice - Initial');

            // Case 3: Write succeeds -> commits new chat name and aborts stale in-flight character reads
            let releaseBootstrap;
            const bootstrapGate = new Promise((resolve) => {
                releaseBootstrap = resolve;
            });
            const writeOkFetch = jest.fn(async (url) => {
                if (String(url).startsWith('/api/bootstrap/metadata')) {
                    await bootstrapGate;
                    return makeResponse({ ok: true, jsonData: { account: 'default-user' } });
                }
                if (url === '/api/characters/merge-attributes') {
                    return makeResponse({ ok: true, jsonData: { ok: true } });
                }
                return makeResponse({ ok: true, jsonData: {} });
            });
            const invHarness = createHarness({ fetch: writeOkFetch });
            const staleReadPromise = loadCharacterResource('alice.png');
            await expect(invHarness.controller.updateRemoteChatName('0', 'Committed Name')).resolves.toBeUndefined();
            expect(invHarness.state.characters[0].chat).toBe('Committed Name');
            releaseBootstrap();
            await expect(staleReadPromise).rejects.toMatchObject({ name: 'AbortError' });
        } finally {
            consoleErrorSpy.mockRestore();
        }
    });

    test('getChatsFromFiles, getPastCharacterChats, getCurrentChatDetails, and displayPastChats handle solo and group payloads', async () => {
        const fetchMock = jest.fn(async (url) => {
            if (url === '/api/chats/get') {
                return makeResponse({ jsonData: [{ chat_metadata: {} }, { mes: 'hello' }] });
            }
            if (url === '/api/chats/group/get') {
                return makeResponse({ jsonData: [{ mes: 'group hello' }] });
            }
            if (url === '/api/characters/chats') {
                return makeResponse({
                    jsonData: {
                        a: { file_name: 'a.jsonl' },
                        b: { file_name: 'b.jsonl' },
                    },
                });
            }
            if (url === '/api/chats/search') {
                return makeResponse({
                    jsonData: [
                        { file_name: 'b.jsonl', file_size: '1 KB', message_count: 2, preview_message: 'prev', last_mes: 100 },
                    ],
                });
            }
            return makeResponse({ jsonData: [] });
        });

        const { controller, host, state } = createHarness({ fetch: fetchMock });

        const soloChats = await controller.getChatsFromFiles({ one: { file_name: 'one.jsonl' } }, false);
        expect(soloChats).toEqual({ 'one.jsonl': [{ mes: 'hello' }] });

        const groupChats = await controller.getChatsFromFiles({ g1: { file_name: 'g1' } }, true);
        expect(groupChats).toEqual({ g1: [{ mes: 'group hello' }] });

        const past = await controller.getPastCharacterChats(0);
        expect(past).toEqual([{ file_name: 'b.jsonl' }, { file_name: 'a.jsonl' }]);

        expect(controller.getCurrentChatDetails()).toEqual({
            sessionName: 'Alice - Initial',
            group: null,
            characterName: 'Alice',
            avatarImgURL: '/thumb/avatar/alice.png',
        });

        state.groups.push({ id: 'grp-1', name: 'Party', chat_id: 'grp-chat', avatar_url: '/grp.png' });
        state.selected_group = 'grp-1';
        expect(controller.getCurrentChatDetails()).toEqual({
            sessionName: 'grp-chat',
            group: state.groups[0],
            characterName: 'Party',
            avatarImgURL: '/grp.png',
        });

        const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
        await controller.displayPastChats(['b.jsonl']);
        expect(host.addChatBackupsBrowser).toHaveBeenCalledTimes(1);
        expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 200);
        expect(host.flashHighlight).toHaveBeenCalledTimes(1);
        expect($('#select_chat_div .select_chat_block_filename').text()).toBe('b.jsonl');
    });

    test('replaceCurrentChat and reloadCurrentChatUnsafe preserve transition and neutral reload flows', async () => {
        const fetchMock = jest.fn(async (url) => {
            if (url === '/api/characters/chats') {
                return makeResponse({ jsonData: [{ file_name: 'picked.jsonl', last_mes: 50 }] });
            }
            if (url === '/api/characters/merge-attributes') {
                return makeResponse({ jsonData: { ok: true } });
            }
            if (url === '/api/chats/get') {
                return makeResponse({ jsonData: [{ chat_metadata: {} }, { mes: 'reloaded' }] });
            }
            if (String(url).includes('/api/bootstrap/metadata')) {
                return makeResponse({ jsonData: { account: 'default' } });
            }
            return makeResponse({ jsonData: {} });
        });
        globalThis.fetch = fetchMock;

        const { controller, host, state } = createHarness({ fetch: fetchMock });
        await controller.replaceCurrentChat();
        expect(state.characters[0].chat).toBe('picked');
        expect(state.chat).toEqual([{ mes: 'reloaded' }]);

        state.this_chid = undefined;
        await controller.reloadCurrentChatUnsafe();
        expect(host.preserveNeutralChat).toHaveBeenCalledTimes(1);
        expect(host.resetChatState).toHaveBeenCalledTimes(1);
        expect(host.restoreNeutralChat).toHaveBeenCalledTimes(1);
        expect(host.loadCharacters).toHaveBeenCalledTimes(1);
        expect(host.refreshSwipeButtons).toHaveBeenCalledTimes(1);
    });

    test('renameChat updates character pointer and emits CHAT_RENAMED', async () => {
        const fetchMock = jest.fn(async (url) => {
            if (url === '/api/chats/rename-atomic') {
                return makeResponse({
                    jsonData: { sanitizedFileName: 'Renamed Chat', updatedCharacterChat: 'Renamed Chat' },
                });
            }
            return makeResponse({ jsonData: {} });
        });
        const { controller, host, state } = createHarness({ fetch: fetchMock });

        const outcome = await controller.renameChat('Alice - Initial', 'Renamed Chat');
        expect(outcome).toEqual({ ok: true });
        expect(state.characters[0].chat).toBe('Renamed Chat');
        expect(host.reloadCurrentChat).toHaveBeenCalledTimes(1);
        expect(emitted.some((e) => e.type === event_types.CHAT_RENAMED)).toBe(true);
    });
});
