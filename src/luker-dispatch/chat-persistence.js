// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import path from 'node:path';
import sanitize from 'sanitize-filename';

import { hasUnsafePathToken } from '../chats/common.js';
import { appendMessages } from '../chats/service.js';
import { resolveAvatarDirectoryName } from '../chats/transforms.js';
import { getChatRepo, isStorageInitialized } from '../storage/index.js';
import { getConfigValue } from '../util.js';
import { stripJsonlExt } from '../storage/name-validation.js';
import {
    TERMINAL_DELIVERY_STATUSES,
    completeDeliveryTask,
    failDeliveryTask,
    markDeliveryTaskExternallyAcked,
    markDeliveryTaskPersisted,
    notifyTaskStatus,
    pruneDeliveryTasks,
    registerTaskHooks,
    setDeliveryTaskStatus,
    setTaskExternalAckRequired,
    setTaskSettlePromise,
} from '../ws-delivery/task-store.js';

const DEFAULT_LUKER_GENERATION_ACK_GRACE_MS = Math.max(1000, Number(getConfigValue('generationAckGraceMs', 15_000, 'number')) || 15_000);

// Live-text progress feed for recovery subscribers (/jobs/events-stream).
// Every status frame carries the FULL accumulated text, so notifying on each
// chunk would scale wire bytes quadratically with reply length. Throttling to
// one frame per interval with a trailing edge guarantees the final partial
// segment is delivered promptly without flooding subscribers.
const LUKER_GENERATION_TEXT_PROGRESS_NOTIFY_MS = 300;

const persistenceStates = new WeakMap();
const persistedTasksById = new Map();

function normalizePersistJsonlFileName(fileName) {
    const raw = String(fileName || '').trim();
    if (!raw) {
        return '';
    }
    const withExt = path.extname(raw) ? raw : `${raw}.jsonl`;
    return sanitize(path.basename(withExt));
}

function normalizePersistAvatarDirectory(avatarUrl) {
    const raw = resolveAvatarDirectoryName(avatarUrl).trim();
    if (!raw) {
        return '';
    }
    return sanitize(raw);
}

function buildRequestMeta(request, persistTarget) {
    return {
        api: String(request?.body?.chat_completion_source || request?.body?.api_type || request?.body?.api || 'unknown'),
        char_name: String(persistTarget?.char_name || request?.body?.char_name || 'Assistant'),
        model: String(request?.body?.model || ''),
        directories: {
            chats: String(request?.user?.directories?.chats || ''),
            groupChats: String(request?.user?.directories?.groupChats || ''),
            backups: String(request?.user?.directories?.backups || ''),
        },
    };
}

function clearPersistenceTimers(state) {
    if (!state) return;
    if (state._textNotifyTimer) {
        clearTimeout(state._textNotifyTimer);
        state._textNotifyTimer = null;
    }
    if (state.persistenceTimer) {
        clearTimeout(state.persistenceTimer);
        state.persistenceTimer = null;
    }
}

function isWriteConflictError(error) {
    return Boolean(error && (
        error.name === 'ChatIntegrityConflictError'
        || error.name === 'ChatPatchConflictError'
        || error.code === 'integrity_conflict'
        || error.code === 'integrity'
        || error.code === 'patch_test_failed'
    ));
}

function armPersistenceTimer(task, state) {
    if (!task || !state) {
        return;
    }
    if (state.persistenceTimer) {
        clearTimeout(state.persistenceTimer);
        state.persistenceTimer = null;
    }
    if (String(task.status || '') !== 'awaiting_ack'
        || task.persisted
        || task.acked
        || state.persistenceInFlight
        || state.deferredSockets.size > 0) {
        return;
    }
    state.persistenceTimer = setTimeout(() => {
        state.persistenceTimer = null;
        void persistTaskIfUnacked(task);
    }, state.ackGraceMs);
    // A pending grace period must not keep the process alive during shutdown.
    state.persistenceTimer.unref?.();
}

