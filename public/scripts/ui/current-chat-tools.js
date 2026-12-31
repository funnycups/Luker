// SPDX-License-Identifier: AGPL-3.0-or-later

import { IGNORE_SYMBOL } from '../constants.js';
import { event_types, eventSource } from '../events.js';
import { settleMessageDeleted } from '../floor-state.js';
import { t } from '../i18n.js';
import { system_avatar } from '../state/character-catalog-store.js';
import {
    chat,
    chat_metadata,
    name1,
    name2,
    systemUserName,
} from '../state/chat-session-store.js';
import { animation_duration } from '../state/ui-shell-store.js';

/** @type {HTMLTemplateElement | null} */
let inertHtmlTemplate = null;

function extractHtmlTextContent(value) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
        throw new Error('extractHtmlTextContent requires a browser document');
    }
    if (!inertHtmlTemplate || inertHtmlTemplate.ownerDocument !== document) {
        inertHtmlTemplate = document.createElement('template');
    }
    inertHtmlTemplate.innerHTML = String(value ?? '');
    const text = inertHtmlTemplate.content.textContent || '';
    inertHtmlTemplate.innerHTML = '';
    return text;
}

/**
 * Escapes regex metacharacters for literal search matching.
 * @param {string} value Raw query text
 * @returns {string} Regex-escaped string
 */
