import {
    appendIllustrationRecords,
    collectVersionTree,
    createIllustrationRecord,
    getIllustrationRecord,
    removeIllustrationRecord,
    switchMessageIllustrationVersion,
    syncMessageSwipeData,
} from './records.js';
import { buildImageTag, escapeHtml, ILLUSTRATION_STRIP_FIND_REGEX, insertTagsAtAnchors, replaceIllustrationMarkup } from './message.js';
import { emitMessageChanged } from './message-events.js';
import { makeIllustrationId } from './presets.js';
import { messageFingerprint } from './pipeline.js';
import { resolveReplayLoras } from '../lora/tool.js';
import { filterReplayReferences } from '../capabilities.js';
import { attachImageZoomPan } from '../../../lib/image-zoom-pan.js';
import { createZoomResetBadge } from '../../../lib/image-lightbox.js';
import { stripImageVariantParams } from '../../../util/image-variant-url.js';

export { filterReplayReferences };

function extractDisplayedIllustrationIds(text) {
    const source = String(text ?? '');
    if (!source.includes('data-illustration-id')) {
        return [];
    }
    const ids = [];
    const seen = new Set();
    if (typeof document !== 'undefined') {
        const template = document.createElement('template');
        template.innerHTML = source;
        for (const node of template.content.querySelectorAll('[data-illustration-id]')) {
            const id = String(node.getAttribute('data-illustration-id') || '').trim();
            if (id && !seen.has(id)) {
                seen.add(id);
                ids.push(id);
            }
        }
        return ids;
    }
    const attrRegex = /\bdata-illustration-id=(?:"([^"]*)"|'([^']*)')/gi;
    let match;
    while ((match = attrRegex.exec(source)) !== null) {
        const id = String(match[1] ?? match[2] ?? '').trim();
        if (id && !seen.has(id)) {
            seen.add(id);
            ids.push(id);
        }
    }
    return ids;
}

/**
 * Collect all currently displayed ready illustrations across the chat in
 * message and inline appearance order, skipping failed badges and unrendered
 * historical versions.
 * @param {Array<object>} chat
 * @returns {Array<{ messageId: number, record: object }>}
 */
export function collectChatIllustrations(chat) {
    if (!Array.isArray(chat)) {
        return [];
    }
    const items = [];
    for (let messageId = 0; messageId < chat.length; messageId += 1) {
        const message = chat[messageId];
        if (!message) {
            continue;
        }
        const sourceText = message.extra?.display_text ?? message.mes;
        const ids = extractDisplayedIllustrationIds(sourceText);
        for (const id of ids) {
            const record = getIllustrationRecord(message, id);
            if (!record || record.status === 'failed' || !record.imageUrl) {
                continue;
            }
            items.push({ messageId, record });
        }
    }
    return items;
}

function isEditableEventTarget(target) {
    if (!target || typeof target !== 'object') {
        return false;
    }
    const tag = String(target.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target.isContentEditable);
}

const ILLUSTRATION_STRIP_REGEX = (() => {
    const match = /^\/([\s\S]+)\/([gimsuy]*)$/.exec(ILLUSTRATION_STRIP_FIND_REGEX);
    return new RegExp(match[1], match[2]);
})();

function normalizeMessageTextForFingerprint(text) {
    const stripped = String(text ?? '').replace(ILLUSTRATION_STRIP_REGEX, '');
    if (typeof document !== 'undefined') {
        const template = document.createElement('template');
        template.innerHTML = stripped;
        return template.innerHTML;
    }
    return stripped;
}

function messageContentFingerprint(message) {
    return messageFingerprint({
        send_date: message?.send_date,
        original_avatar: message?.original_avatar,
        mes: normalizeMessageTextForFingerprint(message?.mes),
    });
}