export function deferPersistedTask(task, ownerToken) {
    const state = getChatPersistenceState(task);
    if (!task || !state || !ownerToken) {
        return false;
    }
    const status = String(task.status || '');
    if (task.persisted
        || task.acked
        || state.persistenceInFlight
        || status === 'persisting'
        || TERMINAL_DELIVERY_STATUSES.has(status)) {
        return false;
    }
    state.deferredSockets.add(ownerToken);
    if (state.persistenceTimer) {
        clearTimeout(state.persistenceTimer);
        state.persistenceTimer = null;
    }
    return true;
}

export function releasePersistedTaskDeferral(task, ownerToken) {
    const state = getChatPersistenceState(task);
    if (!task || !state || !ownerToken) {
        return false;
    }
    const removed = state.deferredSockets.delete(ownerToken);
    if (removed && state.deferredSockets.size === 0) {
        armPersistenceTimer(task, state);
    }
    return removed;
}

export function getPersistChatKey(persistTarget) {
    if (!persistTarget || typeof persistTarget !== 'object') {
        return '';
    }

    if (persistTarget.kind === 'group') {
        return `group:${stripJsonlExt(persistTarget.id)}`;
    }

    const avatar = String(persistTarget.avatar_url || '');
    const fileName = String(persistTarget.file_name || '');
    if (!avatar || !fileName) {
        return '';
    }
    return `char:${avatar}:${stripJsonlExt(fileName)}`;
}

/**
 * Captures the chat body baseline (message count and tail message) before a
 * generation runs so disconnect-time server persistence rejects stale appends
 * when the chat body diverges, while permitting metadata-only writes.
 *
 * @param {{ request?: object, persistTarget?: object }} [options]
 * @returns {Promise<{ exists: boolean, messageCount: number, lastMessage: object | null } | null>}
 */
export async function captureChatBodyAnchor({ request, persistTarget } = {}) {
    if (!persistTarget || typeof persistTarget !== 'object' || persistTarget.force === true || !isStorageInitialized()) {
        return null;
    }

    const handle = String(request?.user?.profile?.handle || '').trim();
    if (!handle) {
        return null;
    }

    const repo = getChatRepo();
    if (persistTarget.kind === 'group') {
        const groupId = stripJsonlExt(String(persistTarget.id || '').trim());
        if (!groupId || hasUnsafePathToken(groupId)) {
            return null;
        }
        const info = await repo.getInfo(handle, '', groupId, { isGroup: true, groupId });
        if (!info) {
            return { exists: false, messageCount: 0, lastMessage: null };
        }
        return {
            exists: true,
            messageCount: Number(info.messageCount) || 0,
            lastMessage: info.lastMessage ? structuredClone(info.lastMessage) : null,
        };
    }

    if (persistTarget.kind === 'character') {
        const avatar = normalizePersistAvatarDirectory(persistTarget.avatar_url);
        const fileName = normalizePersistJsonlFileName(persistTarget.file_name);
        if (!avatar || !fileName) {
            return null;
        }
        const baseName = stripJsonlExt(fileName);
        if (!baseName) {
            return null;
        }
        const info = await repo.getInfo(handle, avatar, baseName, { isGroup: false });
        if (!info) {
            return { exists: false, messageCount: 0, lastMessage: null };
        }
        return {
            exists: true,
            messageCount: Number(info.messageCount) || 0,
            lastMessage: info.lastMessage ? structuredClone(info.lastMessage) : null,
        };
    }

    return null;
}

export function getChatPersistenceState(task) {
    if (!task || typeof task !== 'object') {
        return null;
    }
    return persistenceStates.get(task) || null;
}

export function getTaskDisplayText(task) {
    const state = getChatPersistenceState(task);
    if (!state) {
        return '';
    }
    if (state.plainTextMaskActive) {
        const visible = String(state.plainTextVisibleText || '');
        if (visible.trim().length > 0) {
            return visible;
        }
        return typeof state.toolCallPreview === 'string' ? state.toolCallPreview : '';
    }
    const committed = String(state.text || '');
    if (committed.trim().length > 0) {
        return committed;
    }
    const hasCompletedToolCalls = Boolean(
        state.hasCompletedToolCalls
        || (Array.isArray(state.parsedTurn?.toolCalls) && state.parsedTurn.toolCalls.length > 0),
    );
    if (!hasCompletedToolCalls && typeof state.toolCallPreview === 'string' && state.toolCallPreview.length > 0) {
        return state.toolCallPreview;
    }
    return committed;
}

