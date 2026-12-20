/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, jest, test } from '@jest/globals';

import { SWIPE_DIRECTION, SWIPE_STATE } from '../../public/scripts/constants.js';
import { DragAndDropHandler } from '../../public/scripts/dragdrop.js';
import { event_types, eventSource } from '../../public/scripts/events.js';
import { createCharacterDomBindings } from '../../public/scripts/ui/character-dom-bindings.js';
import { createChatDomBindings } from '../../public/scripts/ui/chat-dom-bindings.js';
import { createShellDomBindings } from '../../public/scripts/ui/shell-dom-bindings.js';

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

const POPUP_TYPE = Object.freeze({ CONFIRM: 2, INPUT: 3 });
const POPUP_RESULT = Object.freeze({ AFFIRMATIVE: 1, NEGATIVE: 0 });

function installJQueryAnimationStubs() {
    $.fn.transition = function (props, ...rest) {
        const opts = (props && typeof props === 'object') ? props : {};
        const complete = typeof opts.complete === 'function'
            ? opts.complete
            : (typeof rest[0] === 'function' ? rest[0] : null);
        if (complete) {
            complete.call(this);
        }
        return this;
    };
    $.fn.fadeIn = function () {
        return this.show();
    };
    $.fn.fadeOut = function (_dur, cb) {
        this.hide();
        if (typeof cb === 'function') {
            cb.call(this);
        }
        return this;
    };
    $.expr.pseudos['focus-within'] = (el) => el.contains(document.activeElement);
    $.expr.pseudos.hover = () => false;
}

installJQueryAnimationStubs();

function buildChatDomFixture() {
    document.body.innerHTML = `
        <div id="chat">
            <div class="mes" mesid="0" is_user="true" is_system="false">
                <div class="for_checkbox"></div>
                <input type="checkbox" class="del_checkbox" style="display: none;" />
                <div class="mes_block">
                    <div class="mes_buttons"></div>
                    <div class="mes_edit_buttons" style="display: none;">
                        <button class="mes_edit_cancel"></button>
                        <button class="mes_edit_up"></button>
                        <button class="mes_edit_down"></button>
                        <button class="mes_edit_copy"></button>
                        <button class="mes_edit_delete"></button>
                        <button class="mes_edit_done"></button>
                    </div>
                    <div class="mes_text">hello</div>
                </div>
            </div>
            <div class="mes last_mes" mesid="1" is_user="false" is_system="false">
                <div class="for_checkbox"></div>
                <input type="checkbox" class="del_checkbox" style="display: none;" />
                <div class="mes_block">
                    <div class="mes_buttons"></div>
                    <div class="mes_edit_buttons" style="display: none;">
                        <button class="mes_edit_cancel"></button>
                        <button class="mes_edit_up"></button>
                        <button class="mes_edit_down"></button>
                        <button class="mes_edit_copy"></button>
                        <button class="mes_edit_delete"></button>
                        <button class="mes_edit_done"></button>
                    </div>
                    <div class="mes_text">world</div>
                    <button class="swipe_left"></button>
                    <button class="swipe_right"></button>
                </div>
            </div>
        </div>
        <div id="send_form" style="display: flex;">
            <textarea id="send_textarea"></textarea>
            <button id="send_but"></button>
            <button id="mes_impersonate"></button>
            <button id="mes_continue"></button>
            <button id="mes_stop" class="mes_stop" style="display: none;"></button>
            <button id="options_button"></button>
        </div>
        <div id="dialogue_del_mes" style="display: none;">
            <button id="dialogue_del_mes_cancel"></button>
            <button id="dialogue_del_mes_ok"></button>
        </div>
        <div id="options" style="display: none;">
            <a id="option_select_chat"></a>
            <a id="option_start_new_chat"></a>
            <a id="option_regenerate"></a>
            <a id="option_impersonate"></a>
            <a id="option_impersonate_settings"></a>
            <a id="option_continue"></a>
            <a id="option_delete_mes"></a>
            <a id="option_search_chat"></a>
            <a id="option_close_chat"></a>
            <a id="option_settings"></a>
        </div>
        <div id="shadow_select_chat_popup" style="display: none;"></div>
        <div id="select_chat_popup" style="display: none;">
            <button id="select_chat_cross"></button>
            <button id="newChatFromManageScreenButton"></button>
            <button id="chat_import_button"></button>
            <form id="form_import_chat">
                <input id="chat_import_file" type="file" />
            </form>
            <div class="select_chat_block_wrapper">
                <div class="select_chat_block_filename">session-1.jsonl</div>
                <button class="renameChatButton"></button>
                <button class="exportChatButton" data-format="txt"></button>
                <button class="PastChat_cross" file_name="session-1.jsonl"></button>
            </div>
        </div>
        <input id="swipes-checkbox" type="checkbox" checked />
        <button id="show_more_messages"></button>
        <button id="immersive_mode_toggle"></button>
        <button id="immersiveExitButton"></button>
        <div id="form_sheld">
            <button class="stscript_continue"></button>
            <button class="stscript_pause"></button>
            <button class="stscript_stop"></button>
        </div>
    `;
}