export function createIllustrationActions({ context, pipeline, imageService, settings, ensureSwipes, toast, notifyError, beginActivityJob = null, t, ui, deleteMediaFromServer }) {
    const { Popup, POPUP_TYPE, POPUP_RESULT, callGenericPopup } = ui;
    const actionControllers = new Map();
    const reportError = typeof notifyError === 'function'
        ? notifyError
        : message => toast(message, 'error');

    function cancelMatching(predicate) {
        for (const [key, entry] of [...actionControllers]) {
            if (!predicate(entry)) {
                continue;
            }
            actionControllers.delete(key);
            entry.controller.abort('Illustration action cancelled');
        }
    }

    function cancelForMessage(messageId, swipeId = undefined) {
        cancelMatching(entry => entry.messageId === messageId && (swipeId === undefined || entry.swipeId === swipeId));
    }

    function cancelForRecord(messageId, swipeId, recordId) {
        cancelMatching(entry => entry.messageId === messageId && entry.swipeId === swipeId && entry.recordId === recordId);
    }

    function cancelFrom(chatLength) {
        cancelMatching(entry => entry.messageId >= chatLength);
    }

    function cancelAll() {
        cancelMatching(() => true);
    }

    function resolveTarget(target) {
        const element = target?.closest?.('[data-illustration-id]');
        const mes = element?.closest('.mes');
        if (!element || !mes) {
            return null;
        }
        const messageId = Number(mes.getAttribute('mesid'));
        if (!Number.isInteger(messageId) || messageId < 0) {
            return null;
        }
        const message = context.chat?.[messageId];
        const record = getIllustrationRecord(message, element.getAttribute('data-illustration-id'));
        if (!message || !record) {
            return null;
        }
        return { element, messageId, message, record };
    }

    function closeIfOpen(popup) {
        return popup.complete(POPUP_RESULT.AFFIRMATIVE).catch(() => {});
    }

    function createActionAbortError(reason = 'Illustration action cancelled') {
        const error = new Error(reason);
        error.name = 'AbortError';
        return error;
    }

    async function generateChildRecord({
        messageId,
        parent,
        replaceRecord = parent,
        prompt,
        overrideReferences = undefined,
        controller = new AbortController(),
    }) {
        const chatId = context.chatId;
        const message = context.chat?.[messageId];
        if (!message) {
            throw new Error('Message not found.');
        }
        const savedLoras = Array.isArray(parent?.loras) ? parent.loras : [];
        const rawSavedReferences = overrideReferences !== undefined
            ? overrideReferences
            : (Array.isArray(parent?.references) ? parent.references : []);
        const savedNegative = String(parent?.negativePrompt || '');
        const savedAspectRatio = String(parent?.aspectRatio || '');
        const savedCharPrompts = Array.isArray(parent?.characterPrompts) ? parent.characterPrompts : [];
        const swipeId = message.swipe_id ?? 0;
        const beforeFingerprint = messageContentFingerprint(message);
        const targetRecordId = String(replaceRecord?.id || '');
        const hadTagBefore = replaceRecord?.status !== 'failed'
            && Boolean(targetRecordId)
            && String(message.mes || '').includes(`data-illustration-id="${targetRecordId}"`);
        pipeline.cancelForMessage?.(messageId, swipeId);
        cancelForRecord(messageId, swipeId, targetRecordId);
        if (controller.signal.aborted) {
            throw createActionAbortError();
        }
        const controllerKey = `${messageId}:${swipeId}:${targetRecordId}`;
        actionControllers.set(controllerKey, { messageId, swipeId, recordId: targetRecordId, controller });

        const activityJob = typeof beginActivityJob === 'function'
            ? beginActivityJob({
                kind: 'illustration',
                messageIndex: messageId,
                abort: () => {
                    if (!controller.signal.aborted) {
                        controller.abort('Illustration action cancelled');
                    }
                },
            })
            : null;
        activityJob?.setPrompt(prompt);
        activityJob?.addSection('image', { kind: 'image', title: t`Image` });
        const onControllerAbort = () => {
            activityJob?.updateSection('image', { status: 'aborted' });
            activityJob?.finish('aborted');
        };
        controller.signal.addEventListener('abort', onControllerAbort, { once: true });

        let loras = [];
        let savedReferences = rawSavedReferences;
        let imageUrl;
        try {
            try {
                if (controller.signal.aborted) {
                    throw createActionAbortError();
                }
                if (overrideReferences === undefined && rawSavedReferences.length > 0 && typeof imageService.getCapabilitiesSnapshot === 'function') {
                    const caps = imageService.getCapabilitiesSnapshot();
                    const filtered = filterReplayReferences(rawSavedReferences, caps);
                    savedReferences = filtered.references;
                    if (filtered.skipped.length > 0) {
                        toast(t`Some saved reference images were skipped because they are disabled in the current preset.`, 'warning');
                    }
                }
                if (savedLoras.length > 0) {
                    const loraState = await imageService.getAvailableLoras();
                    if (controller.signal.aborted) {
                        throw createActionAbortError();
                    }
                    loras = resolveReplayLoras(savedLoras, loraState.names, dropped => {
                        toast(t`Some LoRAs are unavailable and were skipped: ${dropped.join(', ')}`, 'warning');
                    }).loras;
                }
                imageUrl = await imageService.generate(prompt, {
                    characterName: String(message.name || ''),
                    negativePrompt: savedNegative,
                    aspectRatio: savedAspectRatio || undefined,
                    references: savedReferences.length > 0 ? savedReferences : undefined,
                    characterPrompts: savedCharPrompts.length > 0 ? savedCharPrompts : undefined,
                    signal: controller.signal,
                    ...(activityJob ? { onRetry: (attempt, maxRetries) => activityJob.setRetry?.(attempt, maxRetries) } : {}),
                    loras,
                });
                if (controller.signal.aborted) {
                    throw createActionAbortError();
                }
            } finally {
                if (actionControllers.get(controllerKey)?.controller === controller) {
                    actionControllers.delete(controllerKey);
                }
            }

            if (context.chatId !== chatId) {
                throw new Error('Chat changed, generated image discarded.');
            }
            const currentMessage = context.chat?.[messageId];
            if (!currentMessage) {
                throw new Error('Message not found.');
            }
            if ((currentMessage.swipe_id ?? 0) !== swipeId || messageContentFingerprint(currentMessage) !== beforeFingerprint) {
                throw new Error('Message changed, generated image discarded.');
            }
            const liveReplaceRecord = getIllustrationRecord(currentMessage, replaceRecord.id);
            if (!liveReplaceRecord) {
                throw new Error('Message changed, generated image discarded.');
            }

            const record = createIllustrationRecord({
                id: makeIllustrationId(),
                prompt,
                negativePrompt: savedNegative,
                aspectRatio: savedAspectRatio,
                references: savedReferences,
                characterPrompts: savedCharPrompts,
                locked: Boolean(liveReplaceRecord.locked),
                imageUrl,
                status: 'ready',
                parentId: parent.id,
                anchorAfter: replaceRecord.anchorAfter,
                anchorBefore: replaceRecord.anchorBefore,
                loras,
            });
            const html = buildImageTag({
                id: record.id,
                imageUrl: record.imageUrl,
                prompt: record.prompt,
                width: settings.imageDisplayWidth,
            });
            if (replaceRecord.status === 'failed') {
                // Failed badges are session-only and never enter message text, so
                // place the replacement at the original anchors instead.
                const replaced = replaceIllustrationMarkup(currentMessage.mes, replaceRecord.id, html);
                currentMessage.mes = replaced !== currentMessage.mes
                    ? replaced
                    : insertTagsAtAnchors(String(currentMessage.mes || ''), [{
                        id: record.id,
                        html,
                        insertAfter: replaceRecord.anchorAfter,
                        insertBefore: replaceRecord.anchorBefore,
                    }]).text;
                removeIllustrationRecord(currentMessage, replaceRecord.id);
            } else {
                const replaced = replaceIllustrationMarkup(currentMessage.mes, replaceRecord.id, html);
                if (hadTagBefore && replaced === currentMessage.mes) {
                    throw new Error('Message changed, generated image discarded.');
                }
                currentMessage.mes = replaced;
            }
            appendIllustrationRecords(currentMessage, [record]);
            syncMessageSwipeData(currentMessage, ensureSwipes);
            context.updateMessageBlock(messageId, currentMessage);
            await emitMessageChanged(context, messageId);
            await context.saveChat();

            activityJob?.updateSection('image', { status: 'done', meta: { imageUrl } });
            activityJob?.finish('done');
            return record;
        } catch (error) {
            if (error?.name === 'AbortError' || controller.signal.aborted) {
                activityJob?.updateSection('image', { status: 'aborted' });
                activityJob?.finish('aborted');
            } else {
                activityJob?.updateSection('image', { status: 'failed' });
                activityJob?.setError(String(error?.message || error));
                activityJob?.finish('failed');
            }
            throw error;
        } finally {
            controller.signal.removeEventListener('abort', onControllerAbort);
        }
    }

    async function requestPrompt(initialPrompt, titleLabel = t`Image prompt`) {
        const result = await callGenericPopup(titleLabel, POPUP_TYPE.INPUT, initialPrompt, { rows: 6 });
        if (result === false || result === null || result === undefined) {
            return null;
        }
        const trimmed = String(result).trim();
        if (!trimmed) {
            toast(t`The image prompt is empty.`, 'warning');
            return null;
        }
        return trimmed;
    }

    async function runGeneration(action, { messageId, record, replaceRecord, prompt, overrideReferences }) {
        const controller = new AbortController();
        const run = async () => {
            try {
                await generateChildRecord({ messageId, parent: record, replaceRecord, prompt, overrideReferences, controller });
            } catch (error) {
                if (error?.name === 'AbortError' || controller.signal.aborted) {
                    return;
                }
                console.error('Illustration action failed.', error);
                reportError(`${t`Illustration failed`}: ${error?.message || error}`);
            }
        };

        if (typeof context?.activityGuard?.run === 'function') {
            const label = typeof t === 'function' ? t`Illustration generation` : 'Illustration generation';
            await context.activityGuard.run({
                source: 'sd:illustration',
                label,
                scope: 'chat',
                onCancel: () => {
                    if (!controller.signal.aborted) {
                        controller.abort('Illustration action cancelled');
                    }
                },
            }, run);
            return;
        }
        await run();
    }

    function showActions(target) {
        const resolved = resolveTarget(target);
        if (!resolved) {
            return false;
        }
        const { messageId, record } = resolved;
        let supportsSourceImage = false;
        if (record.status === 'ready' && record.imageUrl && typeof imageService.getCapabilitiesSnapshot === 'function') {
            supportsSourceImage = Boolean(imageService.getCapabilitiesSnapshot()?.supportsSourceImage);
        }

        const isFailed = record.status === 'failed' || !record.imageUrl;
        const editFromImageBtn = supportsSourceImage
            ? `<div id="sd_illustration_action_edit_from_image" class="menu_button">${escapeHtml(t`Edit from this image`)}</div>`
            : '';

        let items = [{ messageId, record }];
        let currentIndex = 0;
        if (!isFailed) {
            const chatItems = collectChatIllustrations(context.chat);
            const foundIndex = chatItems.findIndex(item => item.messageId === messageId && item.record.id === record.id);
            if (foundIndex >= 0) {
                items = chatItems;
                currentIndex = foundIndex;
            }
        }

        const getActiveEntry = () => {
            const entry = items[currentIndex];
            const liveMessage = context.chat?.[entry.messageId];
            const liveRecord = liveMessage ? getIllustrationRecord(liveMessage, entry.record.id) : null;
            return {
                messageId: entry.messageId,
                record: liveRecord || entry.record,
            };
        };

        const initial = getActiveEntry();
        const resolveFullResUrl = (entry) => {
            const isClickedEntry = entry.messageId === messageId && entry.record.id === record.id;
            const clickedOriginalSrc = isClickedEntry
                ? String(resolved.element?.dataset?.originalSrc || '').trim()
                : '';
            return stripImageVariantParams(clickedOriginalSrc || String(entry.record.imageUrl || '').trim());
        };
        const hasMultiple = !isFailed && items.length > 1;
        const lockLabel = initial.record.locked ? t`Unlock illustration` : t`Lock illustration`;
        // Failed badges are session-only and have no persisted version tree.
        const lockBtn = isFailed
            ? ''
            : `<div id="sd_illustration_action_toggle_lock" class="menu_button">${escapeHtml(lockLabel)}</div>`;
        const historyBtn = isFailed
            ? ''
            : `<div id="sd_illustration_action_history" class="menu_button">${escapeHtml(t`History`)}</div>`;

        const buttonsHtml = `
            <div class="sd_illustration_actions_buttons">
                <div id="sd_illustration_action_regenerate" class="menu_button">${escapeHtml(t`Regenerate`)}</div>
                <div id="sd_illustration_action_edit_prompt" class="menu_button">${escapeHtml(t`Edit prompt`)}</div>
                ${editFromImageBtn}
                ${lockBtn}
                ${historyBtn}
                <div id="sd_illustration_action_delete" class="menu_button">${escapeHtml(t`Delete`)}</div>
            </div>`;

        let html;
        if (isFailed) {
            html = `
                <div id="sd_illustration_actions" class="sd_illustration_actions">
                    <div id="sd_illustration_actions_prompt" class="sd_illustration_actions_prompt" title="${escapeHtml(initial.record.prompt)}">${escapeHtml(initial.record.prompt)}</div>
                    ${buttonsHtml}
                </div>`;
        } else {
            const prevLabel = escapeHtml(t`Previous image`);
            const nextLabel = escapeHtml(t`Next image`);
            const counterHtml = hasMultiple
                ? `<div id="sd_illustration_viewer_counter" class="sd_illustration_viewer_counter">${currentIndex + 1} / ${items.length}</div>`
                : '';
            const prevBtnHtml = hasMultiple
                ? `<button type="button" id="sd_illustration_viewer_prev" class="sd_illustration_viewer_nav sd_illustration_viewer_prev" aria-label="${prevLabel}" title="${prevLabel}"${currentIndex <= 0 ? ' disabled' : ''}><i class="fa-solid fa-chevron-left"></i></button>`
                : '';
            const nextBtnHtml = hasMultiple
                ? `<button type="button" id="sd_illustration_viewer_next" class="sd_illustration_viewer_nav sd_illustration_viewer_next" aria-label="${nextLabel}" title="${nextLabel}"${currentIndex >= items.length - 1 ? ' disabled' : ''}><i class="fa-solid fa-chevron-right"></i></button>`
                : '';
            html = `
                <div id="sd_illustration_actions" class="sd_illustration_actions sd_illustration_viewer">
                    <div id="sd_illustration_viewer_stage" class="sd_illustration_viewer_stage">
                        ${counterHtml}
                        ${prevBtnHtml}
                        <div id="sd_illustration_viewer_media" class="sd_illustration_viewer_media">
                            <img id="sd_illustration_viewer_img" class="sd_illustration_viewer_img" src="${escapeHtml(resolveFullResUrl(initial))}" alt="${escapeHtml(initial.record.prompt)}" />
                        </div>
                        ${nextBtnHtml}
                    </div>
                    <div class="sd_illustration_viewer_footer">
                        <div id="sd_illustration_actions_prompt" class="sd_illustration_actions_prompt" title="${escapeHtml(initial.record.prompt)}">${escapeHtml(initial.record.prompt)}</div>
                        ${buttonsHtml}
                    </div>
                </div>`;
        }

        let cleanedUp = false;
        let onKeydown = null;
        let zoomPan = null;
        let viewerImgEl = null;
        const cleanup = () => {
            if (cleanedUp) {
                return;
            }
            cleanedUp = true;
            if (onKeydown && typeof document !== 'undefined') {
                document.removeEventListener('keydown', onKeydown);
            }
            zoomPan?.destroy();
            zoomPan = null;
            if (viewerImgEl) {
                viewerImgEl.src = '';
                viewerImgEl.removeAttribute('src');
                viewerImgEl = null;
            }
        };

        const popupOptions = isFailed
            ? { okButton: false, cancelButton: false }
            : { okButton: false, cancelButton: false, large: true, wide: true, onClose: cleanup };
        const popup = new Popup(html, POPUP_TYPE.DISPLAY, '', popupOptions);
        popup.show();
        const $root = $('#sd_illustration_actions');
        const rootEl = $root[0] || (typeof document !== 'undefined' ? document.getElementById('sd_illustration_actions') : null);

        if (!isFailed && rootEl) {
            const stageEl = rootEl.querySelector('#sd_illustration_viewer_stage');
            const mediaEl = rootEl.querySelector('#sd_illustration_viewer_media');
            const imgEl = rootEl.querySelector('#sd_illustration_viewer_img');
            viewerImgEl = imgEl;
            const counterEl = rootEl.querySelector('#sd_illustration_viewer_counter');
            const prevBtnEl = rootEl.querySelector('#sd_illustration_viewer_prev');
            const nextBtnEl = rootEl.querySelector('#sd_illustration_viewer_next');
            const promptEl = rootEl.querySelector('#sd_illustration_actions_prompt');
            const lockBtnEl = rootEl.querySelector('#sd_illustration_action_toggle_lock');

            const zoomBadge = mediaEl
                ? createZoomResetBadge({
                    onReset: () => zoomPan?.reset(),
                    translate: () => t`Reset zoom`,
                    doc: rootEl.ownerDocument,
                })
                : null;
            if (zoomBadge && mediaEl) {
                mediaEl.appendChild(zoomBadge.el);
            }

            if (mediaEl && imgEl) {
                zoomPan = attachImageZoomPan(mediaEl, imgEl, {
                    zoomedClass: 'is-zoomed',
                    onChange: (state) => zoomBadge?.update(state),
                });
            }

            const isZoomed = () => Boolean(zoomPan?.isZoomed());
            const setZoomed = zoomed => {
                if (!zoomPan) return;
                if (zoomed) {
                    if (!zoomPan.isZoomed()) zoomPan.toggleZoom();
                } else {
                    zoomPan.reset();
                }
            };

            const renderActiveItem = () => {
                const active = getActiveEntry();
                setZoomed(false);
                if (imgEl) {
                    imgEl.setAttribute('src', resolveFullResUrl(active));
                    imgEl.setAttribute('alt', active.record.prompt);
                }
                if (promptEl) {
                    promptEl.textContent = active.record.prompt;
                    promptEl.setAttribute('title', active.record.prompt);
                }
                if (lockBtnEl) {
                    lockBtnEl.textContent = active.record.locked ? t`Unlock illustration` : t`Lock illustration`;
                }
                if (counterEl) {
                    counterEl.textContent = `${currentIndex + 1} / ${items.length}`;
                }
                if (prevBtnEl) {
                    prevBtnEl.disabled = currentIndex <= 0;
                }
                if (nextBtnEl) {
                    nextBtnEl.disabled = currentIndex >= items.length - 1;
                }
            };

            const step = delta => {
                const nextIndex = currentIndex + delta;
                if (nextIndex < 0 || nextIndex >= items.length) {
                    return;
                }
                currentIndex = nextIndex;
                renderActiveItem();
            };

            if (hasMultiple) {
                prevBtnEl?.addEventListener('click', () => step(-1));
                nextBtnEl?.addEventListener('click', () => step(1));

                onKeydown = event => {
                    if (!rootEl.isConnected) {
                        cleanup();
                        return;
                    }
                    if (Array.isArray(Popup?.util?.popups) && Popup.util.popups.length > 0 && Popup.util.popups[Popup.util.popups.length - 1] !== popup) {
                        return;
                    }
                    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
                        return;
                    }
                    if (isEditableEventTarget(event.target) || (typeof document !== 'undefined' && isEditableEventTarget(document.activeElement))) {
                        return;
                    }
                    if (event.key === 'ArrowLeft') {
                        event.preventDefault();
                        event.stopPropagation();
                        step(-1);
                    } else if (event.key === 'ArrowRight') {
                        event.preventDefault();
                        event.stopPropagation();
                        step(1);
                    }
                };
                document.addEventListener('keydown', onKeydown);

                let touchStart = null;
                stageEl?.addEventListener('touchstart', event => {
                    if (isZoomed() || zoomPan?.isGestureActive() || event.touches?.length !== 1) {
                        touchStart = null;
                        return;
                    }
                    touchStart = {
                        x: event.touches[0].clientX,
                        y: event.touches[0].clientY,
                    };
                }, { passive: true });
                stageEl?.addEventListener('touchcancel', () => {
                    touchStart = null;
                }, { passive: true });
                stageEl?.addEventListener('touchend', event => {
                    if (!touchStart || isZoomed() || zoomPan?.isGestureActive() || event.changedTouches?.length !== 1) {
                        touchStart = null;
                        return;
                    }
                    const dx = event.changedTouches[0].clientX - touchStart.x;
                    const dy = event.changedTouches[0].clientY - touchStart.y;
                    touchStart = null;
                    if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.2) {
                        step(dx < 0 ? 1 : -1);
                    }
                }, { passive: true });
            }
        }

        $root.on('click', '#sd_illustration_action_regenerate', async () => {
            const active = getActiveEntry();
            cleanup();
            await closeIfOpen(popup);
            await runGeneration('regenerate', { messageId: active.messageId, record: active.record, prompt: active.record.prompt });
        });

        $root.on('click', '#sd_illustration_action_edit_prompt', async () => {
            const active = getActiveEntry();
            cleanup();
            await closeIfOpen(popup);
            const prompt = await requestPrompt(active.record.prompt);
            if (!prompt) {
                return;
            }
            await runGeneration('edit', { messageId: active.messageId, record: active.record, prompt });
        });

        $root.on('click', '#sd_illustration_action_edit_from_image', async () => {
            const active = getActiveEntry();
            cleanup();
            await closeIfOpen(popup);
            const instruction = await requestPrompt('', t`Edit instruction`);
            if (!instruction) {
                return;
            }
            await runGeneration('source_edit', {
                messageId: active.messageId,
                record: active.record,
                prompt: instruction,
                overrideReferences: [{ imagePath: stripImageVariantParams(active.record.imageUrl), role: 'source' }],
            });
        });

        $root.on('click', '#sd_illustration_action_toggle_lock', async () => {
            const active = getActiveEntry();
            const message = context.chat?.[active.messageId];
            const liveRecord = getIllustrationRecord(message, active.record.id);
            if (!message || !liveRecord) {
                return;
            }
            liveRecord.locked = !liveRecord.locked;
            items[currentIndex].record = liveRecord;
            const lockBtnEl = rootEl?.querySelector('#sd_illustration_action_toggle_lock');
            if (lockBtnEl) {
                lockBtnEl.textContent = liveRecord.locked ? t`Unlock illustration` : t`Lock illustration`;
            }
            syncMessageSwipeData(message, ensureSwipes);
            context.updateMessageBlock(active.messageId, message);
            await emitMessageChanged(context, active.messageId);
            await context.saveChat();
        });

        $root.on('click', '#sd_illustration_action_history', async () => {
            const active = getActiveEntry();
            cleanup();
            await closeIfOpen(popup);
            const message = context.chat?.[active.messageId];
            const current = getIllustrationRecord(message, active.record.id);
            if (!current) {
                return;
            }
            const history = collectVersionTree(message, current);
            const itemsHtml = history.map((entry, index) => {
                const isActive = entry.id === current.id;
                const thumbHtml = entry.imageUrl
                    ? `<img class="sd_illustration_history_thumb" src="${escapeHtml(entry.imageUrl)}" alt="${escapeHtml(entry.prompt)}" data-illustration-switch-id="${escapeHtml(entry.id)}" style="max-width:72px;max-height:72px;object-fit:cover;border-radius:4px;cursor:pointer;" />`
                    : '';
                const switchBtnHtml = isActive
                    ? `<span class="sd_illustration_history_active_badge">${escapeHtml(t`Current version`)}</span>`
                    : `<div class="menu_button sd_illustration_history_switch" data-illustration-switch-id="${escapeHtml(entry.id)}">${escapeHtml(t`Use this version`)}</div>`;
                return `
                    <div class="sd_illustration_history_row flex-container alignItemsCenter gap10 marginTopBot5" data-version-id="${escapeHtml(entry.id)}">
                        ${thumbHtml}
                        <div class="sd_illustration_history_prompt flex1" data-illustration-history-id="${escapeHtml(entry.id)}">
                            <span class="sd_illustration_history_index">${index + 1}</span>${escapeHtml(entry.prompt)}
                        </div>
                        ${switchBtnHtml}
                    </div>`;
            });
            const historyHtml = `
                <div id="sd_illustration_history" class="sd_illustration_history">
                    <div id="sd_illustration_history_list" class="sd_illustration_history_list">${itemsHtml.join('')}</div>
                    <div class="sd_illustration_actions_buttons">
                        <div id="sd_illustration_history_close" class="menu_button">${escapeHtml(t`Close`)}</div>
                    </div>
                </div>`;
            const historyPopup = new Popup(historyHtml, POPUP_TYPE.DISPLAY, '', {
                okButton: false,
                cancelButton: false,
            });
            historyPopup.show();
            $('#sd_illustration_history_close').on('click', () => historyPopup.complete(POPUP_RESULT.AFFIRMATIVE));

            $('#sd_illustration_history_list').on('click', '[data-illustration-switch-id]', async function (e) {
                e.stopPropagation();
                const targetId = String($(this).attr('data-illustration-switch-id') || '');
                const liveMessage = context.chat?.[active.messageId];
                if (!liveMessage || !targetId || targetId === current.id) {
                    return;
                }
                cancelForRecord(active.messageId, liveMessage.swipe_id ?? 0, current.id);
                const switched = switchMessageIllustrationVersion({
                    message: liveMessage,
                    fromId: current.id,
                    toId: targetId,
                    imageDisplayWidth: settings.imageDisplayWidth,
                    ensureSwipes,
                });
                await historyPopup.complete(POPUP_RESULT.AFFIRMATIVE);
                if (switched) {
                    context.updateMessageBlock(active.messageId, liveMessage);
                    await emitMessageChanged(context, active.messageId);
                    await context.saveChat();
                }
            });

            $('#sd_illustration_history_list').on('click', '[data-illustration-history-id]', async function () {
                const selectedId = String($(this).attr('data-illustration-history-id') || '');
                const selected = history.find(entry => entry.id === selectedId);
                if (!selected) {
                    return;
                }
                await historyPopup.complete(POPUP_RESULT.AFFIRMATIVE);
                const prompt = await requestPrompt(selected.prompt);
                if (!prompt) {
                    return;
                }
                await runGeneration('history', { messageId: active.messageId, record: selected, replaceRecord: current, prompt });
            });
        });

        $root.on('click', '#sd_illustration_action_delete', async () => {
            const active = getActiveEntry();
            cleanup();
            await closeIfOpen(popup);
            const message = context.chat?.[active.messageId];
            const current = getIllustrationRecord(message, active.record.id);
            if (!current) {
                return;
            }
            const deleteHtml = `
                <div id="sd_illustration_delete" class="sd_illustration_delete">
                    <div>${escapeHtml(t`Delete this illustration?`)}</div>
                    <label class="checkbox_label" for="sd_illustration_delete_files">
                        <input id="sd_illustration_delete_files" type="checkbox" />
                        <span>${escapeHtml(t`Also delete server image files`)}</span>
                    </label>
                    <div class="sd_illustration_actions_buttons">
                        <div id="sd_illustration_delete_confirm" class="menu_button">${escapeHtml(t`Delete`)}</div>
                        <div id="sd_illustration_delete_cancel" class="menu_button">${escapeHtml(t`Cancel`)}</div>
                    </div>
                </div>`;
            const deletePopup = new Popup(deleteHtml, POPUP_TYPE.DISPLAY, '', {
                okButton: false,
                cancelButton: false,
            });
            deletePopup.show();
            const $deleteRoot = $('#sd_illustration_delete');
            $deleteRoot.on('click', '#sd_illustration_delete_cancel', () => deletePopup.complete(POPUP_RESULT.CANCELLED));
            $deleteRoot.on('click', '#sd_illustration_delete_confirm', async () => {
                const deleteFiles = !!$deleteRoot.find('#sd_illustration_delete_files').prop('checked');
                await deletePopup.complete(POPUP_RESULT.AFFIRMATIVE);
                await deleteRecord({ messageId: active.messageId, record: current, deleteFiles });
            });
        });

        return true;
    }

    async function deleteRecord({ messageId, record, deleteFiles }) {
        const message = context.chat?.[messageId];
        if (!message) {
            return;
        }
        pipeline.cancelForMessage?.(messageId, message.swipe_id ?? 0);
        cancelForRecord(messageId, message.swipe_id ?? 0, record.id);
        const removed = removeIllustrationRecord(message, record.id);
        if (removed.length === 0) {
            return;
        }
        const parent = record.parentId ? getIllustrationRecord(message, record.parentId) : null;
        const replacement = parent
            ? buildImageTag({
                id: parent.id,
                imageUrl: parent.imageUrl,
                prompt: parent.prompt,
                width: settings.imageDisplayWidth,
            })
            : '';
        let text = String(message.mes || '');
        for (const entry of removed) {
            text = replaceIllustrationMarkup(text, entry.id, entry.id === record.id ? replacement : '');
        }
        message.mes = text;
        syncMessageSwipeData(message, ensureSwipes);
        context.updateMessageBlock(messageId, message);
        await emitMessageChanged(context, messageId);
        await context.saveChat();

        if (deleteFiles) {
            const files = removed.map(entry => entry.imageUrl).filter(Boolean);
            const results = await Promise.all(files.map(async imageUrl => ({
                imageUrl,
                deleted: await deleteMediaFromServer(imageUrl, true),
            })));
            const failed = results.filter(result => !result.deleted).map(result => result.imageUrl);
            if (failed.length > 0) {
                toast(`${t`Could not delete server image files`}: ${failed.join(', ')}`, 'error');
            }
        }
    }

    $('#chat').on('click', '.mes_text [data-illustration-id]', function (event) {
        event.preventDefault();
        showActions(this);
    });

    return { handleClick: showActions, cancelForMessage, cancelFrom, cancelAll };
}