/**
 * Opt-in attachment of chat disconnect persistence and page-reload recovery
 * state onto a Layer 1 DeliveryTask. Only attaches for non-transient tasks
 * carrying an explicit `persist_target`.
 *
 * @param {object} task
 * @param {{
 *   request: object,
 *   persistTarget: object,
 *   ackGraceMs?: number,
 *   bodyAnchor?: { exists: boolean, messageCount: number, lastMessage: object | null } | null,
 * }} options
 * @returns {object | null}
 */
export function attachChatPersistence(task, { request, persistTarget, ackGraceMs, bodyAnchor = null } = {}) {
    if (!task || typeof task !== 'object' || task.transientSessionId) {
        return null;
    }
    if (!persistTarget || typeof persistTarget !== 'object') {
        return null;
    }

    const existing = persistenceStates.get(task);
    if (existing) {
        clearPersistenceTimers(existing);
    }

    const resolvedAckGraceMs = Number.isFinite(ackGraceMs) && ackGraceMs > 0
        ? Math.max(1, Math.floor(ackGraceMs))
        : DEFAULT_LUKER_GENERATION_ACK_GRACE_MS;

    const state = {
        persistTarget,
        bodyAnchor: bodyAnchor && typeof bodyAnchor === 'object' ? bodyAnchor : null,
        chatKey: getPersistChatKey(persistTarget),
        requestMeta: buildRequestMeta(request, persistTarget),
        userRoot: String(request?.user?.directories?.root || ''),
        modelName: String(request?.body?.model || ''),
        ackGraceMs: resolvedAckGraceMs,
        text: '',
        parsedTurn: null,
        toolCallPreview: '',
        hasCompletedToolCalls: false,
        plainTextMaskActive: false,
        plainTextVisibleText: '',
        persistenceTimer: null,
        persistenceInFlight: false,
        persistencePromise: null,
        pendingExternalAckAt: null,
        failedOnWriteConflict: false,
        deferredSockets: new Set(),
        _textNotifyTimer: null,
        _lastTextNotifyAt: 0,
        _lastNotifiedDisplayText: '',
    };

    persistenceStates.set(task, state);
    persistedTasksById.set(task.id, task);
    setTaskExternalAckRequired(task, true);

    if (!existing) {
        registerTaskHooks(task, {
            getStatusSnapshot: (currentTask) => ({
                text: getTaskDisplayText(currentTask),
            }),
            onDeferPersist: (currentTask, ownerToken) => deferPersistedTask(currentTask, ownerToken),
            onReleaseDeferPersist: (currentTask, ownerToken) => releasePersistedTaskDeferral(currentTask, ownerToken),
            onReset: (currentTask) => {
                const st = persistenceStates.get(currentTask);
                if (st) {
                    clearPersistenceTimers(st);
                    st.deferredSockets.clear();
                    st.parsedTurn = null;
                    st.persistenceInFlight = false;
                    st.persistencePromise = null;
                    st.pendingExternalAckAt = null;
                    st.failedOnWriteConflict = false;
                }
                persistenceStates.delete(currentTask);
                if (persistedTasksById.get(currentTask.id) === currentTask) {
                    persistedTasksById.delete(currentTask.id);
                }
            },
            onTerminal: (currentTask) => {
                const st = persistenceStates.get(currentTask);
                if (!st) return;
                clearPersistenceTimers(st);
                st.deferredSockets.clear();
                if (Array.isArray(st.parsedTurn?.toolCalls) && st.parsedTurn.toolCalls.length > 0) {
                    st.hasCompletedToolCalls = true;
                }
                st.parsedTurn = null;
                if (currentTask.status === 'failed' || currentTask.status === 'cancelled') {
                    if (st.plainTextMaskActive) {
                        st.text = st.plainTextVisibleText || '';
                    }
                    st.plainTextMaskActive = false;
                    st.plainTextVisibleText = '';
                    st.toolCallPreview = '';
                }
            },
            onEvict: (currentTask) => {
                const st = persistenceStates.get(currentTask);
                if (st) {
                    clearPersistenceTimers(st);
                    st.deferredSockets.clear();
                    st.parsedTurn = null;
                    st.persistenceInFlight = false;
                    st.persistencePromise = null;
                    st.pendingExternalAckAt = null;
                    st.failedOnWriteConflict = false;
                }
                persistenceStates.delete(currentTask);
                if (persistedTasksById.get(currentTask.id) === currentTask) {
                    persistedTasksById.delete(currentTask.id);
                }
            },
        });
    }

    return state;
}