function createChatDomHarness(overrides = {}) {
    buildChatDomFixture();

    const state = {
        chat: overrides.chat ?? [
            { mes: 'hello', is_user: true, is_system: false },
            { mes: 'world', is_user: false, is_system: false, swipes: ['world'], swipe_id: 0 },
        ],
        characters: overrides.characters ?? [{ avatar: 'alice.png', chat: 'session-1' }],
        this_chid: overrides.this_chid !== undefined ? overrides.this_chid : '0',
        selected_group: overrides.selected_group ?? null,
        groups: overrides.groups ?? [],
        chat_metadata: overrides.chat_metadata ?? { tainted: false },
        name1: overrides.name1 ?? 'User',
        name2: overrides.name2 ?? 'Alice',
        is_delete_mode: overrides.is_delete_mode ?? false,
        is_send_press: overrides.is_send_press ?? false,
        is_group_generating: overrides.is_group_generating ?? false,
        isSendTextareaComposing: overrides.isSendTextareaComposing ?? false,
        this_edit_mes_id: overrides.this_edit_mes_id,
        swipes: overrides.swipes ?? true,
        swipeState: overrides.swipeState ?? SWIPE_STATE.NONE,
        scrollLock: overrides.scrollLock ?? false,
        lastAutoScrollTop: overrides.lastAutoScrollTop ?? null,
        chatDragDropHandler: null,
        animation_duration: overrides.animation_duration ?? 0,
        animation_easing: overrides.animation_easing ?? 'ease-in-out',
        power_user: overrides.power_user ?? {
            auto_scroll_to_new_message_top: false,
            waifuMode: false,
            auto_save_msg_edits: false,
            expand_message_actions: false,
            trim_spaces: false,
            confirm_message_delete: false,
            enable_auto_select_input: false,
            movingUI: false,
            personas: {},
            zoomed_avatar_magnification: false,
        },
    };

    const popperUpdate = jest.fn();
    const createPopper = jest.fn(() => ({ update: popperUpdate }));
    const loaderHide = jest.fn(async () => {});
    const loaderShow = jest.fn(() => ({ hide: loaderHide }));
    const toastr = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), success: jest.fn() };
    const messageEditCancelCalls = [];

    const host = {
        Popper: { createPopper },
        loader: { show: loaderShow, ToastMode: { STATIC: 'static' } },
        Popup: { show: { confirm: jest.fn(async () => true) } },
        POPUP_TYPE,
        POPUP_RESULT,
        neutralCharacterName: 'Assistant',
        toastr,
        CSS: { supports: jest.fn(() => true) },
        getChat: () => state.chat,
        getCharacters: () => state.characters,
        getThisChid: () => state.this_chid,
        getSelectedGroup: () => state.selected_group,
        getGroups: () => state.groups,
        getChatMetadata: () => state.chat_metadata,
        getChatElement: () => $('#chat'),
        getName1: () => state.name1,
        getName2: () => state.name2,
        getIsDeleteMode: () => state.is_delete_mode,
        setIsDeleteMode: (value) => { state.is_delete_mode = value; },
        getIsSendPress: () => state.is_send_press,
        setIsSendPress: (value) => { state.is_send_press = value; },
        getIsGroupGenerating: () => state.is_group_generating,
        setIsSendTextareaComposing: (value) => { state.isSendTextareaComposing = value; },
        getThisEditMesId: () => state.this_edit_mes_id,
        setSwipes: (value) => { state.swipes = value; },
        getSwipeState: () => state.swipeState,
        getScrollLock: () => state.scrollLock,
        setScrollLock: (value) => { state.scrollLock = value; },
        getLastAutoScrollTop: () => state.lastAutoScrollTop,
        setLastAutoScrollTop: (value) => { state.lastAutoScrollTop = value; },
        setChatDragDropHandler: (handler) => { state.chatDragDropHandler = handler; },
        getAnimationDuration: () => state.animation_duration,
        getAnimationEasing: () => state.animation_easing,
        getPowerUser: () => state.power_user,
        closeMessageEditor: jest.fn(),
        hideSwipeButtons: jest.fn(),
        showSwipeButtons: jest.fn(),
        saveSettingsDebounced: jest.fn(),
        swipe: jest.fn(async () => {}),
        sendTextareaMessage: jest.fn(async () => {}),
        debounce: (fn) => fn,
        getMessageDeletionStartId: jest.fn((id) => id),
        confirmChatSwitchGuard: jest.fn(async () => true),
        deleteGroupChat: jest.fn(async () => {}),
        delChat: jest.fn(async () => {}),
        callGenericPopup: jest.fn(async () => POPUP_RESULT.AFFIRMATIVE),
        renderTemplateAsync: jest.fn(async () => '<div></div>'),
        renameChat: jest.fn(async () => ({ ok: true })),
        delay: jest.fn(async () => {}),
        saveChatConditional: jest.fn(async () => {}),
        downloadFromServer: jest.fn(async () => {}),
        getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
        showBookmarksButtons: jest.fn(),
        toggleImmersiveMode: jest.fn(async () => {}),
        setImmersiveMode: jest.fn(async () => {}),
        onImmersiveFullscreenChanged: jest.fn(async () => {}),
        updateImmersiveModeUi: jest.fn(),
        openPermanentAssistantCard: jest.fn(async () => {}),
        displayPastChats: jest.fn(async () => {}),
        doNewChat: jest.fn(async () => true),
        newAssistantChat: jest.fn(async () => {}),
        regenerateGroup: jest.fn(),
        Generate: jest.fn(),
        openImpersonateSettingsPopup: jest.fn(async () => {}),
        getContext: jest.fn(() => ({})),
        toggleCurrentChatToolsPanel: jest.fn(async () => {}),
        closeCurrentChat: jest.fn(async () => {}),
        copyText: jest.fn(async () => {}),
        messageEdit: jest.fn(async () => {}),
        messageEditAuto: jest.fn(),
        messageEditCancel: function (messageId) {
            messageEditCancelCalls.push({ receiver: this, messageId });
            return Promise.resolve();
        },
        messageEditDone: jest.fn(async () => {}),
        messageEditMove: jest.fn(async () => true),
        updateMessageElement: jest.fn((msg) => $(`<div class="mes"><div class="mes_text">${msg.mes}</div></div>`)),
        updateViewMessageIds: jest.fn(),
        deleteMessage: jest.fn(async () => {}),
        wireChatMergeSplit: jest.fn(),
        importGroupChat: jest.fn(async () => []),
        importCharacterChat: jest.fn(async () => []),
        stopGeneration: jest.fn(),
        pauseScriptExecution: jest.fn(),
        stopScriptExecution: jest.fn(),
        isDataURL: jest.fn(() => false),
        getUserAvatar: jest.fn(() => '/avatar.png'),
        loadMovingUIState: jest.fn(),
        dragElement: jest.fn(),
        showMoreMessages: jest.fn(async () => {}),
        ...overrides.host,
    };

    const bindings = createChatDomBindings(host);

    return {
        bindings,
        host,
        state,
        popperUpdate,
        createPopper,
        loaderShow,
        loaderHide,
        toastr,
        messageEditCancelCalls,
    };
}

