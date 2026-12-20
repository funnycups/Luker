/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { IGNORE_SYMBOL } from '../../public/scripts/constants.js';
import { event_types, eventSource } from '../../public/scripts/events.js';
import { createMessageEditorController } from '../../public/scripts/messages/editor.js';
import {
    CURRENT_CHAT_TOOLS_PREVIEW_MAX_CHARS,
    createCurrentChatToolsController,
    escapeCurrentChatToolsRegex,
    toMessageRanges,
    truncateCurrentChatToolsPreview,
} from '../../public/scripts/ui/current-chat-tools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

const POPUP_TYPE = Object.freeze({ CONFIRM: 2 });
const POPUP_RESULT = Object.freeze({ AFFIRMATIVE: 1, NEGATIVE: 0 });
const system_message_types = Object.freeze({ GENERIC: 'generic', NARRATOR: 'narrator' });
const regex_placement = Object.freeze({
    USER_INPUT: 1,
    AI_OUTPUT: 2,
    SLASH_COMMAND: 3,
});

function buildCurrentChatToolsDom() {
    document.body.innerHTML = `
        <div id="chat"></div>
        <div id="current_chat_tools_panel" class="displayNone">
            <input id="current_chat_tools_query" type="text" value="" />
            <div id="current_chat_tools_status"></div>
            <button id="current_chat_tools_prev"></button>
            <button id="current_chat_tools_next"></button>
            <button id="current_chat_tools_close"></button>
            <button id="current_chat_tools_hide"></button>
            <button id="current_chat_tools_unhide"></button>
            <button id="current_chat_tools_delete"></button>
            <button id="current_chat_tools_delete_mode"></button>
            <button id="current_chat_tools_select_all"></button>
            <button id="current_chat_tools_select_invert"></button>
            <button id="current_chat_tools_select_clear"></button>
            <select id="current_chat_tools_insert_role">
                <option value="assistant">Assistant</option>
                <option value="user">User</option>
                <option value="system">System</option>
            </select>
            <textarea id="current_chat_tools_insert_text"></textarea>
            <input id="current_chat_tools_insert_at" type="text" value="" />
            <button id="current_chat_tools_insert_before"></button>
            <button id="current_chat_tools_insert_after"></button>
            <div id="current_chat_tools_list"></div>
        </div>
    `;
}

function appendMessageDom(chatEl, id, text, reasoning = '') {
    const mes = $(`
        <div class="mes" mesid="${id}">
            <div class="mes_block">
                <div class="mes_buttons"></div>
                <div class="mes_edit_buttons" style="display: none;">
                    <button class="mes_edit_cancel"></button>
                    <button class="mes_edit_up"></button>
                    <button class="mes_edit_down"></button>
                    <button class="mes_edit_copy disabled"></button>
                    <button class="mes_edit_delete disabled"></button>
                </div>
                <div class="mes_reasoning_actions">
                    <button class="mes_reasoning_edit"></button>
                    <button class="mes_reasoning_edit_cancel"></button>
                    <button class="mes_reasoning_edit_done"></button>
                </div>
                <div class="mes_reasoning">${reasoning}</div>
                <div class="mes_text">${text}</div>
                <div class="mes_bias"></div>
            </div>
        </div>
    `);
    chatEl.append(mes);
    return mes;
}

