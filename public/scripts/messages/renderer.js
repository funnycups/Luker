// SPDX-License-Identifier: AGPL-3.0-or-later

import { SCROLL_BEHAVIOR, debounce_timeout } from '../constants.js';
import { eventSource, event_types } from '../events.js';
import { t } from '../i18n.js';
import {
    computeChatAutoScrollTarget,
    getLastMessageScrollTop,
    shouldAutoScrollToNewMessageTop,
} from '../chat-scroll.js';
import {
    INITIAL_RENDER_WINDOW,
    PROGRESSIVE_FRAME_BUDGET_MS,
    planProgressiveChatRender,
    resolvePrependScrollTop,
    resolveShowMoreWithPendingRender,
    stepProgressiveBatch,
} from '../lib/chat-render-scheduler.js';
import { wrapQuotedText } from '../lib/message-quote-wrap.js';
import {
    characters,
    default_avatar,
    system_avatar,
    this_chid,
} from '../state/character-catalog-store.js';
import {
    chat,
    scrollLock,
    setLastAutoScrollTop,
    setScrollLock,
    systemUserName,
    this_edit_mes_id,
} from '../state/chat-session-store.js';
import {
    converter,
    setMesForShowdownParse,
} from '../state/ui-shell-store.js';

/**
 * Formats a character avatar filename into its public URL path.
 * @param {string} characterAvatar Character avatar filename
 * @returns {string} Avatar URL
 */
export function formatCharacterAvatar(characterAvatar) {
    return `characters/${characterAvatar}`;
}

/**
 * Creates the message formatting, template rendering, tap-hint, and chat-view display engine.
 * @param {object} host Host dependencies and live state accessors
 */