function flushAsync() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('chat DOM bindings', () => {
    const registeredEventListeners = [];

    function onEvent(event, fn) {
        eventSource.on(event, fn);
        registeredEventListeners.push([event, fn]);
    }

    afterEach(() => {
        $(document).off();
        $(document.body).off();
        while (registeredEventListeners.length > 0) {
            const [event, fn] = registeredEventListeners.pop();
            eventSource.removeListener(event, fn);
        }
        jest.useRealTimers();
    });

    test('createChatDomBindings does not read host properties or query the DOM during construction', () => {
        document.body.innerHTML = '';
        const querySpy = jest.spyOn(document, 'getElementById');
        const tdzHost = new Proxy({}, {
            get(_target, prop) {
                throw new ReferenceError(`Cannot access '${String(prop)}' before initialization`);
            },
        });

        expect(() => createChatDomBindings(tdzHost)).not.toThrow();
        expect(querySpy).not.toHaveBeenCalled();
        querySpy.mockRestore();
    });

    test('openMessageDelete enters delete mode, passes deleteToolCalls, cancels back to captured display, and confirms deletion', async () => {
        const deletedEvents = [];
        onEvent(event_types.MESSAGE_DELETED, (...args) => deletedEvents.push(args));

        const harness = createChatDomHarness({
            chat: [
                { mes: 'u1', is_user: true, is_system: false },
                { mes: 'a1', is_user: false, is_system: false },
                { mes: 'a2', is_user: false, is_system: false },
            ],
        });
        harness.bindings.bindChatDomHandlers();

        expect(harness.state.chatDragDropHandler).toBeInstanceOf(DragAndDropHandler);
        expect(harness.createPopper).toHaveBeenCalledTimes(1);

        harness.bindings.openMessageDelete(false, false);

        expect(harness.host.closeMessageEditor).toHaveBeenCalledTimes(1);
        expect(harness.host.hideSwipeButtons).toHaveBeenCalledTimes(1);
        expect(harness.state.is_delete_mode).toBe(true);
        expect($('#dialogue_del_mes').css('display')).toBe('block');
        expect($('#send_form').css('display')).toBe('none');
        expect($('#chat').hasClass('delete_mode')).toBe(true);

        // Select message 1 in delete mode -> passes deleteToolCalls=false
        const firstMes = $('.mes[mesid="1"]');
        firstMes.find('.del_checkbox').css('display', 'grid');
        // jsdom :visible checks offsetParent/display; mock :visible via layout dimensions or check checkbox state directly
        Object.defineProperty(firstMes.find('.del_checkbox')[0], 'offsetWidth', { value: 10, configurable: true });
        Object.defineProperty(firstMes.find('.del_checkbox')[0], 'offsetHeight', { value: 10, configurable: true });
        firstMes.trigger('click');

        expect(harness.host.getMessageDeletionStartId).toHaveBeenCalledWith(1, false);

        // Cancel restores send_form to lazily captured CSS display value and resets delete mode
        $('#dialogue_del_mes_cancel').trigger('click');
        expect(harness.state.is_delete_mode).toBe(false);
        expect($('#dialogue_del_mes').css('display')).toBe('none');
        expect($('#chat').hasClass('delete_mode')).toBe(false);
        expect(harness.host.showSwipeButtons).toHaveBeenCalledTimes(1);

        // Re-enter delete mode, select message 1, and confirm deletion
        harness.bindings.openMessageDelete(true, true);
        firstMes.trigger('click');
        expect(harness.host.getMessageDeletionStartId).toHaveBeenCalledWith(1, true);

        $('#dialogue_del_mes_ok').trigger('click');
        await flushAsync();

        expect(harness.state.chat).toHaveLength(1);
        expect(harness.state.chat_metadata.tainted).toBe(true);
        expect(harness.host.saveChatConditional).toHaveBeenCalledTimes(1);
        expect(deletedEvents).toEqual([[
            1,
            {
                kind: 'delete',
                deletedFromIndex: 1,
                deletedPlayableSeqFrom: 2,
                deletedPlayableSeqTo: 3,
                deletedAssistantSeqFrom: 1,
                deletedAssistantSeqTo: 2,
            },
        ]]);
        expect(harness.state.is_delete_mode).toBe(false);
    });

    test('openMessageDelete leaves UI untouched when blocked during foreground generation', () => {
        const harness = createChatDomHarness({ is_send_press: true });
        harness.bindings.bindChatDomHandlers();

        harness.bindings.openMessageDelete(false, true);

        expect($('#dialogue_del_mes').css('display')).toBe('none');
        expect($('#send_form').css('display')).toBe('flex');
        expect(harness.state.is_delete_mode).toBe(true);
    });

    test('chatScrollHandler syncs scrollLock and clears lastAutoScrollTop when leaving bottom', () => {
        const harness = createChatDomHarness({ scrollLock: false, lastAutoScrollTop: 180 });
        harness.bindings.bindChatDomHandlers();

        const chatEl = document.getElementById('chat');
        Object.defineProperty(chatEl, 'scrollHeight', { value: 1000, configurable: true });
        Object.defineProperty(chatEl, 'clientHeight', { value: 400, configurable: true });
        Object.defineProperty(chatEl, 'scrollTop', { value: 200, writable: true, configurable: true });

        chatEl.dispatchEvent(new Event('scroll'));
        expect(harness.state.scrollLock).toBe(true);
        expect(harness.state.lastAutoScrollTop).toBeNull();

        chatEl.scrollTop = 600;
        chatEl.dispatchEvent(new Event('scroll'));
        expect(harness.state.scrollLock).toBe(false);
    });

    test('send_textarea IME composition events update host flag and focus-keeping restores focus', () => {
        const harness = createChatDomHarness();
        harness.bindings.bindChatDomHandlers();

        const textarea = $('#send_textarea');
        const focusSpy = jest.spyOn(textarea[0], 'focus');

        textarea.trigger('focusin');
        textarea.trigger('compositionstart');
        expect(harness.state.isSendTextareaComposing).toBe(true);

        textarea.trigger('compositionend');
        expect(harness.state.isSendTextareaComposing).toBe(false);

        textarea.trigger('compositionstart');
        textarea.trigger('blur');
        expect(harness.state.isSendTextareaComposing).toBe(false);

        $('#send_but').trigger('click');
        expect(focusSpy).toHaveBeenCalled();
    });

    test('swipes checkbox and last_mes swipe buttons sync state and dispatch swipe direction', () => {
        const harness = createChatDomHarness();
        harness.bindings.bindChatDomHandlers();

        $('#swipes-checkbox').prop('checked', false).trigger('change');
        expect(harness.state.swipes).toBe(false);
        expect(harness.host.hideSwipeButtons).toHaveBeenCalledTimes(1);
        expect(harness.host.saveSettingsDebounced).toHaveBeenCalledTimes(1);

        $('#swipes-checkbox').prop('checked', true).trigger('change');
        expect(harness.state.swipes).toBe(true);
        expect(harness.host.showSwipeButtons).toHaveBeenCalledTimes(1);

        $('.last_mes .swipe_right').trigger('click');
        $('.last_mes .swipe_left').trigger('click');
        expect(harness.host.swipe).toHaveBeenNthCalledWith(1, expect.anything(), SWIPE_DIRECTION.RIGHT, undefined);
        expect(harness.host.swipe).toHaveBeenNthCalledWith(2, expect.anything(), SWIPE_DIRECTION.LEFT, undefined);
    });

    test('Escape closes active editor without stopping generation when auto-save is off or on', () => {
        const harness = createChatDomHarness({
            this_edit_mes_id: 1,
            power_user: { auto_save_msg_edits: false },
        });
        harness.bindings.bindChatDomHandlers();

        const editBox = $('<textarea id="curEditTextarea"></textarea>').appendTo('.mes[mesid="1"] .mes_block');
        Object.defineProperty(editBox[0], 'offsetWidth', { value: 100, configurable: true });
        Object.defineProperty(editBox[0], 'offsetHeight', { value: 40, configurable: true });
        $('#mes_stop').show();

        // Ignored while composing
        const composingEvent = $.Event('keydown', { key: 'Escape', originalEvent: { isComposing: true } });
        $(document).trigger(composingEvent);
        expect(harness.host.closeMessageEditor).not.toHaveBeenCalled();

        // auto_save_msg_edits === false closes 'all'
        $(document).trigger($.Event('keydown', { key: 'Escape', originalEvent: { isComposing: false } }));
        expect(harness.host.closeMessageEditor).toHaveBeenCalledWith('all');
        expect(harness.host.stopGeneration).not.toHaveBeenCalled();

        // auto_save_msg_edits === true clicks .mes_edit_done and closes 'reasoning'
        harness.state.power_user.auto_save_msg_edits = true;
        $(document).trigger($.Event('keydown', { key: 'Escape', originalEvent: { isComposing: false } }));
        expect(harness.host.messageEditDone).toHaveBeenCalledTimes(1);
        expect(harness.host.closeMessageEditor).toHaveBeenCalledWith('reasoning');
    });

    test('Escape stops generation and swipes left off trailing generating swipe when not editing', () => {
        const harness = createChatDomHarness({
            this_edit_mes_id: undefined,
            chat: [
                { mes: 'u1', is_user: true, is_system: false },
                { mes: '', is_user: false, is_system: false, swipes: ['a'], swipe_id: 1 },
            ],
        });
        harness.bindings.bindChatDomHandlers();

        const stopBtn = $('#mes_stop');
        stopBtn.show();
        Object.defineProperty(stopBtn[0], 'offsetWidth', { value: 40, configurable: true });
        Object.defineProperty(stopBtn[0], 'offsetHeight', { value: 20, configurable: true });

        $(document).trigger($.Event('keydown', { key: 'Escape', originalEvent: { isComposing: false } }));

        expect(harness.host.stopGeneration).toHaveBeenCalledTimes(1);
        expect(harness.host.swipe).toHaveBeenCalledWith(expect.anything(), SWIPE_DIRECTION.LEFT, undefined);
    });

    test('Options menu delegates tools toggle, openMessageDelete, closeCurrentChat, regenerate, and impersonate settings', async () => {
        jest.useFakeTimers();
        const harness = createChatDomHarness({ animation_duration: 120 });
        harness.bindings.bindChatDomHandlers();

        $('#options_button').trigger('click');
        expect(harness.host.showBookmarksButtons).toHaveBeenCalledTimes(1);
        expect(harness.popperUpdate).toHaveBeenCalled();

        $('#option_search_chat').trigger('click');
        await Promise.resolve();
        expect(harness.host.toggleCurrentChatToolsPanel).toHaveBeenCalledTimes(1);

        $('#option_delete_mes').trigger('click', [{ fromSlashCommand: true, deleteToolCalls: false }]);
        jest.advanceTimersByTime(120);
        expect(harness.state.is_delete_mode).toBe(true);
        expect(harness.host.closeMessageEditor).toHaveBeenCalled();

        $('#option_close_chat').trigger('click');
        await Promise.resolve();
        expect(harness.host.closeCurrentChat).toHaveBeenCalledTimes(1);

        $('#option_regenerate').trigger('click', [{ additionalPrompt: '  keep concise  ' }]);
        expect(harness.state.is_send_press).toBe(true);
        expect(harness.host.Generate).toHaveBeenCalledWith('regenerate', {
            quiet_prompt: 'keep concise',
            quietToLoud: true,
        });

        $('#option_impersonate_settings').trigger('click');
        await Promise.resolve();
        expect(harness.host.openImpersonateSettingsPopup).toHaveBeenCalledTimes(1);
    });

    test('handleDeleteChat respects switch guard, delayed reopen, and slash command mode', async () => {
        jest.useFakeTimers();
        const harness = createChatDomHarness();
        harness.bindings.bindChatDomHandlers();

        // Guard aborts deletion of current chat
        harness.host.confirmChatSwitchGuard.mockResolvedValueOnce(false);
        $('.PastChat_cross').trigger('click', [{ fromSlashCommand: true }]);
        await Promise.resolve();
        await Promise.resolve();
        expect(harness.host.delChat).not.toHaveBeenCalled();
        expect(harness.loaderShow).not.toHaveBeenCalled();

        // Normal confirmed deletion triggers delChat and schedules history reopen after 2000ms
        harness.host.confirmChatSwitchGuard.mockResolvedValueOnce(true);
        $('.PastChat_cross').trigger('click');
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(harness.host.callGenericPopup).toHaveBeenCalledTimes(1);
        expect(harness.host.delChat).toHaveBeenCalledWith('session-1.jsonl', { skipSwitchGuard: true });
        expect(harness.loaderHide).not.toHaveBeenCalled();

        jest.advanceTimersByTime(2000);
        await Promise.resolve();
        expect(harness.loaderHide).toHaveBeenCalledTimes(1);
        expect(harness.host.displayPastChats).toHaveBeenCalledTimes(1);

        // Slash command skips confirmation popup and hides loader immediately without reopening history
        harness.host.callGenericPopup.mockClear();
        harness.loaderHide.mockClear();
        harness.host.displayPastChats.mockClear();
        harness.host.confirmChatSwitchGuard.mockResolvedValueOnce(true);
        $('.PastChat_cross').trigger('click', [{ fromSlashCommand: true }]);
        await Promise.resolve();
        await Promise.resolve();
        expect(harness.host.callGenericPopup).not.toHaveBeenCalled();
        expect(harness.loaderHide).toHaveBeenCalledTimes(1);
        expect(harness.host.displayPastChats).not.toHaveBeenCalled();
    });

    test('handleDeleteChat hides loader and propagates delChat errors', async () => {
        const harness = createChatDomHarness();
        harness.bindings.bindChatDomHandlers();

        const delError = new Error('delete failed');
        harness.host.confirmChatSwitchGuard.mockResolvedValueOnce(true);
        harness.host.delChat.mockRejectedValueOnce(delError);
        const crossEl = $('.PastChat_cross')[0];
        const crossHandler = $._data(document, 'events').click.find((entry) => entry.selector === '.PastChat_cross').handler;

        await expect(
            crossHandler.call(crossEl, { stopPropagation: () => {} }, { fromSlashCommand: true }),
        ).rejects.toBe(delError);
        expect(harness.loaderHide).toHaveBeenCalledTimes(1);
    });

    test('messageEditCancel preserves clicked DOM element receiver via call(this, ...)', async () => {
        const harness = createChatDomHarness({ this_edit_mes_id: 1 });
        harness.bindings.bindChatDomHandlers();

        const cancelButton = $('.mes[mesid="1"] .mes_edit_cancel')[0];
        $(cancelButton).trigger('click');
        await flushAsync();

        expect(harness.messageEditCancelCalls).toHaveLength(1);
        expect(harness.messageEditCancelCalls[0].receiver).toBe(cancelButton);
        expect(harness.messageEditCancelCalls[0].messageId).toBe(1);
    });

    test('show_more_messages delegates to host.showMoreMessages', async () => {
        const harness = createChatDomHarness();
        harness.bindings.bindChatDomHandlers();

        $('#show_more_messages').trigger('click');
        await flushAsync();

        expect(harness.host.showMoreMessages).toHaveBeenCalledTimes(1);
    });

    test('option_delete_mes invokes globalThis.setTimeout with globalThis receiver when host.setTimeout is omitted', async () => {
        const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
        const harness = createChatDomHarness({ animation_duration: 0 });
        harness.bindings.bindChatDomHandlers();

        $('#option_delete_mes').trigger('click', [{ fromSlashCommand: true, deleteToolCalls: false }]);
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(setTimeoutSpy).toHaveBeenCalled();
        expect(harness.state.is_delete_mode).toBe(true);
        setTimeoutSpy.mockRestore();
    });
});