export function syncPersistedTaskPreview(task, patch = {}) {
    const state = getChatPersistenceState(task);
    if (!state || !patch || typeof patch !== 'object') {
        return;
    }
    if (patch.text !== undefined) state.text = String(patch.text || '');
    if (patch.toolCallPreview !== undefined) state.toolCallPreview = String(patch.toolCallPreview || '');
    if (patch.hasCompletedToolCalls !== undefined) state.hasCompletedToolCalls = Boolean(patch.hasCompletedToolCalls);
    if (patch.plainTextMaskActive !== undefined) state.plainTextMaskActive = Boolean(patch.plainTextMaskActive);
    if (patch.plainTextVisibleText !== undefined) state.plainTextVisibleText = String(patch.plainTextVisibleText || '');
    notifyTaskTextProgress(task);
}

export function clearPersistedTaskLiveMask(task, { clearText = false } = {}) {
    const state = getChatPersistenceState(task);
    if (!state) return;
    if (clearText) {
        state.text = '';
        state.parsedTurn = null;
    } else if (state.plainTextMaskActive) {
        state.text = state.plainTextVisibleText || '';
    }
    state.plainTextMaskActive = false;
    state.plainTextVisibleText = '';
    state.toolCallPreview = '';
}

export function notifyTaskTextProgress(task) {
    const state = getChatPersistenceState(task);
    if (!state || String(task.status || '') !== 'running') {
        return;
    }
    const displayText = getTaskDisplayText(task);
    if (!displayText.length || displayText === String(state._lastNotifiedDisplayText || '')) {
        return;
    }
    const now = Date.now();
    const elapsed = now - Number(state._lastTextNotifyAt || 0);
    if (elapsed >= LUKER_GENERATION_TEXT_PROGRESS_NOTIFY_MS) {
        if (state._textNotifyTimer) {
            clearTimeout(state._textNotifyTimer);
            state._textNotifyTimer = null;
        }
        state._lastTextNotifyAt = now;
        state._lastNotifiedDisplayText = displayText;
        notifyTaskStatus(task);
        return;
    }
    if (state._textNotifyTimer) {
        return;
    }
    state._textNotifyTimer = setTimeout(() => {
        state._textNotifyTimer = null;
        if (String(task.status || '') !== 'running') {
            return;
        }
        const textNow = getTaskDisplayText(task);
        if (!textNow.length || textNow === String(state._lastNotifiedDisplayText || '')) {
            return;
        }
        state._lastTextNotifyAt = Date.now();
        state._lastNotifiedDisplayText = textNow;
        notifyTaskStatus(task);
    }, LUKER_GENERATION_TEXT_PROGRESS_NOTIFY_MS - elapsed);
    state._textNotifyTimer.unref?.();
}