function createToolsHarness({ chat = [], canMutate = true, confirmDelete = false, popupResult = POPUP_RESULT.AFFIRMATIVE, includeSetTimeout = true } = {}) {
    buildCurrentChatToolsDom();
    const chatEl = $('#chat');
    chat.forEach((msg, id) => appendMessageDom(chatEl, id, msg.mes, msg.extra?.reasoning || ''));

    const chatMetadata = { tainted: false };
    const powerUser = { confirm_message_delete: confirmDelete };
    const toastr = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), success: jest.fn() };
    const hideChatMessageRange = jest.fn(async () => {});
    const callGenericPopup = jest.fn(async () => popupResult);
    const deleteMessage = jest.fn(async (id) => {
        chat.splice(id, 1);
    });
    const patchChatMessages = jest.fn(async () => true);
    const saveChatConditional = jest.fn(async () => {});
    const reloadCurrentChat = jest.fn(async () => {});
    const showMoreMessages = jest.fn(async () => {});
    const flashHighlight = jest.fn();
    const openMessageDelete = jest.fn();
    const setTimeoutSpy = jest.fn((fn) => fn());

    const host = {
        $,
        document,
        NodeFilter,
        toastr,
        getChat: () => chat,
        getChatMetadata: () => chatMetadata,
        getChatElement: () => chatEl,
        getName1: () => 'Traveler',
        getName2: () => 'Guide',
        getSystemUserName: () => 'Luker System',
        getSystemAvatar: () => 'img/logo.png',
        getAnimationDuration: () => 0,
        getPowerUser: () => powerUser,
        get system_message_types() { return system_message_types; },
        get POPUP_TYPE() { return POPUP_TYPE; },
        get POPUP_RESULT() { return POPUP_RESULT; },
        resolveChatStateTarget: () => (canMutate ? { chatId: 'chat-1' } : null),
        showMoreMessages,
        flashHighlight,
        hideChatMessageRange,
        callGenericPopup,
        deleteMessage,
        getMessageTimeStamp: () => '2026-12-20T00:00:00Z',
        patchChatMessages,
        saveChatConditional,
        reloadCurrentChat,
        openMessageDelete,
    };
    if (includeSetTimeout) {
        host.setTimeout = setTimeoutSpy;
    }

    const controller = createCurrentChatToolsController(host);

    return {
        controller,
        chat,
        chatEl,
        chatMetadata,
        powerUser,
        toastr,
        hideChatMessageRange,
        callGenericPopup,
        deleteMessage,
        patchChatMessages,
        saveChatConditional,
        reloadCurrentChat,
        showMoreMessages,
        flashHighlight,
        openMessageDelete,
        setTimeoutSpy,
    };
}

function createEditorHarness({ chat = [], getChat = () => chat, isSendPress = false, trimSpacesEnabled = false, cssSupportsAutofit = true, patchReturns = true } = {}) {
    document.body.innerHTML = '<div id="chat"></div>';
    const chatEl = $('#chat');
    getChat().forEach((msg, id) => appendMessageDom(chatEl, id, msg.mes, msg.extra?.reasoning || ''));

    let thisEditMesId = undefined;
    let thisEditMesChname = '';
    const chatMetadata = { tainted: false };
    const powerUser = { trim_spaces: trimSpacesEnabled };

    const getRegexedString = jest.fn((text) => text);
    const substituteParams = jest.fn((text) => text);
    const extractMessageBias = jest.fn((text) => (text.includes('[[bias:') ? 'calm' : null));
    const removeMacros = jest.fn((text) => text.replace(/\[\[bias:[^\]]*\]\]/g, ''));
    const ensureSwipes = jest.fn((mes) => {
        if (!Array.isArray(mes.swipes)) mes.swipes = [];
    });
    const clearNativeReplayBlocks = jest.fn();
    const messageFormatting = jest.fn((text) => `<span class="fmt">${text ?? ''}</span>`);
    const updateReasoningUI = jest.fn();
    const appendMediaToMessage = jest.fn();
    const addCopyToCodeBlocks = jest.fn();
    const saveChatDebounced = jest.fn();
    const refreshSwipeButtons = jest.fn();
    const trimSpaces = jest.fn((text) => String(text ?? '').trim());
    const showSwipeButtons = jest.fn();
    const swapItemizedPrompts = jest.fn();
    const updateViewMessageIds = jest.fn();
    const patchChatMessages = jest.fn(async () => patchReturns);
    const saveChatConditional = jest.fn(async () => {});
    const getChatMessageMutationMeta = jest.fn((id) => ({ id, source: 'editor' }));
    const css = { supports: jest.fn(() => cssSupportsAutofit) };

    const controller = createMessageEditorController({
        $,
        document,
        CSS: css,
        HTMLElement: window.HTMLElement,
        getChat,
        getChatMetadata: () => chatMetadata,
        getChatElement: () => chatEl,
        getName1: () => 'Traveler',
        getName2: () => 'Guide',
        getIsSendPress: () => isSendPress,
        getThisEditMesId: () => thisEditMesId,
        setThisEditMesId: (value) => { thisEditMesId = value; },
        getThisEditMesChname: () => thisEditMesChname,
        setThisEditMesChname: (value) => { thisEditMesChname = value; },
        get regex_placement() { return regex_placement; },
        get getRegexedString() { return getRegexedString; },
        get power_user() { return powerUser; },
        get system_message_types() { return system_message_types; },
        substituteParams,
        extractMessageBias,
        removeMacros,
        ensureSwipes,
        clearNativeReplayBlocks,
        messageFormatting,
        updateReasoningUI,
        appendMediaToMessage,
        addCopyToCodeBlocks,
        saveChatDebounced,
        refreshSwipeButtons,
        trimSpaces,
        showSwipeButtons,
        swapItemizedPrompts,
        updateViewMessageIds,
        patchChatMessages,
        saveChatConditional,
        getChatMessageMutationMeta,
    });

    return {
        controller,
        chat,
        chatEl,
        chatMetadata,
        getThisEditMesId: () => thisEditMesId,
        setThisEditMesId: (v) => { thisEditMesId = v; },
        getThisEditMesChname: () => thisEditMesChname,
        getRegexedString,
        substituteParams,
        extractMessageBias,
        removeMacros,
        ensureSwipes,
        clearNativeReplayBlocks,
        messageFormatting,
        updateReasoningUI,
        appendMediaToMessage,
        addCopyToCodeBlocks,
        saveChatDebounced,
        refreshSwipeButtons,
        trimSpaces,
        showSwipeButtons,
        swapItemizedPrompts,
        updateViewMessageIds,
        patchChatMessages,
        saveChatConditional,
        getChatMessageMutationMeta,
        css,
    };
}