function buildCharacterDomFixture() {
    document.body.innerHTML = `
        <button id="rm_button_settings"></button>
        <button id="rm_button_characters"></button>
        <button id="rm_button_back"></button>
        <button id="rm_button_create"></button>
        <button id="rm_button_selected_ch"></button>
        <button id="rm_button_group_chats"></button>
        <button id="rm_button_back_from_group"></button>
        <button id="dupe_button"></button>
        <button id="charListGridToggle"></button>
        <button id="hideCharPanelAvatarButton"></button>
        <div id="avatar-and-name-block"></div>
        <button class="open_characters_library"></button>
        <button class="open_alternate_greetings"></button>
        <button class="external_import_button"></button>
        <div id="popup_template" popup-button-import="Import"></div>
        <div class="character_select" data-chid="2"></div>
        <div class="bogus_folder_select" tagid="tag-1"></div>
        <input id="character_search_bar" value="query" />
        <button id="advanced_div"></button>
        <div id="character_popup" style="display: none;">
            <button id="character_cross"></button>
            <button id="character_popup_ok"></button>
        </div>
        <form id="form_create">
            <input id="add_avatar_button" type="file" />
            <button id="delete_button" type="button"></button>
            <input id="character_name_pole" />
            <textarea id="description_textarea"></textarea>
            <textarea id="creator_notes_textarea"></textarea>
            <div id="creator_notes_spoiler"></div>
            <input id="character_version_textarea" />
            <textarea id="system_prompt_textarea"></textarea>
            <textarea id="post_history_instructions_textarea"></textarea>
            <input id="creator_textarea" />
            <input id="tags_textarea" />
            <textarea id="personality_textarea"></textarea>
            <textarea id="scenario_pole"></textarea>
            <textarea id="mes_example_textarea"></textarea>
            <textarea id="firstmessage_textarea"></textarea>
            <input id="talkativeness_slider" />
            <textarea id="depth_prompt_prompt"></textarea>
            <input id="depth_prompt_depth" />
            <select id="depth_prompt_role"><option value="system">system</option></select>
            <input id="card_app_enabled" type="checkbox" />
            <input id="card_app_entry" value="index.js" />
            <button id="favorite_button" type="button"></button>
        </form>
        <div id="rm_info_avatar"><span>stale</span></div>
        <button id="character_import_button"></button>
        <input id="character_import_file" type="file" />
        <input id="character_replace_file" type="file" />
        <button id="export_button"></button>
        <div id="export_format_popup" style="display: none;">
            <button class="export_format" data-format="png"></button>
        </div>
        <select id="char-management-dropdown">
            <option id="placeholder">More</option>
            <option id="replace_update">Replace</option>
            <option id="import_tags">Import Tags</option>
            <option id="bind_character_chat_completion_preset">Bind Preset</option>
            <option id="manage_character_bound_presets">Manage Presets</option>
            <option id="clear_character_chat_completion_preset">Clear Preset</option>
            <option id="custom_plugin_action">Custom</option>
        </select>
    `;
}

