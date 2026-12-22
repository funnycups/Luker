// SPDX-License-Identifier: AGPL-3.0-or-later

import { shouldAutoScrollToNewMessageTop } from '../chat-scroll.js';
import { OVERSWIPE_BEHAVIOR, SWIPE_DIRECTION, SWIPE_SOURCE, SWIPE_STATE } from '../constants.js';
import { event_types, eventSource } from '../events.js';
import { settleMessageSwipeDeleted, settleMessageSwiped } from '../floor-state.js';
import { t } from '../i18n.js';
import {
    chat,
    chat_metadata,
    lastSwipeInfo,
    recentSwipes,
    setLastSwipeInfo,
    setRecentSwipes,
    setSwipeState,
    setSwipesHidden,
    swipeState,
    swipes,
    swipesHidden,
    this_edit_mes_id,
} from '../state/chat-session-store.js';
import {
    is_send_press,
    setIsSendPress,
    streamingProcessor,
} from '../state/generation-runtime-store.js';
import { animation_duration } from '../state/ui-shell-store.js';

export const PER_SWIPE_EXTRA_FIELDS = Object.freeze([
    'token_count',
    'reasoning',
    'reasoning_duration',
    'reasoning_signature',
    'reasoning_blocks',
    'reasoning_details',
    'native_parts',
    'native_content_blocks',
    'responses_output_items',
    'citations',
    'finish_reason',
    'swipe_tool_calls',
]);

/**
 * Clears per-swipe metadata fields from a message `extra` object.
 * @param {object} extra Message `extra` metadata object
 * @param {object} [options] Cleanup options
 * @param {'delete'|'empty'} [options.reasoningMode='delete'] `'delete'` removes `reasoning`; `'empty'` resets `reasoning` to `''`.
 */
export function clearPerSwipeExtraFields(extra, { reasoningMode = 'delete' } = {}) {
    if (reasoningMode !== 'delete' && reasoningMode !== 'empty') {
        throw new RangeError(`Unsupported reasoningMode: ${String(reasoningMode)}`);
    }
    if (!extra || typeof extra !== 'object') return;
    for (const key of PER_SWIPE_EXTRA_FIELDS) {
        if (key === 'reasoning' && reasoningMode === 'empty') {
            extra.reasoning = '';
        } else {
            delete extra[key];
        }
    }
}

/**
 * Formats a counter for a swipe view.
 * @param {number} current The current number of items.
 * @param {number} total The total number of items.
 * @returns {string} The formatted counter.
 */
export function formatSwipeCounter(current, total) {
    if (isNaN(current) && isNaN(total)) {
        return '';
    }
    return `${!isNaN(current) ? current : '?'}\u200b/\u200b${!isNaN(total) ? total : '?'}`;
}

/**
 * Creates a message's `swipes`, `swipe_id` and `swipe_info` if necessary.
 * @param {object} message Chat message object
 * @returns {boolean} true if the message was updated.
 */
export function ensureSwipes(message) {
    let updated = false;

    if (!message || typeof message !== 'object') {
        console.trace(`[ensureSwipes] failed. '${message}' is not an object.`);
        return updated;
    }

    // Small system messages and user messages should not have swipes.
    if (message?.is_user || message?.extra?.isSmallSys) {
        return updated;
    }

    if (!Array.isArray(message.swipes)) {
        message.swipes = [message.mes ?? ''];
        updated = true;
    }

    if (typeof message.swipe_id !== 'number') {
        message.swipe_id = 0;
        updated = true;
    }

    const createSwipeInfo = () => {
        const swipeInfo = {
            send_date: message.send_date,
            extra: {},
        };
        if (message.gen_started !== undefined) {
            swipeInfo.gen_started = message.gen_started;
        }
        if (message.gen_finished !== undefined) {
            swipeInfo.gen_finished = message.gen_finished;
        }
        return swipeInfo;
    };

    if (!Array.isArray(message.swipe_info)) {
        message.swipe_info = message.swipes.map(_ => createSwipeInfo());
        updated = true;
    }

    for (let i = 0; i < message.swipes.length; i++) {
        if (typeof message.swipes[i] !== 'string') {
            updated = true;
            console.warn('The message had a swipe that is not a string. It has has been set to \'\'.', message);
            message.swipes[i] = '';
        }
        if (!message.swipe_info[i] || typeof message.swipe_info[i] !== 'object') {
            updated = true;
            console.warn('The message had missing or invalid swipe_info for a swipe. It has been backfilled.', message);
            message.swipe_info[i] = createSwipeInfo();
        }
    }

    return updated;
}

/**
 * Creates the swipe controller managing swipe sync, button state, deletion, and navigation.
 * @param {object} host Host dependencies and live state accessors
 */
