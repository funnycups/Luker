// SPDX-License-Identifier: AGPL-3.0-or-later

import { debounce_timeout } from '../constants.js';
import {
    isPlainObject,
    parseServerChatPayload,
    summarizeAppendedMessages,
    validateChatWriteAckPayload,
} from '../lib/chat-integrity-recovery.js';
import { characters, this_chid } from '../state/character-catalog-store.js';
import {
    activeChatSaveContext,
    chat,
    chat_metadata,
    isChatSaving,
    name2,
    neutralCharacterName,
    setActiveChatSaveContext,
    setChatSaving,
} from '../state/chat-session-store.js';
import { applyPatch as applyJsonPatch } from '../util/fast-json-patch.js';
import { cloneAsJsonWire as defaultCloneAsJsonWire } from '../util/json-clone.js';
import {
    attachChatMessagePatchTests,
    buildChatMessagePatchOperations as defaultBuildChatMessagePatchOperations,
    buildChatMetadataPatchOperationsAsync as defaultBuildChatMetadataPatchOperationsAsync,
    extractTopMessageIndexFromPath,
} from './state-client.js';

function hasValidIntegrity(metadata) {
    return typeof metadata?.integrity === 'string' && metadata.integrity.trim().length > 0;
}

function hasTopLevelMessageAddOp(operations) {
    if (!Array.isArray(operations)) {
        return false;
    }
    return operations.some((op) => (
        op
        && typeof op === 'object'
        && String(op.op || '').trim().toLowerCase() === 'add'
        && typeof op.path === 'string'
        && /^\/(?:0|[1-9]\d*|-)$/.test(op.path)
    ));
}

function summarizeLukerGenerationIdsForMessages(messages) {
    if (!Array.isArray(messages) || messages.length === 0) {
        return [];
    }

    return [...new Set(messages
        .map(message => String(message?.extra?.luker_generation_id || '').trim())
        .filter(Boolean))];
}

const METADATA_ONLY_PATCH_PATH_RE = /^\/(?:(?:body\/)?\d+\/(?:extra|swipe_info\/\d+\/extra)(?:\/|$)|(?:header\/)?chat_metadata(?:\/|$)|extra(?:\/|$))/;

function patchOperationsTouchMessageContent(operations) {
    if (!Array.isArray(operations)) {
        return false;
    }

    for (const op of operations) {
        if (!op || typeof op !== 'object') {
            continue;
        }
        const opName = String(op.op || '').trim().toLowerCase();
        if (opName === 'test') {
            continue;
        }
        const opPath = String(op.path || '').trim();
        if (!opPath || !METADATA_ONLY_PATCH_PATH_RE.test(opPath)) {
            return true;
        }
        if (opName === 'move') {
            const fromPath = String(op.from || '').trim();
            if (!fromPath || !METADATA_ONLY_PATCH_PATH_RE.test(fromPath)) {
                return true;
            }
        }
    }

    return false;
}

function promoteTailMessageOperationForGenerationAck(previousMessages, messagesSnapshot, operations) {
    if (!Array.isArray(previousMessages)
        || !Array.isArray(messagesSnapshot)
        || messagesSnapshot.length === 0
        || previousMessages.length !== messagesSnapshot.length) {
        return operations;
    }

    const tailIndex = messagesSnapshot.length - 1;
    const retainedMutations = (Array.isArray(operations) ? operations : []).filter((op) => {
        if (!op || typeof op !== 'object') {
            return false;
        }
        if (String(op.op || '').trim().toLowerCase() === 'test') {
            return false;
        }
        return extractTopMessageIndexFromPath(op.path) !== tailIndex;
    });

    return attachChatMessagePatchTests(previousMessages, [
        ...retainedMutations,
        {
            op: 'replace',
            path: `/${tailIndex}`,
            value: messagesSnapshot[tailIndex],
        },
    ]);
}

function hasLukerGenerationAckPayload(payload) {
    return Boolean(
        payload
        && typeof payload === 'object'
        && (
            (typeof payload.luker_generation_id === 'string' && payload.luker_generation_id.trim().length > 0)
            || (Array.isArray(payload.luker_generation_ids) && payload.luker_generation_ids.length > 0)
        ),
    );
}

function resolveMessageSliceEnd(messages, mesId) {
    if (!Array.isArray(messages)) {
        return 0;
    }
    if (mesId === undefined || mesId === null || mesId === '' || typeof mesId === 'boolean') {
        return messages.length;
    }
    const parsed = Number(mesId);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed < messages.length) {
        return parsed + 1;
    }
    return messages.length;
}

function normalizeSaveChatOptions(rawArgs) {
    if (rawArgs.length === 0 || (rawArgs.length === 1 && rawArgs[0] == null)) {
        return {
            chatName: undefined,
            withMetadata: undefined,
            mesId: undefined,
            force: false,
            chatData: undefined,
            _retryAttempt: 0,
            throwOnError: false,
            _context: undefined,
        };
    }
    const first = rawArgs[0];
    if (first === null || typeof first !== 'object' || Array.isArray(first)) {
        console.trace('saveChat called with positional arguments. Please use an object instead.');
        const [chatName, withMetadata, mesId, force = false] = rawArgs;
        return {
            chatName,
            withMetadata,
            mesId,
            force: Boolean(force),
            chatData: undefined,
            _retryAttempt: 0,
            throwOnError: false,
            _context: undefined,
        };
    }
    return {
        chatName: first.chatName,
        withMetadata: first.withMetadata,
        mesId: first.mesId,
        force: Boolean(first.force),
        chatData: first.chatData,
        _retryAttempt: Number.isInteger(first._retryAttempt) ? first._retryAttempt : 0,
        throwOnError: Boolean(first.throwOnError),
        _context: first._context,
    };
}

function extractGenerationAckOptions(options) {
    if (!options || typeof options !== 'object') {
        return { lukerGenerationId: '', lukerGenerationIds: [] };
    }
    const lukerGenerationId = typeof options.lukerGenerationId === 'string'
        ? options.lukerGenerationId.trim()
        : '';
    const lukerGenerationIds = Array.isArray(options.lukerGenerationIds)
        ? options.lukerGenerationIds
            .map(id => (typeof id === 'string' ? id.trim() : ''))
            .filter(Boolean)
        : [];
    return { lukerGenerationId, lukerGenerationIds };
}

function buildLukerGenerationAckPayload(context) {
    const { lukerGenerationId: rawId, lukerGenerationIds: rawIds } = extractGenerationAckOptions(context);
    const uniqueIds = [...new Set([...rawIds, ...(rawId ? [rawId] : [])])];
    const primaryId = rawId || uniqueIds[uniqueIds.length - 1] || '';
    return {
        ...(primaryId ? { luker_generation_id: primaryId } : {}),
        ...(uniqueIds.length > 1 ? { luker_generation_ids: uniqueIds } : {}),
    };
}

/**
 * Formats a concise diagnostic summary of up to three JSON Patch operations.
 * @param {object[]} operations JSON Patch operations to preview.
 * @returns {string} Diagnostic summary string, or empty string when empty.
 */
export function formatPatchOpPreview(operations) {
    if (!Array.isArray(operations) || operations.length === 0) {
        return '';
    }

    const previewed = operations
        .slice(0, 3)
        .map(op => `${op?.op ?? '?'} ${op?.path ?? ''}`.trim())
        .join(', ');

    return operations.length > 3
        ? `${previewed}, +${operations.length - 3} more`
        : previewed;
}

/**
 * Parses and validates a 200 OK chat-write response carrying `{ ok: true, integrity }`.
 * Throws `Error('Invalid chat write acknowledgement')` when JSON parsing or validation fails.
 * @param {Response} response Fetch response object.
 * @param {{ useGenericSaveToast?: boolean }} [options]
 * @returns {Promise<{ ok: true, integrity: string, [key: string]: any }>} Validated payload.
 */
export async function validateChatWriteAcknowledgement(response, { useGenericSaveToast = false } = {}) {
    const payload = await response?.json?.().catch(() => null);
    if (!validateChatWriteAckPayload(payload).valid) {
        const ackError = new Error('Invalid chat write acknowledgement');
        if (useGenericSaveToast) {
            ackError.useGenericSaveToast = true;
        }
        throw ackError;
    }
    return payload;
}