describe('current-chat-tools pure helpers', () => {
    test('escapes regex metacharacters verbatim', () => {
        expect(escapeCurrentChatToolsRegex('a.*+?^${}()|[]\\b')).toBe('a\\.\\*\\+\\?\\^\\$\\{\\}\\(\\)\\|\\[\\]\\\\b');
    });

    test('truncates preview text only past maxChars and exposes constant 120', () => {
        expect(CURRENT_CHAT_TOOLS_PREVIEW_MAX_CHARS).toBe(120);
        expect(truncateCurrentChatToolsPreview('')).toBe('');
        expect(truncateCurrentChatToolsPreview('short')).toBe('short');
        const exact = 'x'.repeat(120);
        expect(truncateCurrentChatToolsPreview(exact)).toBe(exact);
        const over = 'x'.repeat(125);
        expect(truncateCurrentChatToolsPreview(over)).toBe(`${'x'.repeat(120)}...`);
        expect(truncateCurrentChatToolsPreview('abcdef', 3)).toBe('abc...');
    });

    test('toMessageRanges deduplicates, sorts, and merges contiguous ids', () => {
        expect(toMessageRanges([])).toEqual([]);
        expect(toMessageRanges([5, 2, 3, 2, 4, 8, 9])).toEqual([[2, 5], [8, 9]]);
        expect(toMessageRanges([7])).toEqual([[7, 7]]);
    });
});

