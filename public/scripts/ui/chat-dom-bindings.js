// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    getLastMessageScrollTop,
    resolveChatScrollLock,
} from '../chat-scroll.js';
import {
    debounce_timeout,
    SWIPE_DIRECTION,
    SWIPE_STATE,
} from '../constants.js';
import { DragAndDropHandler } from '../dragdrop.js';
import { event_types, eventSource } from '../events.js';
import { settleMessageDeleted } from '../floor-state.js';
import { t } from '../i18n.js';
import { isKnownActivePersonaAvatar } from '../lib/active-personas.js';
import { ensureIzoomifyLoaded } from '../lib/lazy-classic-libs.js';
import { isAnyNativePopupOpen } from '../lib/popup-dialog.js';
import { SimpleMutex } from '../util/SimpleMutex.js';
import { characters, this_chid } from '../state/character-catalog-store.js';
import {
    chat,
    chat_metadata,
    is_delete_mode,
    lastAutoScrollTop,
    name1,
    name2,
    neutralCharacterName,
    scrollLock,
    setIsDeleteMode,
    setLastAutoScrollTop,
    setScrollLock,
    setSwipesEnabled,
    swipeState,
    this_edit_mes_id,
} from '../state/chat-session-store.js';
import {
    is_send_press,
    setIsSendPress,
    setIsSendTextareaComposing,
} from '../state/generation-runtime-store.js';
import {
    animation_duration,
    animation_easing,
    setChatDragDropHandler,
} from '../state/ui-shell-store.js';

/**
 * Creates the chat DOM event bindings controller owning message-delete mode
 * state, the chat options menu popper, and the lazily captured send-form
 * CSS display value.
 * Does not read `host` properties or query the DOM during construction.
 * @param {object} host Host dependency bridge
 */