function createCharacterDomHarness(overrides = {}) {
    buildCharacterDomFixture();

    const state = {
        characters: overrides.characters ?? [
            {
                name: 'Alice',
                avatar: 'alice.png',
                chat: 'alice-chat-1',
                data: {
                    name: 'Alice',
                    extensions: { world: 'alice-book' },
                },
            },
        ],
        this_chid: overrides.this_chid !== undefined ? overrides.this_chid : 0,
        selected_group: overrides.selected_group ?? null,
        selected_button: overrides.selected_button ?? '',
        menu_type: overrides.menu_type ?? 'character_edit',
        create_save: overrides.create_save ?? {},
        fav_ch_checked: overrides.fav_ch_checked ?? false,
        charDragDropHandler: null,
        animation_duration: overrides.animation_duration ?? 0,
        animation_easing: overrides.animation_easing ?? 'ease-in-out',
        power_user: overrides.power_user ?? { tag_import_setting: 'ask' },
    };

    const popperUpdate = jest.fn();
    const createPopper = jest.fn(() => ({ update: popperUpdate }));
    const toastr = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), success: jest.fn() };
    const accountStorage = { setItem: jest.fn(), getItem: jest.fn() };
    const tag_import_setting = Object.freeze({ NONE: 'none', ASK: 'ask', ALL: 'all' });
    const POPUP_RESULT_EXT = Object.freeze({ AFFIRMATIVE: 1, NEGATIVE: 0, CUSTOM1: 101, CUSTOM2: 102 });
    const openAlternateGreetingsCalls = [];
    const fetchMock = overrides.fetch ?? jest.fn(async (url) => {
        if (url === '/api/worldinfo/get') {
            return {
                ok: true,
                json: async () => ({ entries: { 0: { uid: 0, content: 'lore' } } }),
            };
        }
        if (url === '/api/characters/get') {
            return {
                ok: true,
                json: async () => ({
                    name: 'Alice v2',
                    avatar: 'alice.png',
                    chat: 'alice-chat-1',
                    data: { name: 'Alice v2', extensions: { world: 'alice-book-v2' } },
                }),
            };
        }
        return {
            ok: true,
            headers: { get: () => null },
            blob: async () => new Blob(['png-bytes'], { type: 'image/png' }),
        };
    });

    const host = {
        Popper: { createPopper },
        Popup: {
            show: {
                confirm: jest.fn(async () => POPUP_RESULT_EXT.CUSTOM2),
                input: jest.fn(async () => ''),
            },
        },
        POPUP_TYPE,
        POPUP_RESULT: POPUP_RESULT_EXT,
        DOMPurify: { sanitize: jest.fn((value) => String(value)) },
        toastr,
        accountStorage,
        tag_import_setting,
        fetch: fetchMock,
        getCharacters: () => state.characters,
        getThisChid: () => state.this_chid,
        setCharacterId: (index) => { state.this_chid = index; },
        getSelectedGroup: () => state.selected_group,
        setSelectedButton: (value) => { state.selected_button = value; },
        getMenuType: () => state.menu_type,
        getCreateSave: () => state.create_save,
        getFavChChecked: () => state.fav_ch_checked,
        getAnimationDuration: () => state.animation_duration,
        getAnimationEasing: () => state.animation_easing,
        getPowerUser: () => state.power_user,
        setCharDragDropHandler: (handler) => { state.charDragDropHandler = handler; },
        selectRightMenuWithAnimation: jest.fn(),
        select_rm_characters: jest.fn(),
        select_rm_create: jest.fn(),
        select_group_chats: jest.fn(),
        select_selected_character: jest.fn(),
        selectCharacterById: jest.fn(async () => {}),
        chooseBogusFolder: jest.fn(),
        read_avatar_load: jest.fn(),
        createOrEditCharacter: jest.fn(async () => {}),
        renderTemplateAsync: jest.fn(async () => '<div></div>'),
        deleteCharacter: jest.fn(async () => {}),
        saveCharacterDebounced: jest.fn(),
        formatCreatorNotes: jest.fn((notes, avatar) => `<p>${avatar}:${notes}</p>`),
        updateFavButtonState: jest.fn((checked) => { state.fav_ch_checked = checked; }),
        importCharacter: jest.fn(async (file) => `${file.name}.png`),
        importCharactersTags: jest.fn(async () => {}),
        selectImportedChar: jest.fn(),
        confirmCharacterSkillsExport: jest.fn(async () => false),
        describeCharacterExportWarnings: jest.fn(() => []),
        getContext: jest.fn(() => ({ characters: state.characters })),
        getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
        duplicateCharacter: jest.fn(async () => {}),
        openAlternateGreetings(...args) {
            openAlternateGreetingsCalls.push({ receiver: this, args });
        },
        openCharacterWorldPopup: jest.fn(async () => {}),
        setCharacterSettingsOverrides: jest.fn(async () => {}),
        renameCharacter: jest.fn(async () => {}),
        importEmbeddedWorldInfo: jest.fn(async () => {}),
        getCharacterSource: jest.fn(() => ''),
        isValidUrl: jest.fn(() => false),
        getCharacterName: jest.fn((character) => String(character?.name || '')),
        getOneCharacter: jest.fn(async (avatar) => {
            if (avatar === 'alice.png') {
                state.characters[0] = {
                    name: 'Alice v2',
                    avatar: 'alice.png',
                    chat: 'alice-chat-1',
                    data: { name: 'Alice v2', extensions: { world: 'alice-book-v2' } },
                };
            }
            return true;
        }),
        loadCharacters: jest.fn(async () => {}),
        renameReplacedCharacter: jest.fn(async () => null),
        printCharacters: jest.fn(async () => {}),
        importTags: jest.fn(async () => {}),
        handlePostReplaceBindings: jest.fn(async () => {}),
        openCharacterChat: jest.fn(async () => {}),
        handlePostReplaceWorldBook: jest.fn(async () => {}),
        processDroppedFiles: jest.fn(async () => ['alice.png']),
        importFromExternalUrl: jest.fn(async () => 'alice.png'),
        importFromURL: jest.fn(async () => {}),
        bindCurrentChatCompletionPresetToCharacter: jest.fn(async () => {}),
        openManageBoundPresetsDialog: jest.fn(async () => {}),
        clearCharacterBoundChatCompletionPreset: jest.fn(async () => {}),
        callGenericPopup: jest.fn(async () => ''),
        doCharListDisplaySwitch: jest.fn(),
        ...overrides.host,
    };

    const bindings = createCharacterDomBindings(host);

    return {
        bindings,
        host,
        state,
        popperUpdate,
        createPopper,
        toastr,
        accountStorage,
        fetchMock,
        openAlternateGreetingsCalls,
    };
}