/**
 * Creates a debounced save scheduler locked to the active chat target key and
 * chat-open generation at scheduling time. Aborts at schedule or fire time when
 * writes are suspended, no active target exists, the target or chat-open epoch
 * changes, or a chat transition is in progress.
 *
 * @param {object} options
 * @param {number} options.delayMs Debounce interval in milliseconds
 * @param {() => string} options.getTargetKey Current active chat target key
 * @param {() => () => boolean} [options.watchChatOpens] Returns a staleness predicate for chat opens
 * @param {() => boolean} [options.isChatTransitionInProgress] Returns whether a chat transition is active
 * @param {() => boolean} [options.isWriteSuspended] Returns whether chat writes are suspended (load failure / paused)
 * @param {() => Promise<any>|any} options.onFire Callback executed when the target still matches
 * @param {(timerId: ReturnType<typeof setTimeout>|null) => void} [options.setTimerHandle] Optional external timer mirror
 * @param {() => ReturnType<typeof setTimeout>|null} [options.getTimerHandle] Optional external timer reader
 * @param {(reason: string) => void} [options.onAbort] Optional debug hook when scheduling or firing aborts
 */
export function createTargetBoundDebouncedSave({
    delayMs,
    getTargetKey,
    watchChatOpens = null,
    isChatTransitionInProgress = null,
    isWriteSuspended = null,
    onFire,
    setTimerHandle = null,
    getTimerHandle = null,
    onAbort = null,
}) {
    let internalTimer = null;

    const readTimer = () => (typeof getTimerHandle === 'function' ? getTimerHandle() : internalTimer);
    const writeTimer = (value) => {
        internalTimer = value;
        if (typeof setTimerHandle === 'function') {
            setTimerHandle(value);
        }
    };

    function cancel() {
        const handle = readTimer();
        if (handle) {
            clearTimeout(handle);
            writeTimer(null);
            return true;
        }
        return false;
    }

    function schedule() {
        const expectedTargetKey = String(getTargetKey?.() || '');
        if (!expectedTargetKey) {
            cancel();
            onAbort?.('no_active_target');
            return;
        }
        if (isWriteSuspended?.()) {
            cancel();
            onAbort?.('chat_saves_suspended');
            return;
        }
        if (isChatTransitionInProgress?.()) {
            cancel();
            onAbort?.('chat_transition_in_progress');
            return;
        }

        const isOpenOutdated = typeof watchChatOpens === 'function' ? watchChatOpens() : null;

        cancel();

        const timer = setTimeout(async () => {
            if (readTimer() === timer) {
                writeTimer(null);
            }
            if (isOpenOutdated?.()) {
                onAbort?.('chat_open_changed');
                return;
            }
            if (isWriteSuspended?.()) {
                onAbort?.('chat_saves_suspended');
                return;
            }
            if (isChatTransitionInProgress?.()) {
                onAbort?.('chat_transition_in_progress');
                return;
            }
            const liveTargetKey = String(getTargetKey?.() || '');
            if (liveTargetKey !== expectedTargetKey) {
                onAbort?.('chat_target_changed');
                return;
            }
            await onFire();
        }, delayMs);

        writeTimer(timer);
    }

    return { schedule, cancel };
}

/**
 * Pure lexical-isolated write executor that operates exclusively on immutable
 * captured write jobs and never reads live `chat` or `chat_metadata` globals.
 * Shared identically by solo and group persistence paths.
 */
