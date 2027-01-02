// SPDX-License-Identifier: AGPL-3.0-or-later

import { event_types, eventSource } from '../events.js';
import { settleMessageDeleted } from '../floor-state.js';
import {
    chat,
    chat_metadata,
    name1,
    name2,
    setThisEditMesChname,
    setThisEditMesId,
    this_edit_mes_chname,
    this_edit_mes_id,
} from '../state/chat-session-store.js';
import { is_send_press } from '../state/generation-runtime-store.js';

/**
 * Creates the controller managing inline message editing, reordering, and editor teardown.
 * Does not read `host` properties or query the DOM during construction.
 * @param {object} host Host dependency bridge
 */
export function createMessageEditorController(host) {
    // Common code for message editor done and auto-save
    function updateMessage(div) {
        const mesBlock = div.closest('.mes_block');
        let text = mesBlock.find('.edit_textarea').val();
        if (typeof text !== 'string') {
            return;
        }
        const mesElement = div.closest('.mes');
        const mes = chat[mesElement.attr('mesid')];

        // editing old messages
        mes.extra ??= {};

        const regexPlacementEnum = host.regex_placement;
        let regexPlacement;
        if (mes?.is_user) {
            regexPlacement = regexPlacementEnum.USER_INPUT;
        } else if (mes.extra?.type === 'narrator') {
            regexPlacement = regexPlacementEnum.SLASH_COMMAND;
        } else {
            regexPlacement = regexPlacementEnum.AI_OUTPUT;
        }

        // Ignore character override if sent as system
        text = host.getRegexedString(
            text,
            regexPlacement,
            {
                characterOverride: mes.extra?.type === 'narrator' ? undefined : mes.name,
                isEdit: true,
            },
        );

        if (host.power_user.trim_spaces) {
            text = text.trim();
        }

        const bias = host.substituteParams(host.extractMessageBias(text));
        text = host.substituteParams(text);
        if (bias) {
            text = host.removeMacros(text);
        }
        const previousMes = mes.mes;
        mes.mes = text;
        if (mes.swipe_id !== undefined) {
            host.ensureSwipes(mes);
            mes.swipes[mes.swipe_id] = text;
        }
        if (text !== previousMes) {
            host.clearNativeReplayBlocks(mes);
        }

        if (mes?.is_system || mes?.is_user || mes.extra?.type === host.system_message_types.NARRATOR) {
            mes.extra.bias = bias ?? null;
        } else {
            mes.extra.bias = null;
        }

        chat_metadata.tainted = true;

        return { mesBlock, text, mes, bias };
    }

    /**
     * Re-renders a message from the current chat state after exiting edit mode.
     * @param {number} messageId
     * @param {object} [options={}]
     * @param {JQuery<HTMLElement>} [options.messageElement]
     * @param {string|null|undefined} [options.bias]
     * @param {boolean} [options.updateBias=false]
     * @returns {JQuery<HTMLElement>}
     */
    function renderEditedMessage(messageId, { messageElement = null, bias = undefined, updateBias = false } = {}) {
        const message = chat[messageId];
        if (!message) {
            return $();
        }

        const resolvedMessageElement = messageElement?.length
            ? messageElement
            : host.getChatElement().children('.mes').filter(`[mesid="${messageId}"]`);

        if (resolvedMessageElement.length === 0) {
            return resolvedMessageElement;
        }

        const messageBlock = resolvedMessageElement.find('.mes_block');
        messageBlock.find('.mes_edit_buttons').css('display', 'none').empty();
        messageBlock.find('.mes_buttons').css('display', '');
        const messageName = message.name || (message.is_user ? name1 : name2);
        const text = message?.extra?.display_text ?? message.mes;
        messageBlock.find('.mes_text')
            .empty()
            .append(host.messageFormatting(
                text,
                messageName,
                message.is_system,
                message.is_user,
                messageId,
                {},
                false,
            ));

        host.updateReasoningUI(resolvedMessageElement);

        if (updateBias) {
            messageBlock.find('.mes_bias').empty();
            messageBlock.find('.mes_bias').append(host.messageFormatting(bias, '', false, false, -1, {}, false));
        }

        host.appendMediaToMessage(message, resolvedMessageElement);
        host.addCopyToCodeBlocks(resolvedMessageElement);
        return resolvedMessageElement;
    }

    function messageEditAuto(div) {
        const updatedMessage = updateMessage(div);
        if (!updatedMessage) {
            return;
        }
        const { mesBlock, text, mes, bias } = updatedMessage;

        mesBlock.find('.mes_text').val('');
        mesBlock.find('.mes_text').val(host.messageFormatting(
            text,
            this_edit_mes_chname,
            mes.is_system,
            mes.is_user,
            this_edit_mes_id,
            {},
            false,
        ));
        mesBlock.find('.mes_bias').empty();
        mesBlock.find('.mes_bias').append(host.messageFormatting(bias, '', false, false, -1, {}, false));
        host.saveChatDebounced();
    }

    /**
     * Create the message edit UI.
     * @param {number} editMessageId The ID of the message to edit
     */
    async function messageEdit(editMessageId) {
        const editMessage = chat[editMessageId];
        if (!editMessage) {
            console.warn(`Message with id ${editMessageId} not found in chat array.`);
            return;
        }

        const chatElement = host.getChatElement();
        const messageElement = chatElement.find(`.mes[mesid="${editMessageId}"]`);
        if (messageElement.length === 0) {
            console.warn(`Message element with id ${editMessageId} not found in DOM.`);
            return;
        }

        setThisEditMesId(editMessageId);
        setThisEditMesChname(editMessage.name || (editMessage.is_user ? name1 : name2));

        host.refreshSwipeButtons();

        const chatScrollPosition = chatElement.scrollTop();
        const messageBlock = messageElement.find('.mes_block');
        const messageText = messageBlock.find('.mes_text');

        messageText.empty();
        messageBlock.find('.mes_buttons').css('display', 'none');
        const editButtons = messageBlock.find('.mes_edit_buttons');
        if (editButtons.length > 0 && editButtons[0].childElementCount === 0) {
            const tpl = document.getElementById('message_edit_buttons_template');
            if (tpl instanceof HTMLTemplateElement) {
                editButtons[0].appendChild(tpl.content.cloneNode(true));
                const savedTitle = messageElement[0]?.dataset?.addReasoningTitle;
                if (savedTitle) {
                    const addReasoningBtn = editButtons[0].querySelector('.mes_edit_add_reasoning');
                    if (addReasoningBtn instanceof HTMLElement) {
                        addReasoningBtn.title = savedTitle;
                    }
                }
            }
        }
        editButtons.css('display', 'inline-flex');

        // Also edit reasoning, if it exists
        const reasoningEdit = messageBlock.find('.mes_reasoning_edit:visible');
        if (reasoningEdit.length > 0) {
            reasoningEdit.trigger('click');
        }

        const editTextArea = document.createElement('textarea');
        editTextArea.id = 'curEditTextarea';
        editTextArea.className = 'edit_textarea mdHotkeys';
        editTextArea.dataset.macros = '';
        messageText.append(editTextArea);

        const text = host.trimSpaces(editMessage.mes || '');
        const $editTextArea = $(editTextArea);
        $editTextArea.val(text);

        const cssAutofit = Boolean(globalThis.CSS?.supports?.('field-sizing', 'content'));
        if (!cssAutofit) {
            $editTextArea.height(0);
            $editTextArea.height(editTextArea.scrollHeight);
        }

        $editTextArea.trigger('focus');

        // Sets the cursor at the end of the text
        editTextArea.setSelectionRange(text.length, text.length);

        if (Number(this_edit_mes_id) === chat.length - 1) {
            chatElement.scrollTop(chatScrollPosition);
        }

        updateEditArrowClasses();
    }

    /**
     * Close the open message editor.
     * This deletes the user's unsaved changes.
     * @param {number} [messageId=this_edit_mes_id]
     */
    async function messageEditCancel(messageId = this_edit_mes_id) {
        if (!(messageId >= 0) || !chat[messageId]) {
            return;
        }

        let thisMesDiv;
        // If this is the button then select it's parent. Otherwise, select by messageId.
        if (this?.classList?.contains('mes_edit_cancel')) {
            thisMesDiv = $(this).closest('.mes');
        } else {
            thisMesDiv = host.getChatElement().children('.mes').filter(`[mesid="${messageId}"]`);
        }

        const thisMesBlock = thisMesDiv.find('.mes_block');
        thisMesDiv.find('.mes_edit_buttons').css('display', 'none').empty();
        thisMesBlock.find('.mes_buttons').css('display', '');

        // Render the message text first so the message editor is gone before the
        // reasoning editor is cancelled: while both editors are open CSS hides
        // `.mes_reasoning_actions`, so the `:visible` check below would match
        // nothing and the reasoning textarea would be stranded.
        renderEditedMessage(messageId);

        const reasoningEditCancel = thisMesBlock.find('.mes_reasoning_edit_cancel:visible');
        if (reasoningEditCancel.length > 0) {
            reasoningEditCancel.trigger('click');
        }

        const currentEditMesId = this_edit_mes_id;
        if (messageId == currentEditMesId) {
            setThisEditMesId(undefined);
        } else {
            console.warn(`The message editor was closed on message #${messageId} while #${currentEditMesId} is being edited.`);
        }

        await eventSource.emit(event_types.MESSAGE_UPDATED, messageId);
        host.showSwipeButtons();
    }

    /**
     * Swaps chat[sourceId] with chat[targetId]. They must be adjacent.
     * @param {number} sourceId Index of the message to move
     * @param {number} targetId Index of the target message
     * @returns {Promise<boolean>} True if the messages were moved, false otherwise
     */
    async function messageEditMove(sourceId, targetId) {
        if (is_send_press) {
            console.warn(`The message #${sourceId} was not moved to #${targetId} because a generation is in progress.`);
            return false;
        }

        if (Math.abs(sourceId - targetId) !== 1) {
            console.error(`Message #${sourceId} and #${targetId} are not adjacent.`);
            return false;
        }

        const chatElement = host.getChatElement();
        const targetMessageDiv = chatElement.find(`.mes[mesid="${targetId}"]`);
        const sourceMessageDiv = chatElement.find(`.mes[mesid="${sourceId}"]`);

        if (sourceMessageDiv.length === 0 || targetMessageDiv.length === 0) {
            console.error(`Message #${sourceId} or #${targetId} were not found.`);
            return false;
        }

        if (sourceId <= targetId) {
            sourceMessageDiv.insertAfter(targetMessageDiv);
        } else {
            sourceMessageDiv.insertBefore(targetMessageDiv);
        }

        // Swap Ids.
        targetMessageDiv.attr('mesid', sourceId);
        sourceMessageDiv.attr('mesid', targetId);

        // Swap chat array entries.
        [chat[sourceId], chat[targetId]] = [chat[targetId], chat[sourceId]];

        // Update edited message id
        if (this_edit_mes_id === sourceId) {
            setThisEditMesId(targetId);
        }

        host.swapItemizedPrompts(sourceId, targetId);
        host.updateViewMessageIds();
        host.refreshSwipeButtons();
        const patched = await host.patchChatMessages([
            { op: 'replace', path: `/${sourceId}`, value: chat[sourceId] },
            { op: 'replace', path: `/${targetId}`, value: chat[targetId] },
        ]);
        if (!patched) {
            await host.saveChatConditional();
        }
        await settleMessageDeleted(Math.min(Number(sourceId), Number(targetId)));
        return true;
    }

    async function messageEditDone(div) {
        const currentEditMesId = this_edit_mes_id;
        if (!(currentEditMesId >= 0)) {
            console.trace('this_edit_mes_id cannot be blank when calling messageEditDone.');
            return;
        }
        const editedMessageId = Number(currentEditMesId);

        const updatedMessage = updateMessage(div);
        if (!updatedMessage) {
            // The editor textarea is gone, so there is nothing to save. Close the editor instead of leaving it half open.
            await messageEditCancel(editedMessageId);
            return;
        }
        let { mesBlock, bias, mes } = updatedMessage;
        host.clearNativeReplayBlocks(mes);
        if (mes?.extra && Object.hasOwn(mes.extra, 'luker_pending_client_finalize')) {
            delete mes.extra.luker_pending_client_finalize;
        }
        const activeSwipeExtra = Array.isArray(mes?.swipe_info) && typeof mes?.swipe_id === 'number'
            ? mes.swipe_info[mes.swipe_id]?.extra
            : null;
        if (activeSwipeExtra && Object.hasOwn(activeSwipeExtra, 'luker_pending_client_finalize')) {
            delete activeSwipeExtra.luker_pending_client_finalize;
        }

        const messageElement = host.getChatElement().children('.mes').filter(`[mesid="${editedMessageId}"]`);
        messageElement.find('.mes_edit_buttons').css('display', 'none').empty();
        mesBlock.find('.mes_buttons').css('display', '');

        // Close the editor before async MESSAGE_EDITED listeners run, so slow listeners
        // cannot leave the textarea stranded after the action buttons disappear.
        renderEditedMessage(editedMessageId, {
            bias: chat[editedMessageId]?.extra?.bias ?? bias,
            updateBias: true,
        });

        // Must run after the message textarea is gone: while both editors are open
        // CSS hides `.mes_reasoning_actions`, so the visible check below would match
        // nothing and the reasoning editor would stay stranded.
        const reasoningEditDone = mesBlock.find('.mes_reasoning_edit_done:visible');
        if (reasoningEditDone.length > 0) {
            reasoningEditDone.trigger('click');
        }

        setThisEditMesId(undefined);

        await eventSource.emit(event_types.MESSAGE_EDITED, editedMessageId, host.getChatMessageMutationMeta(editedMessageId));
        await eventSource.emit(event_types.MESSAGE_UPDATED, editedMessageId);
        const patched = await host.patchChatMessages([
            { op: 'replace', path: `/${editedMessageId}`, value: chat[editedMessageId] },
        ]);
        if (!patched) {
            await host.saveChatConditional();
        }
        host.showSwipeButtons();
    }

    function updateEditArrowClasses() {
        const currentEditMesId = this_edit_mes_id;
        if (!(currentEditMesId >= 0)) {
            return;
        }

        const chatElement = host.getChatElement();
        const message = chatElement.children('.mes').filter(`.mes[mesid="${currentEditMesId}"]`);

        const downButton = message.find('.mes_edit_down');
        const upButton = message.find('.mes_edit_up');
        const copyButton = message.find('.mes_edit_copy');
        const deleteButton = message.find('.mes_edit_delete');
        const lastId = Number(chatElement.find('.mes').last().attr('mesid'));
        const firstId = Number(chatElement.find('.mes').first().attr('mesid'));

        copyButton.removeClass('disabled');
        deleteButton.removeClass('disabled');

        // The last message cannot be moved down.
        downButton.toggleClass('disabled', lastId === Number(currentEditMesId));
        // The first message cannot be moved up.
        upButton.toggleClass('disabled', firstId === Number(currentEditMesId));
    }

    /**
     * Closes the message editor.
     * @param {'message'|'reasoning'|'all'} what What to close. Default is 'all'.
     */
    function closeMessageEditor(what = 'all') {
        if (what === 'message' || what === 'all') {
            const currentEditMesId = this_edit_mes_id;
            if (currentEditMesId >= 0) {
                host.getChatElement().find(`.mes[mesid="${currentEditMesId}"] .mes_edit_cancel`).trigger('click');
            }
        }
        if (what === 'reasoning' || what === 'all') {
            document.querySelectorAll('.reasoning_edit_textarea').forEach((el) => {
                const cancelButton = el.closest('.mes')?.querySelector('.mes_reasoning_edit_cancel');
                if (cancelButton instanceof HTMLElement) {
                    cancelButton.click();
                }
            });
        }
    }

    return {
        updateMessage,
        renderEditedMessage,
        messageEditAuto,
        messageEdit,
        messageEditCancel,
        messageEditMove,
        messageEditDone,
        updateEditArrowClasses,
        closeMessageEditor,
    };
}