describe('character DOM bindings', () => {
    const registeredEventListeners = [];

    function onEvent(event, fn) {
        eventSource.on(event, fn);
        registeredEventListeners.push([event, fn]);
    }

    afterEach(() => {
        $(document).off();
        $(document.body).off();
        while (registeredEventListeners.length > 0) {
            const [event, fn] = registeredEventListeners.pop();
            eventSource.removeListener(event, fn);
        }
        jest.useRealTimers();
    });

    test('createCharacterDomBindings does not read host properties or query the DOM during construction', () => {
        document.body.innerHTML = '';
        const querySpy = jest.spyOn(document, 'getElementById');
        const tdzHost = new Proxy({}, {
            get(_target, prop) {
                throw new ReferenceError(`Cannot access '${String(prop)}' before initialization`);
            },
        });

        expect(() => createCharacterDomBindings(tdzHost)).not.toThrow();
        expect(querySpy).not.toHaveBeenCalled();
        querySpy.mockRestore();
    });

    test('closeExportPopupIfOpen toggles closed, updates popper, and stays a no-op when closed', () => {
        const harness = createCharacterDomHarness();
        // Safe no-op before binding when popup is closed
        expect(() => harness.bindings.closeExportPopupIfOpen()).not.toThrow();

        harness.bindings.bindCharacterDomHandlers();
        expect(harness.createPopper).toHaveBeenCalledWith(
            document.getElementById('export_button'),
            document.getElementById('export_format_popup'),
            { placement: 'left' },
        );

        harness.bindings.closeExportPopupIfOpen();
        expect(harness.popperUpdate).not.toHaveBeenCalled();

        $('#export_button').trigger('click');
        expect($('#export_format_popup').css('display')).not.toBe('none');
        expect(harness.popperUpdate).toHaveBeenCalledTimes(1);

        harness.bindings.closeExportPopupIfOpen();
        expect($('#export_format_popup').css('display')).toBe('none');
        expect(harness.popperUpdate).toHaveBeenCalledTimes(2);
    });

    test('character_import_file imports files, applies tags, selects last imported card, emits CHARACTER_IMPORTED, and clears input', async () => {
        const importedEvents = [];
        onEvent(event_types.CHARACTER_IMPORTED, (payload) => importedEvents.push(payload));

        const harness = createCharacterDomHarness();
        harness.bindings.bindCharacterDomHandlers();

        const file1 = new File(['a'], 'first', { type: 'image/png' });
        const file2 = new File(['b'], 'second', { type: 'image/png' });
        const input = document.getElementById('character_import_file');
        Object.defineProperty(input, 'files', { value: [file1, file2], configurable: true });

        $('#character_import_file').trigger('change');
        await flushAsync();

        expect($('#rm_info_avatar').html()).toBe('');
        expect(harness.host.importCharacter).toHaveBeenNthCalledWith(1, file1);
        expect(harness.host.importCharacter).toHaveBeenNthCalledWith(2, file2);
        expect(harness.host.importCharactersTags).toHaveBeenCalledWith(['first.png', 'second.png']);
        expect(harness.host.selectImportedChar).toHaveBeenCalledWith('second.png');
        expect(importedEvents).toEqual([
            { avatar: 'first.png' },
            { avatar: 'second.png' },
        ]);
        expect(input.value).toBe('');
    });

    test('character form inputs update create_save in create mode, debounce saves in edit mode, and toggle favorite/CardApp fields', () => {
        const harness = createCharacterDomHarness({ menu_type: 'create', fav_ch_checked: false });
        harness.bindings.bindCharacterDomHandlers();

        $('#character_name_pole').val('Nova').trigger('input');
        $('#description_textarea').val('Starship pilot').trigger('input');
        $('#creator_notes_textarea').val('hello').trigger('input');
        $('#card_app_enabled').prop('checked', true).trigger('change');
        $('#card_app_entry').val('  custom.js  ').trigger('input');
        $('#favorite_button').trigger('click');

        expect(harness.state.create_save.name).toBe('Nova');
        expect(harness.state.create_save.description).toBe('Starship pilot');
        expect(harness.state.create_save.extensions.card_app).toEqual({ enabled: true, entry: 'custom.js' });
        expect(harness.host.formatCreatorNotes).toHaveBeenCalledWith('hello', '');
        expect($('#creator_notes_spoiler').html()).toBe('<p>:hello</p>');
        expect(harness.host.updateFavButtonState).toHaveBeenCalledWith(true);
        expect(harness.host.saveCharacterDebounced).not.toHaveBeenCalled();

        harness.state.menu_type = 'character_edit';
        $('#description_textarea').val('Updated').trigger('input');
        $('#favorite_button').trigger('click');
        $('#card_app_enabled').prop('checked', false).trigger('change');
        $('#card_app_entry').val('').trigger('input');

        expect(harness.host.updateFavButtonState).toHaveBeenLastCalledWith(false);
        expect(harness.state.characters[0].data.extensions.card_app).toEqual({ enabled: false, entry: 'index.js' });
        expect(harness.host.saveCharacterDebounced).toHaveBeenCalledTimes(4);
    });

    test('char-management-dropdown replace_update captures lorebook context, uploads replacement card, and reconciles bindings/world book', async () => {
        const replacedEvents = [];
        onEvent(event_types.CHARACTER_REPLACED, (payload) => replacedEvents.push(payload));

        const harness = createCharacterDomHarness();
        harness.bindings.bindCharacterDomHandlers();

        const dropdown = document.getElementById('char-management-dropdown');
        dropdown.selectedIndex = 1; // #replace_update
        $(dropdown).trigger('change');
        await flushAsync();

        expect(harness.fetchMock).toHaveBeenCalledWith(
            '/api/worldinfo/get',
            expect.objectContaining({ method: 'POST' }),
        );
        expect(dropdown.selectedIndex).toBe(0);

        const replacementFile = new File(['card'], 'alice-v2.png', { type: 'image/png' });
        const replaceInput = document.getElementById('character_replace_file');
        Object.defineProperty(replaceInput, 'files', { value: [replacementFile], configurable: true });
        $(replaceInput).trigger('change');
        await flushAsync();

        expect(harness.host.processDroppedFiles).toHaveBeenCalledWith(
            [replacementFile],
            expect.any(Map),
            { preserveChat: 'alice-chat-1', replaceMode: true },
        );
        expect(harness.accountStorage.setItem).toHaveBeenCalledWith('AlertWI_alice.png', 'true');
        expect(harness.host.getOneCharacter).toHaveBeenCalledWith('alice.png', { preserveChat: true });
        expect(harness.host.renameReplacedCharacter).toHaveBeenCalledWith('alice.png', 'Alice v2', 'Alice');
        expect(harness.host.importTags).toHaveBeenCalledTimes(1);
        expect(harness.host.handlePostReplaceBindings).toHaveBeenCalledWith(expect.objectContaining({
            characterId: 0,
            previousCharacter: expect.objectContaining({ avatar: 'alice.png', name: 'Alice' }),
            newCharacter: expect.objectContaining({ avatar: 'alice.png', name: 'Alice v2' }),
        }));
        expect(harness.host.openCharacterChat).toHaveBeenCalledWith('alice-chat-1', { skipSwitchGuard: true });
        expect(harness.host.handlePostReplaceWorldBook).toHaveBeenCalledWith(expect.objectContaining({
            characterId: 0,
            previousLorebookSnapshot: expect.objectContaining({
                avatar: 'alice.png',
                bookName: 'alice-book',
                entries: { 0: { uid: 0, content: 'lore' } },
            }),
        }));
        expect(replacedEvents).toHaveLength(1);
        expect(replacedEvents[0].detail.source).toBe('replace_update');
    });

    test('bindCharacterDomHandlers registers charDragDropHandler and routes empty-file drops through importFromURL', async () => {
        const harness = createCharacterDomHarness();
        harness.bindings.bindCharacterDomHandlers();

        expect(harness.state.charDragDropHandler).toBeInstanceOf(DragAndDropHandler);
        const items = [{ kind: 'string' }];
        $(document.body).trigger($.Event('drop', {
            originalEvent: {
                preventDefault: () => {},
                stopPropagation: () => {},
                dataTransfer: { files: [], items },
            },
        }));
        await flushAsync();

        expect(harness.host.importFromURL).toHaveBeenCalledWith(items, []);
        expect(harness.host.processDroppedFiles).toHaveBeenCalledWith([]);
    });

    test('character_cross schedules hide with globalThis.setTimeout when host.setTimeout is omitted', () => {
        jest.useFakeTimers();
        const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
        const harness = createCharacterDomHarness({ animation_duration: 150 });
        harness.bindings.bindCharacterDomHandlers();

        $('#advanced_div').trigger('click');
        expect($('#character_popup').css('display')).toBe('flex');

        $('#character_cross').trigger('click');
        expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 150);
        jest.advanceTimersByTime(150);
        expect($('#character_popup').css('display')).toBe('none');
        setTimeoutSpy.mockRestore();
    });

    test('export_format hides popup, calls createOrEditCharacter, reports export warnings, downloads blob, and revokes object URL', async () => {
        const createObjectURL = jest.fn(() => 'blob:mock-card');
        const revokeObjectURL = jest.fn();
        class MockURL extends URL {
            static createObjectURL = createObjectURL;
            static revokeObjectURL = revokeObjectURL;
        }
        const fetchMock = jest.fn(async () => ({
            ok: true,
            headers: { get: (name) => (name === 'X-Luker-Export-Warning' ? 'encoded-warning' : null) },
            blob: async () => new Blob(['png-bytes'], { type: 'image/png' }),
        }));
        const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        const harness = createCharacterDomHarness({
            fetch: fetchMock,
            host: {
                URL: MockURL,
                confirmCharacterSkillsExport: jest.fn(async () => true),
                describeCharacterExportWarnings: jest.fn(() => ['Skill warning']),
            },
        });
        harness.bindings.bindCharacterDomHandlers();

        $('#export_button').trigger('click');
        $('.export_format').trigger('click');
        await flushAsync();

        expect($('#export_format_popup').css('display')).toBe('none');
        expect(harness.host.createOrEditCharacter).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith(
            '/api/characters/export',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ format: 'png', avatar_url: 'alice.png', includeSkills: true }),
            }),
        );
        expect(harness.host.describeCharacterExportWarnings).toHaveBeenCalledWith('encoded-warning', expect.any(Function));
        expect(harness.toastr.warning).toHaveBeenCalledWith('Skill warning', expect.any(String), { timeOut: 8000, extendedTimeOut: 12000 });
        expect(clickSpy).toHaveBeenCalledTimes(1);
        expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-card');
        clickSpy.mockRestore();
    });
});