describe('createCurrentChatToolsController', () => {
    const registeredHandlers = [];

    beforeEach(() => {
        const origOn = eventSource.on.bind(eventSource);
        jest.spyOn(eventSource, 'on').mockImplementation((event, fn) => {
            registeredHandlers.push({ event, fn });
            return origOn(event, fn);
        });
    });

    afterEach(() => {
        for (const { event, fn } of registeredHandlers.splice(0)) {
            eventSource.removeListener(event, fn);
        }
        jest.restoreAllMocks();
        document.body.innerHTML = '';
    });

    test('collectCurrentChatMatches matches name, display_text/mes, and reasoning without HTML tags', () => {
        const { controller } = createToolsHarness({
            chat: [
                { name: 'Alice', mes: '<p>Hello <b>world</b></p>', extra: {} },
                { name: 'Bob', mes: 'raw text', extra: { display_text: '<em>Rendered lantern</em>' } },
                { name: 'Carol', mes: 'plain', extra: { reasoning: 'hidden compass clue' } },
                { name: 'Dave', mes: '<div data-secret="needle">visible</div>', extra: {} },
            ],
        });

        expect(controller.collectCurrentChatMatches('')).toEqual([0, 1, 2, 3]);
        expect(controller.collectCurrentChatMatches('ALICE')).toEqual([0]);
        expect(controller.collectCurrentChatMatches('hello world')).toEqual([0]);
        expect(controller.collectCurrentChatMatches('lantern')).toEqual([1]);
        expect(controller.collectCurrentChatMatches('compass')).toEqual([2]);
        expect(controller.collectCurrentChatMatches('needle')).toEqual([]);
    });

    test('createCurrentChatToolsInsertedMessage builds user, system, and assistant payloads', () => {
        const { controller } = createToolsHarness();

        expect(controller.createCurrentChatToolsInsertedMessage('user', 'Hi')).toEqual({
            send_date: '2026-12-20T00:00:00Z',
            mes: 'Hi',
            extra: {},
            name: 'Traveler',
            is_user: true,
            is_system: false,
        });

        expect(controller.createCurrentChatToolsInsertedMessage('system', 'Note')).toEqual({
            send_date: '2026-12-20T00:00:00Z',
            mes: 'Note',
            extra: { type: system_message_types.GENERIC },
            name: 'Luker System',
            is_user: false,
            is_system: true,
            force_avatar: 'img/logo.png',
        });

        expect(controller.createCurrentChatToolsInsertedMessage('assistant', 'Hello')).toEqual({
            send_date: '2026-12-20T00:00:00Z',
            mes: 'Hello',
            extra: {},
            name: 'Guide',
            is_user: false,
            is_system: false,
        });
    });

    test('resolveInsertAnchorId prefers single selection, directional multi-selection, then active match', async () => {
        const { controller } = createToolsHarness({
            chat: [
                { name: 'A', mes: 'zero', extra: {} },
                { name: 'B', mes: 'one', extra: {} },
                { name: 'C', mes: 'two', extra: {} },
                { name: 'D', mes: 'three', extra: {} },
            ],
        });
        controller.bindCurrentChatToolsHandlers();
        await controller.openCurrentChatToolsPanel();

        // Active match defaults to index 0 (messageId 0)
        expect(controller.resolveInsertAnchorId('before')).toBe(0);

        // Select messages 1 and 3 (re-query after box1 change re-renders the list)
        $('#current_chat_tools_list .current_chat_tools_list_item[data-mesid="1"] .chat_tools_select_box')
            .prop('checked', true).trigger('change');
        $('#current_chat_tools_list .current_chat_tools_list_item[data-mesid="3"] .chat_tools_select_box')
            .prop('checked', true).trigger('change');

        expect(controller.resolveInsertAnchorId('before')).toBe(1);
        expect(controller.resolveInsertAnchorId('after')).toBe(3);

        // Uncheck 3 so only 1 remains selected
        $('#current_chat_tools_list .current_chat_tools_list_item[data-mesid="3"] .chat_tools_select_box')
            .prop('checked', false).trigger('change');
        expect(controller.resolveInsertAnchorId('before')).toBe(1);
        expect(controller.resolveInsertAnchorId('after')).toBe(1);
    });

    test('read-only guards disable mutation buttons and refuse hide/delete/insert actions', async () => {
        const harness = createToolsHarness({
            chat: [{ name: 'Guide', mes: 'Welcome', extra: { [IGNORE_SYMBOL]: false } }],
            canMutate: false,
        });
        harness.chatEl.append('<div class="welcomePanel"></div>');
        harness.controller.bindCurrentChatToolsHandlers();
        await harness.controller.openCurrentChatToolsPanel();

        expect($('#current_chat_tools_hide').hasClass('disabled')).toBe(true);
        expect($('#current_chat_tools_hide').attr('aria-disabled')).toBe('true');
        expect($('#current_chat_tools_delete').hasClass('disabled')).toBe(true);
        expect($('#current_chat_tools_insert_before').hasClass('disabled')).toBe(true);
        expect($('#current_chat_tools_status').text()).toContain('Welcome screen messages are read-only.');

        // Even removing the disabled class externally still hits the handler guard
        $('#current_chat_tools_hide').removeClass('disabled').trigger('click');
        await Promise.resolve();
        expect(harness.hideChatMessageRange).not.toHaveBeenCalled();
        expect(harness.toastr.info).toHaveBeenCalledWith('Welcome screen messages are read-only.');

        $('#current_chat_tools_insert_text').val('Blocked').trigger('input');
        $('#current_chat_tools_insert_before').removeClass('disabled').trigger('click');
        await Promise.resolve();
        expect(harness.chat).toHaveLength(1);
        expect(harness.patchChatMessages).not.toHaveBeenCalled();
    });

    test('selection guards handle empty match, contiguous hide ranges, confirmed delete order, and insert fallback save', async () => {
        const harness = createToolsHarness({
            chat: [
                { name: 'A', mes: 'm0', extra: {} },
                { name: 'B', mes: 'm1', extra: {} },
                { name: 'C', mes: 'm2', extra: {} },
                { name: 'D', mes: 'm3', extra: {} },
            ],
            confirmDelete: true,
            popupResult: POPUP_RESULT.NEGATIVE,
        });
        harness.controller.bindCurrentChatToolsHandlers();
        await harness.controller.openCurrentChatToolsPanel();

        // Search to empty matches -> guard reports no matches
        $('#current_chat_tools_query').val('nonexistent-token').trigger('input');
        await Promise.resolve();
        await Promise.resolve();
        $('#current_chat_tools_hide').removeClass('disabled').trigger('click');
        await Promise.resolve();
        expect(harness.hideChatMessageRange).not.toHaveBeenCalled();
        expect(harness.toastr.info).toHaveBeenCalledWith('No messages matched.');

        // Restore full list and select 0, 1, 3 -> hide collapses to [0,1] and [3,3]
        $('#current_chat_tools_query').val('').trigger('input');
        await new Promise((r) => setTimeout(r, 0));
        $('#current_chat_tools_list .current_chat_tools_list_item[data-mesid="0"] .chat_tools_select_box').prop('checked', true).trigger('change');
        $('#current_chat_tools_list .current_chat_tools_list_item[data-mesid="1"] .chat_tools_select_box').prop('checked', true).trigger('change');
        $('#current_chat_tools_list .current_chat_tools_list_item[data-mesid="3"] .chat_tools_select_box').prop('checked', true).trigger('change');

        $('#current_chat_tools_hide').trigger('click');
        await new Promise((r) => setTimeout(r, 0));
        expect(harness.hideChatMessageRange.mock.calls).toEqual([
            [0, 1, false],
            [3, 3, false],
        ]);

        // Re-select 0 and 2, cancel delete popup -> no deletion
        $('#current_chat_tools_list .current_chat_tools_list_item[data-mesid="0"] .chat_tools_select_box').prop('checked', true).trigger('change');
        $('#current_chat_tools_list .current_chat_tools_list_item[data-mesid="2"] .chat_tools_select_box').prop('checked', true).trigger('change');
        $('#current_chat_tools_delete').trigger('click');
        await new Promise((r) => setTimeout(r, 0));
        expect(harness.callGenericPopup).toHaveBeenCalledTimes(1);
        expect(harness.deleteMessage).not.toHaveBeenCalled();

        // Approve delete popup -> deletes descending (2 then 0)
        harness.callGenericPopup.mockResolvedValueOnce(POPUP_RESULT.AFFIRMATIVE);
        $('#current_chat_tools_delete').trigger('click');
        await new Promise((r) => setTimeout(r, 0));
        expect(harness.deleteMessage.mock.calls).toEqual([
            [2, undefined, false],
            [0, undefined, false],
        ]);

        // Insert after index 0 with patchChatMessages returning false -> falls back to saveChatConditional
        harness.patchChatMessages.mockResolvedValueOnce(false);
        $('#current_chat_tools_insert_role').val('user');
        $('#current_chat_tools_insert_text').val('Inserted line').trigger('input');
        $('#current_chat_tools_insert_at').val('0').trigger('input');
        $('#current_chat_tools_insert_after').trigger('click');
        await new Promise((r) => setTimeout(r, 0));
        expect(harness.chat[1].mes).toBe('Inserted line');
        expect(harness.chat[1].is_user).toBe(true);
        expect(harness.chatMetadata.tainted).toBe(true);
        expect(harness.saveChatConditional).toHaveBeenCalledTimes(1);
        expect(harness.reloadCurrentChat).toHaveBeenCalledTimes(1);
    });

    test('toggleCurrentChatToolsPanel toggles visibility and bindCurrentChatToolsHandlers subscribes to chat events', async () => {
        const harness = createToolsHarness({
            chat: [{ name: 'Guide', mes: 'Alpha', extra: {} }],
        });
        harness.controller.bindCurrentChatToolsHandlers();

        expect(registeredHandlers.map((h) => h.event)).toEqual([
            event_types.MESSAGE_SENT,
            event_types.MESSAGE_RECEIVED,
            event_types.MESSAGE_UPDATED,
            event_types.MESSAGE_EDITED,
            event_types.MESSAGE_DELETED,
            event_types.CHAT_CHANGED,
            event_types.CHAT_LOADED,
        ]);

        await harness.controller.toggleCurrentChatToolsPanel();
        expect($('#current_chat_tools_panel').hasClass('displayNone')).toBe(false);
        expect(harness.chatEl.find('.mes[mesid="0"]').hasClass('chat_tools_match_active')).toBe(true);

        await harness.controller.toggleCurrentChatToolsPanel();
        expect($('#current_chat_tools_panel').hasClass('displayNone')).toBe(true);
        expect(harness.chatEl.find('.mes[mesid="0"]').hasClass('chat_tools_match_active')).toBe(false);
    });

    test('delete mode button invokes globalThis.setTimeout with globalThis receiver when host.setTimeout is omitted', () => {
        const originalSetTimeout = globalThis.setTimeout;
        const receiverSpy = jest.fn(function (fn) {
            if (this !== globalThis) {
                throw new TypeError('Illegal invocation');
            }
            return fn();
        });
        globalThis.setTimeout = receiverSpy;
        try {
            const harness = createToolsHarness({
                chat: [{ name: 'Guide', mes: 'Alpha', extra: {} }],
                includeSetTimeout: false,
            });
            harness.controller.bindCurrentChatToolsHandlers();
            $('#current_chat_tools_delete_mode').trigger('click');

            expect(receiverSpy).toHaveBeenCalledTimes(1);
            expect(harness.openMessageDelete).toHaveBeenCalledWith(false);
        } finally {
            globalThis.setTimeout = originalSetTimeout;
        }
    });
});