export function createChatDomBindings(host) {
    let optionsPopper = null;
    let this_del_mes = -1;
    let deleteToolCallsInDeleteMode = true;
    let css_send_form_display;

    /**
     * Enters message delete mode and toggles checkbox controls when deletion is allowed.
     * @param {boolean} fromSlashCommand
     * @param {boolean} [deleteToolCalls=true]
     */
    function openMessageDelete(fromSlashCommand, deleteToolCalls = true) {
        host.closeMessageEditor();
        host.hideSwipeButtons();
        const isSendPress = is_send_press;
        const selectedGroup = host.getSelectedGroup();
        const isGroupGenerating = host.getIsGroupGenerating();
        if (fromSlashCommand || (!isSendPress) || (selectedGroup && !isGroupGenerating)) {
            $('#dialogue_del_mes').css('display', 'block');
            $('#send_form').css('display', 'none');
            host.getChatElement().addClass('delete_mode');
            $('.del_checkbox').each(function () {
                $(this).css('display', 'grid');
                $(this).parent().children('.for_checkbox').css('display', 'none');
            });
        } else {
            console.debug(`
            ERR -- could not enter del mode
            this_chid: ${this_chid}
            is_send_press: ${isSendPress}
            selected_group: ${selectedGroup}
            is_group_generating: ${isGroupGenerating}`);
        }
        this_del_mes = -1;
        deleteToolCallsInDeleteMode = deleteToolCalls;
        setIsDeleteMode(true);
    }

    /**
     * Binds all chat-domain DOM listeners and initializes chat popper and
     * drag-and-drop handlers.
     */
    function bindChatDomHandlers() {
        css_send_form_display = $('<div id=send_form></div>').css('display');

        //////////INPUT BAR FOCUS-KEEPING LOGIC/////////////
        let S_TAPreviouslyFocused = false;
        $('#send_textarea').on('focusin focus click', () => {
            S_TAPreviouslyFocused = true;
        });
        $('#send_textarea').on('compositionstart', () => {
            setIsSendTextareaComposing(true);
        });
        $('#send_textarea').on('compositionend', () => {
            setIsSendTextareaComposing(false);
        });
        $('#send_textarea').on('blur', () => {
            setIsSendTextareaComposing(false);
        });
        $('#send_but, #option_regenerate, #option_continue, #mes_continue, #mes_impersonate').on('click', () => {
            if (S_TAPreviouslyFocused) {
                $('#send_textarea').trigger('focus');
            }
        });
        $(document).on('click', event => {
            if ($(':focus').attr('id') !== 'send_textarea') {
                var validIDs = ['options_button', 'send_but', 'mes_impersonate', 'mes_continue', 'send_textarea', 'option_regenerate', 'option_continue'];
                if (!validIDs.includes($(event.target).attr('id'))) {
                    S_TAPreviouslyFocused = false;
                }
            } else {
                S_TAPreviouslyFocused = true;
            }
        });

        /////////////////

        $('#swipes-checkbox').on('change', function () {
            const swipes = !!$('#swipes-checkbox').prop('checked');
            setSwipesEnabled(swipes);
            if (swipes) {
                host.showSwipeButtons();
            } else {
                host.hideSwipeButtons();
            }
            host.saveSettingsDebounced();
        });

        ///// SWIPE BUTTON CLICKS ///////

        //limit swiping to only last message clicks
        $(document).on('click', '.last_mes .swipe_right', async (e, data) => await host.swipe(e, SWIPE_DIRECTION.RIGHT, data));
        $(document).on('click', '.last_mes .swipe_left', async (e, data) => await host.swipe(e, SWIPE_DIRECTION.LEFT, data));

        $('#mes_impersonate').on('click', function () {
            $('#option_impersonate').trigger('click');
        });

        $('#mes_continue').on('click', function () {
            $('#option_continue').trigger('click');
        });

        const userInputGenerateMutex = new SimpleMutex((...args) => host.sendTextareaMessage(...args));
        $('#send_but').on('click', async function () {
            if (typeof host.sendChatInput === 'function') {
                await host.sendChatInput();
                return;
            }
            await userInputGenerateMutex.update();
        });

        const cssAutofit = Boolean(globalThis.CSS?.supports?.('field-sizing', 'content'));
        if (!cssAutofit) {
            /**
             * Sets the scroll height of the edit textarea to fit the content.
             * @param {HTMLTextAreaElement} e Textarea element to auto-fit
             */
            function autoFitEditTextArea(e) {
                const chatElement = host.getChatElement();
                const scrollTop = chatElement.scrollTop();
                e.style.height = '0px';
                const newHeight = e.scrollHeight + 4;
                e.style.height = `${newHeight}px`;
                chatElement.scrollTop(scrollTop);
            }
            const autoFitEditTextAreaDebounced = host.debounce(autoFitEditTextArea, debounce_timeout.short);
            document.addEventListener('input', e => {
                if (e.target instanceof HTMLTextAreaElement && e.target.classList.contains('edit_textarea')) {
                    const scrollbarShown = e.target.clientWidth < e.target.offsetWidth && e.target.offsetHeight >= window.innerHeight * 0.75;
                    const immediately = (e.target.scrollHeight > e.target.offsetHeight && !scrollbarShown) || e.target.value === '';
                    immediately ? autoFitEditTextArea(e.target) : autoFitEditTextAreaDebounced(e.target);
                }
            });
        }

        const chatElementScroll = document.getElementById('chat');
        const chatScrollHandler = function () {
            const powerUser = host.getPowerUser();
            const scrollToMessageTop = Boolean(
                powerUser.auto_scroll_chat_to_bottom !== false && powerUser.auto_scroll_to_new_message_top,
            );
            const lastMessageTop = scrollToMessageTop ? getLastMessageScrollTop(chatElementScroll) : null;
            const next = resolveChatScrollLock({
                waifuMode: Boolean(powerUser.waifuMode),
                scrollToMessageTop,
                currentScrollLock: scrollLock,
                scrollTop: chatElementScroll.scrollTop,
                scrollHeight: chatElementScroll.scrollHeight,
                clientHeight: chatElementScroll.clientHeight,
                lastMessageTop,
                lastAutoScrollTop: lastAutoScrollTop,
            });
            setScrollLock(next.scrollLock);
            if (next.clearLastAutoScrollTop) {
                setLastAutoScrollTop(null);
            }
        };
        chatElementScroll.addEventListener('scroll', chatScrollHandler, { passive: true });

        $(document).on('click', '.mes', function () {
            //when a 'delete message' parent div is clicked
            // and we are in delete mode and del_checkbox is visible
            if (!is_delete_mode || !$(this).children('.del_checkbox').is(':visible')) {
                return;
            }
            $('.mes').children('.del_checkbox').each(function () {
                $(this).prop('checked', false);
                $(this).parent().removeClass('selected');
            });
            $(this).addClass('selected'); //sets the bg of the mes selected for deletion
            var i = Number($(this).attr('mesid')); //checks the message ID in the chat
            i = host.getMessageDeletionStartId(i, deleteToolCallsInDeleteMode);
            this_del_mes = i;
            //as long as the current message ID is less than the total chat length
            while (i < chat.length) {
                //sets the bg of the all msgs BELOW the selected .mes
                $(`.mes[mesid="${i}"]`).addClass('selected');
                $(`.mes[mesid="${i}"]`).children('.del_checkbox').prop('checked', true);
                i++;
            }
        });

        /**
         * Handles the deletion of a chat file, including group chats.
         *
         * @param {string} chatFile - The name of the chat file to delete.
         * @param {object} group - The group object if the chat is part of a group.
         * @param {boolean} [fromSlashCommand=false] - Whether the deletion was triggered from a slash command.
         * @returns {Promise<void>}
         */
        async function handleDeleteChat(chatFile, group, fromSlashCommand = false) {
            const normalizedTarget = String(chatFile || '').replace(/\.jsonl$/i, '');
            const selectedGroup = host.getSelectedGroup();
            const groups = host.getGroups();
            const thisChid = this_chid;
            const isDeletingCurrentChat = group
                ? (selectedGroup === group && String(groups.find(x => x.id === group)?.chat_id || '').replace(/\.jsonl$/i, '') === normalizedTarget)
                : (!selectedGroup && thisChid !== undefined && String(characters[thisChid]?.chat || '').replace(/\.jsonl$/i, '') === normalizedTarget);
            let guardPromise = null;
            try {
                if (isDeletingCurrentChat) {
                    guardPromise = host.confirmChatSwitchGuard();
                    if (!await guardPromise) {
                        return;
                    }
                }

                // Close past chat popup.
                $('#select_chat_cross').trigger('click');

                const loader = host.loader;
                const loaderHandle = loader.show({
                    slug: 'chat-delete',
                    title: t`Delete Chat`,
                    message: t`Deleting chat…`,
                    toastMode: loader.ToastMode.STATIC,
                });

                try {
                    if (group) {
                        await host.deleteGroupChat(group, chatFile, { skipSwitchGuard: true });
                    } else {
                        await host.delChat(`${normalizedTarget}.jsonl`, { skipSwitchGuard: true });
                    }
                } catch (error) {
                    loaderHandle.hide();
                    throw error;
                }

                if (fromSlashCommand) {  // When called from `/delchat` command, don't re-open the history view.
                    $('#options').hide();  // Hide option popup menu.
                    await loaderHandle.hide();
                } else {  // Open the history view again after 2 seconds (delay to avoid edge cases for deleting last chat).
                    setTimeout(async function () {
                        $('#option_select_chat').trigger('click');
                        $('#options').hide();  // Hide option popup menu.
                        await loaderHandle.hide();
                    }, 2000);
                }
            } finally {
                guardPromise?.releaseBumpedEpoch?.();
            }
        }

        $(document).on('click', '.PastChat_cross', async function (e, { fromSlashCommand = false } = {}) {
            e.stopPropagation();
            const deleteFileName = $(this).attr('file_name');
            console.debug('detected cross click for' + deleteFileName);

            // Skip confirmation if called from a slash command.
            if (fromSlashCommand) {
                await handleDeleteChat(deleteFileName, host.getSelectedGroup(), true);
                return;
            }

            const result = await host.callGenericPopup('<h3>' + t`Delete the Chat File?` + '</h3>', host.POPUP_TYPE.CONFIRM);
            if (result === host.POPUP_RESULT.AFFIRMATIVE) {
                await handleDeleteChat(deleteFileName, host.getSelectedGroup(), false);
            }
        });

        $(document).on('click', '.renameChatButton', async function (e) {
            e.stopPropagation();
            const oldFileName = $(this).closest('.select_chat_block_wrapper').find('.select_chat_block_filename').text().replace(/\.jsonl$/i, '');

            const popupText = await host.renderTemplateAsync('chatRename');
            const newName = await host.callGenericPopup(popupText, host.POPUP_TYPE.INPUT, oldFileName);

            if (!newName || typeof newName !== 'string' || newName == oldFileName) {
                console.log('no new name found, aborting');
                return;
            }

            const result = await host.renameChat(oldFileName, newName);
            if (!result?.ok) {
                return;
            }

            await host.delay(250);
            $('#option_select_chat').trigger('click');
            $('#options').hide();
        });

        $(document).on('click', '.exportChatButton, .exportRawChatButton', async function (e) {
            e.stopPropagation();
            const format = $(this).data('format') || 'txt';
            const filename = $(this).closest('.select_chat_block_wrapper').find('.select_chat_block_filename').text().replace(/\.jsonl$/i, '').trim();
            const activeChatId = String(host.getCurrentChatId?.() || '').replace(/\.jsonl$/i, '').trim();
            const isExportingActiveChat = Boolean(filename) && filename === activeChatId;
            if (isExportingActiveChat) {
                if (host.isChatTransitionInProgress?.()) {
                    globalThis.toastr.warning(t`Please wait until the chat finishes loading before exporting.`, t`Export`);
                    return;
                }
                const saved = await host.saveChatConditional();
                if (saved === false) {
                    return;
                }
            }
            console.log(`exporting ${filename} in ${format} format`);

            const exportfilename = `${filename}.${format}`;
            const thisChid = this_chid;
            const body = {
                is_group: !!host.getSelectedGroup(),
                avatar_url: characters[thisChid]?.avatar,
                file: `${filename}.jsonl`,
                exportfilename,
                format,
            };
            try {
                await host.downloadFromServer({
                    ticketUrl: '/api/chats/export/ticket',
                    fileName: exportfilename,
                    mimeType: format === 'txt' ? 'text/plain' : 'application/x-ndjson',
                    headers: host.getRequestHeaders(),
                    body: JSON.stringify(body),
                });
            } catch (error) {
                console.error(`Chat export failed: ${error?.message}`);
                await host.delay(250);
                globalThis.toastr.error(`Error: ${error?.serverMessage || error?.message || 'Unknown error'}`);
            }
        });

        optionsPopper = host.Popper.createPopper(document.getElementById('options_button'), document.getElementById('options'), {
            placement: 'top-start',
        });

        const button = $('#options_button');
        const menu = $('#options');
        let isOptionsMenuVisible = false;

        function showMenu() {
            host.showBookmarksButtons();
            menu.fadeIn(animation_duration);
            optionsPopper.update();
            isOptionsMenuVisible = true;
        }

        function hideMenu() {
            menu.fadeOut(animation_duration);
            optionsPopper.update();
            isOptionsMenuVisible = false;
        }

        button.on('click', function (event) {
            event.stopPropagation();
            if (isOptionsMenuVisible) {
                hideMenu();
            } else {
                showMenu();
            }
        });
        $('#immersive_mode_toggle').on('click', async function () {
            await host.toggleImmersiveMode();
        });
        $('#immersiveExitButton').on('click', async function () {
            await host.setImmersiveMode(false);
        });
        $('#immersiveExitButton').on('keydown', async function (event) {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                await host.setImmersiveMode(false);
            }
        });
        document.addEventListener('fullscreenchange', () => { void host.onImmersiveFullscreenChanged(); });
        document.addEventListener('webkitfullscreenchange', () => { void host.onImmersiveFullscreenChanged(); });
        host.updateImmersiveModeUi();
        $(document).on('click', function (event) {
            if (!isOptionsMenuVisible) return;
            const targetEl = event.target instanceof Element
                ? event.target
                : event.target?.parentElement ?? null;
            if (!targetEl?.closest?.('#options, #options_button')) {
                hideMenu();
            }
        });

        ///////////// OPTIMIZED LISTENERS FOR LEFT SIDE OPTIONS POPUP MENU //////////////////////
        $('#options [id]').on('click', async function (event, customData) {
            const fromSlashCommand = customData?.fromSlashCommand || false;
            const deleteToolCalls = customData?.deleteToolCalls ?? true;
            var id = $(this).attr('id');

            // Check whether a custom prompt was provided via custom data (for example through a slash command)
            const additionalPrompt = customData?.additionalPrompt?.trim() || undefined;
            const buildOrFillAdditionalArgs = (args = {}) => ({
                ...args,
                ...(additionalPrompt !== undefined && { quiet_prompt: additionalPrompt, quietToLoud: true }),
            });

            if (id == 'option_select_chat') {
                if (this_chid === undefined && !is_send_press && !host.getSelectedGroup()) {
                    await host.openPermanentAssistantCard();
                }
                const selectedGroup = host.getSelectedGroup();
                const isGroupGenerating = host.getIsGroupGenerating();
                const thisChid = this_chid;
                const isSendPress = is_send_press;
                if ((selectedGroup && !isGroupGenerating) || (thisChid !== undefined && !isSendPress) || fromSlashCommand) {
                    await host.displayPastChats();
                    //this is just to avoid the shadow for past chat view when using /delchat
                    //however, the dialog popup still gets one..
                    if (!fromSlashCommand) {
                        console.log('displaying shadow');
                        $('#shadow_select_chat_popup').css('display', 'block');
                        $('#shadow_select_chat_popup').css('opacity', 0.0);
                        $('#shadow_select_chat_popup').transition({
                            opacity: 1.0,
                            duration: animation_duration,
                            easing: animation_easing,
                        });
                    }
                }
            } else if (id == 'option_start_new_chat') {
                const selectedGroup = host.getSelectedGroup();
                const thisChid = this_chid;
                if (selectedGroup || thisChid !== undefined) {
                    let guardPromise = null;
                    try {
                        guardPromise = host.confirmChatSwitchGuard();
                        if (!await guardPromise) {
                            return;
                        }
                        let deleteCurrentChat = false;
                        const result = await host.Popup.show.confirm(t`Start new chat?`, await host.renderTemplateAsync('newChatConfirm'), {
                            onClose: () => { deleteCurrentChat = !!$('#del_chat_checkbox').prop('checked'); },
                        });
                        if (!result) {
                            return;
                        }

                        await host.doNewChat({ deleteCurrentChat: deleteCurrentChat, skipSwitchGuard: true });
                    } finally {
                        guardPromise?.releaseBumpedEpoch?.();
                    }
                } else {
                    const alreadyInTempChat = thisChid === undefined && name2 === neutralCharacterName;
                    await host.newAssistantChat({ temporary: alreadyInTempChat });
                }
            } else if (id == 'option_regenerate') {
                const thisEditMesId = this_edit_mes_id;
                //Attempting to regenerate a user message will instead generate a new message.
                if (chat.length && chat.length - 1 === thisEditMesId && chat[thisEditMesId]?.is_user == false) {
                    globalThis.toastr.warning(t`Finish the edit before starting a generation.`, t`You cannot regenerate the message you are editing.`);
                    return;
                }
                if (is_send_press == false) {
                    if (host.getSelectedGroup()) {
                        host.regenerateGroup();
                    } else {
                        setIsSendPress(true);
                        host.Generate('regenerate', buildOrFillAdditionalArgs());
                    }
                }
            } else if (id == 'option_impersonate') {
                if (is_send_press == false || fromSlashCommand) {
                    setIsSendPress(true);
                    host.Generate('impersonate', buildOrFillAdditionalArgs());
                }
            } else if (id == 'option_impersonate_settings') {
                hideMenu();
                await host.openImpersonateSettingsPopup({
                    context: host.getContext(),
                    powerUser: host.getPowerUser(),
                    saveSettingsDebounced: host.saveSettingsDebounced,
                });
                return;
            } else if (id == 'option_continue') {
                if (swipeState == SWIPE_STATE.EDITING) {
                    globalThis.toastr.warning(t`Confirm the edit to start a generation.`, t`You cannot send a message during a swipe-edit.`);
                    return;
                }
                const canContinue = typeof host.canContinueMessage === 'function'
                    ? host.canContinueMessage()
                    : (() => {
                        if (chat.length && chat.length - 1 === this_edit_mes_id) {
                            globalThis.toastr.warning(t`Finish the edit before starting a generation.`, t`You cannot continue the message you are editing.`);
                            return false;
                        }
                        return true;
                    })();
                if (!canContinue) {
                    return;
                }

                if (is_send_press == false || fromSlashCommand) {
                    setIsSendPress(true);
                    host.Generate('continue', buildOrFillAdditionalArgs());
                }
            } else if (id == 'option_delete_mes') {
                setTimeout(() => openMessageDelete(fromSlashCommand, deleteToolCalls), animation_duration);
            } else if (id == 'option_search_chat') {
                await host.toggleCurrentChatToolsPanel();
            } else if (id == 'option_close_chat') {
                await host.closeCurrentChat();
            } else if (id === 'option_settings') {
                await host.toggleImmersiveMode();
            }
            hideMenu();
        });

        $('#newChatFromManageScreenButton').on('click', async function () {
            if (!await host.doNewChat({ deleteCurrentChat: false })) {
                return;
            }
            $('#select_chat_cross').trigger('click');
        });

        //////////////////////////////////////////////////////////////////////////////////////////////

        //functionality for the cancel delete messages button, reverts to normal display of input form
        $('#dialogue_del_mes_cancel').on('click', function () {
            $('#dialogue_del_mes').css('display', 'none');
            $('#send_form').css('display', css_send_form_display);
            host.getChatElement().removeClass('delete_mode');
            $('.del_checkbox').each(function () {
                $(this).css('display', 'none');
                $(this).parent().children('.for_checkbox').css('display', 'block');
                $(this).parent().removeClass('selected');
                $(this).prop('checked', false);
            });
            host.showSwipeButtons();
            this_del_mes = -1;
            setIsDeleteMode(false);
        });

        //confirms message deletion with the "ok" button
        $('#dialogue_del_mes_ok').on('click', async function () {
            const chatElement = host.getChatElement();
            $('#dialogue_del_mes').css('display', 'none');
            $('#send_form').css('display', css_send_form_display);
            chatElement.removeClass('delete_mode');
            $('.del_checkbox').each(function () {
                $(this).css('display', 'none');
                $(this).parent().children('.for_checkbox').css('display', 'block');
                $(this).parent().removeClass('selected');
                $(this).prop('checked', false);
            });

            if (this_del_mes >= 0) {
                const deletedPlayablePrefix = chat
                    .slice(0, this_del_mes)
                    .reduce((count, message) => count + (message && !message.is_system ? 1 : 0), 0);
                const deletedPlayableCount = chat
                    .slice(this_del_mes)
                    .reduce((count, message) => count + (message && !message.is_system ? 1 : 0), 0);
                const deletedAssistantPrefix = chat
                    .slice(0, this_del_mes)
                    .reduce((count, message) => count + (message && !message.is_system && !message.is_user ? 1 : 0), 0);
                const deletedAssistantCount = chat
                    .slice(this_del_mes)
                    .reduce((count, message) => count + (message && !message.is_system && !message.is_user ? 1 : 0), 0);
                chatElement.find(`.mes[mesid="${this_del_mes}"]`).nextAll('div').remove();
                chatElement.find(`.mes[mesid="${this_del_mes}"]`).remove();
                chat.length = this_del_mes;
                chat_metadata.tainted = true;
                // Requested before saving, as another chat can be opened during the save.
                const settled = settleMessageDeleted(this_del_mes);
                await host.saveChatConditional();
                chatElement.scrollTop(chatElement[0].scrollHeight);
                const updatedChatLength = chat.length;
                await settled;
                await eventSource.emit(event_types.MESSAGE_DELETED, updatedChatLength, {
                    kind: 'delete',
                    deletedFromIndex: updatedChatLength,
                    deletedPlayableSeqFrom: deletedPlayableCount > 0 ? deletedPlayablePrefix + 1 : null,
                    deletedPlayableSeqTo: deletedPlayableCount > 0 ? deletedPlayablePrefix + deletedPlayableCount : null,
                    deletedAssistantSeqFrom: deletedAssistantCount > 0 ? deletedAssistantPrefix + 1 : null,
                    deletedAssistantSeqTo: deletedAssistantCount > 0 ? deletedAssistantPrefix + deletedAssistantCount : null,
                });
                chatElement.find('.mes').removeClass('last_mes');
                chatElement.find('.mes').last().addClass('last_mes');
            } else {
                console.log('this_del_mes is not >= 0, not deleting');
            }

            host.showSwipeButtons();
            this_del_mes = -1;
            setIsDeleteMode(false);
        });

        $('#select_chat_cross').on('click', function () {
            const animationDuration = animation_duration;
            $('#shadow_select_chat_popup').transition({
                opacity: 0,
                duration: animationDuration,
                easing: animation_easing,
            });
            setTimeout(function () { $('#shadow_select_chat_popup').css('display', 'none'); }, animationDuration);
        });

        $(document).on('pointerup', '.mes_copy', async function () {
            if (this_chid !== undefined || host.getSelectedGroup() || name2 === neutralCharacterName) {
                try {
                    const messageId = $(this).closest('.mes').attr('mesid');
                    const text = chat[messageId].mes;
                    await host.copyText(text);
                    globalThis.toastr.info(t`Copied!`, '', { timeOut: 2000 });
                } catch (err) {
                    console.error('Failed to copy: ', err);
                }
            }
        });

        //********************
        //***Message Editor***
        $(document).on('click', '.mes_edit', async function () {
            if (is_delete_mode) {
                return;
            }
            if (this_chid !== undefined || host.getSelectedGroup() || name2 === neutralCharacterName) {
                const editMesId = Number($(this).closest('.mes').attr('mesid'));
                const thisEditMesId = this_edit_mes_id;
                if (thisEditMesId >= 0) {
                    const mes_edited = host.getChatElement().find(`[mesid="${thisEditMesId}"]`).find('.mes_edit_done');
                    if (thisEditMesId === chat.length - 1 && chat[thisEditMesId]) {
                        let run_edit = true;
                        if (chat[thisEditMesId].swipe_id !== undefined) {
                            if (chat[thisEditMesId].swipes.length === chat[thisEditMesId].swipe_id) {
                                run_edit = false;
                            }
                        }
                        if (run_edit) {
                            host.hideSwipeButtons();
                        }
                    }
                    await host.messageEditDone(mes_edited);
                }

                await host.messageEdit(editMesId);
            }
        });

        $(document).on('input', '#curEditTextarea', function () {
            if (host.getPowerUser().auto_save_msg_edits === true) {
                host.messageEditAuto($(this));
            }
        });

        $(document).on('click', '.extraMesButtonsHint', function (e) {
            const $hint = $(e.target);
            const $buttons = $hint.siblings('.extraMesButtons');
            const animationDuration = animation_duration;
            const animationEasing = animation_easing;

            $hint.transition({
                opacity: 0,
                duration: animationDuration,
                easing: animationEasing,
                complete: function () {
                    $hint.hide();
                    $buttons
                        .addClass('visible')
                        .css({
                            opacity: 0,
                            display: 'flex',
                        })
                        .transition({
                            opacity: 1,
                            duration: animationDuration,
                            easing: animationEasing,
                        });
                },
            });
        });

        $(document).on('click', function (e) {
            // Expanded options don't need to be closed
            if (host.getPowerUser().expand_message_actions) {
                return;
            }

            // Check if the click was outside the relevant elements
            if (!$(e.target).closest('.extraMesButtons, .extraMesButtonsHint').length) {
                const $visibleButtons = $('.extraMesButtons.visible');

                if (!$visibleButtons.length) {
                    return;
                }

                const $hiddenHints = $('.extraMesButtonsHint:hidden');
                const animationDuration = animation_duration;
                const animationEasing = animation_easing;

                // Transition out the .extraMesButtons first
                $visibleButtons.transition({
                    opacity: 0,
                    duration: animationDuration,
                    easing: animationEasing,
                    complete: function () {
                        // Hide the .extraMesButtons after the transition
                        $(this)
                            .hide()
                            .removeClass('visible');

                        // Transition the .extraMesButtonsHint back in
                        $hiddenHints
                            .show()
                            .transition({
                                opacity: 0.3,
                                duration: animationDuration,
                                easing: animationEasing,
                                complete: function () {
                                    $(this).css('opacity', '');
                                },
                            });
                    },
                });
            }
        });

        $(document).on('click', '.mes_edit_cancel', async function () {
            await host.messageEditCancel.call(this, this_edit_mes_id);
        });

        $(document).on('click', '.mes_edit_up', async function () {
            const thisEditMesId = this_edit_mes_id;
            if (thisEditMesId <= 0) {
                return;
            }
            const targetId = Number(thisEditMesId) - 1;
            await host.messageEditMove(thisEditMesId, targetId);
        });

        $(document).on('click', '.mes_edit_down', async function () {
            const thisEditMesId = this_edit_mes_id;
            if (thisEditMesId >= chat.length - 1) {
                return;
            }

            const targetId = Number(thisEditMesId) + 1;
            await host.messageEditMove(thisEditMesId, targetId);
        });

        $(document).on('click', '.mes_edit_copy', async function () {
            const confirmation = await host.callGenericPopup(t`Create a copy of this message?`, host.POPUP_TYPE.CONFIRM);
            if (!confirmation) {
                return;
            }

            host.hideSwipeButtons();
            const chatElement = host.getChatElement();
            const oldScroll = chatElement[0].scrollTop;
            const thisEditMesId = this_edit_mes_id;
            const clone = globalThis.structuredClone(chat[thisEditMesId]);
            clone.send_date = Date.now();
            const this_edit_mes_element = $(this).closest('.mes');
            clone.mes = this_edit_mes_element.find('.edit_textarea').val().toString();

            if (host.getPowerUser().trim_spaces) {
                clone.mes = clone.mes.trim();
            }

            const insertAt = Number(thisEditMesId) + 1;
            chat.splice(insertAt, 0, clone);
            const newMessageElement = host.updateMessageElement(clone);
            this_edit_mes_element.after(newMessageElement);

            host.updateViewMessageIds();
            // Requested before saving, as another chat can be opened during the save.
            const settled = settleMessageDeleted(insertAt);
            await host.saveChatConditional();
            await settled;
            chatElement[0].scrollTop = oldScroll;
            host.showSwipeButtons();
        });

        $(document).on('click', '.mes_edit_delete', async function (event, customData) {
            const fromSlashCommand = customData?.fromSlashCommand || false;
            const thisEditMesId = this_edit_mes_id;
            const powerUser = host.getPowerUser();
            const message = chat[thisEditMesId];
            const selectedSwipe = message.swipe_id ?? undefined;
            const swipesArray = Array.isArray(message.swipes) ? message.swipes : [];
            const canDeleteSwipe = powerUser.confirm_message_delete && !fromSlashCommand && !message.is_user && swipesArray.length > 1 && thisEditMesId === chat.length - 1 && selectedSwipe !== undefined;
            await host.deleteMessage(Number(thisEditMesId), canDeleteSwipe ? selectedSwipe : undefined, powerUser.confirm_message_delete && fromSlashCommand !== true);
        });

        $(document).on('click', '.mes_edit_done', async function () {
            await host.messageEditDone($(this));
        });

        //**************************CHAT IMPORT EXPORT*************************//
        $('#chat_import_button').on('click', function () {
            $('#chat_import_file').trigger('click');
        });

        host.wireChatMergeSplit();

        $('#chat_import_file').on('change', async function (e) {
            const targetElement = e.target;
            const formElement = document.getElementById('form_import_chat');
            if (!(targetElement instanceof HTMLInputElement) || !(formElement instanceof HTMLFormElement)) {
                return;
            }

            const importedFileNames = [];

            for (const file of targetElement.files) {
                const ext = file.name.match(/\.(\w+)$/);
                const format = ext?.[1]?.toLowerCase();

                if (!['json', 'jsonl'].includes(format)) {
                    globalThis.toastr.warning(t`Only JSON and JSONL files are supported for chat imports.`);
                    continue;
                }

                const selectedGroup = host.getSelectedGroup();
                if (selectedGroup && format === 'json') {
                    globalThis.toastr.warning(t`Only Luker's own format is supported for group chat imports. Sorry!`);
                    continue;
                }

                const formData = new FormData(formElement);
                formData.set('file_type', format);
                formData.set('avatar', file);
                formData.set('user_name', name1);

                const importFn = selectedGroup ? host.importGroupChat : host.importCharacterChat;
                const result = await importFn(formData, { refresh: false });
                importedFileNames.push(...result);
            }

            if (importedFileNames.length > 0) {
                globalThis.toastr.success(t`Successfully imported ${importedFileNames.length} chat(s).`);
            }

            await host.displayPastChats(importedFileNames);

            targetElement.value = '';
        });

        $(document).on('click', '.mes_stop', function () {
            host.stopGeneration();
        });

        $(document).on('click', '#form_sheld .stscript_continue', function () {
            host.pauseScriptExecution();
        });

        $(document).on('click', '#form_sheld .stscript_pause', function () {
            host.pauseScriptExecution();
        });

        $(document).on('click', '#form_sheld .stscript_stop', function () {
            host.stopScriptExecution();
        });

        $(document).on('click', '.mes .avatar', function () {
            const messageElement = $(this).closest('.mes');
            const thumbURL = $(this).children('img').attr('src');
            const charsPath = '/characters/';
            const targetAvatarImg = thumbURL.substring(thumbURL.lastIndexOf('=') + 1);
            const charname = targetAvatarImg.replace('.png', '');
            const isValidCharacter = characters.some(x => x.avatar === decodeURIComponent(targetAvatarImg));
            const powerUser = host.getPowerUser();
            const animationDuration = animation_duration;

            // Remove existing zoomed avatars for characters that are not the clicked character when moving UI is not enabled
            if (!powerUser.movingUI) {
                $('.zoomed_avatar').each(function () {
                    const currentForChar = $(this).attr('forChar');
                    if (currentForChar !== charname && typeof currentForChar !== 'undefined') {
                        console.debug(`Removing zoomed avatar for character: ${currentForChar}`);
                        $(this).remove();
                    }
                });
            }

            const avatarSrc = (host.isDataURL(thumbURL) || /^\/?img\/(?:.+)/.test(thumbURL)) ? thumbURL : charsPath + targetAvatarImg;
            if ($(`.zoomed_avatar[forChar="${charname}"]`).length) {
                console.debug('removing container as it already existed');
                $(`.zoomed_avatar[forChar="${charname}"]`).fadeOut(animationDuration, () => {
                    $(`.zoomed_avatar[forChar="${charname}"]`).remove();
                });
            } else {
                console.debug('making new container from template');
                const template = $('#zoomed_avatar_template').html();
                const newElement = $(template);
                newElement.attr('forChar', charname);
                newElement.attr('id', `zoomFor_${charname}`);
                newElement.addClass('draggable');
                newElement.find('.drag-grabber').attr('id', `zoomFor_${charname}header`);

                $('body').append(newElement);
                newElement.fadeIn(animationDuration);
                const zoomedAvatarImgElement = $(`.zoomed_avatar[forChar="${charname}"] img`);
                if (messageElement.attr('is_user') == 'true' || (messageElement.attr('is_system') == 'true' && !isValidCharacter)) {
                    //handle user and system avatars
                    const isValidPersona = isKnownActivePersonaAvatar(decodeURIComponent(targetAvatarImg), {
                        powerUser,
                        characters,
                        thisChid: this_chid,
                        selectedGroup: host.getSelectedGroup?.(),
                    });
                    if (isValidPersona) {
                        const personaSrc = host.getUserAvatar(targetAvatarImg);
                        zoomedAvatarImgElement.attr('src', personaSrc);
                        zoomedAvatarImgElement.attr('data-izoomify-url', personaSrc);
                    } else {
                        zoomedAvatarImgElement.attr('src', thumbURL);
                        zoomedAvatarImgElement.attr('data-izoomify-url', thumbURL);
                    }
                } else if (messageElement.attr('is_user') == 'false') { //handle char avatars
                    zoomedAvatarImgElement.attr('src', avatarSrc);
                    zoomedAvatarImgElement.attr('data-izoomify-url', avatarSrc);
                }
                host.loadMovingUIState();
                $(`.zoomed_avatar[forChar="${charname}"]`).css('display', 'flex');
                host.dragElement(newElement);

                if (powerUser.zoomed_avatar_magnification) {
                    const applyIzoomify = () => {
                        if (newElement[0]?.isConnected && typeof $.fn?.izoomify === 'function') {
                            $('.zoomed_avatar_container').izoomify();
                        }
                    };
                    if (typeof $.fn?.izoomify === 'function') {
                        applyIzoomify();
                    } else {
                        ensureIzoomifyLoaded()
                            .then(() => applyIzoomify())
                            .catch((err) => console.error('[chat-dom-bindings] Failed to load izoomify:', err));
                    }
                }

                $('.zoomed_avatar, .zoomed_avatar .dragClose').on('click touchend', (e) => {
                    if (e.target.closest('.dragClose')) {
                        $(`.zoomed_avatar[forChar="${charname}"]`).fadeOut(animationDuration, () => {
                            $(`.zoomed_avatar[forChar="${charname}"]`).remove();
                        });
                    }
                });

                zoomedAvatarImgElement.on('dragstart', (e) => {
                    console.log('saw drag on avatar!');
                    e.preventDefault();
                    return false;
                });
            }
        });

        $(document).on('focus', 'input.auto-select, textarea.auto-select', function () {
            if (!host.getPowerUser().enable_auto_select_input) return;
            const control = $(this)[0];
            if (control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement) {
                control.select();
                console.debug('Auto-selecting content of input control', control);
            }
        });

        $(document).on('keydown', function (e) {
            if (e.key !== 'Escape' || e.isDefaultPrevented() || e.originalEvent?.isComposing || e.keyCode === 229) return;
            if (host.Popup?.util?.isPopupOpen?.() || isAnyNativePopupOpen() || document.querySelector('dialog[open], .lw-ws-popup, .lw-dialog-backdrop, .lw-att-lightbox')) return;
            {
                const isEditVisible = $('#curEditTextarea').is(':visible') || $('.reasoning_edit_textarea').length > 0;
                const powerUser = host.getPowerUser();
                const thisEditMesId = this_edit_mes_id;
                if (isEditVisible && powerUser.auto_save_msg_edits === false) {
                    host.closeMessageEditor('all');
                    $('#send_textarea').trigger('focus');
                    return;
                }
                if (isEditVisible && powerUser.auto_save_msg_edits === true) {
                    host.getChatElement().find(`.mes[mesid="${thisEditMesId}"] .mes_edit_done`).trigger('click');
                    host.closeMessageEditor('reasoning');
                    $('#send_textarea').trigger('focus');
                    return;
                }
                if (thisEditMesId === undefined && $('#mes_stop').is(':visible')) {
                    $('#mes_stop').trigger('click');
                    if (chat.length === 0) return;
                    const lastMessage = chat[chat.length - 1];
                    if (Array.isArray(lastMessage.swipes) && lastMessage.swipe_id == lastMessage.swipes.length) {
                        $('.last_mes .swipe_left').trigger('click');
                    }
                }
            }
        });

        setChatDragDropHandler(new DragAndDropHandler('#select_chat_popup', async (_, event) => {
            const importFile = document.getElementById('chat_import_file');
            if (importFile instanceof HTMLInputElement) {
                importFile.files = event.originalEvent.dataTransfer.files;
                $(importFile).trigger('change');
            }
        }));

        $(document).on('click', '#show_more_messages', async function (event) {
            event.stopPropagation();
            event.preventDefault();
            await host.showMoreMessages();
        });
    }

    return {
        bindChatDomHandlers,
        openMessageDelete,
    };
}