function createChatWriteExecutor(deps) {
    const {
        doFetch,
        getRequestHeaders,
        compressRequest,
        getRawMessageSnapshot,
        getRawMetadataSnapshot,
        rememberMessageSnapshot,
        rememberMetadataSnapshot,
        invalidateWriteSnapshot,
        refreshSnapshotIntegrityFromActiveLive,
        refreshChatWriteSnapshotsFromServer,
        applyIntegrityFromWritePayloadToTarget,
        consumePendingForceOverwrite,
        resolveChatWriteConflictForTarget,
        applyOrRefreshConflictSnapshot,
        applyServerChatSnapshot,
        loadGroupChat,
        buildMessagePatchOperations = defaultBuildChatMessagePatchOperations,
        buildMetadataPatchOperationsAsync = defaultBuildChatMetadataPatchOperationsAsync,
        cloneAsJsonWire = defaultCloneAsJsonWire,
        isChatTransitionInProgress,
        isEqual,
        toastr,
        t,
    } = deps;

    function buildTransport(job) {
        const target = job.target;
        if (target?.is_group) {
            return {
                isGroup: true,
                label: 'Group',
                appendUrl: '/api/chats/group/append',
                patchUrl: '/api/chats/group/patch',
                metaPatchUrl: '/api/chats/group/meta/patch',
                saveUrl: '/api/chats/group/save',
                appendEndpointName: 'chats/group/append',
                patchEndpointName: 'chats/group/patch',
                metaPatchEndpointName: 'chats/group/meta/patch',
                saveEndpointName: 'chats/group/save (full)',
                identityFields: { id: target.id },
                compressFullSave: false,
                useGenericSaveToastOnInvalidAck: false,
                throwOnInvalidPatchAck: true,
            };
        }
        return {
            isGroup: false,
            label: 'Solo',
            appendUrl: '/api/chats/append',
            patchUrl: '/api/chats/patch',
            metaPatchUrl: '/api/chats/meta/patch',
            saveUrl: '/api/chats/save',
            appendEndpointName: 'chats/append',
            patchEndpointName: 'chats/patch',
            metaPatchEndpointName: 'chats/meta/patch',
            saveEndpointName: 'chats/save (full)',
            identityFields: {
                ch_name: job.charName,
                file_name: job.fileName,
                avatar_url: job.avatarUrl,
            },
            compressFullSave: true,
            useGenericSaveToastOnInvalidAck: true,
            throwOnInvalidPatchAck: false,
        };
    }

    function isJobAuthorized(job) {
        if (!job || typeof job !== 'object' || !job.target) {
            return false;
        }
        return job.authorized === true || hasValidIntegrity(job.metadataSnapshot);
    }

    function reportUnauthorizedJob(job, { label = 'Save', throwOnError = false } = {}) {
        if (isChatTransitionInProgress()) {
            console.debug(`[ChatWrite] ${label} dropped: chat transition in progress.`);
            return false;
        }
        if (!job?.target) {
            console.debug(`[ChatWrite] ${label} dropped: no active chat target.`);
            return false;
        }
        consumePendingForceOverwrite(job.target);
        console.error(`[ChatWrite] ${label} refused: chat not fully loaded (integrity missing).`);
        toastr.error(
            t`Refusing to save: chat is not fully loaded. Reload the page to prevent data loss.`,
            t`Chat save aborted`,
            { timeOut: 15000, preventDuplicates: true },
        );
        if (throwOnError) {
            throw new Error('Refusing to save: chat is not fully loaded.');
        }
        return false;
    }

    async function recoverWriteConflict({
        response,
        target,
        metadata,
        retryAttempt,
        endpoint,
        opSummary,
        allowNonForcedReadFailure = false,
    }) {
        const conflictSnapshot = { attempted: false, snapshot: null, error: null, corrupted: false };
        const resolution = await resolveChatWriteConflictForTarget(response, target, metadata, retryAttempt, {
            endpoint,
            opSummary,
            sentIntegrity: metadata?.integrity,
            onServerSnapshot: (result) => {
                conflictSnapshot.attempted = true;
                conflictSnapshot.snapshot = result?.snapshot ?? null;
                conflictSnapshot.error = result?.error ?? null;
                conflictSnapshot.corrupted = Boolean(result?.corrupted);
            },
        });
        if (resolution === 'none') {
            return { shouldRetry: false, existsOnServer: true };
        }

        let appliedSnapshot = null;
        if (resolution === 'integrity') {
            if (typeof applyOrRefreshConflictSnapshot === 'function') {
                appliedSnapshot = await applyOrRefreshConflictSnapshot(
                    target,
                    conflictSnapshot,
                    metadata,
                    { allowNonForcedReadFailure },
                );
            } else if (target?.is_group) {
                let serverSnapshot = null;
                if (conflictSnapshot.attempted) {
                    if (conflictSnapshot.error) {
                        throw conflictSnapshot.error;
                    }
                    serverSnapshot = conflictSnapshot.snapshot;
                } else if (typeof loadGroupChat === 'function') {
                    const loaded = await loadGroupChat(target.id);
                    const parsed = parseServerChatPayload(loaded, { isGroup: true, clone: cloneAsJsonWire });
                    if (!parsed.ok) {
                        const parseErr = new Error(parsed.error || 'Corrupted group chat snapshot');
                        if (parsed.corrupted) {
                            parseErr.corrupted = true;
                        } else {
                            parseErr.useGenericSaveToast = true;
                        }
                        throw parseErr;
                    }
                    serverSnapshot = {
                        target,
                        metadata: parsed.metadata,
                        messages: parsed.messages,
                        existsOnServer: parsed.existsOnServer,
                    };
                }
                if (serverSnapshot) {
                    if (serverSnapshot.existsOnServer === false) {
                        invalidateWriteSnapshot(target);
                    } else {
                        rememberMetadataSnapshot(target, serverSnapshot.metadata);
                        rememberMessageSnapshot(target, serverSnapshot.messages);
                        applyIntegrityFromWritePayloadToTarget(serverSnapshot.metadata, target, metadata);
                    }
                    appliedSnapshot = serverSnapshot;
                }
            }
        } else if (resolution === 'snapshot' && conflictSnapshot.attempted) {
            if (conflictSnapshot.error) {
                throw conflictSnapshot.error;
            }
            if (conflictSnapshot.snapshot) {
                if (typeof applyServerChatSnapshot === 'function') {
                    appliedSnapshot = applyServerChatSnapshot(conflictSnapshot.snapshot, metadata);
                } else if (conflictSnapshot.snapshot.existsOnServer === false) {
                    invalidateWriteSnapshot(target);
                    appliedSnapshot = conflictSnapshot.snapshot;
                } else {
                    rememberMetadataSnapshot(target, conflictSnapshot.snapshot.metadata);
                    rememberMessageSnapshot(target, conflictSnapshot.snapshot.messages);
                    applyIntegrityFromWritePayloadToTarget(conflictSnapshot.snapshot.metadata, target, metadata);
                    appliedSnapshot = conflictSnapshot.snapshot;
                }
            }
        }

        return {
            shouldRetry: true,
            existsOnServer: appliedSnapshot?.existsOnServer !== false,
        };
    }

    async function executeAppend(job, messages, retryCount = 0, atIndex = undefined) {
        if (!Array.isArray(messages) || messages.length === 0) {
            return true;
        }
        if (!isJobAuthorized(job)) {
            return reportUnauthorizedJob(job, { label: 'Append' });
        }

        const target = job.target;
        const transport = buildTransport(job);
        const metadata = isPlainObject(job.metadataSnapshot)
            ? (cloneAsJsonWire(job.metadataSnapshot) ?? { ...job.metadataSnapshot })
            : {};

        try {
            const generationIds = summarizeLukerGenerationIdsForMessages(messages);
            const previousMessages = getRawMessageSnapshot(target);

            // An unacknowledged group initialization needs a full save so its opening messages are not dropped.
            if (transport.isGroup && !Array.isArray(previousMessages)) {
                return false;
            }

            const hasSlotIndex = Number.isInteger(atIndex) && atIndex >= 0;
            if (atIndex !== undefined && !hasSlotIndex) {
                return false;
            }

            if (hasSlotIndex && Array.isArray(previousMessages)) {
                if (previousMessages.length === atIndex + messages.length) {
                    const replaceOperations = messages.map((message, offset) => ({
                        op: 'replace',
                        path: `/${atIndex + offset}`,
                        value: message,
                    }));
                    return await executePatch(job, replaceOperations, retryCount);
                }
                if (previousMessages.length !== atIndex) {
                    return false;
                }
            }

            const expectedCount = hasSlotIndex ? atIndex : (Array.isArray(previousMessages) ? previousMessages.length : null);
            const appendAnchorPayload = Array.isArray(previousMessages)
                ? {
                    expected_message_count: expectedCount,
                    expected_tail_message: expectedCount > 0 ? previousMessages[expectedCount - 1] : null,
                }
                : (hasSlotIndex
                    ? {
                        expected_message_count: atIndex,
                        ...(atIndex === 0 ? { expected_tail_message: null } : {}),
                    }
                    : {});

            if (Array.isArray(previousMessages)) {
                rememberMessageSnapshot(target, [...previousMessages, ...messages]);
            }

            refreshSnapshotIntegrityFromActiveLive(target, metadata);
            const response = await doFetch(transport.appendUrl, {
                method: 'POST',
                cache: 'no-cache',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    ...transport.identityFields,
                    messages,
                    chat_metadata: { ...metadata },
                    integrity: metadata.integrity,
                    ...appendAnchorPayload,
                    ...buildLukerGenerationAckPayload(job),
                }),
            });

            if (response.ok) {
                const payload = await response.json().catch(() => null);
                const ack = validateChatWriteAckPayload(payload, { requireAppended: true });
                if (!ack.valid) {
                    invalidateWriteSnapshot(target);
                    return false;
                }
                const appendedCount = ack.appended;
                const skippedCount = Number(payload?.skipped || 0);
                console.debug('[ChatWrite]', {
                    phase: 'append_result',
                    target: transport.isGroup
                        ? { kind: 'group', id: String(target.id) }
                        : { kind: 'character', avatar_url: String(job.avatarUrl), file_name: String(job.fileName) },
                    generation_ids: generationIds,
                    appended: appendedCount,
                    skipped: skippedCount,
                    matched_existing_generation_id: Boolean(payload?.matched_existing_generation_id),
                });
                if (appendedCount < messages.length) {
                    const refreshed = await refreshChatWriteSnapshotsFromServer(target);
                    if (!refreshed) {
                        invalidateWriteSnapshot(target);
                        return false;
                    }
                    if (!Array.isArray(previousMessages)) {
                        return false;
                    }
                    const expectedMessages = cloneAsJsonWire([...previousMessages, ...messages]) ?? [...previousMessages, ...messages];
                    return Boolean(isEqual(refreshed.messages, expectedMessages));
                }
                if (!ack.integrity) {
                    invalidateWriteSnapshot(target);
                    return false;
                }
                applyIntegrityFromWritePayloadToTarget(payload, target, metadata);
                return true;
            }

            await resolveChatWriteConflictForTarget(response, target, metadata, retryCount, {
                endpoint: transport.appendEndpointName,
                opSummary: summarizeAppendedMessages(messages),
                sentIntegrity: metadata.integrity,
            });
            return false;
        } catch (error) {
            console.warn('Incremental chat append failed', error);
            invalidateWriteSnapshot(target);
            return false;
        }
    }

    async function executePatch(job, operations, retryCount = 0) {
        const normalizedOperations = Array.isArray(operations)
            ? operations
            : (operations && typeof operations === 'object' ? [operations] : []);
        if (normalizedOperations.length === 0) {
            return true;
        }
        if (!isJobAuthorized(job)) {
            return reportUnauthorizedJob(job, { label: 'Patch' });
        }

        const target = job.target;
        const transport = buildTransport(job);
        const metadata = isPlainObject(job.metadataSnapshot)
            ? (cloneAsJsonWire(job.metadataSnapshot) ?? { ...job.metadataSnapshot })
            : {};

        try {
            const previousMessages = getRawMessageSnapshot(target);
            const guardedOperations = attachChatMessagePatchTests(previousMessages, normalizedOperations);

            if (Array.isArray(previousMessages)) {
                try {
                    const patchResult = applyJsonPatch(previousMessages, normalizedOperations, false, false);
                    if (Array.isArray(patchResult?.newDocument)) {
                        rememberMessageSnapshot(target, patchResult.newDocument);
                    }
                } catch (error) {
                    console.debug('[ChatWrite] optimistic snapshot simulation failed', error);
                }
            }

            const patchExpectedCount = Array.isArray(previousMessages) && hasTopLevelMessageAddOp(guardedOperations)
                ? { expected_message_count: previousMessages.length }
                : {};

            refreshSnapshotIntegrityFromActiveLive(target, metadata);
            const sentMetadata = { ...metadata };
            const response = await doFetch(transport.patchUrl, {
                method: 'POST',
                cache: 'no-cache',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    ...transport.identityFields,
                    operations: guardedOperations,
                    chat_metadata: sentMetadata,
                    integrity: sentMetadata.integrity,
                    ...patchExpectedCount,
                    ...buildLukerGenerationAckPayload(job),
                }),
            });

            if (response.ok) {
                const payload = await response.json().catch(() => null);
                if (!validateChatWriteAckPayload(payload).valid) {
                    invalidateWriteSnapshot(target);
                    return false;
                }
                applyIntegrityFromWritePayloadToTarget(payload, target, metadata);
                const previousMetadata = getRawMetadataSnapshot(target);
                const acknowledgedIntegrity = typeof payload?.integrity === 'string' && payload.integrity.trim()
                    ? { integrity: payload.integrity.trim() }
                    : {};
                rememberMetadataSnapshot(
                    target,
                    previousMetadata && typeof previousMetadata === 'object'
                        ? { ...previousMetadata, ...sentMetadata, ...acknowledgedIntegrity }
                        : { ...sentMetadata, ...acknowledgedIntegrity },
                );
                return true;
            }

            await resolveChatWriteConflictForTarget(response, target, metadata, retryCount, {
                endpoint: transport.patchEndpointName,
                opSummary: formatPatchOpPreview(guardedOperations),
                sentIntegrity: metadata.integrity,
            });
            return false;
        } catch (error) {
            console.warn('Incremental chat patch failed', error);
            invalidateWriteSnapshot(target);
            return false;
        }
    }

    async function executeMetaPatch(job, retryCount = 0) {
        if (!isJobAuthorized(job)) {
            return reportUnauthorizedJob(job, { label: 'Metadata save' });
        }

        const target = job.target;
        const transport = buildTransport(job);
        const metadata = isPlainObject(job.metadataSnapshot)
            ? (cloneAsJsonWire(job.metadataSnapshot) ?? { ...job.metadataSnapshot })
            : {};

        try {
            const forceRecovery = consumePendingForceOverwrite(target);
            const effectiveForce = Boolean(forceRecovery);
            const previousMetadata = getRawMetadataSnapshot(target);
            const operations = await buildMetadataPatchOperationsAsync(previousMetadata, metadata, {
                leftAlreadyNormalized: true,
            });

            if (operations.length === 0) {
                return true;
            }

            refreshSnapshotIntegrityFromActiveLive(target, metadata);
            const response = await doFetch(transport.metaPatchUrl, {
                method: 'POST',
                cache: 'no-cache',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    ...transport.identityFields,
                    operations,
                    integrity: metadata.integrity,
                    force: effectiveForce,
                }),
            });

            if (response.ok) {
                const payload = await response.json().catch(() => null);
                if (!validateChatWriteAckPayload(payload).valid) {
                    invalidateWriteSnapshot(target);
                    return false;
                }
                applyIntegrityFromWritePayloadToTarget(payload, target, metadata);
                rememberMetadataSnapshot(target, metadata);
                return true;
            }

            const recovery = await recoverWriteConflict({
                response,
                target,
                metadata,
                retryAttempt: retryCount,
                endpoint: transport.metaPatchEndpointName,
                opSummary: formatPatchOpPreview(operations),
                allowNonForcedReadFailure: false,
            });
            if (recovery.shouldRetry) {
                if (!recovery.existsOnServer) {
                    consumePendingForceOverwrite(target);
                    return false;
                }
                return await executeMetaPatch({
                    ...job,
                    metadataSnapshot: cloneAsJsonWire(metadata) ?? metadata,
                }, retryCount + 1);
            }

            if (response.status === 409) {
                const conflictErr = new Error('Chat metadata conflict could not be resolved.');
                conflictErr.exhaustedConflict = true;
                throw conflictErr;
            }
            return false;
        } catch (error) {
            invalidateWriteSnapshot(target);
            consumePendingForceOverwrite(target);
            if (error?.exhaustedConflict) {
                throw error;
            }
            console.warn('Incremental chat metadata save failed', error);
            return false;
        }
    }

    async function executeFullSync(job, {
        force = false,
        retryAttempt = 0,
        shouldSaveGroup = false,
        editGroup = null,
        throwOnError = false,
        rethrowAckAndReadErrors = false,
        onBeforeWrite = null,
    } = {}) {
        if (!isJobAuthorized(job)) {
            return reportUnauthorizedJob(job, {
                label: job?.target?.is_group ? 'Group save' : 'Save',
                throwOnError,
            });
        }

        const target = job.target;
        const transport = buildTransport(job);
        const metadata = isPlainObject(job.metadataSnapshot)
            ? (cloneAsJsonWire(job.metadataSnapshot) ?? { ...job.metadataSnapshot })
            : {};
        const messagesSnapshot = Array.isArray(job.messagesSnapshot) ? job.messagesSnapshot : [];
        const lukerAckPayload = buildLukerGenerationAckPayload(job);
        const hasGenerationAck = hasLukerGenerationAckPayload(lukerAckPayload);

        onBeforeWrite?.();

        const buildRetryJob = () => ({
            ...job,
            metadataSnapshot: cloneAsJsonWire(metadata) ?? metadata,
            messagesSnapshot,
        });

        try {
            const forceRecovery = consumePendingForceOverwrite(target);
            const effectiveForce = force || Boolean(forceRecovery);
            const previousMessages = getRawMessageSnapshot(target);

            if (!effectiveForce && Array.isArray(previousMessages)) {
                let operations = await buildMessagePatchOperations(previousMessages, messagesSnapshot, {
                    nextIsWireForm: true,
                    previousIsWireForm: true,
                });
                if (hasGenerationAck && !patchOperationsTouchMessageContent(operations)) {
                    operations = promoteTailMessageOperationForGenerationAck(previousMessages, messagesSnapshot, operations);
                }

                if (operations.length > 0) {
                    refreshSnapshotIntegrityFromActiveLive(target, metadata);
                    const patchExpectedCount = hasTopLevelMessageAddOp(operations)
                        ? { expected_message_count: previousMessages.length }
                        : {};
                    rememberMessageSnapshot(target, messagesSnapshot, { takeOwnership: true });
                    const patchResult = await doFetch(transport.patchUrl, {
                        method: 'POST',
                        cache: 'no-cache',
                        headers: getRequestHeaders(),
                        body: JSON.stringify({
                            ...transport.identityFields,
                            operations,
                            chat_metadata: { ...metadata },
                            integrity: metadata.integrity,
                            force: effectiveForce,
                            ...patchExpectedCount,
                            ...lukerAckPayload,
                        }),
                    });

                    if (patchResult.ok) {
                        if (transport.throwOnInvalidPatchAck) {
                            const payload = await validateChatWriteAcknowledgement(patchResult, {
                                useGenericSaveToast: false,
                            });
                            applyIntegrityFromWritePayloadToTarget(payload, target, metadata);
                            rememberMetadataSnapshot(target, metadata);
                            if (shouldSaveGroup && typeof editGroup === 'function') {
                                await editGroup(job.groupId, false, false);
                            }
                            return true;
                        }
                        const payload = await patchResult.json().catch(() => null);
                        if (validateChatWriteAckPayload(payload).valid) {
                            applyIntegrityFromWritePayloadToTarget(payload, target, metadata);
                            rememberMetadataSnapshot(target, metadata);
                            return true;
                        }
                        // Unverified solo patch ack: drop optimistic snapshot and fall through to full save.
                        invalidateWriteSnapshot(target);
                    } else if (patchResult.status === 409) {
                        const recovery = !effectiveForce
                            ? await recoverWriteConflict({
                                response: patchResult,
                                target,
                                metadata,
                                retryAttempt,
                                endpoint: transport.isGroup ? 'chats/group/patch' : 'chats/patch (save-internal)',
                                opSummary: formatPatchOpPreview(operations),
                                allowNonForcedReadFailure: !transport.isGroup,
                            })
                            : { shouldRetry: false };
                        if (recovery.shouldRetry) {
                            return await executeFullSync(buildRetryJob(), {
                                force,
                                retryAttempt: retryAttempt + 1,
                                shouldSaveGroup,
                                editGroup,
                                throwOnError,
                                rethrowAckAndReadErrors,
                                onBeforeWrite,
                            });
                        }
                        if (transport.isGroup) {
                            invalidateWriteSnapshot(target);
                            consumePendingForceOverwrite(target);
                            toastr.error(t`Group chat changed on server. Reloaded once and save still failed.`, t`Group Chat could not be saved`);
                            return false;
                        }
                    }
                } else if (!hasGenerationAck) {
                    if (transport.isGroup) {
                        const previousMetadata = getRawMetadataSnapshot(target);
                        const metadataOperations = await buildMetadataPatchOperationsAsync(previousMetadata, metadata, {
                            leftAlreadyNormalized: true,
                        });
                        if (metadataOperations.length === 0) {
                            refreshSnapshotIntegrityFromActiveLive(target, metadata);
                            rememberMetadataSnapshot(target, metadata);
                            if (shouldSaveGroup && typeof editGroup === 'function') {
                                await editGroup(job.groupId, false, false);
                            }
                            return true;
                        }
                        refreshSnapshotIntegrityFromActiveLive(target, metadata);
                        const metaResult = await doFetch(transport.metaPatchUrl, {
                            method: 'POST',
                            cache: 'no-cache',
                            headers: getRequestHeaders(),
                            body: JSON.stringify({
                                ...transport.identityFields,
                                operations: metadataOperations,
                                integrity: metadata.integrity,
                                force: effectiveForce,
                            }),
                        });
                        if (metaResult.ok) {
                            const payload = await validateChatWriteAcknowledgement(metaResult, { useGenericSaveToast: false });
                            applyIntegrityFromWritePayloadToTarget(payload, target, metadata);
                            rememberMetadataSnapshot(target, metadata);
                            if (shouldSaveGroup && typeof editGroup === 'function') {
                                await editGroup(job.groupId, false, false);
                            }
                            return true;
                        }
                        if (metaResult.status === 409) {
                            const recovery = !effectiveForce
                                ? await recoverWriteConflict({
                                    response: metaResult,
                                    target,
                                    metadata,
                                    retryAttempt,
                                    endpoint: transport.metaPatchEndpointName,
                                    opSummary: formatPatchOpPreview(metadataOperations),
                                    allowNonForcedReadFailure: false,
                                })
                                : { shouldRetry: false };
                            if (recovery.shouldRetry) {
                                return await executeFullSync(buildRetryJob(), {
                                    force,
                                    retryAttempt: retryAttempt + 1,
                                    shouldSaveGroup,
                                    editGroup,
                                    throwOnError,
                                    rethrowAckAndReadErrors,
                                    onBeforeWrite,
                                });
                            }
                            invalidateWriteSnapshot(target);
                            consumePendingForceOverwrite(target);
                            toastr.error(t`Group chat changed on server. Reloaded once and save still failed.`, t`Group Chat could not be saved`);
                            return false;
                        }
                    } else {
                        const metadataSaved = await executeMetaPatch(buildRetryJob(), retryAttempt);
                        if (metadataSaved) {
                            rememberMessageSnapshot(target, messagesSnapshot, { takeOwnership: true });
                            return true;
                        }
                    }
                }
            }

            refreshSnapshotIntegrityFromActiveLive(target, metadata);
            rememberMessageSnapshot(target, messagesSnapshot, { takeOwnership: true });
            const chatHeader = {
                chat_metadata: { ...metadata },
                user_name: 'unused',
                character_name: 'unused',
            };
            const rawRequest = {
                method: 'POST',
                cache: 'no-cache',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    ...transport.identityFields,
                    chat: [chatHeader, ...messagesSnapshot],
                    force: effectiveForce,
                    ...lukerAckPayload,
                }),
            };
            const fullRequest = transport.compressFullSave && typeof compressRequest === 'function'
                ? await compressRequest(rawRequest)
                : rawRequest;
            const fullResult = await doFetch(transport.saveUrl, fullRequest);

            if (fullResult.ok) {
                const payload = await validateChatWriteAcknowledgement(fullResult, {
                    useGenericSaveToast: transport.useGenericSaveToastOnInvalidAck,
                });
                applyIntegrityFromWritePayloadToTarget(payload, target, metadata);
                rememberMetadataSnapshot(target, metadata);
                if (shouldSaveGroup && typeof editGroup === 'function') {
                    await editGroup(job.groupId, false, false);
                }
                return true;
            }

            if (!effectiveForce && fullResult.status === 409) {
                const recovery = await recoverWriteConflict({
                    response: fullResult,
                    target,
                    metadata,
                    retryAttempt,
                    endpoint: transport.saveEndpointName,
                    opSummary: `full ${messagesSnapshot.length} msgs`,
                    allowNonForcedReadFailure: !transport.isGroup,
                });
                if (recovery.shouldRetry) {
                    return await executeFullSync(buildRetryJob(), {
                        force,
                        retryAttempt: retryAttempt + 1,
                        shouldSaveGroup,
                        editGroup,
                        throwOnError,
                        rethrowAckAndReadErrors,
                        onBeforeWrite,
                    });
                }
            }

            if (transport.isGroup) {
                invalidateWriteSnapshot(target);
                consumePendingForceOverwrite(target);
                if (fullResult.status === 409) {
                    toastr.error(t`Group chat changed on server. Reloaded once and save still failed.`, t`Group Chat could not be saved`);
                } else {
                    toastr.error(t`Check the server connection and reload the page to prevent data loss.`, t`Group Chat could not be saved`);
                    console.error('Group chat could not be saved', fullResult);
                }
                return false;
            }

            let serverError = '';
            try {
                const payload = await fullResult.json();
                if (payload && typeof payload.error === 'string') {
                    serverError = payload.error.trim();
                }
            } catch { /* not JSON */ }
            throw new Error(serverError || fullResult.statusText);
        } catch (error) {
            if (rethrowAckAndReadErrors) {
                throw error;
            }
            console.error(error);
            const detail = error?.corrupted
                ? t`Chat data is corrupted. Reload the page to retry.`
                : (!error?.useGenericSaveToast && error?.message ? String(error.message).trim() : '');
            toastr.error(detail || t`Check the server connection and reload the page to prevent data loss.`, t`Chat could not be saved`);
            invalidateWriteSnapshot(target);
            consumePendingForceOverwrite(target);
            if (throwOnError) {
                throw error;
            }
            return false;
        }
    }

    return {
        isJobAuthorized,
        reportUnauthorizedJob,
        executeAppend,
        executePatch,
        executeMetaPatch,
        executeFullSync,
    };
}