async function persistGeneratedReply(task, state, text, generationId = '', modelName = '') {
    const persistTarget = state?.persistTarget;
    if (!persistTarget || typeof persistTarget !== 'object') {
        return 'skipped';
    }

    const turn = state?.parsedTurn || null;
    const finalText = String(text || '') || String(turn?.refusal || '');
    if (!finalText) {
        return 'skipped';
    }

    const messageExtra = {
        api: String(state?.requestMeta?.api || 'unknown'),
        model: modelName || state?.modelName || state?.requestMeta?.model || '',
        luker_pending_client_finalize: true,
        ...(generationId ? { luker_generation_id: generationId } : {}),
    };
    if (turn) {
        if (typeof turn.reasoning === 'string' && turn.reasoning.length > 0) {
            messageExtra.reasoning = turn.reasoning;
        }
        if (typeof turn.signature === 'string' && turn.signature.length > 0) {
            messageExtra.reasoning_signature = turn.signature;
        }
        if (Array.isArray(turn.reasoningBlocks) && turn.reasoningBlocks.length > 0) {
            messageExtra.reasoning_blocks = turn.reasoningBlocks;
        }
        if (Array.isArray(turn.reasoningDetails) && turn.reasoningDetails.length > 0) {
            messageExtra.reasoning_details = turn.reasoningDetails;
        }
        if (Array.isArray(turn.nativeParts) && turn.nativeParts.length > 0) {
            messageExtra.native_parts = turn.nativeParts;
        }
        if (Array.isArray(turn.nativeContentBlocks) && turn.nativeContentBlocks.length > 0) {
            messageExtra.native_content_blocks = turn.nativeContentBlocks;
        }
        if (Array.isArray(turn.responsesOutputItems) && turn.responsesOutputItems.length > 0) {
            messageExtra.responses_output_items = turn.responsesOutputItems;
        }
        if (Array.isArray(turn.citations) && turn.citations.length > 0) {
            messageExtra.citations = turn.citations;
        }
        if (typeof turn.finishReason === 'string' && turn.finishReason.length > 0) {
            messageExtra.finish_reason = turn.finishReason;
        }
        if (typeof turn.refusal === 'string' && turn.refusal.length > 0) {
            messageExtra.refusal = turn.refusal;
        }
        if (Number.isFinite(turn.usage?.completion_tokens)) {
            messageExtra.token_count = turn.usage.completion_tokens;
        }
    }

    const message = {
        name: String(state?.requestMeta?.char_name || persistTarget.char_name || 'Assistant'),
        is_user: false,
        is_system: false,
        send_date: new Date().toISOString(),
        mes: finalText,
        extra: messageExtra,
    };

    const directories = state?.requestMeta?.directories;
    const chatsDirectory = String(directories?.chats || '');
    const groupChatsDirectory = String(directories?.groupChats || '');
    const owner = {
        handle: task?.owner || state?.requestMeta?.handle,
        directories: {
            ...(directories && typeof directories === 'object' ? directories : {}),
            ...(state?.userRoot ? { root: state.userRoot } : {}),
        },
    };

    const bodyAnchor = state?.bodyAnchor && typeof state.bodyAnchor === 'object'
        ? state.bodyAnchor
        : null;
    const anchorGuards = bodyAnchor
        ? {
            expectedMessageCount: bodyAnchor.messageCount,
            expectedTailMessage: bodyAnchor.lastMessage,
        }
        : {};

    if (persistTarget.kind === 'group') {
        const groupId = String(persistTarget.id || '');
        if (!groupId || !groupChatsDirectory) {
            return 'skipped';
        }

        const result = await appendMessages(
            owner,
            { isGroup: true, groupId },
            {
                messages: [message],
                chatMetadata: persistTarget.chat_metadata || {},
                integrity: persistTarget.integrity || '',
                force: Boolean(persistTarget.force),
                incomingGenerationId: generationId,
                ...anchorGuards,
            },
        );
        return (result?.matched_existing_generation_id === true || result?.appended === 0)
            ? 'already_persisted'
            : 'persisted';
    }

    if (persistTarget.kind === 'character') {
        const avatar = normalizePersistAvatarDirectory(persistTarget.avatar_url);
        const fileName = normalizePersistJsonlFileName(persistTarget.file_name);
        if (!avatar || !fileName || !chatsDirectory) {
            return 'skipped';
        }

        const baseName = fileName.replace(/\.jsonl$/i, '');
        const result = await appendMessages(
            owner,
            { isGroup: false, charDir: avatar, avatarUrl: persistTarget.avatar_url, name: baseName },
            {
                messages: [message],
                chatMetadata: persistTarget.chat_metadata || {},
                integrity: persistTarget.integrity || '',
                force: Boolean(persistTarget.force),
                incomingGenerationId: generationId,
                ...anchorGuards,
            },
        );
        return (result?.matched_existing_generation_id === true || result?.appended === 0)
            ? 'already_persisted'
            : 'persisted';
    }

    return 'skipped';
}