export function createSwipeController(host) {
    /**
     * Syncs the current message and all its data into the swipe data at the given message ID (or the last message if no ID is given).
     *
     * If the swipe data is invalid in some way, this function will exit out without doing anything.
     * @param {number?} [messageId=null] - The ID of the message to sync with the swipe data. If no ID is given, the last message is used.
     * @returns {boolean} Whether the message was successfully synced
     */
    function syncMesToSwipe(messageId = null) {
        if (!chat.length) {
            return false;
        }

        const targetMessageId = messageId ?? chat.length - 1;
        if (targetMessageId >= chat.length || targetMessageId < 0) {
            console.warn(`[syncMesToSwipe] Invalid message ID: ${messageId}`);
            return false;
        }

        const targetMessage = chat[targetMessageId];
        if (!targetMessage) {
            return false;
        }

        // No swipe data there yet, exit out
        if (typeof targetMessage.swipe_id !== 'number') {
            return false;
        }
        // If swipes structure is invalid, exit out
        if (!Array.isArray(targetMessage.swipe_info) || !Array.isArray(targetMessage.swipes)) {
            return false;
        }
        // If the swipe is not present yet, exit out (will be copied later)
        // "" is falsy. An empty string is a valid message.
        if (typeof targetMessage.swipes[targetMessage.swipe_id] !== 'string' || !targetMessage.swipe_info[targetMessage.swipe_id]) {
            return false;
        }

        const targetSwipeInfo = targetMessage.swipe_info[targetMessage.swipe_id];
        if (typeof targetSwipeInfo !== 'object') {
            return false;
        }

        const chatMetadata = chat_metadata;
        // Only sync swipes if the chat is not pristine, so that macros in the greeting can resolve again on swipe
        if (chatMetadata.tainted || chat.length > 1) {
            targetMessage.swipes[targetMessage.swipe_id] = targetMessage.mes;
        }

        targetSwipeInfo.send_date = targetMessage.send_date;
        if (targetMessage.gen_started !== undefined) {
            targetSwipeInfo.gen_started = targetMessage.gen_started;
        } else {
            delete targetSwipeInfo.gen_started;
        }
        if (targetMessage.gen_finished !== undefined) {
            targetSwipeInfo.gen_finished = targetMessage.gen_finished;
        } else {
            delete targetSwipeInfo.gen_finished;
        }
        targetSwipeInfo.extra = structuredClone(targetMessage.extra);

        return true;
    }

    /**
     * Syncs swipe data back to the message data at the given message ID (or the last message if no ID is given).
     * If the swipe ID is not provided, the current swipe ID in the message object is used.
     *
     * If the swipe data is invalid in some way, this function will exit out without doing anything.
     * @param {number?} [messageId=null] - The ID of the message to sync with the swipe data. If no ID is given, the last message is used.
     * @param {number?} [swipeId=null] - The ID of the swipe to sync. If no ID is given, the current swipe ID in the message object is used.
     * @param {object?} [targetMessage=null] - The message object to sync instead of resolving one from `chat`.
     * @returns {boolean} Whether the swipe data was successfully synced to the message
     */
    function syncSwipeToMes(messageId = null, swipeId = null, targetMessage = null) {
        if (!targetMessage && !chat.length) {
            return false;
        }

        if (!targetMessage) {
            const targetMessageId = messageId ?? chat.length - 1;
            if (targetMessageId >= chat.length || targetMessageId < 0) {
                console.warn(`[syncSwipeToMes] Invalid message ID: ${messageId}`);
                return false;
            }

            targetMessage = chat[targetMessageId];
        }

        if (!targetMessage) {
            return false;
        }

        if (swipeId !== null) {
            if (isNaN(swipeId) || swipeId < 0) {
                console.warn(`[syncSwipeToMes] Invalid swipe ID: ${swipeId}`);
                return false;
            }
            targetMessage.swipe_id = swipeId;
        }

        // No swipe data there yet, exit out
        if (typeof targetMessage.swipe_id !== 'number') {
            return false;
        }
        // If swipes structure is invalid, exit out
        if (!Array.isArray(targetMessage.swipes)) {
            return false;
        }

        // Backfill swipe_info if missing.
        if (!Array.isArray(targetMessage.swipe_info)) {
            targetMessage.swipe_info = targetMessage.swipes.map(_ => ({
                send_date: targetMessage.send_date,
                extra: {},
            }));
        }

        const targetSwipeId = targetMessage.swipe_id;
        if (typeof targetMessage.swipes[targetSwipeId] !== 'string') {
            console.warn(`[syncSwipeToMes] Invalid swipe ID: ${targetSwipeId}`);
            return false;
        }

        const targetSwipeInfo = targetMessage?.swipe_info?.[targetSwipeId];
        if (typeof targetSwipeInfo !== 'object') {
            console.warn(`[syncSwipeToMes] Invalid swipe info: ${targetSwipeId}`);
        }

        targetMessage.mes = targetMessage.swipes[targetSwipeId];
        targetMessage.send_date = targetSwipeInfo?.send_date;
        targetMessage.gen_started = targetSwipeInfo?.gen_started;
        targetMessage.gen_finished = targetSwipeInfo?.gen_finished;
        targetMessage.extra = structuredClone(targetSwipeInfo?.extra) ?? {};

        return true;
    }

    /**
     * Update the swipe counter for mesId.
     * By default, the swipe counter's opacity will appear greyed out. The opacity is changed with CSS.
     * @param {number} mesId
     * @param {object} [options] Options
     * @param {object} [options.message=undefined] Swipe numbers from this message will be used instead of mesId.
     * @param {object} [options.messageElement=undefined] Target Element. Passing in the message's element will save a DOM query.
     */
    async function updateSwipeCounter(mesId, { message = undefined, messageElement = undefined } = {}) {
        const chatElement = host.getChatElement();
        message ??= chat[mesId];
        messageElement ??= chatElement.children('.mes').filter(`[mesid="${mesId}"]`);

        // If the message does not have swipes, create them.
        if (ensureSwipes(message)) {
            syncMesToSwipe(mesId);
        }

        const swipeCounterText = formatSwipeCounter((message?.swipe_id + 1), message?.swipes?.length);
        const swipeCounter = messageElement.find('.swipes-counter');
        const swipePickerButton = messageElement.find('.mes_swipe_picker');
        const canOpenSwipePicker = host.canOpenSwipePickerForMessage(mesId);
        const canJumpToSwipe = host.canJumpToSwipeForMessage(mesId);

        swipeCounter
            .text(swipeCounterText)
            .prop('hidden', false)
            .toggleClass('swipe-picker-enabled', canOpenSwipePicker)
            .toggleClass(host.INTERACTABLE_CONTROL_CLASS, canOpenSwipePicker)
            .attr('role', canOpenSwipePicker ? 'button' : null)
            .attr('title', canJumpToSwipe ? t`Click to jump to a swipe` : canOpenSwipePicker ? t`Click to view swipe history` : null);
        swipePickerButton.toggle(canOpenSwipePicker);

        if (!canOpenSwipePicker) {
            swipeCounter.removeAttr('tabindex');
        }
    }

    /**
     * Returns true if messages are generally swipeable.
     * @returns {boolean}
     */
    function isSwipingAllowed() {
        return (
            // Swipe cannot be called on an empty chat.
            chat.length !== 0 &&
            // The swipes setting must be enabled, and swipes can't be hidden.
            swipes && !swipesHidden &&
            // Cannot swipe while generating.
            !host.isGenerating() &&
            // If mid-swipe, the message cannot be swiped.
            swipeState === SWIPE_STATE.NONE
        );
    }

    /**
     * Returns true if the message is swipeable.
     * This does not check if messages are generally swipeable. See isSwipingAllowed().
     * This does not check if the swipes exist or are valid.
     * @param {number} messageId The message Id to check.
     * @param {object} [message=undefined] If undefined, then the message checks will be skipped.
     * @returns {boolean}
     */
    function isMessageSwipeable(messageId, message = undefined) {
        message ??= chat[messageId];

        // If the message does not have swipes, create them.
        if (ensureSwipes(message)) {
            syncMesToSwipe(messageId);
        }

        if (
            // Only messages below the currently edited message can be swiped, if it's not mid-swipe edit.
            ((messageId > (this_edit_mes_id ?? -1)) && (swipeState != SWIPE_STATE.EDITING)) &&

            // If the message is the last message, and it exists.
            (messageId == chat.length - 1) &&
            (message &&
                // Small system messages cannot be swiped.
                !(message?.extra?.isSmallSys) &&
                // Some messages, like the welcome screen, are not swipeable.
                !(message?.extra?.swipeable === false) &&
                // User messages are not swipeable.
                !message.is_user
            )
        ) {
            // The message is swipeable.
            return true;
        } else {
            // The message is not swipeable.
            return false;
        }
    }

    /**
     * Returns the message's behavior when swiped past its last branch.
     * This does not check if the message can currently be swiped. See isMessageSwipeable().
     * This does not check if messages are generally swipeable. See isSwipingAllowed().
     * This does not check if the swipes exist or are valid.
     * @param {number} messageId The message Id to check.
     * @param {object} [message=undefined] If defined, this will be used instead of chat[messageId].
     * @returns {OVERSWIPE_BEHAVIOR}
     */
    function getOverswipeBehavior(messageId, message = undefined) {
        const chatMetadata = chat_metadata;
        message ??= chat[messageId];

        const isPristine = !chatMetadata?.tainted;
        const isGreeting = messageId === 0;

        // Do not override explicitly set overswipe_behavior.
        if (typeof message?.extra?.overswipe_behavior == 'string') return message.extra.overswipe_behavior;
        // Some messages, like the welcome screen, are not swipeable.
        else if (message?.extra?.swipeable === false) return OVERSWIPE_BEHAVIOR.NONE;
        // Small System messages can't be swiped.
        else if (message?.extra?.isSmallSys) return OVERSWIPE_BEHAVIOR.NONE;
        // The first message in a pristine chat loops and keeps its chevrons visible.
        else if (isGreeting && isPristine) return OVERSWIPE_BEHAVIOR.PRISTINE_GREETING;
        // Non-user and non-prompt hidden messages will regenerate.
        else if (!message?.is_user && !message?.is_system) return OVERSWIPE_BEHAVIOR.REGENERATE;
        // By default, all other messages will loop. Their swipe chevrons will only be shown if there is more than one swipe.
        else { return OVERSWIPE_BEHAVIOR.LOOP; }
    }

    /**
     * Refreshes all swipe buttons and updates their swipe counters.
     * This has been optimized for bulk updates by minimizing DOM queries.
     * @param {boolean} updateCounters When true, the swipe counters will also be updated. Typically redundant because addOneMessage updates the counters.
     * @param {boolean} fade By default, the chevrons fade in and out.
     * @returns {boolean|undefined}
     */
    function refreshSwipeButtons(updateCounters = false, fade = true) {
        const chatElement = host.getChatElement();

        // Never show swipe buttons on an empty chat.
        if (chat?.length === 0) return false;

        // If swipes are disabled or hidden, hide all swipe buttons.
        if (!isSwipingAllowed()) {
            $('body').addClass('hideAllSwipeButtons');
            return;
        } else {
            // CSS will hide all messages.
            $('body').removeClass('hideAllSwipeButtons');
        }
        // Non-messages can appear in chat. '.mes' is required.
        const messageElements = chatElement.children('.mes[mesid]');

        const firstDisplayedMesId = Number(messageElements.first().attr('mesid'));

        // Group each message.
        messageElements.each((index, div) => {
            // This assumes the messages are in order and their IDs are accurate.
            const messageId = firstDisplayedMesId + index;
            const message = chat[messageId];

            // Avoid fading chevrons in during bulk message rendering.
            div.classList.toggle('fade', fade);

            if (isMessageSwipeable(messageId, message)) {
                // If a right swipe would trigger a generation or loop to the first swipe.
                const isLastSwipe = (message?.swipes?.length ?? 1) - 1 <= (message?.swipe_id ?? 0);
                const hasSwipes = (message?.swipes?.length > 1);
                const overswipe = getOverswipeBehavior(messageId, message);
                const swipePickerButton = $(div).find('.mes_swipe_picker');
                const canOpenSwipePicker = host.canOpenSwipePickerForMessage(messageId);

                // Chevrons stay visible on pristine greetings.
                const pristineGreeting = overswipe == OVERSWIPE_BEHAVIOR.PRISTINE_GREETING;

                // The swipe button will be shown if an overswipe would trigger REGENERATE or EDIT_GENERATE.
                const isOverswipeable = isLastSwipe &&
                    overswipe == OVERSWIPE_BEHAVIOR.REGENERATE ||
                    overswipe == OVERSWIPE_BEHAVIOR.EDIT_GENERATE;

                div.classList.toggle('last_swipe', isOverswipeable);

                // If there's only one swipe, the left arrow should not be shown.
                div.classList.toggle('swipes_visible', hasSwipes || pristineGreeting);
                swipePickerButton.toggle(canOpenSwipePicker);

                // updateSwipeCounter does not need to be awaited, it can run a bit later.
                if (updateCounters) updateSwipeCounter(messageId, { message, messageElement: $(div) });
            } else {
                // Hide all messages that are not swipeable.
                div.classList.remove('swipes_visible', 'last_swipe');
                $(div).find('.mes_swipe_picker').toggle(host.canOpenSwipePickerForMessage(messageId));
            }
        });
    }

    /**
     * Allows generation then refreshes the swipe buttons and counters.
     */
    function showSwipeButtons() {
        setSwipesHidden(false);
        refreshSwipeButtons();
    }

    /**
     * Blocks generation then refreshes the swipe buttons and counters.
     * @param {object} [options] Options
     * @param {boolean} [options.hideCounters=false] Also hide the swipes counter.
     */
    function hideSwipeButtons({ hideCounters = false } = {}) {
        setSwipesHidden(true);
        refreshSwipeButtons();

        if (hideCounters === true) {
            host.getChatElement().find('.last_mes .swipes-counter').prop('hidden', true);
        }
    }

    /**
     * Deletes a swipe from the chat.
     *
     * @param {number?} [swipeId = null] - The ID of the swipe to delete. If not provided, the current swipe will be deleted.
     * @param {number?} [messageId = chat.length - 1] - The ID of the message to delete from. If not provided, the last message will be targeted.
     * @returns {Promise<number|undefined>} - The ID of the new swipe after deletion.
     */
    async function deleteSwipe(swipeId = null, messageId = chat.length - 1) {
        const chatMetadata = chat_metadata;

        if (swipeId != null) {
            swipeId = Number(swipeId);
            if (!Number.isInteger(swipeId) || swipeId < 0) {
                globalThis.toastr.warning(t`Invalid swipe ID.`);
                return;
            }
        }

        const message = chat[messageId];
        if (!message || !Array.isArray(message.swipes) || !message.swipes.length) {
            globalThis.toastr.warning(t`No messages to delete swipes from.`);
            return;
        }

        if (message.swipes.length <= 1) {
            globalThis.toastr.warning(t`Can't delete the last swipe.`);
            return;
        }

        swipeId = Number(swipeId ?? message.swipe_id);
        const currentSwipeId = host.clamp(Number(message.swipe_id ?? 0), 0, message.swipes.length - 1);

        if (swipeId < 0 || swipeId >= message.swipes.length) {
            globalThis.toastr.warning(t`Invalid swipe ID: ${swipeId + 1}`);
            return;
        }

        message.swipes.splice(swipeId, 1);

        if (Array.isArray(message.swipe_info) && message.swipe_info.length) {
            message.swipe_info.splice(swipeId, 1);
        }

        let newSwipeId;
        if (swipeId < currentSwipeId) {
            newSwipeId = currentSwipeId - 1;
        } else if (swipeId > currentSwipeId) {
            newSwipeId = currentSwipeId;
        } else {
            // Select the next swipe, or the one before if it was the last one.
            newSwipeId = Math.min(swipeId, message.swipes.length - 1);
        }

        const isChatOutdated = typeof host.watchChatLoads === 'function' ? host.watchChatLoads() : () => false;

        chatMetadata.tainted = true;

        messageId = Number(messageId);
        swipeId = Number(swipeId);
        message.swipe_id = newSwipeId;
        await settleMessageSwipeDeleted({ messageId, swipeId, newSwipeId, wasActive: swipeId === currentSwipeId });
        await eventSource.emit(event_types.MESSAGE_SWIPE_DELETED, { messageId, swipeId, newSwipeId });
        if (isChatOutdated() || chat[messageId] !== message) {
            return newSwipeId;
        }

        if (swipeId === currentSwipeId) {
            const direction = (swipeId <= newSwipeId) ? SWIPE_DIRECTION.RIGHT : SWIPE_DIRECTION.LEFT;
            // Animate swipe and swap displayed message when the currently visible swipe was deleted.
            await swipe(null, direction, { source: SWIPE_SOURCE.DELETE, repeated: false, forceMesId: messageId, forceSwipeId: newSwipeId });
            if (isChatOutdated() || chat[messageId] !== message) {
                return newSwipeId;
            }
        } else {
            await updateSwipeCounter(messageId);
            if (isChatOutdated() || chat[messageId] !== message) {
                return newSwipeId;
            }
            if (messageId !== chat.length - 1) {
                await updateSwipeCounter(chat.length - 1);
                if (isChatOutdated() || chat[messageId] !== message) {
                    return newSwipeId;
                }
            }
            refreshSwipeButtons();
            host.saveChatDebounced();
        }

        const patched = await host.patchChatMessages([
            { op: 'replace', path: `/${messageId}`, value: message },
        ]);
        if (patched) {
            host.cancelDebouncedChatSave?.();
        } else if (!isChatOutdated() && chat[messageId] === message) {
            await host.saveChatConditional();
        }

        return newSwipeId;
    }

    /**
     * Handles the swipe event.
     * @param {Event|null} event Event.
     * @param {SWIPE_DIRECTION} direction The direction to swipe.
     * @param {object} [params] Additional parameters.
     * @param {SWIPE_SOURCE} [params.source] The source of the swipe event.
     * @param {boolean} [params.repeated] Is the swipe event repeated.
     * @param {object} [params.message=chat[chat.length - 1]] The chat message to swipe.
     * @param {number} [params.forceMesId] The message id to swipe.
     * @param {number} [params.forceSwipeId] The target swipe_id. When out of range, it will be looped or clamped.
     * @param {number} [params.forceDuration] Overwrites the default swipe duration.
     */
    async function swipe(event, direction, { source, repeated, message = chat[chat.length - 1], forceMesId, forceSwipeId, forceDuration } = {}) {
        const chatElement = host.getChatElement();

        if (chat.length === 0) {
            console.warn('Swipe was called on an empty chat.');
            return;
        }

        let messageIndex;

        // Only set messageIndex if message exists because -1 is truthy.
        if (message) {
            messageIndex = chat.indexOf(message);
            if (messageIndex === -1 && typeof (forceMesId) != 'number') {
                console.error(`The message must exist in chat. ${message};`);
                return;
            }
        }

        const mesId = Number(forceMesId ?? event?.currentTarget?.closest('.mes')?.getAttribute('mesid') ?? messageIndex ?? chat.length - 1);

        if ([SWIPE_SOURCE.DELETE, SWIPE_SOURCE.BACK, SWIPE_SOURCE.AUTO_SWIPE, SWIPE_SOURCE.SLASH_COMMAND, SWIPE_SOURCE.SWIPE_PICKER].includes(source)) {
            console.info(`The ${direction} swipe source on message #${mesId} is ${source}, Most checks have been bypassed. `);
        } else {
            // Only show an error if swipes are not hidden and a message is generating.
            if (host.isGenerating() && (swipes && !swipesHidden && (swipeState === SWIPE_STATE.NONE))) {
                globalThis.toastr.warning(t`Cannot swipe while generating. Stop the request and try again.`, t`Swipe aborted`);
                return;
            }
            // Only allow one concurrent swipe.
            if (!isSwipingAllowed()) {
                console.info('The swipe has been ignored messages cannot currently be swiped.');
                return;
            }
            if (!isMessageSwipeable(mesId, message)) {
                console.info(`Message #${mesId} cannot be swiped. ${message}`);
                return;
            }
        }

        // Cancel pending save to prevent accidental swipe_id overwrites.
        host.cancelDebouncedChatSave();

        let generation;

        const thisMesDiv = chatElement.children('.mes').filter(`[mesid="${mesId}"]`);
        const thisMesText = thisMesDiv.find('.mes_block .mes_text');
        const thisMesDivHeight = thisMesDiv[0]?.scrollHeight;
        const thisMesTextHeight = thisMesText[0]?.scrollHeight;
        if (![thisMesDiv.length, thisMesText.length].every(num => num > 0)) {
            console.error(`Message #${mesId}'s DOM element is not valid.`);
            return;
        }

        setSwipeState(SWIPE_STATE.SWIPING);
        // After each wait, check this before using the chat. Message #mesId may be another message by then, or not exist.
        const swipedMessage = chat[mesId];
        const isChatLoadOutdated = typeof host.watchChatLoads === 'function' ? host.watchChatLoads() : null;
        const isChatOutdated = () => Boolean(isChatLoadOutdated?.()) || chat[mesId] !== swipedMessage;

        const originalSwipeId = Number(chat[mesId]?.swipe_id ?? 0);
        let newSwipeId = Number(forceSwipeId ?? originalSwipeId);

        /**
         * Calculates the next swipe duration with how many swipes have been repeated.
         * @param {number} animationDuration
         * @returns {number} The adjusted swipe duration.
         */
        function getSwipeDuration(animationDuration) {
            const now = performance.now();
            const resetTime = animationDuration * 2 + 300;

            // Reset the counter if the last swipe was more than the reset window ago or changed direction.
            if (now - lastSwipeInfo.now >= resetTime || direction !== lastSwipeInfo.direction) setRecentSwipes(0);
            const nextRecentSwipes = recentSwipes + 1;
            setRecentSwipes(nextRecentSwipes);
            setLastSwipeInfo({ now, direction });

            // At 4 swipes, animationDuration will be halved.
            const sigmoid = 1 / (1 + Math.exp(nextRecentSwipes - 4));

            return animationDuration * sigmoid;
        }

        const animationDuration = animation_duration;
        const swipeDuration = forceDuration ?? getSwipeDuration(animationDuration);

        // The offscreen messages may be visible if the user resizes the viewport during a swipe.
        const thisMesDivWidth = thisMesDiv.width() + 30;
        let swipeRange = (direction === SWIPE_DIRECTION.RIGHT) ? -thisMesDivWidth : thisMesDivWidth;

        /** Allows for another swipe, and for sending messages. */
        function releaseSwipe() {
            setSwipeState(SWIPE_STATE.NONE);
            delete document.body.dataset.swiping;
            showSwipeButtons();
        }

        /**
         * Waits for the generation to end, reverts the swipe if swipe_id has not changed.
         * @param {boolean} revert Attempt to revert the swipe without saving.
         */
        async function endSwipe(revert = false) {
            // Wait for the generation to end.
            try {
                // `mes_buttons` need to be hidden until the animation completes.
                if (generation) {
                    document.body.dataset.swiping = 'true';
                    await generation;
                }
            } catch (error) {
                console.warn(`Swipe failed, Swiping back. ${error}`);
            }

            if (isChatOutdated()) {
                releaseSwipe();
                return;
            }

            // Clamp ID between swipes.
            let clampedId = host.clamp(chat[mesId].swipe_id, 0, Math.max(0, chat[mesId].swipes.length - 1));

            await updateSwipeCounter(mesId);
            if (mesId != chat.length - 1) {
                await updateSwipeCounter(chat.length - 1);
            }

            // If swipe_id has not changed, give the user feedback.
            if (clampedId == originalSwipeId && source != SWIPE_SOURCE.DELETE) {
                try {
                    const currentAnimDuration = animation_duration;
                    // Shake 700/140=5px
                    host.shakeElement(thisMesDiv, -swipeRange / 140, currentAnimDuration, 'ease-in');
                    // Flash red.
                    const flashTime = Math.max(currentAnimDuration * 2, 100);
                    await Promise.race([
                        thisMesDiv.find('.swipes-counter').animate({ color: 'red' }, flashTime).animate({ color: '' }).promise(),
                        host.createTimeout(flashTime * 4, `The shake animation did not end within ${flashTime * 4}ms`),
                    ].filter(Boolean));
                } catch (error) {
                    console.warn(error);
                }

                if (isChatOutdated()) {
                    releaseSwipe();
                    return;
                }
            }

            // If the id is not within bounds, swipe back.
            if (chat[mesId]?.swipe_id !== clampedId || revert) {
                // Prevent recursion.
                if (source != SWIPE_SOURCE.BACK) {
                    source = SWIPE_SOURCE.BACK;
                    chat[mesId].swipe_id = clampedId;

                    // Update the chat.
                    await loadFromSwipeId(mesId, chat[mesId].swipe_id);
                    await host.redisplayChat({ startIndex: mesId });

                    // redisplayChat re-renders messages without emitting per-message
                    // events. The earlier animateSwipe()/MESSAGE_SWIPED has already
                    // fired against the now-discarded out-of-bounds state, so notify
                    // listeners that the affected messages were re-rendered to the
                    // clamped state — otherwise iframe-rendering extensions
                    // keep stale iframes / show raw HTML.
                    for (let i = mesId; i < chat.length; i++) {
                        await eventSource.emit(event_types.MESSAGE_UPDATED, i);
                    }
                } else {
                    await host.Popup.show.confirm(
                        t`ERROR: <code>syncSwipeToMes</code> has failed to revert the failed ${direction} swipe on message #${mesId}.`,
                        t`<p>After you click OK, the chat will be reloaded to prevent data corruption.</p>`,
                        { okButton: 'OK', cancelButton: false },
                    );
                    console.trace(`Error! Recursion detected when reverting failed ${direction} swipe on message #${mesId}. Something has broken.`);
                    await host.reloadCurrentChat();
                }
                // Out of bounds swipes should not be saved.
            } else if (source != SWIPE_SOURCE.BACK) {
                // Save the chat if swipe_id has changed.
                host.saveChatDebounced();
            }

            releaseSwipe();
        }

        async function standardSwipe(targetSwipeId) {
            // If swipe_id has changed, or the source is being deleted.
            if (targetSwipeId !== originalSwipeId || source == SWIPE_SOURCE.DELETE || source == SWIPE_SOURCE.BACK) {
                // Update the chat.
                await loadFromSwipeId(mesId, targetSwipeId);
                if (isChatOutdated()) {
                    releaseSwipe();
                    return;
                }
                // Transition to the new chat.
                await animateSwipe();
            }
            await endSwipe();
        }

        /**
         * Removes a message's extra and gen times.
         * @param {object} message
         */
        function clearMessageData(targetMessage) {
            if (targetMessage.extra && typeof targetMessage.extra === 'object') {
                delete targetMessage.extra.memory;
                delete targetMessage.extra.display_text;
                delete targetMessage.extra.media;
                delete targetMessage.extra.inline_image;
                delete targetMessage.extra.files;
                delete targetMessage.extra.fileLength;
                delete targetMessage.extra.generationType;
                delete targetMessage.extra.negative;
                delete targetMessage.extra.title;
                delete targetMessage.extra.append_title;
                delete targetMessage.extra.var_ops;
                delete targetMessage.extra.swipe_tool_calls;
            }
            delete targetMessage.gen_started;
            delete targetMessage.gen_finished;
        }

        /**
         * Sets the message to the targetSwipeId and loads it.
         * @param {number} targetMesId
         * @param {number} targetSwipeId
         */
        async function loadFromSwipeId(targetMesId, targetSwipeId) {
            // Update the swipe_id.
            chat[targetMesId].swipe_id = targetSwipeId;

            clearMessageData(chat[targetMesId]);

            // Load from swipes.
            if (syncSwipeToMes(targetMesId, targetSwipeId) == false) {
                const errorMessage = t`When swiping ${direction} on message ${targetMesId}, syncSwipeToMes has returned false. Attempting to swipe back!`;
                globalThis.toastr.error(errorMessage);

                chat[targetMesId].swipe_id = originalSwipeId;
                await endSwipe(true);
            }
            return true;
        }

        /**
         * Animates a swipe for all messages >= targetMesId.
         * @param {number} targetMesId
         * @param {object} [params]
         * @param {string} [params.xStart='0px']
         * @param {string} [params.xEnd='0px']
         * @param {number} [params.duration=animation_duration]
         * @param {string} [params.classes=''] Additional CSS classes to target during the swipe.
         * @param {boolean} [params.freeze=false] When true, do not remove the class from the animation, leaving it stuck at xEnd.
         * @returns {Promise<boolean|Function>} endSlide unfreezes the messages from xEnd.
         */
        async function animateSwipeTransition(targetMesId, { xStart = '0px', xEnd = '0px', duration = animation_duration, classes = '', freeze = false } = {}) {
            // If the animation duration is zero, the 'animationend' promise will never resolve.
            // Skip the animation if it's faster than 50ms.
            if (duration <= 50) return;

            // Select MAXIMUM_ANIMATED messages after targetMesId.
            const MAXIMUM_ANIMATED = 100;

            const messages = chatElement.children('.mes');
            const firstDisplayedMesId = Number(messages.first().attr('mesid'));

            const swipedMessagesDiv = messages.filter((index) => {
                // This assumes the messages are in order and their IDs are accurate.
                const divMessageId = firstDisplayedMesId + index;

                return (divMessageId < targetMesId + MAXIMUM_ANIMATED && divMessageId >= targetMesId);
            });
            if (swipedMessagesDiv.length > 0) {
                let swipeClasses = '.mes_block, .mesAvatarWrapper';
                swipeClasses += classes;

                // Select only the target classes.
                const swipedElementsDiv = swipedMessagesDiv.children(swipeClasses);
                if (swipedElementsDiv.length > 0) {
                    // This is a global CSS variable, only one swipe transition can occur concurrently.
                    document.documentElement.style.setProperty('--slide-mes-x-start', xStart);
                    document.documentElement.style.setProperty('--slide-mes-x-end', xEnd);
                    document.documentElement.style.setProperty('--slide-mes-x-duration', `${duration}ms`);

                    // The class must be removed to unfreeze previous slides.
                    swipedElementsDiv.removeClass('slide');
                    // Force reflow so CSS starts the animation.
                    void swipedElementsDiv[0].offsetWidth;
                    swipedElementsDiv.addClass('slide');

                    const endSlide = () => {
                        // Remove the style when done.
                        swipedElementsDiv.removeClass('slide');

                        document.documentElement.style.removeProperty('--slide-mes-x-start');
                        document.documentElement.style.removeProperty('--slide-mes-x-end');
                        document.documentElement.style.removeProperty('--slide-mes-x-duration');
                        return true;
                    };
                    // Wait for the animation's end.
                    const animations = swipedElementsDiv[0]?.getAnimations() ?? [];
                    const CSSAnimationCtor = globalThis.CSSAnimation;
                    const animation = animations.filter((a) => typeof CSSAnimationCtor === 'function' && a instanceof CSSAnimationCtor && a.animationName == 'slide')[0];
                    try {
                        await Promise.race([
                            animation?.finished,
                            host.createTimeout(duration * 2, `The ${duration}ms swipe animation has not ended after ${duration * 2}ms. It has been skipped.`),
                        ].filter(Boolean));
                    } catch (error) {
                        console.warn(error);
                    }

                    // If not frozen, end the slide now.
                    return freeze ? endSlide : endSlide();
                }
            }
            console.warn(`No animatable messages were found after message #${targetMesId}.`);
            return false;
        }

        function getMessageBottomHeight(targetMesDiv) {
            const thisMesRect = targetMesDiv[0].getBoundingClientRect();
            // Scroll position + Chat height = Bottom of chat height.
            const chatBottom = chatElement.scrollTop() - chatElement.height();
            // Message offset from viewport top + height = Bottom of message offset.
            const messageBottom = thisMesRect.top + targetMesDiv.height();
            // Bottom of chat + Bottom of message offset = target scroll position.
            const scrollHeight = (chatBottom + messageBottom);
            return scrollHeight;
        }

        function expandNewMessage(targetMesDiv) {
            const powerUser = host.getPowerUser();
            const alignTopOnSwipe = Boolean(powerUser.auto_scroll_chat_to_bottom && shouldAutoScrollToNewMessageTop(powerUser));
            // Only scroll if the view is not near the bottom.
            const isAnimationScroll = !alignTopOnSwipe && (chatElement.scrollTop() >= (chatElement.prop('scrollHeight') - chatElement.outerHeight()) - 10);

            let newHeight = thisMesDivHeight - (thisMesTextHeight - thisMesText[0].scrollHeight);
            if (newHeight < 103) newHeight = 103;

            // Expand new message while keeping swipe button alignment stable after scrolling.
            targetMesDiv.animate({ height: newHeight + 'px' }, {
                duration: 0,
                queue: false,
                progress: function () {
                    if (isAnimationScroll) chatElement.scrollTop(getMessageBottomHeight(targetMesDiv));
                },
                complete: function () {
                    targetMesDiv.css('height', 'auto');
                    // Correct height auto offset.
                    if (isAnimationScroll) {
                        chatElement.scrollTop(getMessageBottomHeight(targetMesDiv));
                    } else if (alignTopOnSwipe && targetMesDiv.is(chatElement.find('.mes').last())) {
                        host.scrollChatToBottom({ waitForFrame: true });
                    }
                },
            });
        }

        /**
         * Animates a swipe, optionally running a generation.
         * @param {boolean} [runGenerate=false]
         * @param {boolean} [skipSwipeOut=false]
         */
        async function animateSwipe(runGenerate = false, skipSwipeOut = false) {
            if (!skipSwipeOut) {
                // Swipe out.
                await animateSwipeTransition(mesId, { xEnd: `${swipeRange}px`, duration: swipeDuration });
                if (isChatOutdated()) return;
            }

            if (runGenerate) {
                await updateSwipeCounter(mesId);
                // Shows "..." while generating.
                thisMesDiv.find('.mes_text').html('...');
                if (typeof host.renderSwipeToolCalls === 'function') {
                    host.renderSwipeToolCalls(chat[mesId], thisMesDiv);
                } else {
                    thisMesDiv.find('.mes_swipe_tool_calls').empty();
                }
                // Resets the timer.
                thisMesDiv.find('.mes_timer').html('');
                thisMesDiv.find('.tokenCounterDisplay').text('');
                host.updateReasoningUI(thisMesDiv, { reset: true });
            } else {
                // Only scroll when swiping the last message.
                const scroll = (mesId == chat.length - 1);
                // The swipe buttons will be refreshed in endSwipe(), refreshing them now will cause flickering.
                host.addOneMessage(chat[mesId], { type: 'swipe', forceId: mesId, scroll: scroll, showSwipes: false });

                if (host.getPowerUser().message_token_count_enabled) {
                    if (!chat[mesId].extra) {
                        chat[mesId].extra = {};
                    }

                    const tokenCountText = (chat[mesId]?.extra?.reasoning || '') + chat[mesId].mes;
                    const tokenCount = await host.getTokenCountAsync(tokenCountText, 0);
                    if (isChatOutdated()) return;
                    chat[mesId].extra.token_count = tokenCount;
                    thisMesDiv.find('.tokenCounterDisplay').text(`${tokenCount}t`);
                }
            }

            // Animate expanding to the new message height.
            thisMesDiv.css('height', thisMesDivHeight);
            expandNewMessage(thisMesDiv);

            if (runGenerate) {
                host.appendMediaToMessage(chat[mesId], thisMesDiv);
            }

            await settleMessageSwiped();
            if (isChatOutdated()) return;
            await eventSource.emit(event_types.MESSAGE_SWIPED, mesId, {
                pendingGeneration: Boolean(runGenerate),
                previousSwipeId: originalSwipeId,
                nextSwipeId: newSwipeId,
            });
            if (isChatOutdated()) return;

            if (runGenerate && !is_send_press) {
                setIsSendPress(true);
                generation = host.Generate('swipe');
            }

            // Swipe in from the opposite side.
            await animateSwipeTransition(mesId, { xStart: `${-swipeRange}px`, xEnd: `${0}px`, duration: swipeDuration });
        }

        if (mesId === Number(this_edit_mes_id)) {
            host.closeMessageEditor();
        }
        const activeStreamingProcessor = streamingProcessor;
        if (host.isStreamingEnabled() && activeStreamingProcessor) {
            activeStreamingProcessor.onStopStreaming();
        }

        if (host.isHordeGenerationNotAllowed()) {
            releaseSwipe();
            return host.unblockGeneration();
        }
        document.body.dataset.swiping = 'true';
        try {
            // If the swipe is not being deleted.
            if (source != SWIPE_SOURCE.DELETE && source != SWIPE_SOURCE.BACK) {
                // Make sure ad-hoc changes to extras are saved before swiping away
                syncMesToSwipe(mesId);

                if (chat[mesId].swipe_id === undefined) {
                    chat[mesId].swipe_id = 0;
                    chat[mesId].swipes = [];
                    chat[mesId].swipe_info = [];
                    chat[mesId].swipes[0] = chat[mesId].mes;
                    chat[mesId].swipe_info[0] = {
                        'send_date': chat[mesId].send_date,
                        'gen_started': chat[mesId].gen_started,
                        'gen_finished': chat[mesId].gen_finished,
                        'extra': structuredClone(chat[mesId].extra),
                    };
                }
                // If the user is holding down the key and we're at the last or first swipe, don't do anything.
                const isLastSwipe = (direction === SWIPE_DIRECTION.RIGHT) ? (chat[mesId].swipe_id === Math.max(0, chat[mesId].swipes.length - 1)) : chat[mesId].swipe_id === 0;
                if (source === SWIPE_SOURCE.KEYBOARD && repeated && isLastSwipe) {
                    await endSwipe();
                    return;
                }
            } else if (source == SWIPE_SOURCE.DELETE || source == SWIPE_SOURCE.BACK) {
                // If the swipe is being deleted or reverted.
                await standardSwipe(newSwipeId);
                return;
            }

            // If swiping left.
            if (direction === SWIPE_DIRECTION.LEFT) {
                if (forceSwipeId == null) newSwipeId--;
                // Loop to last swipe if negative.
                if (newSwipeId < 0) {
                    newSwipeId = Math.max(0, chat[mesId].swipes.length - 1);
                }
                // Limit swipe_id to swipes.
                if (newSwipeId > chat[mesId].swipes.length - 1) {
                    globalThis.toastr.warning(`The swipe_id for message #${mesId} was ${newSwipeId}. It has been reset to ${chat[mesId].swipes.length - 1}.`);
                    chat[mesId].swipe_id = chat[mesId].swipes.length - 1;
                    await endSwipe();
                    return;
                }
                await standardSwipe(newSwipeId);
                return;
            } else if (direction === SWIPE_DIRECTION.RIGHT) {
                // If swiping right, advance to the next slot.
                if (forceSwipeId == null) newSwipeId++;

                // Minimum of zero.
                if (newSwipeId < 0) {
                    globalThis.toastr.warning(`The swipe_id for message #${mesId} was ${newSwipeId}. It has been reset to zero.`);
                    chat[mesId].swipe_id = 0;
                    await endSwipe();
                    return;
                }

                // If overswiping.
                if (newSwipeId >= chat[mesId].swipes.length) {
                    newSwipeId = chat[mesId].swipes.length;

                    // Update the swipe_id.
                    chat[mesId].swipe_id = newSwipeId;

                    const overswipe = getOverswipeBehavior(mesId);

                    // Cancel the generation.
                    if (overswipe == OVERSWIPE_BEHAVIOR.NONE) {
                        // Cancel swipe.
                        chat[mesId].swipe_id = originalSwipeId;
                        await endSwipe();
                        return;
                    } else if (overswipe == OVERSWIPE_BEHAVIOR.REGENERATE) {
                        // Regenerate the message
                        clearMessageData(chat[mesId]);
                        // Wipe the body/reasoning so any takeover plugin reading
                        // chat[mesId] inside GENERATE_TAKEOVER_DISPATCH sees a
                        // blank starting draft. The streaming path is unaffected
                        // — saveReply's swipe branch also writes mes='' before
                        // chunks land — but takeover plugins read chat directly
                        // and would otherwise inherit the previous swipe's text
                        // as their initial draft.
                        chat[mesId].mes = '';
                        clearPerSwipeExtraFields(chat[mesId].extra, { reasoningMode: 'empty' });
                        const runGenerate = true;
                        // Generate.
                        await animateSwipe(runGenerate);
                        await endSwipe();
                        return;
                    } else if (overswipe == OVERSWIPE_BEHAVIOR.LOOP || overswipe == OVERSWIPE_BEHAVIOR.PRISTINE_GREETING) {
                        // Loop to the first swipe.
                        newSwipeId = 0;
                    }
                }
                await standardSwipe(newSwipeId);
                return;
            }
        } finally {
            if (swipeState !== SWIPE_STATE.NONE || document.body.dataset.swiping) {
                releaseSwipe();
            }
        }
    }

    /**
     * @deprecated Use `swipe` instead.
     * Handles the swipe to the left event.
     * @param {Event} [event] Event.
     * @param {object} [params] Additional parameters.
     * @param {SWIPE_SOURCE} [params.source] The source of the swipe event.
     * @param {boolean} [params.repeated] Is the swipe event repeated.
     * @param {object} [params.message] The chat message to swipe.
     */
    async function swipe_left(event, { source, repeated, message } = {}) {
        await swipe.call(this, event, SWIPE_DIRECTION.LEFT, { source, repeated, message });
    }

    /**
     * @deprecated Use `swipe` instead.
     * Handles the swipe to the right event.
     * @param {Event|null} [event] Event.
     * @param {object} [params] Additional parameters.
     * @param {SWIPE_SOURCE} [params.source] The source of the swipe event.
     * @param {boolean} [params.repeated] Is the swipe event repeated.
     * @param {object} [params.message] The chat message to swipe.
     */
    async function swipe_right(event = null, { source, repeated, message } = {}) {
        await swipe.call(this, event, SWIPE_DIRECTION.RIGHT, { source, repeated, message });
    }

    return {
        ensureSwipes,
        syncMesToSwipe,
        syncSwipeToMes,
        updateSwipeCounter,
        isSwipingAllowed,
        isMessageSwipeable,
        getOverswipeBehavior,
        refreshSwipeButtons,
        showSwipeButtons,
        hideSwipeButtons,
        deleteSwipe,
        swipe,
        swipe_left,
        swipe_right,
    };
}