export function createMessageRenderer(host) {
    /**
     * When true, per-message DOM truncation in addOneMessage is suppressed because the user
     * manually loaded older messages via "Show more messages". Reset by printMessages(),
     * which runs on every chat reload/switch/reset path.
     */
    let manualTruncationOverride = false;
    let modelMetadataTapHintBound = false;
    let modelMetadataTapHintElement = null;
    let modelMetadataTapHintTarget = null;
    let requestId = null;
    let activeProgressiveRender = null;
    let progressiveRenderSeq = 0;
    let printMessagesSeq = 0;

    function cancelProgressiveRender() {
        progressiveRenderSeq++;
        if (
            activeProgressiveRender
            && activeProgressiveRender.rafId !== null
            && typeof globalThis.cancelAnimationFrame === 'function'
        ) {
            globalThis.cancelAnimationFrame(activeProgressiveRender.rafId);
        }
        activeProgressiveRender = null;
    }

    /**
     * Formats raw message text into an HTML string ready for DOM insertion.
     *
     * The pipeline is, in order:
     *   1. Prompt-bias stripping (message 0 only)
     *   2. Comment / hidden-message normalisation
     *   3. `beforeRegex` extension hooks (see MessageFormatter)
     *   4. Custom regex rules (`getRegexedString`)
     *   5. `afterRegex` extension hooks
     *   6. Markdown auto-fix (`fixMarkdown`)
     *   7. HTML tag encoding (`encode_tags`)
     *   8. Showdown Markdown → HTML conversion
     *   9. `afterMarkdown` extension hooks
     *  10. Name-prefix stripping (`allow_name2_display`)
     *  11. DOMPurify sanitization
     *
     * All extension hooks run **before** DOMPurify (steps 3, 5, 9) so their
     * output is always sanitised.
     *
     * @param {string} mes - Raw message text.
     * @param {string} ch_name - Character name associated with the message.
     * @param {boolean} isSystem - Whether the message is a system message.
     * @param {boolean} isUser - Whether the message was sent by the user.
     * @param {number} messageId - Index of the message in the chat array, or -1
     *   for transient messages (e.g. streaming previews).
     * @param {object} [sanitizerOverrides] - DOMPurify option overrides. Merged on top of the default config.
     * @param {boolean} [isReasoning=false] - Whether the message is reasoning/thinking
     *   output (affects regex placement and some display rules).
     * @returns {string} Sanitized HTML string ready to assign to `innerHTML`.
     */
    function messageFormatting(mes, ch_name, isSystem, isUser, messageId, sanitizerOverrides = {}, isReasoning = false) {
        if (!mes) {
            return '';
        }

        const power_user = host.getPowerUser();
        const { MessageFormatter, regex_placement } = host;

        if (Number(messageId) === 0 && !isSystem && !isUser && !isReasoning) {
            const mesBeforeReplace = mes;
            const chatMessage = chat[messageId];
            mes = host.substituteParams(mes, undefined, ch_name);
            if (chatMessage && chatMessage.mes === mesBeforeReplace && chatMessage.extra?.display_text !== mesBeforeReplace) {
                chatMessage.mes = mes;
            }
        }

        setMesForShowdownParse(mes);

        // Force isSystem = false on comment messages so they get formatted properly
        if (ch_name === host.COMMENT_NAME_DEFAULT && isSystem && !isUser) {
            isSystem = false;
        }

        // Let hidden messages have markdown
        if (isSystem && ch_name !== systemUserName) {
            isSystem = false;
        }

        // Prompt bias replacement should be applied on the raw message
        const replacedPromptBias = power_user.user_prompt_bias && host.substituteParams(power_user.user_prompt_bias);
        if (!power_user.show_user_prompt_bias && ch_name && !isUser && !isSystem && replacedPromptBias && mes.startsWith(replacedPromptBias)) {
            mes = mes.slice(replacedPromptBias.length);
        }

        if (!isSystem) {
            function getRegexPlacement() {
                try {
                    if (isReasoning) {
                        return regex_placement.REASONING;
                    }
                    if (isUser) {
                        return regex_placement.USER_INPUT;
                    } else if (chat[messageId]?.extra?.type === 'narrator') {
                        return regex_placement.SLASH_COMMAND;
                    } else {
                        return regex_placement.AI_OUTPUT;
                    }
                } catch {
                    return regex_placement.AI_OUTPUT;
                }
            }

            const regexPlacement = getRegexPlacement();
            // Hidden messages don't count towards the depth, but have one themselves: the number of visible messages after them
            const isChatMessage = messageId !== null && messageId >= 0 && messageId < chat.length;
            const depth = isChatMessage ? chat.slice(Number(messageId) + 1).filter(x => !x.is_system).length : undefined;

            mes = MessageFormatter.runStage(MessageFormatter.stage.BEFORE_REGEX, mes,
                { ch_name, isSystem, isUser, messageId, isReasoning },
            );

            // Always override the character name
            mes = host.getRegexedString(mes, regexPlacement, {
                characterOverride: ch_name,
                isMarkdown: true,
                depth: depth,
            });

            mes = MessageFormatter.runStage(MessageFormatter.stage.AFTER_REGEX, mes,
                { ch_name, isSystem, isUser, messageId, isReasoning },
            );
        }

        let mathPlaceholders = [];
        if (!isSystem) {
            const extracted = host.extractMathPlaceholders(mes);
            mes = extracted.text;
            mathPlaceholders = extracted.placeholders;
        }

        if (power_user.auto_fix_generated_markdown) {
            mes = host.fixMarkdown(mes, true);
        }

        if (!isSystem && power_user.encode_tags) {
            mes = host.canUseNegativeLookbehind()
                ? mes.replaceAll('<', '&lt;').replace(new RegExp('(?<!^|\\n\\s*)>', 'g'), '&gt;')
                : mes.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
        }

        // Make sure reasoning strings are always shown, even if they include "<" or ">"
        [power_user.reasoning.prefix, power_user.reasoning.suffix].forEach((reasoningString) => {
            if (!reasoningString || !reasoningString.trim().length) {
                return;
            }
            // Only replace the first occurrence of the reasoning string
            if (mes.includes(reasoningString)) {
                mes = mes.replace(reasoningString, host.escapeHtml(reasoningString));
            }
        });

        if (!isSystem) {
            // Save double quotes in tags as a special character to prevent them from being encoded
            if (!power_user.encode_tags) {
                mes = mes.replace(/<([^>]+)>/g, function (_, contents) {
                    return '<' + contents.replace(/"/g, '\ufffe') + '>';
                });
            }

            mes = wrapQuotedText(mes);

            // Restore double quotes in tags
            if (!power_user.encode_tags) {
                mes = mes.replace(/\ufffe/g, '"');
            }

            mes = converter.makeHtml(mes);

            mes = mes.replace(/<code(.*)>[\s\S]*?<\/code>/g, function (match) {
                // Firefox creates extra newlines from <br>s in code blocks, so we replace them before converting newlines to <br>s.
                return match.replace(/\n/gm, '\u0000');
            });
            mes = mes.replace(/\u0000/g, '\n'); // Restore converted newlines
            mes = mes.trim();

            mes = mes.replace(/<code(.*)>[\s\S]*?<\/code>/g, function (match) {
                return match.replace(/&amp;/g, '&');
            });

            if (mathPlaceholders.length > 0) {
                mes = host.restoreMathPlaceholders(mes, mathPlaceholders);
            }

            mes = MessageFormatter.runStage(MessageFormatter.stage.AFTER_MARKDOWN, mes,
                { ch_name, isSystem, isUser, messageId, isReasoning },
            );
        }

        if (!power_user.allow_name2_display && ch_name && !isUser && !isSystem) {
            mes = mes.replace(new RegExp(`(^|\n)${host.escapeRegex(ch_name)}:`, 'g'), '$1');
        }

        const config = {
            RETURN_DOM: false,
            RETURN_DOM_FRAGMENT: false,
            RETURN_TRUSTED_TYPE: false,
            MESSAGE_SANITIZE: true,
            ADD_TAGS: ['custom-style'],
            ...sanitizerOverrides,
        };
        mes = host.encodeStyleTags(mes);
        mes = host.DOMPurify.sanitize(mes, config);
        mes = host.decodeStyleTags(mes, { prefix: '.mes_text ' });

        return mes;
    }

    /**
     * Creates an Image element for the given API/model icon.
     * The image references the matching SVG file from `/img/` and includes a tooltip with API and model info.
     * The caller is responsible for appending the image to the DOM and optionally calling `SVGInject` on it.
     *
     * @param {string} apiName - API identifier matching an SVG filename stem in /img/
     * @param {string} [modelName=''] - Model name shown in the tooltip
     * @returns {HTMLImageElement} The image element (not yet in the DOM)
     */
    function createModelIcon(apiName, modelName = '') {
        const image = new Image();
        image.classList.add('icon-svg');
        // Icons are files in /img/, named after the API. Other names have no icon.
        if (typeof apiName === 'string' && /^[\w-]+$/.test(apiName)) {
            image.src = `/img/${apiName}.svg`;
        }
        image.title = modelName ? `${apiName} - ${modelName}` : apiName;
        return image;
    }

    /**
     * Inserts or replaces an SVG icon adjacent to the provided message's timestamp.
     *
     * @param {any} mes - The message element containing the timestamp where the icon should be inserted or replaced.
     * @param {object} extra - Contains the API and model details.
     */
    function insertSVGIcon(mes, extra) {
        const apiName = extra?.api || '';

        if (!apiName) {
            return;
        }

        const insertOrReplaceSVG = (image, className, targetSelector, insertBefore) => {
            image.onload = async function () {
                let existingSVG = insertBefore ? mes.find(targetSelector).prev(`.${className}`) : mes.find(targetSelector).next(`.${className}`);
                if (existingSVG.length) {
                    existingSVG.replaceWith(image);
                } else {
                    if (insertBefore) mes.find(targetSelector).before(image);
                    else mes.find(targetSelector).after(image);
                }
                await host.SVGInject(image);
            };
        };

        const insertIcon = (className, targetSelector, insertBefore) => {
            const image = createModelIcon(apiName, extra?.model);
            image.classList.add(className);
            insertOrReplaceSVG(image, className, targetSelector, insertBefore);
        };

        insertIcon('timestamp-icon', '.timestamp');
        insertIcon('thinking-icon', '.mes_reasoning_header_title', true);
    }

    function isCoarsePointerDevice() {
        return window.matchMedia('(hover: none), (pointer: coarse)').matches;
    }

    function hideModelMetadataTapHint() {
        if (!modelMetadataTapHintElement) {
            return;
        }

        modelMetadataTapHintElement.style.display = 'none';
        modelMetadataTapHintTarget = null;
    }

    function getModelMetadataHintText(target) {
        const directTitle = String(target?.getAttribute?.('title') || '').trim();
        if (directTitle) {
            return directTitle;
        }

        const fallbackTitle = String(target?.closest?.('.mes')?.querySelector?.('.timestamp')?.getAttribute?.('title') || '').trim();
        return fallbackTitle;
    }

    function positionModelMetadataTapHint(target) {
        if (!modelMetadataTapHintElement) {
            return;
        }

        const rect = target.getBoundingClientRect();
        const viewportPadding = 8;
        const hintRect = modelMetadataTapHintElement.getBoundingClientRect();
        const hintWidth = hintRect.width;
        const hintHeight = hintRect.height;

        const left = host.clamp(
            Math.round(rect.left + (rect.width / 2) - (hintWidth / 2)),
            viewportPadding,
            Math.max(viewportPadding, window.innerWidth - hintWidth - viewportPadding),
        );

        let top = Math.round(rect.bottom + viewportPadding);
        if (top + hintHeight > window.innerHeight - viewportPadding) {
            top = Math.round(rect.top - hintHeight - viewportPadding);
        }
        top = host.clamp(
            top,
            viewportPadding,
            Math.max(viewportPadding, window.innerHeight - hintHeight - viewportPadding),
        );

        modelMetadataTapHintElement.style.left = `${left}px`;
        modelMetadataTapHintElement.style.top = `${top}px`;
    }

    function showModelMetadataTapHint(target, text) {
        if (!modelMetadataTapHintElement) {
            modelMetadataTapHintElement = document.createElement('div');
            modelMetadataTapHintElement.className = 'model_metadata_tap_hint';
            document.body.appendChild(modelMetadataTapHintElement);
        }

        modelMetadataTapHintElement.textContent = text;
        modelMetadataTapHintElement.style.display = 'block';
        modelMetadataTapHintTarget = target;
        positionModelMetadataTapHint(target);
    }

    function ensureModelMetadataTapHintBinding() {
        if (modelMetadataTapHintBound) {
            return;
        }

        modelMetadataTapHintBound = true;

        $(document).on('click', '#chat .timestamp-icon, #chat .timestamp', function (event) {
            if (!isCoarsePointerDevice()) {
                return;
            }

            const text = getModelMetadataHintText(this);
            if (!text) {
                return;
            }

            if (modelMetadataTapHintTarget === this && modelMetadataTapHintElement?.style.display === 'block') {
                hideModelMetadataTapHint();
                event.preventDefault();
                event.stopPropagation();
                return;
            }

            showModelMetadataTapHint(this, text);
            event.preventDefault();
            event.stopPropagation();
        });

        $(document).on('pointerdown', function (event) {
            if (!modelMetadataTapHintElement || modelMetadataTapHintElement.style.display !== 'block') {
                return;
            }

            const target = event.target;
            const clickedOnTrigger = $(target).closest('#chat .timestamp-icon, #chat .timestamp').length > 0;
            const clickedOnTooltip = modelMetadataTapHintElement.contains(target);
            if (!clickedOnTrigger && !clickedOnTooltip) {
                hideModelMetadataTapHint();
            }
        });

        window.addEventListener('resize', hideModelMetadataTapHint);
        window.addEventListener('scroll', hideModelMetadataTapHint, true);
    }

    function getMessageFromTemplate({
        mesId,
        swipeId,
        characterName,
        isUser,
        avatarImg,
        bias,
        isSystem,
        title,
        timerValue,
        timerTitle,
        bookmarkLink,
        forceAvatar,
        timestamp,
        tokenCount,
        extra,
        type,
    }) {
        const power_user = host.getPowerUser();
        const mes = host.getMessageTemplate().clone();
        mes.attr({
            'mesid': mesId,
            'swipeid': swipeId,
            'ch_name': characterName,
            'is_user': isUser,
            'is_system': !!isSystem,
            'bookmark_link': bookmarkLink,
            'force_avatar': !!forceAvatar,
            'timestamp': timestamp,
            ...(type ? { type } : {}),
        });
        mes.find('.avatar img').attr('src', avatarImg);
        mes.find('.ch_name .name_text').text(characterName);
        mes.find('.mes_bias').html(bias);
        mes.find('.timestamp').text(timestamp).attr('title', `${extra?.api ? extra.api + ' - ' : ''}${extra?.model ?? ''}`);
        mes.find('.mesIDDisplay').text(`#${mesId}`);
        tokenCount && mes.find('.tokenCounterDisplay').text(`${tokenCount}t`);
        title && mes.attr('title', title);
        timerValue && mes.find('.mes_timer').attr('title', timerTitle).text(timerValue);
        bookmarkLink && host.updateBookmarkDisplay(mes);

        host.updateReasoningUI(mes);

        if (power_user.timestamp_model_icon && extra?.api) {
            insertSVGIcon(mes, extra);
        }

        ensureModelMetadataTapHintBinding();

        return mes;
    }

    /**
     * Re-renders a message block with updated content.
     * @param {number} messageId Message ID
     * @param {object} message Message object
     * @param {object} [options={}] Optional arguments
     * @param {boolean} [options.rerenderMessage=true] Whether to re-render the message content (inside <c>.mes_text</c>)
     */
    function updateMessageBlock(messageId, message, { rerenderMessage = true } = {}) {
        const messageElement = host.getChatElement().find(`[mesid="${messageId}"]`);
        if (messageElement.length === 0) {
            return;
        }

        // MESSAGE_EDITED listeners may refresh the block before the editor fully closes.
        // Preserve the live textarea so confirm/cancel can finish against the same DOM.
        const hasActiveEditor = messageElement.find('.edit_textarea').length > 0;
        if (rerenderMessage && !hasActiveEditor) {
            const text = message?.extra?.display_text ?? message.mes;
            messageElement.find('.mes_text').html(messageFormatting(text, message.name, message.is_system, message.is_user, messageId, {}, false));
        }

        host.updateReasoningUI(messageElement);

        host.addCopyToCodeBlocks(messageElement);
        host.renderMessageCitations(message, messageElement, { sourcesLabel: t`Sources` });
        host.appendMediaToMessage(message, messageElement);
    }

    /**
     * Shows or hides the Prompt display button
     * @param {object} message Message object
     * @param {object} options Options
     * @param {number} [options.messageId] Message ID
     * @param {any} [options.messageElement] Message element
     * @return {void}
     */
    function updateMessageItemizedPromptButton(message, { messageId = chat.indexOf(message), messageElement = host.getChatElement().find(`.mes[mesid="${messageId}"]`) }) {
        const itemizedPrompts = host.getItemizedPrompts();
        //if we have itemized messages, and the array isn't null..
        if (!message.is_user && Array.isArray(itemizedPrompts) && itemizedPrompts.length > 0) {
            const itemizedPrompt = itemizedPrompts.find(x => Number(x.mesId) === Number(messageId));
            if (itemizedPrompt) {
                messageElement.find('.mes_prompt').show();
            }
        }
    }

    /**
     * Gets messageFormatting for a ChatMessage object.
     * @param {object} message
     * @param {object} options Options
     * @param {number} [options.messageId] Message ID
     * @returns {string} Formatted message HTML
     */
    function getMessageTextHTML(message, { messageId = chat.indexOf(message) }) {
        // if mes.extra.uses_system_ui is true, set an override on the sanitizer options
        const sanitizerOverrides = message.extra?.uses_system_ui ? { MESSAGE_ALLOW_SYSTEM_UI: true } : {};

        return messageFormatting(
            message.extra?.display_text || message.mes,
            message.name,
            message.is_system,
            message.is_user,
            messageId,
            sanitizerOverrides,
            false,
        );
    }

    /**
     * Gets the tool calls that belong to the active swipe of a message.
     * @param {object} message Assistant message
     * @returns {Array<object>} Tool calls in the order they were made
     */
    function getSwipeToolCalls(message) {
        const calls = message?.extra?.swipe_tool_calls;
        return Array.isArray(calls) ? calls.filter(call => Array.isArray(call?.tool_invocations)) : [];
    }

    /**
     * Renders the active swipe's tool calls into `.mes_swipe_tool_calls`.
     * @param {object} message Assistant message
     * @param {any} messageElement Message element
     */
    function renderSwipeToolCalls(message, messageElement) {
        const container = messageElement.find('.mes_swipe_tool_calls').empty();
        const calls = getSwipeToolCalls(message);
        if (!calls.length) {
            return;
        }
        const formatToolInvocation = typeof host.formatToolInvocationMessage === 'function'
            ? host.formatToolInvocationMessage
            : (invocations) => host.ToolManager.formatToolInvocationMessage(invocations);
        for (const call of calls) {
            if (call.text) {
                container.append(messageFormatting(call.text, message.name, false, false, -1));
            }
            container.append(formatToolInvocation(call.tool_invocations));
        }
    }

    /**
     * Formats the title for the generation timer.
     * @param {any} gen_started Date when generation was started
     * @param {any} gen_finished Date when generation was finished
     * @param {number} tokenCount Number of tokens generated (0 if not available)
     * @param {number?} [reasoningDuration=null] Reasoning duration (null if no reasoning was done)
     * @param {number?} [timeToFirstToken=null] Time to first token
     * @returns {Object} Object containing the formatted timer value and title
     */
    function formatGenerationTimer(gen_started, gen_finished, tokenCount, reasoningDuration = null, timeToFirstToken = null) {
        if (!gen_started || !gen_finished) {
            return {};
        }

        const dateFormat = 'HH:mm:ss D MMM YYYY';
        const start = host.moment(gen_started);
        const finish = host.moment(gen_finished);
        const seconds = finish.diff(start, 'seconds', true);
        const timerValue = `${seconds.toFixed(1)}s`;
        const timerTitle = [
            `Generation queued: ${start.format(dateFormat)}`,
            `Reply received: ${finish.format(dateFormat)}`,
            `Time to generate: ${seconds} seconds`,
            timeToFirstToken ? `Time to first token: ${timeToFirstToken / 1000} seconds` : '',
            reasoningDuration > 0 ? `Time to think: ${reasoningDuration / 1000} seconds` : '',
            tokenCount > 0 ? `Token rate: ${Number(tokenCount / seconds).toFixed(3)} t/s` : '',
        ].filter(x => x).join('\n').trim();

        if (isNaN(seconds) || seconds < 0) {
            return { timerValue: '', timerTitle };
        }

        return { timerValue, timerTitle };
    }

    function resolveScrollToMessageTop(powerUser) {
        return powerUser.auto_scroll_chat_to_bottom
            ? shouldAutoScrollToNewMessageTop(powerUser)
            : Boolean(powerUser.waifuMode);
    }

    /**
     * Scrolls the chat to the bottom if configured to do so, or unconditionally when forced (e.g. initial chat open).
     * @param {object} [options] Options
     * @param {boolean} [options.waitForFrame] If true, waits for the animation frame before scrolling
     * @param {boolean} [options.force=false] If true, scrolls even when `auto_scroll_chat_to_bottom` is disabled
     */
    function scrollChatToBottom({ waitForFrame, force = false } = {}) {
        const power_user = host.getPowerUser();
        if (!force && !power_user.auto_scroll_chat_to_bottom) {
            return;
        }

        const doScroll = () => {
            const container = host.getChatElement()[0];
            if (!container) {
                requestId = null;
                return;
            }

            const scrollToMessageTop = resolveScrollToMessageTop(power_user);
            const lastMessageTop = scrollToMessageTop ? getLastMessageScrollTop(container) : null;
            const position = computeChatAutoScrollTarget({
                scrollHeight: container.scrollHeight,
                clientHeight: container.clientHeight,
                lastMessageTop,
                scrollToMessageTop,
            });

            if (Math.abs(container.scrollTop - position) >= 1) {
                container.scrollTop = position;
            }
            setLastAutoScrollTop(container.scrollTop);
            requestId = null;
        };

        // Do not check truthiness. requestId can loop to zero.
        if (requestId !== null) {
            cancelAnimationFrame(requestId);
        }

        if (!waitForFrame) {
            doScroll();
            return;
        }

        // This prevents layout thrashing.
        // https://developer.mozilla.org/en-US/docs/Web/API/Window/requestAnimationFrame#return_value
        // https://gist.github.com/paulirish/5d52fb081b3570c81e3a#file-what-forces-layout-md
        requestId = requestAnimationFrame(() => doScroll());
    }

    /**
     * Adds a single message to the chat.
     * @param {object} mes Message object
     * @param {object} [options] Options
     * @param {string} [options.type='normal'] Deprecated. Use updateMessageElement instead.
     * @param {number} [options.insertAfter=null] Message ID to insert the new message after
     * @param {boolean} [options.scroll=true] Whether to scroll to the new message
     * @param {number} [options.insertBefore=null] Message ID to insert the new message before
     * @param {number} [options.forceId=null] Force the message ID
     * @param {boolean} [options.showSwipes=true] Whether to refresh the swipe buttons.
     * @param {boolean} [options.insert=true] Whether to insert the message into the DOM.
     * @returns {any} The newly added message element
     */
    function addOneMessage(mes, { type = 'normal', insertAfter = null, scroll = true, insertBefore = null, forceId = null, showSwipes = true, insert = true } = {}) {
        const chatElement = host.getChatElement();
        const power_user = host.getPowerUser();
        const itemizedPrompts = host.getItemizedPrompts();
        let messageText = mes.mes;
        const momentDate = host.timestampToMoment(mes.send_date);
        const timestamp = momentDate.isValid() ? momentDate.format('LL LT') : '';

        if (mes?.extra?.display_text) {
            messageText = mes.extra.display_text;
        }

        // Forbidden black magic
        // This allows to use "continue" on user messages
        if (type === 'swipe' && mes.swipe_id === undefined) {
            mes.swipe_id = 0;
            mes.swipes = [mes.mes];
        }

        // Resolve message index for both append and explicit insert scenarios.
        const messageId = (() => {
            if (typeof forceId === 'number') {
                return forceId;
            }
            if (typeof insertBefore === 'number') {
                return insertBefore - 1;
            }
            if (typeof insertAfter === 'number') {
                return insertAfter + 1;
            }
            const index = chat.indexOf(mes);
            return index !== -1 ? index : chat.length - 1;
        })();

        let avatarImg = host.getThumbnailUrl('persona', host.getUserAvatar());
        const isSystem = mes.is_system;
        const title = mes.title;

        //for non-user mesages
        if (!mes.is_user) {
            if (mes.force_avatar) {
                avatarImg = mes.force_avatar;
            } else if (this_chid === undefined) {
                avatarImg = system_avatar;
            } else {
                if (characters[this_chid].avatar !== 'none') {
                    avatarImg = host.getThumbnailUrl('avatar', characters[this_chid].avatar);
                } else {
                    avatarImg = default_avatar;
                }
            }
        } else if (mes.is_user && mes.force_avatar) {
            // Special case for persona images.
            avatarImg = mes.force_avatar;
        }

        // if mes.extra.uses_system_ui is true, set an override on the sanitizer options
        const sanitizerOverrides = mes.extra?.uses_system_ui ? { MESSAGE_ALLOW_SYSTEM_UI: true } : {};

        messageText = messageFormatting(
            messageText,
            mes.name,
            isSystem,
            mes.is_user,
            chat.indexOf(mes),
            sanitizerOverrides,
            false,
        );
        const bias = messageFormatting(mes.extra?.bias ?? '', '', false, false, -1, {}, false);
        let bookmarkLink = mes?.extra?.bookmark_link ?? '';

        let params = {
            mesId: messageId,
            swipeId: mes.swipe_id ?? 0,
            characterName: mes.name,
            isUser: mes.is_user,
            avatarImg: avatarImg,
            bias: bias,
            isSystem: isSystem,
            title: title,
            bookmarkLink: bookmarkLink,
            forceAvatar: mes.force_avatar,
            timestamp: timestamp,
            extra: mes.extra,
            tokenCount: mes.extra?.token_count ?? 0,
            type: mes.extra?.type ?? '',
            ...formatGenerationTimer(mes.gen_started, mes.gen_finished, mes.extra?.token_count, mes.extra?.reasoning_duration, mes.extra?.time_to_first_token),
        };

        const renderedMessage = getMessageFromTemplate(params);

        if (type !== 'swipe' && insert) {
            if (typeof insertAfter !== 'number' && typeof insertBefore !== 'number') {
                chatElement.append(renderedMessage);
            } else if (typeof insertAfter === 'number' && insertAfter >= 0) {
                const target = chatElement.find(`.mes[mesid="${insertAfter}"]`);
                $(renderedMessage).insertAfter(target);
            } else if (typeof insertBefore === 'number' && insertBefore >= 0) {
                const target = chatElement.find(`.mes[mesid="${insertBefore}"]`);
                $(renderedMessage).insertBefore(target);
            } else {
                chatElement.append(renderedMessage);
            }
        }

        const newMessage = insert ? chatElement.find(`[mesid="${messageId}"]`) : renderedMessage;
        const isSmallSys = mes?.extra?.isSmallSys;

        if (isSmallSys === true) {
            newMessage.addClass('smallSysMes');
        }

        if (Array.isArray(mes?.extra?.tool_invocations)) {
            newMessage.addClass('toolCall');
        }

        //shows or hides the Prompt display button
        let mesIdToFind = type === 'swipe' ? messageId - 1 : messageId;

        //if we have itemized messages, and the array isn't null..
        if (params.isUser === false && Array.isArray(itemizedPrompts) && itemizedPrompts.length > 0) {
            const itemizedPrompt = itemizedPrompts.find(x => Number(x.mesId) === Number(mesIdToFind));
            if (itemizedPrompt) {
                newMessage.find('.mes_prompt').show();
            }
        }

        if (type === 'swipe') {
            newMessage.attr('swipeid', params.swipeId);
            newMessage.find('.mes_text').html(messageText).attr('title', title);
            renderSwipeToolCalls(mes, newMessage);
            newMessage.find('.timestamp').text(timestamp).attr('title', `${params.extra.api} - ${params.extra.model}`);
            host.updateReasoningUI(newMessage);
            host.renderMessageCitations(mes, newMessage, { sourcesLabel: t`Sources` });
            host.appendMediaToMessage(mes, newMessage, scroll ? SCROLL_BEHAVIOR.ADJUST : SCROLL_BEHAVIOR.NONE);
            if (power_user.timestamp_model_icon && params.extra?.api) {
                insertSVGIcon(newMessage, params.extra);
            }

            if (mes.swipe_id == mes.swipes.length - 1) {
                newMessage.find('.mes_timer').text(params.timerValue).attr('title', params.timerTitle);
                newMessage.find('.tokenCounterDisplay').text(`${params.tokenCount}t`);
            } else {
                newMessage.find('.mes_timer').empty();
                newMessage.find('.tokenCounterDisplay').empty();
            }
        } else {
            newMessage.find('.mes_text').append(messageText);
            renderSwipeToolCalls(mes, newMessage);
            host.renderMessageCitations(mes, newMessage, { sourcesLabel: t`Sources` });
            host.appendMediaToMessage(mes, newMessage, scroll ? SCROLL_BEHAVIOR.ADJUST : SCROLL_BEHAVIOR.NONE);
        }

        host.addCopyToCodeBlocks(newMessage);

        // Set the swipes counter for all non-user messages.
        if (!params.isUser) {
            host.updateSwipeCounter(messageId, { messageElement: newMessage });
        }

        // The caller should handle the rest after adding a message to DOM.
        if (!insert) {
            return newMessage;
        }

        //last_mes should always be updated.
        chatElement.find('.mes').removeClass('last_mes');
        chatElement.find('.mes').last().addClass('last_mes');

        // Apply chat_truncation cap when a new message was appended. Skipped on swipes
        // (in-place update, no new DOM node), mid-chat inserts (not a new message arrival),
        // during message editing (removing a .mes would destroy its unsaved <textarea>),
        // and after the user manually loaded older messages via "Show more" (until chat
        // reload/switch/reset resets the override via printMessages).
        if (
            type !== 'swipe'
            && typeof insertAfter !== 'number'
            && typeof insertBefore !== 'number'
            && !manualTruncationOverride
            && !(this_edit_mes_id >= 0)
        ) {
            const cap = Number(power_user.chat_truncation);
            if (cap > 0) {
                const excess = chatElement.children('.mes').length - cap;
                if (excess > 0) {
                    chatElement.children('.mes').slice(0, excess).remove();
                    if (!$('#show_more_messages').length) {
                        chatElement.prepend('<div id="show_more_messages">Show more messages</div>');
                    }
                }
            }
        }

        if (showSwipes) host.refreshSwipeButtons();
        // Don't scroll if not inserting last
        if (typeof insertAfter !== 'number' && typeof insertBefore !== 'number' && scroll) {
            scrollChatToBottom({ waitForFrame: true });
        }

        host.applyCharacterTagsToMessageDivs({ mesIds: messageId });
        host.updateEditArrowClasses();
        return newMessage;
    }

    /**
     * Creates the element of a single message as if it were the last message or at forceMesId
     * @param {object} mes Message object
     * @param {object} [options] Options
     * @param {number} [options.messageId] Force the message ID
     * @param {any} [options.messageElement] This message element will be updated with the ChatMessage object.
     * @param {string} [options.adjustMediaScroll=SCROLL_BEHAVIOR.NONE] Scroll behavior option passed to appendMediaToMessage.
     * @returns {any} Rendered HTMLElement.
     */
    function updateMessageElement(mes, { messageId = chat.length - 1, messageElement = host.getMessageTemplate().clone(), adjustMediaScroll = SCROLL_BEHAVIOR.NONE } = {}) {
        const power_user = host.getPowerUser();
        let avatarImg = host.getThumbnailUrl('persona', host.getUserAvatar());

        //for non-user messages
        if (!mes.is_user) {
            if (mes.force_avatar) {
                avatarImg = mes.force_avatar;
            } else if (this_chid === undefined) {
                avatarImg = system_avatar;
            } else if (characters[this_chid] && characters[this_chid].avatar !== 'none') {
                avatarImg = host.getThumbnailUrl('avatar', characters[this_chid].avatar);
            } else {
                avatarImg = default_avatar;
            }
        } else if (mes.is_user && mes.force_avatar) {
            // Special case for persona images.
            avatarImg = mes.force_avatar;
        }
        const momentDate = host.timestampToMoment(mes.send_date);
        const timestamp = momentDate.isValid() ? momentDate.format('LL LT') : '';
        const messageHTML = getMessageTextHTML(mes, { messageId });
        const bookmarkLink = mes?.extra?.bookmark_link;
        const tokenCount = mes.extra?.token_count;
        const { timerValue, timerTitle } = formatGenerationTimer(mes.gen_started, mes.gen_finished, mes.extra?.token_count, mes.extra?.reasoning_duration, mes.extra?.time_to_first_token);

        messageElement.attr({
            'mesid': messageId,
            'swipeid': mes.swipe_id ?? 0,
            'ch_name': mes.name,
            'is_user': mes.is_user,
            'is_system': !!mes.is_system,
            'bookmark_link': bookmarkLink,
            'force_avatar': !!mes.force_avatar,
            'timestamp': timestamp,
            'type': mes.extra?.type ?? '',
        });

        messageElement.find('.avatar img').attr('src', avatarImg);
        messageElement.find('.ch_name .name_text').text(mes.name);
        messageElement.find('.timestamp').text(timestamp).attr('title', `${mes.extra?.api ? mes.extra.api + ' - ' : ''}${mes.extra?.model ?? ''}`);
        messageElement.find('.mesIDDisplay').text(`#${messageId}`);
        tokenCount && messageElement.find('.tokenCounterDisplay').text(`${tokenCount}t`);
        mes.title && messageElement.attr('title', mes.title);
        timerValue && messageElement.find('.mes_timer').attr('title', timerTitle).text(timerValue);
        bookmarkLink && host.updateBookmarkDisplay(messageElement);

        if (mes.extra?.bias !== '') {
            const bias = messageFormatting(mes.extra?.bias, '', false, false, -1, {}, false);
            messageElement.find('.mes_bias').html(bias);
        }

        host.updateReasoningUI(messageElement);

        if (power_user.timestamp_model_icon && mes.extra?.api) {
            insertSVGIcon(messageElement, mes.extra);
        }

        if (mes?.extra?.isSmallSys === true) {
            messageElement.addClass('smallSysMes');
        }

        if (Array.isArray(mes?.extra?.tool_invocations)) {
            messageElement.addClass('toolCall');
        }

        updateMessageItemizedPromptButton(mes, { messageId, messageElement });

        messageElement.find('.avatar img').on('error', function () {
            $(this).hide();
            $(this).parent().html('<div class="missing-avatar fa-solid fa-user-slash"></div>');
        });

        host.renderMessageCitations(mes, messageElement, { sourcesLabel: t`Sources` });
        host.appendMediaToMessage(mes, messageElement, adjustMediaScroll);
        messageElement.find('.mes_text').html(messageHTML);
        renderSwipeToolCalls(mes, messageElement);
        host.addCopyToCodeBlocks(messageElement);

        // Set the swipes counter for all non-user messages.
        if (!mes.is_user) {
            host.updateSwipeCounter(messageId, { message: mes, messageElement });
        }

        return messageElement;
    }

    /**
     * Returns the URL of the avatar for the given character Id.
     * @param {number|string} characterId Character Id
     * @returns {string} Avatar URL
     */
    function getCharacterAvatar(characterId) {
        const character = characters[characterId];
        const avatarImg = character?.avatar;

        if (!avatarImg || avatarImg === 'none') {
            return default_avatar;
        }

        return formatCharacterAvatar(avatarImg);
    }

    /**
     * Schedules progressive prepending of `[rangeStart, rangeEnd)` above
     * `earliestElement` across animation frames, preserving scroll position and
     * aborting immediately if the chat DOM or array mutates.
     */
    function startProgressivePrepend({
        chatElement,
        targetChat,
        rangeStart,
        rangeEnd,
        earliestElement,
        earliestMesId,
        snapshotMessages,
        snapshotOffset,
        startedAt,
        pinInitialBottom = false,
    }) {
        const container = chatElement[0];
        if (!container || !earliestElement || rangeEnd <= rangeStart || typeof globalThis.requestAnimationFrame !== 'function') {
            return;
        }

        const generation = progressiveRenderSeq;
        let anchorElement = earliestElement;
        let anchorMesId = earliestMesId;
        let cursorEnd = rangeEnd;

        const task = {
            generation,
            targetStartIndex: rangeStart,
            cursorEnd,
            rafId: null,
        };
        activeProgressiveRender = task;

        const isTaskValid = () => {
            if (generation !== progressiveRenderSeq || activeProgressiveRender !== task) {
                return false;
            }
            if (targetChat !== chat) {
                return false;
            }
            if (!container || !anchorElement || anchorElement.parentNode !== container) {
                return false;
            }
            if (Number(anchorElement.getAttribute?.('mesid')) !== anchorMesId) {
                return false;
            }
            const snapshotIndex = anchorMesId - snapshotOffset;
            if (anchorMesId >= targetChat.length || targetChat[anchorMesId] !== snapshotMessages[snapshotIndex]) {
                return false;
            }
            return true;
        };

        const scheduleFrame = (callback) => {
            task.rafId = globalThis.requestAnimationFrame(callback);
        };

        const runBatch = async () => {
            task.rafId = null;
            if (!isTaskValid()) {
                if (activeProgressiveRender === task) {
                    activeProgressiveRender = null;
                }
                return;
            }

            const batch = stepProgressiveBatch({
                remainingStart: rangeStart,
                cursorEnd,
                frameBudgetMs: PROGRESSIVE_FRAME_BUDGET_MS,
                now: () => performance.now(),
                renderMessage: (index) => {
                    if (
                        generation !== progressiveRenderSeq
                        || targetChat !== chat
                        || index >= targetChat.length
                        || targetChat[index] !== snapshotMessages[index - snapshotOffset]
                    ) {
                        return null;
                    }
                    return addOneMessage(targetChat[index], {
                        scroll: false,
                        forceId: index,
                        showSwipes: false,
                        insert: false,
                    })[0];
                },
            });

            if (batch.aborted || !isTaskValid()) {
                if (activeProgressiveRender === task) {
                    cancelProgressiveRender();
                }
                return;
            }

            if (batch.items.length > 0) {
                const beforeScrollTop = container.scrollTop;
                const beforeScrollHeight = container.scrollHeight;
                const clientHeight = container.clientHeight;

                const fragment = document.createDocumentFragment();
                for (const el of batch.items) {
                    fragment.appendChild(el);
                }
                container.insertBefore(fragment, anchorElement);

                anchorElement = batch.items[0];
                anchorMesId = batch.batchStart;
                cursorEnd = batch.nextCursorEnd;
                task.cursorEnd = cursorEnd;

                host.applyCharacterTagsToMessageDivs({ mesIds: host.lodash.range(batch.batchStart, batch.batchEnd, 1) });
                if (batch.done) {
                    host.refreshSwipeButtons(false, false);
                    host.applyStylePins();
                    host.updateEditArrowClasses();
                }

                // Notify listeners before measuring afterScrollHeight so extensions that
                // render or collapse newly prepended blocks settle their DOM before layout
                // and scrollTop compensation run.
                await eventSource.emit(event_types.MORE_MESSAGES_LOADED);
                if (!isTaskValid()) {
                    if (activeProgressiveRender === task) {
                        cancelProgressiveRender();
                    }
                    return;
                }

                const powerUser = host.getPowerUser();
                const scrollToMessageTop = resolveScrollToMessageTop(powerUser);
                const afterScrollHeight = container.scrollHeight;
                const afterLastMessageTop = scrollToMessageTop ? getLastMessageScrollTop(container) : null;
                const scrollAdjustment = resolvePrependScrollTop({
                    beforeScrollTop,
                    beforeScrollHeight,
                    afterScrollHeight,
                    clientHeight,
                    autoScrollToBottom: Boolean(powerUser.auto_scroll_chat_to_bottom || pinInitialBottom),
                    scrollLock,
                    scrollToMessageTop,
                    afterLastMessageTop,
                });

                if (scrollAdjustment.shouldAdjust && Math.abs(container.scrollTop - scrollAdjustment.scrollTop) >= 1) {
                    container.scrollTop = scrollAdjustment.scrollTop;
                }
                if (scrollAdjustment.isAutoScroll) {
                    setLastAutoScrollTop(container.scrollTop);
                }
            }

            if (batch.done) {
                if (activeProgressiveRender === task) {
                    activeProgressiveRender = null;
                }
                if (batch.items.length === 0) {
                    host.refreshSwipeButtons(false, false);
                    host.applyStylePins();
                    host.updateEditArrowClasses();
                }
                console.info(`Rendered remaining ${rangeEnd - rangeStart} earlier messages in ${((performance.now() - startedAt) / 1000).toFixed(3)} seconds.`);
                return;
            }

            scheduleFrame(runBatch);
        };

        // Yield one animation frame so the initial viewport batch paints and settles auto-scroll first.
        scheduleFrame(() => {
            task.rafId = null;
            if (!isTaskValid()) {
                if (activeProgressiveRender === task) {
                    activeProgressiveRender = null;
                }
                return;
            }
            scheduleFrame(runBatch);
        });
    }

    /**
     * Visually updates all chat messages including and after index by removing them, then adding them.
     * @param {object} [options] Options
     * @param {Array<object>} [options.targetChat] All messages in chat before startIndex will remain unchanged.
     * @param {number} [options.startIndex=0] Everything including and after startIndex will be replaced.
     * @param {boolean} [options.fade=true] When false, the swipe chevrons will not fade in.
     * @param {boolean} [options.pinInitialBottom=false] When true, keep progressive prepends pinned to the latest message unless the user scrolls up.
     */
    async function redisplayChat({ targetChat = chat, startIndex = 0, fade = true, pinInitialBottom = false } = {}) {
        cancelProgressiveRender();

        const chatElement = host.getChatElement();
        const container = chatElement[0];
        const messageElements = chatElement.find('.mes');
        messageElements.removeClass('last_mes');

        // Remove all rendered messages at or after startIndex (filter by numeric
        // mesid rather than anchoring on [mesid=startIndex] so an interrupted
        // progressive render cannot leave stale trailing nodes behind).
        messageElements.filter((_, el) => {
            const rawId = el.getAttribute('mesid');
            if (rawId === null || rawId === '') {
                return false;
            }
            const mesId = Number(rawId);
            return Number.isFinite(mesId) && mesId >= startIndex;
        }).remove();

        const t1 = performance.now();

        const plan = planProgressiveChatRender({
            totalCount: targetChat.length,
            startIndex,
            initialWindow: INITIAL_RENDER_WINDOW,
            canUseProgressive: targetChat === chat
                && Boolean(container)
                && typeof globalThis.requestAnimationFrame === 'function',
        });

        let initialElements = [];
        if (plan.mode !== 'empty') {
            initialElements = targetChat.slice(plan.initialStart, plan.initialEnd).map((message, offset) => {
                const i = plan.initialStart + offset;
                const messageElement = addOneMessage(message, { scroll: false, forceId: i, showSwipes: false, insert: false });

                return messageElement[0];
            });

            //The last_mes has been removed, add it to the new last message.
            initialElements.at(-1).classList.add('last_mes');

            //Append to chat in one DOM update.
            chatElement.append(initialElements);

            host.applyCharacterTagsToMessageDivs({ mesIds: host.lodash.range(plan.initialStart, plan.initialEnd, 1) });
        }

        host.refreshSwipeButtons(false, fade);
        host.applyStylePins();
        host.updateEditArrowClasses();

        if (plan.mode === 'progressive') {
            console.info(`Rendered initial ${plan.initialEnd - plan.initialStart} of ${targetChat.length - startIndex} messages in ${((performance.now() - t1) / 1000).toFixed(3)} seconds.`);
            startProgressivePrepend({
                chatElement,
                targetChat,
                rangeStart: plan.remainingStart,
                rangeEnd: plan.remainingEnd,
                earliestElement: initialElements[0],
                earliestMesId: plan.initialStart,
                snapshotMessages: targetChat.slice(plan.remainingStart, plan.initialStart + 1),
                snapshotOffset: plan.remainingStart,
                startedAt: t1,
                pinInitialBottom,
            });
            return;
        }

        console.info(`Rendered ${targetChat.length - startIndex} messages in ${((performance.now() - t1) / 1000).toFixed(3)} seconds.`);
    }

    function scrollOnMediaLoad({ force = false } = {}) {
        const started = Date.now();
        const mediaSeq = printMessagesSeq;
        const mediaChat = chat;
        const mediaChatLength = chat.length;
        const media = host.getChatElement().find('.mes_block img, .mes_block video, .mes_block audio').toArray();
        let mediaLoaded = 0;

        for (const currentElement of media) {
            if (currentElement instanceof HTMLImageElement) {
                if (currentElement.complete) {
                    incrementAndCheck();
                } else {
                    currentElement.addEventListener('load', incrementAndCheck);
                    currentElement.addEventListener('error', incrementAndCheck);
                }
            }
            if (currentElement instanceof HTMLMediaElement) {
                if (currentElement.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
                    incrementAndCheck();
                } else {
                    currentElement.addEventListener('loadeddata', incrementAndCheck);
                    currentElement.addEventListener('error', incrementAndCheck);
                }
            }
        }

        function incrementAndCheck() {
            // downstream-limit(ui-layout): stop auto-scrolling on late media loads after 1000ms so delayed assets do not hijack user scroll position
            const MAX_DELAY = 1000;
            if ((Date.now() - started) > MAX_DELAY) {
                return;
            }
            mediaLoaded++;
            if (mediaLoaded === media.length) {
                if (
                    force
                    && (
                        scrollLock
                        || mediaSeq !== printMessagesSeq
                        || mediaChat !== chat
                        || mediaChatLength !== chat.length
                        || host.getChatElement().children('.mes').length === 0
                    )
                ) {
                    return;
                }
                scrollChatToBottom({ waitForFrame: true, force });
            }
        }
    }

    async function showMoreMessages(messagesToLoad = null) {
        const pendingTargetStartIndex = activeProgressiveRender ? activeProgressiveRender.targetStartIndex : null;
        cancelProgressiveRender();
        printMessagesSeq++;

        manualTruncationOverride = true;
        const chatElement = host.getChatElement();
        const power_user = host.getPowerUser();
        const showMoreButton = $('#show_more_messages');
        const firstDisplayedMesId = chatElement.children('.mes').first().attr('mesid');
        let messageId = Number(firstDisplayedMesId);
        let count = messagesToLoad || power_user.chat_truncation || Number.MAX_SAFE_INTEGER;

        // If there are no messages displayed, or the message somehow has no mesid, we default to one higher than last message id,
        // so the first "new" message being shown will be the last available message
        if (isNaN(messageId)) {
            messageId = host.getLastMessageId() + 1;
        }

        console.debug('Inserting messages before', messageId, 'count', count, 'chat length', chat.length);
        const prevHeight = chatElement.prop('scrollHeight');
        const isButtonInView = host.isElementInViewport($('#show_more_messages')[0]);
        const { firstId, resumeRange } = resolveShowMoreWithPendingRender({
            requestedCount: count,
            firstDisplayedMesId: messageId,
            pendingTargetStartIndex,
        });
        const messageElements = chat.slice(firstId, messageId).map((message, offset) => addOneMessage(message, {
            scroll: false,
            forceId: firstId + offset,
            showSwipes: false,
            insert: false,
        })[0]);

        if (messageElements.length) {
            if (showMoreButton[0]) {
                showMoreButton.after(messageElements);
            } else {
                chatElement.prepend(messageElements);
            }
            host.applyCharacterTagsToMessageDivs({ mesIds: host.lodash.range(firstId, messageId, 1) });
        }
        messageId = firstId;
        host.refreshSwipeButtons();

        if (messageId == 0) {
            $('#show_more_messages').remove();
        }

        if (isButtonInView) {
            const newHeight = chatElement.prop('scrollHeight');
            chatElement.scrollTop(newHeight - prevHeight);
        }

        host.applyStylePins();
        if (resumeRange && messageElements.length > 0) {
            startProgressivePrepend({
                chatElement,
                targetChat: chat,
                rangeStart: resumeRange.start,
                rangeEnd: resumeRange.end,
                earliestElement: messageElements[0],
                earliestMesId: firstId,
                snapshotMessages: chat.slice(resumeRange.start, firstId + 1),
                snapshotOffset: resumeRange.start,
                startedAt: performance.now(),
            });
        }
        await eventSource.emit(event_types.MORE_MESSAGES_LOADED);
    }

    async function printMessages() {
        cancelProgressiveRender();
        const openSeq = ++printMessagesSeq;
        const openedChat = chat;
        const openedChatLength = chat.length;
        manualTruncationOverride = false;
        setScrollLock(false);
        const chatElement = host.getChatElement();
        const power_user = host.getPowerUser();
        let startIndex = 0;
        let count = power_user.chat_truncation || Number.MAX_SAFE_INTEGER;

        if (chat.length > count) {
            startIndex = chat.length - count;
            startIndex = Math.max(0, startIndex);
            if (!$('#show_more_messages').length) {
                chatElement.append('<div id="show_more_messages">Show more messages</div>');
            }
        }

        await redisplayChat({ startIndex, fade: false, pinInitialBottom: true });

        // Opening/reopening a chat should always land on the latest message even
        // when streaming auto-scroll (`auto_scroll_chat_to_bottom`) is disabled.
        scrollChatToBottom({ waitForFrame: true, force: true });
        host.delay(debounce_timeout.short).then(() => {
            if (
                openSeq !== printMessagesSeq
                || openedChat !== chat
                || openedChatLength !== chat.length
                || host.getChatElement().children('.mes').length === 0
            ) {
                return;
            }
            scrollOnMediaLoad({ force: true });
        });
    }

    return {
        showMoreMessages,
        printMessages,
        redisplayChat,
        scrollOnMediaLoad,
        messageFormatting,
        createModelIcon,
        insertSVGIcon,
        ensureModelMetadataTapHintBinding,
        hideModelMetadataTapHint,
        getMessageFromTemplate,
        updateMessageBlock,
        updateMessageItemizedPromptButton,
        getMessageTextHTML,
        getSwipeToolCalls,
        renderSwipeToolCalls,
        addOneMessage,
        updateMessageElement,
        getCharacterAvatar,
        formatCharacterAvatar,
        formatGenerationTimer,
        scrollChatToBottom,
    };
}