/**
 * Executes a single group-chat save attempt with patch -> meta-patch -> full-save
 * fall-through semantics (without request compression) and single-retry 409 recovery.
 * Operates exclusively on the captured context (or current snapshot when called directly
 * without a context) and never borrows live metadata when an explicit context lacks integrity.
 *
 * @param {object} params Group save dependencies and runtime context.
 * @returns {Promise<boolean>} Whether the captured conversation was acknowledged.
 */
export async function executeGroupChatSaveAttempt(params) {
    const {
        groupId,
        shouldSaveGroup,
        force = false,
        retryAttempt = 0,
        context = null,
        groups,
        chat: liveChat,
        chatMetadata,
        getRequestHeaders,
        loadGroupChat,
        editGroup,
        seedChatMetadataSnapshot,
        seedChatMessageSnapshot,
        getChatMetadataSnapshot,
        getChatMessageSnapshot,
        buildChatMetadataPatchOperationsAsync = defaultBuildChatMetadataPatchOperationsAsync,
        buildChatMessagePatchOperations = defaultBuildChatMessagePatchOperations,
        applyIntegrityFromWritePayloadToTarget,
        consumePendingForceOverwrite,
        refreshSnapshotIntegrityFromActiveLive,
        resolveChatWriteConflictForTarget,
        invalidateChatWriteSnapshot,
        isChatTransitionInProgress,
        cloneAsJsonWire = defaultCloneAsJsonWire,
        toastr = globalThis.toastr,
        t,
        fetchImpl = globalThis.fetch,
    } = params;

    const saveContext = context && typeof context === 'object' ? context : null;
    const resolvedGroupId = String(saveContext?.groupId || groupId || '').trim();
    const group = groups.find(x => String(x?.id || '') === resolvedGroupId);

    // Explicit context must carry its own write authority; never borrow live chatMetadata.
    const metadataSnapshot = saveContext
        ? (isPlainObject(saveContext.metadataSnapshot) ? saveContext.metadataSnapshot : {})
        : (isPlainObject(chatMetadata) ? { ...chatMetadata } : {});

    const target = saveContext?.target ?? (group?.chat_id ? { is_group: true, id: group.chat_id } : null);

    const executor = createChatWriteExecutor({
        doFetch: (...args) => fetchImpl(...args),
        getRequestHeaders,
        compressRequest: null,
        getRawMessageSnapshot: getChatMessageSnapshot,
        getRawMetadataSnapshot: getChatMetadataSnapshot,
        rememberMessageSnapshot: seedChatMessageSnapshot,
        rememberMetadataSnapshot: seedChatMetadataSnapshot,
        invalidateWriteSnapshot: invalidateChatWriteSnapshot,
        refreshSnapshotIntegrityFromActiveLive,
        refreshChatWriteSnapshotsFromServer: null,
        applyIntegrityFromWritePayloadToTarget,
        consumePendingForceOverwrite,
        resolveChatWriteConflictForTarget,
        applyOrRefreshConflictSnapshot: null,
        applyServerChatSnapshot: null,
        loadGroupChat,
        buildMessagePatchOperations: buildChatMessagePatchOperations,
        buildMetadataPatchOperationsAsync: buildChatMetadataPatchOperationsAsync,
        cloneAsJsonWire,
        isChatTransitionInProgress,
        isEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b),
        toastr,
        t,
    });

    if (!hasValidIntegrity(metadataSnapshot) && saveContext?.authorized !== true) {
        return executor.reportUnauthorizedJob({ target }, { label: 'Group save' });
    }

    if (!group) {
        if (saveContext?.target) {
            consumePendingForceOverwrite(saveContext.target);
        }
        console.warn('Group not found', resolvedGroupId);
        return false;
    }

    const chatId = saveContext?.target?.id ?? group.chat_id;
    if (!chatId) {
        if (saveContext?.target) {
            consumePendingForceOverwrite(saveContext.target);
        }
        console.warn('Group chat id is empty', resolvedGroupId);
        return false;
    }

    const messagesSnapshotFromContext = Array.isArray(saveContext?.messagesSnapshot);
    const liveMessagesSnapshot = messagesSnapshotFromContext ? saveContext.messagesSnapshot : liveChat;
    // Preserve reference ownership when caller already passed a cloned context snapshot; clone live arrays upfront.
    const messagesSnapshot = messagesSnapshotFromContext
        ? liveMessagesSnapshot
        : (cloneAsJsonWire(liveMessagesSnapshot) ?? liveMessagesSnapshot);

    const job = {
        kind: 'group',
        groupId: resolvedGroupId,
        target: saveContext?.target || { is_group: true, id: chatId },
        metadataSnapshot,
        messagesSnapshot,
        authorized: true,
        ...extractGenerationAckOptions(saveContext),
    };

    return await executor.executeFullSync(job, {
        force,
        retryAttempt,
        shouldSaveGroup,
        editGroup,
        rethrowAckAndReadErrors: true,
        onBeforeWrite: () => {
            group.date_last_chat = Date.now();
        },
    });
}

