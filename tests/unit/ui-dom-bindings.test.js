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
import { createChatDomBindings } from '../../public/scripts/ui/chat-dom-bindings.js';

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