export async function completePersistedTask(task, { text, parsedTurn = null, modelName = '', toolCallPreview = '', hasCompletedToolCalls = false } = {}) {
    const state = getChatPersistenceState(task);
    if (!task || !state) {
        return false;
    }
    if (task.status === 'cancelled' || task.status === 'failed') {
        clearPersistenceTimers(state);
        state.persistenceInFlight = false;
        task.abortController = null;
        return false;
    }
    if (task.status === 'completed') {
        clearPersistenceTimers(state);
        task.abortController = null;
        return Boolean(task.persisted);
    }
    if (task.abortController?.signal?.aborted) {
        const reason = task.abortController.signal.reason;
        failDeliveryTask(task, reason instanceof Error ? reason.message : String(reason || 'Aborted'));
        return false;
    }

    clearPersistenceTimers(state);
    if (text !== undefined && text !== null) {
        state.text = String(text);
    }
    if (parsedTurn !== undefined) {
        state.parsedTurn = parsedTurn;
    }
    state.toolCallPreview = String(toolCallPreview || '');
    state.hasCompletedToolCalls = Boolean(hasCompletedToolCalls);
    state.plainTextMaskActive = false;
    state.plainTextVisibleText = '';
    if (modelName) {
        state.modelName = String(modelName);
    }
    state.persistenceInFlight = false;
    state.pendingExternalAckAt = null;
    state.failedOnWriteConflict = false;
    task.abortController = null;
    setDeliveryTaskStatus(task, 'awaiting_ack');
    armPersistenceTimer(task, state);

    notifyTaskStatus(task);
    return false;
}

export async function persistTaskIfUnacked(task) {
    const state = getChatPersistenceState(task);
    if (!task || !state) {
        return Boolean(task?.persisted);
    }
    if (state.persistenceInFlight && state.persistencePromise) {
        return await state.persistencePromise;
    }
    if (TERMINAL_DELIVERY_STATUSES.has(String(task.status || ''))
        || task.cancelledByUser
        || task.persisted
        || task.acked
        || task.abortController?.signal?.aborted) {
        clearPersistenceTimers(state);
        return Boolean(task?.persisted);
    }

    clearPersistenceTimers(state);

    const persistableText = state.text || String(state.parsedTurn?.refusal || '');
    if (!persistableText) {
        state.parsedTurn = null;
        completeDeliveryTask(task);
        return false;
    }

    setDeliveryTaskStatus(task, 'persisting');
    state.persistenceInFlight = true;
    notifyTaskStatus(task);

    const run = (async () => {
        try {
            const outcome = await persistGeneratedReply(task, state, persistableText, task.id, state.modelName);
            state.parsedTurn = null;
            if (getChatPersistenceState(task) !== state || task.status === 'cancelled' || task.cancelledByUser) {
                return false;
            }
            if (outcome === 'persisted') {
                state.pendingExternalAckAt = null;
                state.failedOnWriteConflict = false;
                markDeliveryTaskPersisted(task);
                completeDeliveryTask(task);
            } else if (outcome === 'already_persisted' || state.pendingExternalAckAt !== null) {
                const ackAt = state.pendingExternalAckAt || Date.now();
                state.pendingExternalAckAt = null;
                state.failedOnWriteConflict = false;
                markDeliveryTaskExternallyAcked(task, ackAt);
            } else {
                failDeliveryTask(task, 'Generation could not be persisted on server.', { allowFromPersisting: true });
            }
            return Boolean(task.persisted);
        } catch (error) {
            state.parsedTurn = null;
            if (getChatPersistenceState(task) !== state || task.status === 'cancelled' || task.cancelledByUser) {
                return false;
            }
            if (state.pendingExternalAckAt !== null && isWriteConflictError(error)) {
                const ackAt = state.pendingExternalAckAt;
                state.pendingExternalAckAt = null;
                state.failedOnWriteConflict = false;
                markDeliveryTaskExternallyAcked(task, ackAt);
                return false;
            }
            state.failedOnWriteConflict = isWriteConflictError(error);
            failDeliveryTask(task, String(error?.message || 'Generation could not be persisted on server.'), { allowFromPersisting: true });
            return false;
        } finally {
            state.persistenceInFlight = false;
            if (state.persistencePromise === run) {
                state.persistencePromise = null;
            }
        }
    })();

    state.persistencePromise = run;
    setTaskSettlePromise(task, run);
    return await run;
}