function buildShellDomFixture() {
    document.body.innerHTML = `
        <div id="shadow_popup" style="display: block;">
            <div id="dialogue_popup" class="large_dialogue_popup wide_dialogue_popup">
                <textarea id="dialogue_popup_input"></textarea>
                <button id="dialogue_popup_ok"></button>
                <button id="dialogue_popup_cancel"></button>
            </div>
        </div>
        <select id="main_api">
            <option value="openai">OpenAI</option>
            <option value="kobold">Kobold</option>
        </select>
        <input id="amount_gen" type="range" min="16" max="512" value="100" />
        <input id="amount_gen_counter" type="number" data-for="amount_gen" min="16" max="512" value="100" />
        <input id="max_context" type="range" min="512" max="8192" value="2048" />
        <input id="max_context_counter" type="number" data-for="max_context" min="512" max="8192" value="2048" />
        <div class="range-block-counter">
            <input id="temp_counter" type="number" data-for="temp_slider" min="0" max="2" value="1" />
        </div>
        <input id="temp_slider" type="range" min="0" max="2" value="1" />
        <button id="export_button"></button>
        <div id="export_format_popup"></div>
        <div id="outside_area"></div>
        <div class="drawer">
            <button class="drawer-opener" data-target="panel-a"></button>
            <button class="drawer-toggle"><span class="drawer-icon openIcon"></span></button>
            <div id="panel-a" class="drawer-content openDrawer"></div>
        </div>
        <div id="world_popup_entries_list">
            <div class="inline-drawer" data-id="1"></div>
            <div class="inline-drawer" data-id="2"></div>
        </div>
        <button id="OpenAllWIEntries"></button>
        <button id="CloseAllWIEntries"></button>
        <button class="user_stats_button"></button>
    `;
}

function createShellDomHarness(overrides = {}) {
    buildShellDomFixture();

    const state = {
        dialogueResolve: overrides.dialogueResolve ?? null,
        dialogueCloseStop: overrides.dialogueCloseStop ?? false,
        popup_type: overrides.popup_type ?? '',
        main_api: overrides.main_api ?? 'openai',
        amount_gen: overrides.amount_gen ?? 100,
        max_context: overrides.max_context ?? 2048,
        animation_duration: overrides.animation_duration ?? 0,
        animation_easing: overrides.animation_easing ?? 'ease-in-out',
    };

    const toastr = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), success: jest.fn() };
    const drawerOpenerCalls = [];
    const navbarIconCalls = [];

    const host = {
        toastr,
        CSS: { supports: jest.fn(() => true) },
        getDialogueResolve: () => state.dialogueResolve,
        setDialogueResolve: (fn) => { state.dialogueResolve = fn; },
        getDialogueCloseStop: () => state.dialogueCloseStop,
        setDialogueCloseStop: (value) => { state.dialogueCloseStop = value; },
        getPopupType: () => state.popup_type,
        setPopupType: (value) => { state.popup_type = value; },
        getMainApi: () => state.main_api,
        setAmountGen: (value) => { state.amount_gen = value; },
        setMaxContext: (value) => { state.max_context = value; },
        getAnimationDuration: () => state.animation_duration,
        getAnimationEasing: () => state.animation_easing,
        cancelStatusCheck: jest.fn(),
        changeMainAPI: jest.fn(),
        saveSettingsDebounced: jest.fn(),
        doDrawerOpenClick(...args) {
            drawerOpenerCalls.push({ receiver: this, args });
        },
        doNavbarIconClick(...args) {
            navbarIconCalls.push({ receiver: this, args });
        },
        closeExportPopupIfOpen: jest.fn(),
        resetScrollHeights: jest.fn(),
        resetMovableStyles: jest.fn(),
        flushPendingWorldEntries: jest.fn(),
        delay: jest.fn(() => Promise.resolve()),
        toggleDrawer: jest.fn(),
        userStatsHandler: jest.fn(),
        ...overrides.host,
    };

    const bindings = createShellDomBindings(host);

    return {
        bindings,
        host,
        state,
        toastr,
        drawerOpenerCalls,
        navbarIconCalls,
    };
}