export function escapeCurrentChatToolsRegex(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Groups message indices into sorted, deduplicated inclusive ranges.
 * @param {number[]} messageIds Message indices
 * @returns {Array<[number, number]>}
 */
export function toMessageRanges(messageIds) {
    if (!messageIds.length) {
        return [];
    }

    const sortedIds = Array.from(new Set(messageIds)).sort((a, b) => a - b);
    const ranges = [];
    let start = sortedIds[0];
    let end = sortedIds[0];

    for (let i = 1; i < sortedIds.length; i++) {
        const messageId = sortedIds[i];
        if (messageId === end + 1) {
            end = messageId;
            continue;
        }
        ranges.push([start, end]);
        start = messageId;
        end = messageId;
    }
    ranges.push([start, end]);
    return ranges;
}

/**
 * Creates the controller managing the current chat search, selection, and bulk-edit panel.
 * Does not read `host` properties or query the DOM during construction.
 * @param {object} host Host dependency bridge
 */
export function createCurrentChatToolsController(host) {
    let currentChatToolsPanel;
    let currentChatToolsQuery;
    let currentChatToolsStatus;
    let currentChatToolsPrev;
    let currentChatToolsNext;
    let currentChatToolsClose;
    let currentChatToolsHide;
    let currentChatToolsUnhide;
    let currentChatToolsDelete;
    let currentChatToolsDeleteMode;
    let currentChatToolsSelectAll;
    let currentChatToolsSelectInvert;
    let currentChatToolsSelectClear;
    let currentChatToolsInsertRole;
    let currentChatToolsInsertText;
    let currentChatToolsInsertAt;
    let currentChatToolsInsertBefore;
    let currentChatToolsInsertAfter;
    let currentChatToolsList;

    /** @type {Array<{ messageId: number, previewText: string }>} */
    let currentChatToolsMatches = [];
    let currentChatToolsMatchIndex = -1;
    let currentChatToolsLastQuery = '';
    /** @type {Set<number>} */
    const currentChatToolsSelectedIds = new Set();

    function isCurrentChatToolsOpen() {
        return !currentChatToolsPanel.hasClass('displayNone');
    }

    function setCurrentChatToolsStatus(text) {
        currentChatToolsStatus.text(text);
    }

    function clearCurrentChatToolsHighlight() {
        host.getChatElement().children('.mes.chat_tools_match_active, .mes.chat_tools_match_found')
            .removeClass('chat_tools_match_active chat_tools_match_found');
    }

    function clearCurrentChatToolsInlineHighlights(scope = host.getChatElement()) {
        scope.find('mark.chat_tools_inline_mark').each((_, markElement) => {
            const mark = markElement;
            const parent = mark.parentNode;
            if (!parent) {
                return;
            }
            parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
            parent.normalize();
        });
    }

    function applyCurrentChatToolsInlineHighlights() {
        clearCurrentChatToolsInlineHighlights();

        const query = String(currentChatToolsQuery.val() ?? '').trim();
        if (!query) {
            return;
        }

        const chatElement = host.getChatElement();
        const regex = new RegExp(escapeCurrentChatToolsRegex(query), 'gi');
        const blockedTags = new Set(['MARK', 'CODE', 'PRE', 'SCRIPT', 'STYLE', 'TEXTAREA', 'INPUT']);

        const highlightElement = (element) => {
            const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
                acceptNode(textNode) {
                    const parent = textNode.parentElement;
                    const text = textNode.nodeValue || '';
                    if (!parent || !text.trim()) {
                        return NodeFilter.FILTER_REJECT;
                    }
                    if (blockedTags.has(parent.tagName)) {
                        return NodeFilter.FILTER_REJECT;
                    }
                    return regex.test(text) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
                },
            });

            /** @type {Text[]} */
            const nodes = [];
            let node = walker.nextNode();
            while (node) {
                nodes.push(/** @type {Text} */ (node));
                node = walker.nextNode();
            }

            for (const textNode of nodes) {
                const source = textNode.nodeValue || '';
                regex.lastIndex = 0;
                if (!regex.test(source)) {
                    continue;
                }

                const fragment = document.createDocumentFragment();
                let lastIndex = 0;
                regex.lastIndex = 0;

                source.replace(regex, (match, offset) => {
                    const index = Number(offset);
                    if (index > lastIndex) {
                        fragment.appendChild(document.createTextNode(source.slice(lastIndex, index)));
                    }
                    const mark = document.createElement('mark');
                    mark.className = 'chat_tools_inline_mark';
                    mark.textContent = match;
                    fragment.appendChild(mark);
                    lastIndex = index + match.length;
                    return match;
                });

                if (lastIndex < source.length) {
                    fragment.appendChild(document.createTextNode(source.slice(lastIndex)));
                }

                textNode.parentNode?.replaceChild(fragment, textNode);
            }
        };

        for (const { messageId } of currentChatToolsMatches) {
            const message = chatElement.find(`.mes[mesid="${messageId}"]`).first();
            if (!message.length) continue;
            message.find('.mes_text, .mes_reasoning').each((_, element) => highlightElement(element));
        }
    }

    function applyCurrentChatToolsMatchHighlights() {
        const chatElement = host.getChatElement();
        chatElement.children('.mes.chat_tools_match_found').removeClass('chat_tools_match_found');
        for (const { messageId } of currentChatToolsMatches) {
            chatElement.find(`.mes[mesid="${messageId}"]`).addClass('chat_tools_match_found');
        }
    }

    function scrollCurrentChatToolsMessageIntoView(messageId) {
        const chatElement = host.getChatElement();
        const container = chatElement?.[0];
        const target = chatElement.find(`.mes[mesid="${messageId}"]`).first()[0];
        if (!container || !target) {
            return;
        }

        const containerRect = container.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const currentScrollTop = container.scrollTop;
        const targetCenter = (targetRect.top - containerRect.top) + (targetRect.height / 2);
        const desiredScrollTop = currentScrollTop + targetCenter - (container.clientHeight / 2);
        const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
        const nextScrollTop = Math.max(0, Math.min(maxScrollTop, desiredScrollTop));

        chatElement.stop(true).animate({ scrollTop: nextScrollTop }, 140);
    }

    function getCurrentChatToolsMessageId() {
        if (currentChatToolsMatchIndex < 0 || currentChatToolsMatchIndex >= currentChatToolsMatches.length) {
            return null;
        }
        const messageId = currentChatToolsMatches[currentChatToolsMatchIndex]?.messageId;
        return Number.isInteger(messageId) ? messageId : null;
    }

    function getCurrentChatToolsVisibleMessageIds() {
        return currentChatToolsMatches
            .map(match => match?.messageId)
            .filter(messageId => Number.isInteger(messageId));
    }

    function sanitizeCurrentChatToolsSelections() {
        for (const messageId of Array.from(currentChatToolsSelectedIds)) {
            if (!Number.isInteger(messageId) || messageId < 0 || messageId >= chat.length) {
                currentChatToolsSelectedIds.delete(messageId);
            }
        }
    }

    function getCurrentChatToolsSelectedMessageIds({ fallbackToActive = false } = {}) {
        sanitizeCurrentChatToolsSelections();
        const ids = Array.from(currentChatToolsSelectedIds)
            .filter(messageId => Number.isInteger(messageId) && messageId >= 0 && messageId < chat.length)
            .sort((a, b) => a - b);

        if (ids.length > 0 || !fallbackToActive) {
            return ids;
        }

        const activeId = getCurrentChatToolsMessageId();
        return activeId === null ? [] : [activeId];
    }

    function getCurrentChatToolsRoleLabel(message) {
        if (!message) {
            return t`Unknown`;
        }
        if (message.is_system || message.extra?.type === host.system_message_types.NARRATOR) {
            return t`System`;
        }
        return message.is_user ? t`User` : t`Assistant`;
    }

    function canMutateCurrentChatToolsMessages() {
        return Boolean(host.resolveChatStateTarget());
    }

    function getCurrentChatToolsReadOnlyText() {
        return document.querySelector('#chat .welcomePanel')
            ? t`Welcome screen messages are read-only.`
            : t`Current chat is read-only.`;
    }

    function getCurrentChatToolsMessagePreview(message) {
        const raw = String(message?.extra?.display_text ?? message?.mes ?? '');
        if (!raw) {
            return '';
        }

        const text = extractHtmlTextContent(raw) || raw;
        return text.replace(/\s+/g, ' ').trim();
    }

    function appendCurrentChatToolsHighlightedText(target, text, query) {
        target.empty();
        if (!text) {
            return;
        }

        const normalizedQuery = String(query ?? '').trim();
        if (!normalizedQuery) {
            target.text(text);
            return;
        }

        const source = text;
        const sourceLower = source.toLocaleLowerCase();
        const queryLower = normalizedQuery.toLocaleLowerCase();
        if (!queryLower) {
            target.text(source);
            return;
        }

        let cursor = 0;
        while (cursor < source.length) {
            const hitIndex = sourceLower.indexOf(queryLower, cursor);
            if (hitIndex < 0) {
                target.append(document.createTextNode(source.slice(cursor)));
                break;
            }

            if (hitIndex > cursor) {
                target.append(document.createTextNode(source.slice(cursor, hitIndex)));
            }

            const mark = $('<mark class="chat_tools_match_mark"></mark>');
            mark.text(source.slice(hitIndex, hitIndex + normalizedQuery.length));
            target.append(mark);
            cursor = hitIndex + normalizedQuery.length;
        }
    }

    function getCurrentChatToolsInsertAt() {
        const raw = String(currentChatToolsInsertAt.val() ?? '').trim();
        if (!raw) {
            return null;
        }
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > chat.length) {
            return Number.NaN;
        }
        return parsed;
    }

    function updateCurrentChatToolsStatus() {
        const query = String(currentChatToolsQuery.val() ?? '').trim();
        const selectedCount = getCurrentChatToolsSelectedMessageIds().length;
        const totalCount = currentChatToolsMatches.length;
        const readOnly = !canMutateCurrentChatToolsMessages();

        if (totalCount === 0) {
            if (!query && chat.length === 0) {
                setCurrentChatToolsStatus(readOnly ? getCurrentChatToolsReadOnlyText() : t`No messages in current chat.`);
                return;
            }
            setCurrentChatToolsStatus(t`No messages matched.`);
            return;
        }

        const currentIndex = Math.max(0, currentChatToolsMatchIndex) + 1;
        const status = selectedCount > 0
            ? `${t`Match`} ${currentIndex} / ${totalCount} · ${t`Selected`} ${selectedCount}`
            : `${t`Match`} ${currentIndex} / ${totalCount}`;
        setCurrentChatToolsStatus(readOnly ? `${status} · ${getCurrentChatToolsReadOnlyText()}` : status);
    }

    function toggleCurrentChatToolsButton(button, disabled) {
        button.toggleClass('disabled', disabled);
        button.attr('aria-disabled', String(disabled));
    }

    function updateCurrentChatToolsButtons() {
        const hasMatches = currentChatToolsMatches.length > 0;
        const hasSelectedOrActive = getCurrentChatToolsSelectedMessageIds({ fallbackToActive: true }).length > 0;
        const hasInsertText = String(currentChatToolsInsertText.val() ?? '').trim().length > 0;
        const explicitInsertAt = getCurrentChatToolsInsertAt();
        const hasValidExplicitInsertAt = explicitInsertAt === null || Number.isFinite(explicitInsertAt);
        const hasAnchorForInsert = getCurrentChatToolsMessageId() !== null || getCurrentChatToolsSelectedMessageIds().length > 0 || chat.length === 0;
        const canInsert = hasInsertText && hasValidExplicitInsertAt && (explicitInsertAt !== null || hasAnchorForInsert);
        const canMutate = canMutateCurrentChatToolsMessages();

        toggleCurrentChatToolsButton(currentChatToolsPrev, !hasMatches);
        toggleCurrentChatToolsButton(currentChatToolsNext, !hasMatches);
        toggleCurrentChatToolsButton(currentChatToolsSelectAll, !hasMatches);
        toggleCurrentChatToolsButton(currentChatToolsSelectInvert, !hasMatches);
        toggleCurrentChatToolsButton(currentChatToolsSelectClear, getCurrentChatToolsSelectedMessageIds().length === 0);
        toggleCurrentChatToolsButton(currentChatToolsHide, !canMutate || !hasSelectedOrActive);
        toggleCurrentChatToolsButton(currentChatToolsUnhide, !canMutate || !hasSelectedOrActive);
        toggleCurrentChatToolsButton(currentChatToolsDelete, !canMutate || !hasSelectedOrActive);
        toggleCurrentChatToolsButton(currentChatToolsDeleteMode, !canMutate || chat.length === 0);
        toggleCurrentChatToolsButton(currentChatToolsInsertBefore, !canMutate || !canInsert);
        toggleCurrentChatToolsButton(currentChatToolsInsertAfter, !canMutate || !canInsert);
    }

    function extractCurrentChatMessageFields(message, { includeSearchable = false } = {}) {
        const rawBody = String(message?.extra?.display_text ?? message?.mes ?? '');
        const bodyText = rawBody ? extractHtmlTextContent(rawBody) : '';
        const previewText = rawBody ? (bodyText || rawBody).replace(/\s+/g, ' ').trim() : '';
        if (!includeSearchable) {
            return { previewText, searchableText: '' };
        }

        const rawName = String(message?.name ?? '');
        const rawReasoning = String(message?.extra?.reasoning ?? '');
        const parts = [
            rawName ? extractHtmlTextContent(rawName) : '',
            bodyText,
            rawReasoning ? extractHtmlTextContent(rawReasoning) : '',
        ].filter(Boolean);
        return {
            previewText,
            searchableText: parts.length > 0 ? parts.join('\n').toLocaleLowerCase() : '',
        };
    }

    function collectCurrentChatMatches(query) {
        const normalizedQuery = String(query ?? '').trim().toLocaleLowerCase();
        /** @type {Array<{ messageId: number, previewText: string }>} */
        const found = [];

        for (let messageId = 0; messageId < chat.length; messageId++) {
            const message = chat[messageId];
            if (!message) continue;

            if (!normalizedQuery) {
                const { previewText } = extractCurrentChatMessageFields(message, { includeSearchable: false });
                found.push({ messageId, previewText });
                continue;
            }

            const { previewText, searchableText } = extractCurrentChatMessageFields(message, { includeSearchable: true });
            if (searchableText.includes(normalizedQuery)) {
                found.push({ messageId, previewText });
            }
        }

        return found;
    }

    function renderCurrentChatToolsList() {
        currentChatToolsList.empty();

        if (!currentChatToolsMatches.length) {
            return;
        }

        const activeMessageId = getCurrentChatToolsMessageId();
        const currentQuery = String(currentChatToolsQuery.val() ?? '').trim();
        for (const match of currentChatToolsMatches) {
            const messageId = match?.messageId;
            if (!Number.isInteger(messageId)) {
                continue;
            }

            const message = chat[messageId];
            const selected = currentChatToolsSelectedIds.has(messageId);
            const active = messageId === activeMessageId;
            const hidden = Boolean(message?.extra?.[IGNORE_SYMBOL]);

            const row = $('<div class="current_chat_tools_list_item"></div>');
            row.attr('data-mesid', String(messageId));
            if (selected) {
                row.addClass('selected');
            }
            if (active) {
                row.addClass('active');
            }

            const checkbox = $('<input type="checkbox" class="chat_tools_select_box">');
            checkbox.prop('checked', selected);

            const body = $('<div class="flex-container flexFlowColumn flex1"></div>');
            const meta = $('<div class="current_chat_tools_list_meta"></div>');
            meta.append($('<span></span>').text(`#${messageId + 1}`));
            meta.append($('<span></span>').text(getCurrentChatToolsRoleLabel(message)));
            if (hidden) {
                meta.append($('<span class="text_muted"></span>').text(t`Hidden from AI`));
            }

            const previewText = typeof match.previewText === 'string'
                ? match.previewText
                : getCurrentChatToolsMessagePreview(message);
            const preview = $('<div class="current_chat_tools_list_preview"></div>');
            const previewDisplayText = previewText || t`(empty)`;
            appendCurrentChatToolsHighlightedText(preview, previewDisplayText, currentQuery);
            if (previewText) {
                preview.attr('title', previewText);
            }

            body.append(meta);
            body.append(preview);
            row.append(checkbox);
            row.append(body);
            currentChatToolsList.append(row);
        }
    }

    async function setCurrentChatToolsActiveMatch(index, { scroll = true, flash = false } = {}) {
        if (!currentChatToolsMatches.length) {
            currentChatToolsMatchIndex = -1;
            clearCurrentChatToolsHighlight();
            renderCurrentChatToolsList();
            updateCurrentChatToolsStatus();
            updateCurrentChatToolsButtons();
            return;
        }

        const chatElement = host.getChatElement();
        currentChatToolsMatchIndex = ((index % currentChatToolsMatches.length) + currentChatToolsMatches.length) % currentChatToolsMatches.length;
        const activeMessageId = getCurrentChatToolsMessageId();

        // Lazy load: if the match lies outside the currently rendered DOM window
        // (chat_truncation cap), expand via showMoreMessages() so we have a
        // DOM node to scroll/highlight. This also sets manualTruncationOverride,
        // which is intentional — searching signals the user wants to see history.
        if (activeMessageId !== null && chatElement.find(`.mes[mesid="${activeMessageId}"]`).length === 0) {
            await host.showMoreMessages(Number.MAX_SAFE_INTEGER);
        }

        clearCurrentChatToolsHighlight();
        applyCurrentChatToolsMatchHighlights();
        applyCurrentChatToolsInlineHighlights();
        if (activeMessageId !== null) {
            const activeMessage = chatElement.find(`.mes[mesid="${activeMessageId}"]`).first();
            activeMessage.addClass('chat_tools_match_active');
            if (flash) {
                host.flashHighlight(activeMessage, 1000);
            }
        }

        if (scroll && activeMessageId !== null) {
            scrollCurrentChatToolsMessageIntoView(activeMessageId);
        }

        renderCurrentChatToolsList();
        updateCurrentChatToolsStatus();
        updateCurrentChatToolsButtons();
    }

    async function refreshCurrentChatMatches({ recollect = false, scroll = false, flash = false } = {}) {
        const query = String(currentChatToolsQuery.val() ?? '').trim();
        const previousActiveId = getCurrentChatToolsMessageId();

        if (recollect || query !== currentChatToolsLastQuery) {
            currentChatToolsMatches = collectCurrentChatMatches(query);
            currentChatToolsLastQuery = query;

            if (previousActiveId !== null) {
                const index = currentChatToolsMatches.findIndex(match => match.messageId === previousActiveId);
                currentChatToolsMatchIndex = index >= 0 ? index : 0;
            }
        }

        if (!currentChatToolsMatches.length) {
            currentChatToolsMatchIndex = -1;
            clearCurrentChatToolsHighlight();
            clearCurrentChatToolsInlineHighlights();
            renderCurrentChatToolsList();
            updateCurrentChatToolsStatus();
            updateCurrentChatToolsButtons();
            return;
        }

        if (currentChatToolsMatchIndex < 0 || currentChatToolsMatchIndex >= currentChatToolsMatches.length) {
            currentChatToolsMatchIndex = 0;
        }

        await setCurrentChatToolsActiveMatch(currentChatToolsMatchIndex, { scroll, flash });
    }

    async function openCurrentChatToolsPanel() {
        currentChatToolsPanel.removeClass('displayNone');
        currentChatToolsQuery.trigger('focus');
        await refreshCurrentChatMatches({ recollect: true, scroll: false });
    }

    function closeCurrentChatToolsPanel() {
        currentChatToolsPanel.addClass('displayNone');
        clearCurrentChatToolsHighlight();
        clearCurrentChatToolsInlineHighlights();
    }

    async function toggleCurrentChatToolsPanel() {
        if (isCurrentChatToolsOpen()) {
            closeCurrentChatToolsPanel();
            return;
        }
        await openCurrentChatToolsPanel();
    }

    async function applyActionToCurrentSelection(action) {
        if (!canMutateCurrentChatToolsMessages()) {
            globalThis.toastr.info(getCurrentChatToolsReadOnlyText());
            return;
        }

        const messageIds = getCurrentChatToolsSelectedMessageIds({ fallbackToActive: true });
        if (!messageIds.length) {
            globalThis.toastr.info(t`No messages matched.`);
            return;
        }

        if (action === 'hide' || action === 'unhide') {
            const unhide = action === 'unhide';
            for (const [start, end] of toMessageRanges(messageIds)) {
                await host.hideChatMessageRange(start, end, unhide);
            }
        } else if (action === 'delete') {
            if (host.getPowerUser().confirm_message_delete) {
                const confirmed = await host.callGenericPopup(t`Are you sure you want to delete selected messages?`, host.POPUP_TYPE.CONFIRM);
                if (confirmed !== host.POPUP_RESULT.AFFIRMATIVE) {
                    return;
                }
            }

            for (const messageId of [...messageIds].sort((a, b) => b - a)) {
                await host.deleteMessage(messageId, undefined, false);
            }
        }

        currentChatToolsSelectedIds.clear();
        currentChatToolsLastQuery = '';
        await refreshCurrentChatMatches({ recollect: true, scroll: false });
    }

    function createCurrentChatToolsInsertedMessage(role, text) {
        const baseMessage = {
            send_date: host.getMessageTimeStamp(),
            mes: text,
            extra: {},
        };

        if (role === 'user') {
            return {
                ...baseMessage,
                name: name1,
                is_user: true,
                is_system: false,
            };
        }

        if (role === 'system') {
            return {
                ...baseMessage,
                name: systemUserName,
                is_user: false,
                is_system: true,
                force_avatar: system_avatar,
                extra: {
                    type: host.system_message_types.GENERIC,
                },
            };
        }

        return {
            ...baseMessage,
            name: name2,
            is_user: false,
            is_system: false,
        };
    }

    function resolveInsertAnchorId(direction) {
        const selectedMessageIds = getCurrentChatToolsSelectedMessageIds();
        if (selectedMessageIds.length === 1) {
            return selectedMessageIds[0];
        }
        if (selectedMessageIds.length > 1) {
            return direction === 'before' ? selectedMessageIds[0] : selectedMessageIds[selectedMessageIds.length - 1];
        }
        return getCurrentChatToolsMessageId();
    }

    async function insertCurrentChatMessage(direction) {
        if (!canMutateCurrentChatToolsMessages()) {
            globalThis.toastr.info(getCurrentChatToolsReadOnlyText());
            return;
        }

        const text = String(currentChatToolsInsertText.val() ?? '').trim();
        if (!text) {
            globalThis.toastr.warning(t`Message text cannot be empty.`);
            return;
        }

        const role = String(currentChatToolsInsertRole.val() ?? 'assistant');
        const explicitInsertAt = getCurrentChatToolsInsertAt();
        let insertAt = 0;

        if (Number.isNaN(explicitInsertAt)) {
            globalThis.toastr.warning(t`Insert position is invalid.`);
            return;
        }

        if (Number.isFinite(explicitInsertAt)) {
            const bounded = Math.max(0, Math.min(chat.length, explicitInsertAt));
            insertAt = direction === 'before'
                ? bounded
                : Math.min(chat.length, bounded + 1);
        } else {
            const anchorId = resolveInsertAnchorId(direction);
            insertAt = anchorId === null
                ? (direction === 'before' ? 0 : chat.length)
                : (direction === 'before' ? anchorId : anchorId + 1);
        }

        const message = createCurrentChatToolsInsertedMessage(role, text);
        const wasTainted = Boolean(chat_metadata.tainted);
        chat.splice(insertAt, 0, message);
        chat_metadata.tainted = true;

        const patched = await host.patchChatMessages([{ op: 'add', path: `/${insertAt}`, value: message }]);
        if (!patched) {
            // chat[] is already mutated; recover immediately rather than after
            // a 1s debounce, otherwise a follow-up write can race a stale BE.
            const saved = await host.saveChatConditional();
            if (saved === false) {
                const idx = chat.indexOf(message);
                if (idx !== -1) {
                    chat.splice(idx, 1);
                    if (!wasTainted) {
                        delete chat_metadata.tainted;
                    }
                }
                return;
            }
        }
        if (!chat.includes(message)) {
            return;
        }

        await settleMessageDeleted(insertAt);
        await host.reloadCurrentChat();

        currentChatToolsSelectedIds.clear();
        currentChatToolsSelectedIds.add(insertAt);
        currentChatToolsLastQuery = '';
        currentChatToolsInsertText.val('');
        await refreshCurrentChatMatches({ recollect: true, scroll: true, flash: true });
    }

    function bindCurrentChatToolsHandlers() {
        currentChatToolsPanel = $('#current_chat_tools_panel');
        currentChatToolsQuery = $('#current_chat_tools_query');
        currentChatToolsStatus = $('#current_chat_tools_status');
        currentChatToolsPrev = $('#current_chat_tools_prev');
        currentChatToolsNext = $('#current_chat_tools_next');
        currentChatToolsClose = $('#current_chat_tools_close');
        currentChatToolsHide = $('#current_chat_tools_hide');
        currentChatToolsUnhide = $('#current_chat_tools_unhide');
        currentChatToolsDelete = $('#current_chat_tools_delete');
        currentChatToolsDeleteMode = $('#current_chat_tools_delete_mode');
        currentChatToolsSelectAll = $('#current_chat_tools_select_all');
        currentChatToolsSelectInvert = $('#current_chat_tools_select_invert');
        currentChatToolsSelectClear = $('#current_chat_tools_select_clear');
        currentChatToolsInsertRole = $('#current_chat_tools_insert_role');
        currentChatToolsInsertText = $('#current_chat_tools_insert_text');
        currentChatToolsInsertAt = $('#current_chat_tools_insert_at');
        currentChatToolsInsertBefore = $('#current_chat_tools_insert_before');
        currentChatToolsInsertAfter = $('#current_chat_tools_insert_after');
        currentChatToolsList = $('#current_chat_tools_list');

        currentChatToolsQuery.on('input', async () => {
            currentChatToolsLastQuery = '';
            await refreshCurrentChatMatches({ recollect: true, scroll: false });
        });

        currentChatToolsQuery.on('keydown', async (event) => {
            if (event.key !== 'Enter' || event.originalEvent?.isComposing || event.isComposing || event.keyCode === 229) {
                return;
            }
            event.preventDefault();
            if (currentChatToolsMatches.length === 0) {
                await refreshCurrentChatMatches({ recollect: true, scroll: true });
                return;
            }
            await setCurrentChatToolsActiveMatch(currentChatToolsMatchIndex + 1, { scroll: true, flash: true });
        });

        currentChatToolsInsertText.on('input', () => {
            updateCurrentChatToolsButtons();
        });

        currentChatToolsInsertAt.on('input', () => {
            updateCurrentChatToolsButtons();
        });

        currentChatToolsPrev.on('click', async (event) => {
            event.preventDefault();
            if (currentChatToolsPrev.hasClass('disabled')) {
                return;
            }
            await setCurrentChatToolsActiveMatch(currentChatToolsMatchIndex - 1, { scroll: true, flash: true });
        });

        currentChatToolsNext.on('click', async (event) => {
            event.preventDefault();
            if (currentChatToolsNext.hasClass('disabled')) {
                return;
            }
            await setCurrentChatToolsActiveMatch(currentChatToolsMatchIndex + 1, { scroll: true, flash: true });
        });

        currentChatToolsClose.on('click', (event) => {
            event.preventDefault();
            closeCurrentChatToolsPanel();
        });

        currentChatToolsSelectAll.on('click', (event) => {
            event.preventDefault();
            if (currentChatToolsSelectAll.hasClass('disabled')) {
                return;
            }
            for (const messageId of getCurrentChatToolsVisibleMessageIds()) {
                currentChatToolsSelectedIds.add(messageId);
            }
            renderCurrentChatToolsList();
            updateCurrentChatToolsStatus();
            updateCurrentChatToolsButtons();
        });

        currentChatToolsSelectInvert.on('click', (event) => {
            event.preventDefault();
            if (currentChatToolsSelectInvert.hasClass('disabled')) {
                return;
            }
            for (const messageId of getCurrentChatToolsVisibleMessageIds()) {
                if (currentChatToolsSelectedIds.has(messageId)) {
                    currentChatToolsSelectedIds.delete(messageId);
                } else {
                    currentChatToolsSelectedIds.add(messageId);
                }
            }
            renderCurrentChatToolsList();
            updateCurrentChatToolsStatus();
            updateCurrentChatToolsButtons();
        });

        currentChatToolsSelectClear.on('click', (event) => {
            event.preventDefault();
            if (currentChatToolsSelectClear.hasClass('disabled')) {
                return;
            }
            currentChatToolsSelectedIds.clear();
            renderCurrentChatToolsList();
            updateCurrentChatToolsStatus();
            updateCurrentChatToolsButtons();
        });

        currentChatToolsHide.on('click', async (event) => {
            event.preventDefault();
            if (currentChatToolsHide.hasClass('disabled')) {
                return;
            }
            await applyActionToCurrentSelection('hide');
        });

        currentChatToolsUnhide.on('click', async (event) => {
            event.preventDefault();
            if (currentChatToolsUnhide.hasClass('disabled')) {
                return;
            }
            await applyActionToCurrentSelection('unhide');
        });

        currentChatToolsDelete.on('click', async (event) => {
            event.preventDefault();
            if (currentChatToolsDelete.hasClass('disabled')) {
                return;
            }
            await applyActionToCurrentSelection('delete');
        });

        currentChatToolsDeleteMode.on('click', (event) => {
            event.preventDefault();
            setTimeout(() => host.openMessageDelete(false), animation_duration);
        });

        currentChatToolsInsertBefore.on('click', async (event) => {
            event.preventDefault();
            if (currentChatToolsInsertBefore.hasClass('disabled')) {
                return;
            }
            await insertCurrentChatMessage('before');
        });

        currentChatToolsInsertAfter.on('click', async (event) => {
            event.preventDefault();
            if (currentChatToolsInsertAfter.hasClass('disabled')) {
                return;
            }
            await insertCurrentChatMessage('after');
        });

        currentChatToolsList.on('click', '.current_chat_tools_list_item', async (event) => {
            const row = $(event.currentTarget);
            const messageId = Number(row.attr('data-mesid'));
            if (!Number.isInteger(messageId)) {
                return;
            }

            const index = currentChatToolsMatches.findIndex(match => match.messageId === messageId);
            if (index >= 0) {
                currentChatToolsInsertAt.val(String(messageId));
                await setCurrentChatToolsActiveMatch(index, { scroll: true, flash: true });
            }
        });

        currentChatToolsList.on('click', '.chat_tools_select_box', (event) => {
            event.stopPropagation();
        });

        currentChatToolsList.on('change', '.chat_tools_select_box', (event) => {
            event.stopPropagation();
            const checkbox = $(event.currentTarget);
            const row = checkbox.closest('.current_chat_tools_list_item');
            const messageId = Number(row.attr('data-mesid'));
            if (!Number.isInteger(messageId)) {
                return;
            }

            if (checkbox.prop('checked')) {
                currentChatToolsSelectedIds.add(messageId);
            } else {
                currentChatToolsSelectedIds.delete(messageId);
            }

            renderCurrentChatToolsList();
            updateCurrentChatToolsStatus();
            updateCurrentChatToolsButtons();
        });

        const refreshCurrentChatToolsOnUpdate = async () => {
            if (!isCurrentChatToolsOpen()) {
                return;
            }
            currentChatToolsLastQuery = '';
            await refreshCurrentChatMatches({ recollect: true, scroll: false });
        };

        eventSource.on(event_types.MESSAGE_SENT, refreshCurrentChatToolsOnUpdate);
        eventSource.on(event_types.MESSAGE_RECEIVED, refreshCurrentChatToolsOnUpdate);
        eventSource.on(event_types.MESSAGE_UPDATED, refreshCurrentChatToolsOnUpdate);
        eventSource.on(event_types.MESSAGE_EDITED, refreshCurrentChatToolsOnUpdate);
        eventSource.on(event_types.MESSAGE_DELETED, refreshCurrentChatToolsOnUpdate);
        eventSource.on(event_types.CHAT_CHANGED, refreshCurrentChatToolsOnUpdate);
        eventSource.on(event_types.CHAT_LOADED, refreshCurrentChatToolsOnUpdate);

        updateCurrentChatToolsButtons();
    }

    return {
        bindCurrentChatToolsHandlers,
        toggleCurrentChatToolsPanel,
        openCurrentChatToolsPanel,
        closeCurrentChatToolsPanel,
        updateCurrentChatToolsButtons,
        createCurrentChatToolsInsertedMessage,
        collectCurrentChatMatches,
        resolveInsertAnchorId,
    };
}