export function acknowledgePersistedTasksById(request, generationIds = []) {
    pruneDeliveryTasks();
    const handle = String(request?.user?.profile?.handle || '');
    const ids = Array.from(new Set(
        Array.isArray(generationIds)
            ? generationIds.map(id => String(id || '').trim()).filter(Boolean)
            : [],
    ));

    /** @type {string[]} */
    const acknowledged = [];
    const acknowledgedAt = Date.now();

    for (const id of ids) {
        const task = persistedTasksById.get(id);
        const state = getChatPersistenceState(task);
        if (!task || !state || task.owner !== handle || task.persisted) {
            continue;
        }
        if (state.persistenceInFlight) {
            state.pendingExternalAckAt = acknowledgedAt;
            acknowledged.push(id);
            continue;
        }
        const currentStatus = String(task.status || '');
        const isWriteConflictFailure = currentStatus === 'failed' && state.failedOnWriteConflict === true;
        if (!['awaiting_ack', 'completed'].includes(currentStatus) && !isWriteConflictFailure) {
            continue;
        }

        clearPersistenceTimers(state);
        state.deferredSockets.clear();
        state.parsedTurn = null;
        state.pendingExternalAckAt = null;
        state.failedOnWriteConflict = false;
        markDeliveryTaskExternallyAcked(task, acknowledgedAt);
        acknowledged.push(id);
    }

    return acknowledged;
}

export function getActivePersistedTasks(request, persistTarget) {
    pruneDeliveryTasks();
    const chatKey = getPersistChatKey(persistTarget);
    if (!chatKey) {
        return [];
    }
    const handle = String(request?.user?.profile?.handle || '');
    return Array.from(persistedTasksById.values())
        .filter((task) => {
            const state = getChatPersistenceState(task);
            return Boolean(state)
                && task.owner === handle
                && state.chatKey === chatKey
                && ['running', 'queued', 'awaiting_ack', 'persisting'].includes(String(task.status || ''));
        })
        .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
        .map(task => ({
            id: task.id,
            status: task.status,
            text: getTaskDisplayText(task),
            last_seq: task.lastSeq,
            created_at: task.createdAt,
            updated_at: task.updatedAt,
        }));
}

/**
 * List all active persisted generation tasks owned by `handle` across all chats.
 *
 * @param {string} handle
 */
export function getActivePersistedTasksForHandle(handle) {
    pruneDeliveryTasks();
    const cleanHandle = String(handle || '').trim();
    if (!cleanHandle) {
        return [];
    }
    return Array.from(persistedTasksById.values())
        .filter((task) => {
            const state = getChatPersistenceState(task);
            return Boolean(state)
                && task.owner === cleanHandle
                && ['running', 'queued', 'awaiting_ack', 'persisting'].includes(String(task.status || ''));
        })
        .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
        .map((task) => {
            const state = getChatPersistenceState(task);
            return {
                id: task.id,
                chatKey: state?.chatKey || '',
                status: task.status,
                last_seq: task.lastSeq,
                created_at: task.createdAt,
                updated_at: task.updatedAt,
            };
        });
}