describe('shell DOM bindings', () => {
    const registeredEventListeners = [];

    function onEvent(event, fn) {
        eventSource.on(event, fn);
        registeredEventListeners.push([event, fn]);
    }

    afterEach(() => {
        $('html').off();
        $(document).off();
        $(document.body).off();
        while (registeredEventListeners.length > 0) {
            const [event, fn] = registeredEventListeners.pop();
            eventSource.removeListener(event, fn);
        }
        jest.useRealTimers();
    });

    test('createShellDomBindings does not read host properties or query the DOM during construction', () => {
        document.body.innerHTML = '';
        const querySpy = jest.spyOn(document, 'getElementById');
        const tdzHost = new Proxy({}, {
            get(_target, prop) {
                throw new ReferenceError(`Cannot access '${String(prop)}' before initialization`);
            },
        });

        expect(() => createShellDomBindings(tdzHost)).not.toThrow();
        expect(querySpy).not.toHaveBeenCalled();
        querySpy.mockRestore();
    });

    test('global outside-click invokes closeExportPopupIfOpen and closes unpinned drawers without closing when clicking export controls', () => {
        const harness = createShellDomHarness();
        harness.bindings.bindShellDomHandlers();

        $('#export_button').trigger('mousedown');
        $('#export_format_popup').trigger('mousedown');
        expect(harness.host.closeExportPopupIfOpen).not.toHaveBeenCalled();

        $('#outside_area').trigger('mousedown');
        expect(harness.host.closeExportPopupIfOpen).toHaveBeenCalledTimes(1);
        expect($('#panel-a').hasClass('closedDrawer')).toBe(true);
        expect($('.drawer-icon').hasClass('closedIcon')).toBe(true);
    });

    test('dialogue_popup_ok and dialogue_popup_cancel sync dialogueResolve, dialogueCloseStop, and popup_type', () => {
        jest.useFakeTimers();
        const resolveInput = jest.fn();
        const harness = createShellDomHarness({
            dialogueResolve: resolveInput,
            dialogueCloseStop: true,
            popup_type: 'input',
            animation_duration: 100,
        });
        harness.bindings.bindShellDomHandlers();

        $('#dialogue_popup_input').val('entered text');
        $('#dialogue_popup_ok').trigger('click');

        expect(harness.state.dialogueCloseStop).toBe(false);
        expect(resolveInput).toHaveBeenCalledWith('entered text');
        expect($('#dialogue_popup_input').val()).toBe('');
        expect(harness.state.dialogueResolve).toBeNull();

        jest.advanceTimersByTime(100);
        expect($('#shadow_popup').css('display')).toBe('none');
        expect($('#dialogue_popup').hasClass('large_dialogue_popup')).toBe(false);
        expect($('#dialogue_popup').hasClass('wide_dialogue_popup')).toBe(false);

        const resolveCancel = jest.fn();
        harness.state.dialogueResolve = resolveCancel;
        harness.state.popup_type = 'confirm';
        harness.state.dialogueCloseStop = true;
        $('#dialogue_popup_cancel').trigger('click');

        expect(harness.state.dialogueCloseStop).toBe(false);
        expect(harness.state.popup_type).toBe('');
        expect(resolveCancel).toHaveBeenCalledWith(false);
        expect(harness.state.dialogueResolve).toBeNull();
    });

    test('amount_gen and max_context sliders update live host values, counters, and trigger debounced save', () => {
        const harness = createShellDomHarness();
        harness.bindings.bindShellDomHandlers();

        $('#amount_gen').val('256').trigger('input');
        $('#max_context').val('4096').trigger('input');

        expect(harness.state.amount_gen).toBe(256);
        expect($('#amount_gen_counter').val()).toBe('256');
        expect(harness.state.max_context).toBe(4096);
        expect($('#max_context_counter').val()).toBe('4096');
        expect(harness.host.saveSettingsDebounced).toHaveBeenCalledTimes(2);
    });

    test('range-block-counter clamps out-of-range manual input on Enter and blur and forwards valid values to master slider', () => {
        const harness = createShellDomHarness();
        harness.bindings.bindShellDomHandlers();

        const sliderEvents = [];
        $('#temp_slider').on('input', (_e, extra) => sliderEvents.push({ value: $('#temp_slider').val(), extra }));

        const counter = $('#temp_counter');
        // Enter valid value
        counter.val('1.5').trigger('keyup');
        counter.trigger($.Event('keydown', { key: 'Enter' }));
        expect(sliderEvents).toEqual([{ value: '1.5', extra: { forced: true } }]);

        // Enter out-of-range value -> warns and resets to valueBeforeManualInput captured on keyup/Enter
        counter.val('99');
        counter.trigger($.Event('keydown', { key: 'Enter' }));
        expect(harness.toastr.warning).toHaveBeenCalledWith('Invalid value. Must be between 0 and 2');
        expect(counter.val()).toBe('1.5');

        // Blur with out-of-range value also warns and resets
        counter.val('99');
        counter.trigger('blur');
        expect(harness.toastr.warning).toHaveBeenCalledTimes(2);
        expect(counter.val()).toBe('1.5');
    });

    test('main_api change, drawer callbacks, WI expand/collapse, and user_stats_button delegate cleanly', async () => {
        const apiEvents = [];
        onEvent(event_types.MAIN_API_CHANGED, (payload) => apiEvents.push(payload));

        const harness = createShellDomHarness({ main_api: 'kobold' });
        harness.bindings.bindShellDomHandlers();

        $('#main_api').trigger('change');
        await flushAsync();
        expect(harness.host.cancelStatusCheck).toHaveBeenCalledWith('Canceled because main api changed');
        expect(harness.host.changeMainAPI).toHaveBeenCalledTimes(1);
        expect(harness.host.saveSettingsDebounced).toHaveBeenCalledTimes(1);
        expect(apiEvents).toEqual([{ apiId: 'kobold' }]);

        const opener = $('.drawer-opener')[0];
        const toggle = $('.drawer-toggle')[0];
        $(opener).trigger('click');
        $(toggle).trigger('click');
        expect(harness.drawerOpenerCalls[0].receiver).toBe(opener);
        expect(harness.navbarIconCalls[0].receiver).toBe(toggle);

        document.getElementById('OpenAllWIEntries').click();
        await flushAsync();
        expect(harness.host.flushPendingWorldEntries).toHaveBeenCalledTimes(1);
        expect(harness.host.toggleDrawer).toHaveBeenCalledTimes(2);

        document.getElementById('CloseAllWIEntries').click();
        expect(harness.host.toggleDrawer).toHaveBeenCalledTimes(4);

        $('.user_stats_button').trigger('click');
        expect(harness.host.userStatsHandler).toHaveBeenCalledTimes(1);
    });
});