describe('createMessageEditorController', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        document.body.innerHTML = '';
    });

    test('messageEdit initializes textarea, updates state, triggers visible reasoning edit, and updates arrow classes', async () => {
        const harness = createEditorHarness({
            chat: [
                { name: 'Traveler', mes: 'First  ', is_user: true, extra: {} },
                { name: 'Guide', mes: 'Second', is_user: false, extra: {} },
            ],
            cssSupportsAutofit: false,
        });

        const reasoningEditBtn = harness.chatEl.find('.mes[mesid="0"] .mes_reasoning_edit');
        Object.defineProperty(reasoningEditBtn[0], 'getClientRects', {
            value: () => [{ width: 10, height: 10 }],
        });
        const reasoningEditClicked = jest.fn();
        reasoningEditBtn.on('click', reasoningEditClicked);

        await harness.controller.messageEdit(0);

        expect(harness.getThisEditMesId()).toBe(0);
        expect(harness.getThisEditMesChname()).toBe('Traveler');
        expect(harness.refreshSwipeButtons).toHaveBeenCalledTimes(1);
        expect(reasoningEditClicked).toHaveBeenCalledTimes(1);
        expect(harness.chatEl.find('.mes[mesid="0"] #curEditTextarea').val()).toBe('First');
        expect(harness.chatEl.find('.mes[mesid="0"] .mes_edit_up').hasClass('disabled')).toBe(true);
        expect(harness.chatEl.find('.mes[mesid="0"] .mes_edit_down').hasClass('disabled')).toBe(false);
        expect(harness.chatEl.find('.mes[mesid="0"] .mes_edit_copy').hasClass('disabled')).toBe(false);
        expect(harness.chatEl.find('.mes[mesid="0"] .mes_edit_delete').hasClass('disabled')).toBe(false);
    });

    test('messageEditCancel restores view, clears active edit id, emits MESSAGE_UPDATED, and honors button this binding', async () => {
        const harness = createEditorHarness({
            chat: [{ name: 'Guide', mes: 'Original', is_user: false, extra: {} }],
        });
        const emitSpy = jest.spyOn(eventSource, 'emit').mockResolvedValue(undefined);

        await harness.controller.messageEdit(0);
        const cancelBtn = harness.chatEl.find('.mes[mesid="0"] .mes_edit_cancel')[0];
        await harness.controller.messageEditCancel.call(cancelBtn, 0);

        expect(harness.getThisEditMesId()).toBeUndefined();
        expect(harness.messageFormatting).toHaveBeenCalledWith(
            'Original',
            'Guide',
            undefined,
            false,
            0,
            {},
            false,
        );
        expect(emitSpy).toHaveBeenCalledWith(event_types.MESSAGE_UPDATED, 0);
        expect(harness.showSwipeButtons).toHaveBeenCalledTimes(1);
        expect(harness.chatEl.find('.mes[mesid="0"] .mes_edit_buttons').css('display')).toBe('none');
    });

    test('closeMessageEditor closes message editor and reasoning editor according to target', () => {
        const harness = createEditorHarness({
            chat: [{ name: 'Guide', mes: 'Hello', is_user: false, extra: {} }],
        });
        harness.setThisEditMesId(0);
        harness.chatEl.find('.mes[mesid="0"]').append('<textarea class="reasoning_edit_textarea"></textarea>');

        const mesCancelClick = jest.fn();
        const reasoningCancelClick = jest.fn();
        harness.chatEl.find('.mes[mesid="0"] .mes_edit_cancel').on('click', mesCancelClick);
        harness.chatEl.find('.mes[mesid="0"] .mes_reasoning_edit_cancel').on('click', reasoningCancelClick);

        harness.controller.closeMessageEditor('message');
        expect(mesCancelClick).toHaveBeenCalledTimes(1);
        expect(reasoningCancelClick).toHaveBeenCalledTimes(0);

        harness.controller.closeMessageEditor('reasoning');
        expect(mesCancelClick).toHaveBeenCalledTimes(1);
        expect(reasoningCancelClick).toHaveBeenCalledTimes(1);

        harness.controller.closeMessageEditor('all');
        expect(mesCancelClick).toHaveBeenCalledTimes(2);
        expect(reasoningCancelClick).toHaveBeenCalledTimes(2);
    });

    test('messageEditMove guards against generation and non-adjacent moves, swaps messages, and updates edit id', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const busyHarness = createEditorHarness({
            chat: [
                { name: 'A', mes: '0', extra: {} },
                { name: 'B', mes: '1', extra: {} },
            ],
            isSendPress: true,
        });
        expect(await busyHarness.controller.messageEditMove(0, 1)).toBe(false);
        expect(warnSpy).toHaveBeenCalledTimes(1);

        const harness = createEditorHarness({
            chat: [
                { name: 'A', mes: 'zero', extra: {} },
                { name: 'B', mes: 'one', extra: {} },
                { name: 'C', mes: 'two', extra: {} },
            ],
            patchReturns: false,
        });
        expect(await harness.controller.messageEditMove(0, 2)).toBe(false);
        expect(errorSpy).toHaveBeenCalledTimes(1);

        harness.setThisEditMesId(0);
        const moved = await harness.controller.messageEditMove(0, 1);

        expect(moved).toBe(true);
        expect(harness.chat.map((m) => m.mes)).toEqual(['one', 'zero', 'two']);
        expect(harness.getThisEditMesId()).toBe(1);
        expect(harness.swapItemizedPrompts).toHaveBeenCalledWith(0, 1);
        expect(harness.updateViewMessageIds).toHaveBeenCalledTimes(1);
        expect(harness.refreshSwipeButtons).toHaveBeenCalledTimes(1);
        expect(harness.patchChatMessages).toHaveBeenCalledWith([
            { op: 'replace', path: '/0', value: harness.chat[0] },
            { op: 'replace', path: '/1', value: harness.chat[1] },
        ]);
        expect(harness.saveChatConditional).toHaveBeenCalledTimes(1);
    });

    test('messageEditDone and updateMessage apply regex, bias, swipes, events, and patch fallback', async () => {
        const harness = createEditorHarness({
            chat: [{
                name: 'Traveler',
                mes: 'old',
                is_user: true,
                swipe_id: 0,
                swipes: ['old'],
                extra: {},
            }],
            trimSpacesEnabled: true,
            patchReturns: false,
        });
        const eventOrder = [];
        jest.spyOn(eventSource, 'emit').mockImplementation(async (type, ...args) => {
            eventOrder.push({
                type,
                args,
                editorClosed: harness.chatEl.find('.mes[mesid="0"] .mes_edit_buttons').css('display') === 'none',
            });
        });

        await harness.controller.messageEdit(0);
        const textarea = harness.chatEl.find('.mes[mesid="0"] .edit_textarea');
        textarea.val('  Updated [[bias:calm]]  ');

        await harness.controller.messageEditDone(textarea);

        expect(harness.getRegexedString).toHaveBeenCalledWith(
            '  Updated [[bias:calm]]  ',
            regex_placement.USER_INPUT,
            { characterOverride: 'Traveler', isEdit: true },
        );
        expect(harness.chat[0].mes).toBe('Updated ');
        expect(harness.chat[0].swipes[0]).toBe('Updated ');
        expect(harness.chat[0].extra.bias).toBe('calm');
        expect(harness.chatMetadata.tainted).toBe(true);
        expect(harness.clearNativeReplayBlocks).toHaveBeenCalledTimes(2);
        expect(harness.getThisEditMesId()).toBeUndefined();
        expect(eventOrder).toEqual([
            { type: event_types.MESSAGE_EDITED, args: [0, { id: 0, source: 'editor' }], editorClosed: true },
            { type: event_types.MESSAGE_UPDATED, args: [0], editorClosed: true },
        ]);
        expect(harness.patchChatMessages).toHaveBeenCalledWith([
            { op: 'replace', path: '/0', value: harness.chat[0] },
        ]);
        expect(harness.saveChatConditional).toHaveBeenCalledTimes(1);
        expect(harness.showSwipeButtons).toHaveBeenCalledTimes(1);
    });

    test('messageEditAuto updates message state, formats text and bias, and schedules debounced save', async () => {
        const harness = createEditorHarness({
            chat: [{
                name: 'Traveler',
                mes: 'old',
                is_user: true,
                extra: {},
            }],
        });
        await harness.controller.messageEdit(0);
        const textarea = harness.chatEl.find('.mes[mesid="0"] .edit_textarea');
        textarea.val('Draft [[bias:calm]]');

        harness.controller.messageEditAuto(textarea);

        expect(harness.chat[0].mes).toBe('Draft ');
        expect(harness.chat[0].extra.bias).toBe('calm');
        expect(harness.chatMetadata.tainted).toBe(true);
        expect(harness.messageFormatting).toHaveBeenCalledWith(
            'Draft ',
            'Traveler',
            undefined,
            true,
            0,
            {},
            false,
        );
        expect(harness.messageFormatting).toHaveBeenCalledWith(
            'calm',
            '',
            false,
            false,
            -1,
            {},
            false,
        );
        expect(harness.saveChatDebounced).toHaveBeenCalledTimes(1);
    });

    test('messageEditDone reads live chat entry after emit hooks replace the chat array', async () => {
        let currentChat = [{
            name: 'Guide',
            mes: 'before',
            is_user: false,
            extra: {},
        }];
        const replacementMessage = {
            name: 'Guide',
            mes: 'updated-by-listener',
            is_user: false,
            extra: {},
        };
        const harness = createEditorHarness({ getChat: () => currentChat });
        jest.spyOn(eventSource, 'emit').mockImplementation(async (type) => {
            if (type === event_types.MESSAGE_EDITED) {
                currentChat = [replacementMessage];
            }
        });

        await harness.controller.messageEdit(0);
        const textarea = harness.chatEl.find('.mes[mesid="0"] .edit_textarea');
        textarea.val('after');
        await harness.controller.messageEditDone(textarea);

        expect(harness.patchChatMessages).toHaveBeenCalledWith([
            { op: 'replace', path: '/0', value: replacementMessage },
        ]);
    });

    test('messageEditDone returns early when this_edit_mes_id is unset', async () => {
        const harness = createEditorHarness({
            chat: [{ name: 'Guide', mes: 'old', extra: {} }],
        });
        jest.spyOn(console, 'trace').mockImplementation(() => {});
        await harness.controller.messageEditDone(harness.chatEl.find('.mes[mesid="0"]'));
        expect(console.trace).toHaveBeenCalled();
        expect(harness.patchChatMessages).not.toHaveBeenCalled();
    });
});