/**
 * Creates the host-bound solo/group chat persistence controller for incremental
 * append, patch, metadata save, full save, and chat-switch coordination.
 * Does not read `host` properties or query the DOM during construction.
 * @param {object} host Live state accessors and collaborator callbacks.
 */
export function createChatPersistenceController(host) {
    const getChat = () => chat;
    const getChatMetadata = () => chat_metadata;
    const getCharacters = () => characters;
    const getThisChid = () => this_chid;
    const getName2 = () => name2;
    const getIsChatSaving = () => isChatSaving;
    const getActiveChatSaveContext = () => activeChatSaveContext;
    const {
        chatIntegrityStore,
        getSelectedGroup,
        getGroups,
        getCurrentChatId,
        getCharacterName,
        getRequestHeaders,
        cancelDebouncedChatSave = null,
        isChatTransitionInProgress,
        isChatLoadFailed = () => false,
        isChatSavesPaused = () => false,
        resolveChatStateTarget,
        rememberChatMessageSnapshot,
        rememberChatMetadataSnapshot,
        getChatMessageSnapshot,
        refreshSnapshotIntegrityFromActiveLive,
        refreshChatWriteSnapshotsFromServer,
        applyIntegrityFromWritePayloadToTarget,
        invalidateChatWriteSnapshot,
        resolveChatWriteConflictForTarget,
        consumePendingForceOverwrite,
        applyOrRefreshConflictSnapshot,
        applyServerChatSnapshot,
        runSerializedChatWrite,
        saveGroupChat,
        saveTokenCacheDebounced,
        saveItemizedPromptsDebounced,
        compressRequest,
        waitUntilCondition,
        isEqual,
        toastr,
        t,
        cloneAsJsonWire = defaultCloneAsJsonWire,
    } = host;

    const doFetch = (...args) => (host.fetchImpl ?? globalThis.fetch)(...args);

    const executor = createChatWriteExecutor({
        doFetch,
        getRequestHeaders,
        compressRequest,
        getRawMessageSnapshot: (target) => (target ? chatIntegrityStore.getRawMessageSnapshot(target) : null),
        getRawMetadataSnapshot: (target) => (target ? chatIntegrityStore.getRawMetadataSnapshot(target) : null),
        rememberMessageSnapshot: rememberChatMessageSnapshot,
        rememberMetadataSnapshot: rememberChatMetadataSnapshot,
        invalidateWriteSnapshot: invalidateChatWriteSnapshot,
        refreshSnapshotIntegrityFromActiveLive,
        refreshChatWriteSnapshotsFromServer,
        applyIntegrityFromWritePayloadToTarget,
        consumePendingForceOverwrite,
        resolveChatWriteConflictForTarget,
        applyOrRefreshConflictSnapshot,
        applyServerChatSnapshot,
        loadGroupChat: null,
        cloneAsJsonWire,
        isChatTransitionInProgress,
        isEqual,
        toastr,
        t,
    });

    let activeSaveCount = 0;
    let blockingSwitchSaveCount = 0;
    let scopedSaveCount = 0;

    function syncIsChatSaving() {
        setChatSaving(activeSaveCount > 0);
    }

    async function trackChatSaving(task, { context = null } = {}) {
        const isScoped = Boolean(context && typeof context === 'object');
        activeSaveCount += 1;
        if (isScoped) {
            scopedSaveCount += 1;
        } else {
            blockingSwitchSaveCount += 1;
        }
        syncIsChatSaving();
        try {
            return await task();
        } finally {
            activeSaveCount = Math.max(0, activeSaveCount - 1);
            if (isScoped) {
                scopedSaveCount = Math.max(0, scopedSaveCount - 1);
            } else {
                blockingSwitchSaveCount = Math.max(0, blockingSwitchSaveCount - 1);
            }
            syncIsChatSaving();
        }
    }

    function finishActiveChatSaveContext(saveContext) {
        if (!saveContext) {
            return;
        }

        saveTokenCacheDebounced();
        if (saveContext.chatIdSnapshot) {
            saveItemizedPromptsDebounced(saveContext.chatIdSnapshot);
        }
    }

    function shouldBlockChatSwitchWhileSaving() {
        if (!getIsChatSaving()) {
            return false;
        }
        if (blockingSwitchSaveCount > 0) {
            return true;
        }
        return !getActiveChatSaveContext() && scopedSaveCount === 0;
    }

    async function waitForChatSwitchAvailability({ requireCompletedSave = false } = {}) {
        const predicate = requireCompletedSave
            ? () => !getIsChatSaving()
            : () => !shouldBlockChatSwitchWhileSaving();

        try {
            await waitUntilCondition(predicate, debounce_timeout.extended, 10);
            return true;
        } catch {
            console.warn(requireCompletedSave
                ? 'Timeout waiting for chat save to finish before changing chats'
                : 'Timeout waiting for chat to reach a safe switch state');
            toastr.info(
                requireCompletedSave
                    ? t`Please wait until the current chat is fully saved before deleting or replacing it.`
                    : t`Please wait until the chat is saved before changing or closing chats.`,
                t`Your chat is still saving...`,
            );
            return false;
        }
    }

    /**
     * Captures a frozen, self-contained write job from the active live chat state
     * and enforces write authority before enqueueing. Returns `null` when no active
     * target exists or when the chat is in a transition / unloaded state.
     */
    function captureWriteJob({
        withMetadata = undefined,
        chatName = undefined,
        mesId = undefined,
        chatData = undefined,
        withMessages = true,
        ackOptions = null,
        label = 'Save',
        reportRefusal = true,
        throwOnError = false,
        forbidGroupTarget = false,
    } = {}) {
        if (isChatLoadFailed()) {
            console.warn(`[ChatWrite] ${label} skipped: chat load failed.`);
            return { status: 'blocked', job: null };
        }
        if (isChatSavesPaused()) {
            console.warn(`[ChatWrite] ${label} skipped: another character is selected for a moment.`);
            return { status: 'blocked', job: null };
        }

        const activeTarget = resolveChatStateTarget();
        const liveMetadata = getChatMetadata();
        const requestedChatId = typeof chatName === 'string'
            ? chatName.trim()
            : (chatName != null ? String(chatName).trim() : '');

        const metadataPatch = isPlainObject(withMetadata)
            ? (cloneAsJsonWire(withMetadata) ?? withMetadata)
            : {};
        const baseMetadata = isPlainObject(liveMetadata)
            ? (cloneAsJsonWire(liveMetadata) ?? liveMetadata)
            : {};
        const metadataSnapshot = {
            ...baseMetadata,
            ...metadataPatch,
        };

        const hasActiveIntegrity = hasValidIntegrity(liveMetadata);
        const hasExplicitIntegrity = hasValidIntegrity(metadataPatch);

        if (!activeTarget) {
            if (isChatTransitionInProgress()) {
                console.debug(`[ChatWrite] ${label} dropped: chat transition in progress.`);
                return { status: 'dropped', job: null };
            }
            if (
                !requestedChatId
                && !getSelectedGroup()
                && getThisChid() === undefined
                && getName2() === neutralCharacterName
            ) {
                return { status: 'noop', job: null };
            }
            console.debug(`[ChatWrite] ${label} dropped: no active chat target.`);
            return { status: 'dropped', job: null };
        }

        if (forbidGroupTarget && activeTarget.is_group) {
            consumePendingForceOverwrite(activeTarget);
            toastr.error(t`Operation was aborted to prevent data corruption.`, t`saveChat called for a group chat`);
            throw new Error('saveChat called for a group chat');
        }

        const sourceMessages = Array.isArray(chatData) ? chatData : getChat();
        const endIndex = resolveMessageSliceEnd(sourceMessages, mesId);
        const slicedMessages = sourceMessages.slice(0, endIndex);
        const messagesSnapshot = withMessages
            ? (cloneAsJsonWire(slicedMessages) ?? slicedMessages)
            : null;
        const chatIdSnapshot = requestedChatId || String(getCurrentChatId() || '').trim() || null;
        const ackMeta = extractGenerationAckOptions(ackOptions);

        let job;
        let isDifferentTargetFile = false;

        if (activeTarget.is_group) {
            const groupId = String(getSelectedGroup() || '').trim();
            const group = getGroups().find(x => String(x?.id || '') === groupId);
            if (!groupId || !group?.chat_id) {
                return { status: 'dropped', job: null };
            }

            job = {
                kind: 'group',
                target: activeTarget,
                groupId,
                chatIdSnapshot,
                metadataSnapshot,
                messagesSnapshot,
                ...ackMeta,
            };
        } else {
            const liveCharacters = getCharacters();
            const characterId = getThisChid();
            const avatarUrl = String(activeTarget.avatar_url || '').trim();
            const fileName = requestedChatId || String(activeTarget.file_name || '').trim();
            const charName = String(activeTarget.char_name || getCharacterName(liveCharacters[characterId]) || '').trim();
            if (characterId === undefined || !avatarUrl || !fileName || !charName) {
                return { status: 'dropped', job: null };
            }

            const target = { is_group: false, avatar_url: avatarUrl, file_name: fileName, char_name: charName };
            isDifferentTargetFile = !chatIntegrityStore.isActiveTarget(target);
            if (isDifferentTargetFile && !Object.hasOwn(metadataPatch, 'integrity')) {
                const targetSnapshotIntegrity = chatIntegrityStore.getMetadataSnapshot(target)?.integrity;
                if (typeof targetSnapshotIntegrity === 'string' && targetSnapshotIntegrity.trim()) {
                    metadataSnapshot.integrity = targetSnapshotIntegrity.trim();
                } else {
                    delete metadataSnapshot.integrity;
                }
            }

            job = {
                kind: 'character',
                target,
                characterId,
                avatarUrl,
                fileName,
                charName,
                chatIdSnapshot,
                metadataSnapshot,
                messagesSnapshot,
                ...ackMeta,
            };
        }

        const isAuthorized = hasValidIntegrity(job.metadataSnapshot)
            || (isDifferentTargetFile && (hasActiveIntegrity || hasExplicitIntegrity));

        if (!isAuthorized) {
            if (reportRefusal) {
                executor.reportUnauthorizedJob(job, { label, throwOnError });
            } else if (job.target) {
                consumePendingForceOverwrite(job.target);
            }
            return { status: 'refused', job: null };
        }

        job.authorized = true;
        return { status: 'ok', job };
    }

    function buildActiveChatSaveContext({ withMetadata = undefined, chatName = undefined, mesId = undefined, chatData = undefined, withMessages = true } = {}) {
        const captured = captureWriteJob({
            withMetadata,
            chatName,
            mesId,
            chatData,
            withMessages,
            reportRefusal: false,
        });
        return captured.status === 'ok' ? captured.job : null;
    }

    function markSoloLastChatTimestamp(job) {
        const liveCharacters = getCharacters();
        const characterId = job?.characterId !== undefined ? job.characterId : getThisChid();
        if (characterId !== undefined && liveCharacters[characterId]) {
            liveCharacters[characterId].date_last_chat = Date.now();
        }
    }

    async function appendChatMessages(messages, retryCount = 0, options = {}) {
        if (!Array.isArray(messages) || messages.length === 0) {
            return true;
        }
        const hasExplicitAtIndex = options !== null && typeof options === 'object' && options.atIndex !== undefined;
        if (hasExplicitAtIndex && (!Number.isInteger(options.atIndex) || options.atIndex < 0)) {
            return false;
        }
        const atIndex = hasExplicitAtIndex ? options.atIndex : undefined;
        const queuedMessages = cloneAsJsonWire(messages) ?? messages;
        const captured = captureWriteJob({
            withMessages: false,
            ackOptions: options,
            label: 'Append',
        });
        if (captured.status === 'noop') {
            return true;
        }
        if (captured.status !== 'ok') {
            return false;
        }
        return await trackChatSaving(() => runSerializedChatWrite(
            () => executor.executeAppend(captured.job, queuedMessages, retryCount, atIndex),
        ));
    }

    async function patchChatMessages(operations, retryCount = 0, options = {}) {
        const normalizedOperations = Array.isArray(operations)
            ? operations
            : (operations && typeof operations === 'object' ? [operations] : []);
        if (normalizedOperations.length === 0) {
            return true;
        }
        const queuedOperations = cloneAsJsonWire(normalizedOperations) ?? normalizedOperations;
        const captured = captureWriteJob({
            withMessages: false,
            ackOptions: options,
            label: 'Patch',
        });
        if (captured.status === 'noop') {
            return true;
        }
        if (captured.status !== 'ok') {
            return false;
        }
        return await trackChatSaving(() => runSerializedChatWrite(
            () => executor.executePatch(captured.job, queuedOperations, retryCount),
        ));
    }

    async function saveChatMetadataForContext(withMetadata, retryCount, context) {
        if (isChatLoadFailed()) {
            return false;
        }
        if (!context || typeof context !== 'object' || !executor.isJobAuthorized(context)) {
            return executor.reportUnauthorizedJob(context, { label: 'Metadata save' });
        }
        if (context.kind !== 'group') {
            return await executor.executeMetaPatch(context, retryCount);
        }
        // A metadata-only acknowledgement cannot establish unsaved group messages.
        if (Array.isArray(getChatMessageSnapshot(context.target))) {
            const saved = await executor.executeMetaPatch(context, retryCount);
            if (saved) {
                return true;
            }
        }
        return Boolean(await saveGroupChat(context.groupId, true, false, 0, { ...context, skipSerialization: true }));
    }

    async function saveChatMetadata(withMetadata = undefined, retryCount = 0) {
        const metadataPatch = cloneAsJsonWire(withMetadata) ?? withMetadata;
        const captured = captureWriteJob({
            withMetadata: metadataPatch,
            withMessages: Boolean(getSelectedGroup()),
            label: 'Metadata save',
        });
        if (captured.status === 'noop') {
            return true;
        }
        if (captured.status !== 'ok') {
            return false;
        }
        return await trackChatSaving(() => runSerializedChatWrite(
            () => saveChatMetadataForContext(metadataPatch, retryCount, captured.job),
        ));
    }

    async function saveChatInternal(...rawArgs) {
        if (isChatLoadFailed()) {
            return false;
        }
        const {
            chatName,
            withMetadata,
            mesId,
            force,
            chatData,
            _retryAttempt,
            throwOnError,
            _context,
        } = normalizeSaveChatOptions(rawArgs);

        let job = null;
        if (_context && typeof _context === 'object') {
            if (_context.target?.is_group) {
                consumePendingForceOverwrite(_context.target);
                toastr.error(t`Operation was aborted to prevent data corruption.`, t`saveChat called for a group chat`);
                throw new Error('saveChat called for a group chat');
            }
            job = _context;
        } else {
            const captured = captureWriteJob({
                withMetadata,
                chatName,
                mesId,
                chatData,
                withMessages: true,
                label: 'Save',
                reportRefusal: true,
                throwOnError,
                forbidGroupTarget: true,
            });
            if (captured.status === 'noop') {
                return true;
            }
            if (captured.status !== 'ok') {
                return false;
            }
            job = captured.job;
        }

        return await executor.executeFullSync(job, {
            force,
            retryAttempt: _retryAttempt,
            throwOnError,
            onBeforeWrite: () => markSoloLastChatTimestamp(job),
        });
    }

    async function saveChat(...rawArgs) {
        if (isChatLoadFailed()) {
            return false;
        }
        const normalized = normalizeSaveChatOptions(rawArgs);
        let job = null;
        if (normalized._context && typeof normalized._context === 'object') {
            if (normalized._context.target?.is_group) {
                consumePendingForceOverwrite(normalized._context.target);
                toastr.error(t`Operation was aborted to prevent data corruption.`, t`saveChat called for a group chat`);
                throw new Error('saveChat called for a group chat');
            }
            job = normalized._context;
        } else {
            const captured = captureWriteJob({
                withMetadata: normalized.withMetadata,
                chatName: normalized.chatName,
                mesId: normalized.mesId,
                chatData: normalized.chatData,
                withMessages: true,
                label: 'Save',
                reportRefusal: true,
                throwOnError: normalized.throwOnError,
                forbidGroupTarget: true,
            });
            if (captured.status === 'noop') {
                return true;
            }
            if (captured.status !== 'ok') {
                return false;
            }
            job = captured.job;
        }

        return await trackChatSaving(() => runSerializedChatWrite(() => executor.executeFullSync(job, {
            force: normalized.force,
            retryAttempt: normalized._retryAttempt,
            throwOnError: normalized.throwOnError,
            onBeforeWrite: () => markSoloLastChatTimestamp(job),
        })));
    }

    async function saveMetadata(options = {}) {
        const withMetadata = (options && typeof options === 'object') ? options.withMetadata : undefined;
        const throwOnError = Boolean(options && typeof options === 'object' && options.throwOnError);

        try {
            // Capture full messages upfront so a solo metadata-patch failure can safely fall back to full save.
            const captured = captureWriteJob({
                withMetadata,
                withMessages: true,
                label: 'Metadata save',
                reportRefusal: true,
                throwOnError,
            });
            if (captured.status === 'noop') {
                return true;
            }
            if (captured.status !== 'ok') {
                return false;
            }
            const saveContext = captured.job;

            return await trackChatSaving(() => runSerializedChatWrite(async () => {
                setActiveChatSaveContext?.(saveContext);
                try {
                    const saved = await saveChatMetadataForContext(withMetadata, 0, saveContext);
                    let finalSaved = Boolean(saved);
                    if (!finalSaved) {
                        if (saveContext.kind === 'group') {
                            if (throwOnError) {
                                throw new Error(t`Group chat metadata could not be saved.`);
                            }
                        } else {
                            finalSaved = await executor.executeFullSync(saveContext, {
                                throwOnError,
                                onBeforeWrite: () => markSoloLastChatTimestamp(saveContext),
                            });
                        }
                    }

                    if (finalSaved) {
                        finishActiveChatSaveContext(saveContext);
                    }
                    return finalSaved;
                } finally {
                    if (getActiveChatSaveContext?.() === saveContext) {
                        setActiveChatSaveContext?.(null);
                    }
                }
            }), { context: saveContext });
        } catch (error) {
            console.error('Error saving chat metadata', error);
            if (error?.exhaustedConflict) {
                toastr.error(
                    String(error.message || '').trim() || t`Check the server connection and reload the page to prevent data loss.`,
                    t`Chat could not be saved`,
                );
            }
            if (throwOnError) {
                throw error;
            }
            return false;
        }
    }

    async function saveCapturedChatContext(saveContext) {
        if (isChatLoadFailed()) {
            return false;
        }
        if (!saveContext || typeof saveContext !== 'object' || !executor.isJobAuthorized(saveContext)) {
            return executor.reportUnauthorizedJob(saveContext, { label: 'Save' });
        }

        try {
            return await trackChatSaving(() => runSerializedChatWrite(async () => {
                setActiveChatSaveContext?.(saveContext);
                try {
                    let saved = false;
                    if (saveContext.kind === 'group') {
                        saved = Boolean(await saveGroupChat(saveContext.groupId, true, false, 0, { ...saveContext, skipSerialization: true }));
                    } else {
                        saved = await executor.executeFullSync(saveContext, {
                            onBeforeWrite: () => markSoloLastChatTimestamp(saveContext),
                        });
                    }

                    if (saved) {
                        finishActiveChatSaveContext(saveContext);
                    }
                    return saved;
                } finally {
                    if (getActiveChatSaveContext?.() === saveContext) {
                        setActiveChatSaveContext?.(null);
                    }
                }
            }), { context: saveContext });
        } catch (error) {
            console.error('Error saving chat', error);
            const detail = error?.message ? String(error.message).trim() : '';
            toastr.error(
                detail || t`Check the server connection and reload the page to prevent data loss.`,
                t`Chat could not be saved`,
            );
            return false;
        }
    }

    async function saveChatConditional(options = {}) {
        try {
            cancelDebouncedChatSave?.();
            const captured = captureWriteJob({
                withMessages: true,
                ackOptions: options,
                label: 'Save',
                reportRefusal: true,
            });
            if (captured.status === 'noop') {
                return true;
            }
            if (captured.status !== 'ok') {
                return false;
            }
            return await saveCapturedChatContext(captured.job);
        } catch (error) {
            console.error('Error saving chat', error);
            const detail = error?.message ? String(error.message).trim() : '';
            toastr.error(
                detail || t`Check the server connection and reload the page to prevent data loss.`,
                t`Chat could not be saved`,
            );
            return false;
        }
    }

    return {
        appendChatMessages,
        patchChatMessages,
        saveChatMetadata,
        saveChatMetadataForContext,
        saveChat,
        saveChatInternal,
        saveMetadata,
        saveChatConditional,
        saveCapturedChatContext,
        trackChatSaving,
        shouldBlockChatSwitchWhileSaving,
        waitForChatSwitchAvailability,
        buildActiveChatSaveContext,
        finishActiveChatSaveContext,
    };
}
