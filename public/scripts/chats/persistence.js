// SPDX-License-Identifier: AGPL-3.0-or-later

import { debounce_timeout } from '../constants.js';
import {
    isPlainObject,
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
} from './state-client.js';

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

function buildLukerGenerationAckPayload(context) {
    const rawId = typeof context?.lukerGenerationId === 'string'
        ? context.lukerGenerationId.trim()
        : '';
    const rawIds = Array.isArray(context?.lukerGenerationIds)
        ? context.lukerGenerationIds
            .map(id => (typeof id === 'string' ? id.trim() : ''))
            .filter(Boolean)
        : [];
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
 * Executes a single group-chat save attempt with patch -> meta-patch -> full-save
 * fall-through semantics (without request compression) and single-retry 409 recovery.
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
        chat,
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

    const metadataSnapshot = context?.metadataSnapshot ?? { ...chatMetadata };
    // Only metadata captured after a validated load authorizes this write.
    // A missing token must never bypass the server's integrity check.
    if (!metadataSnapshot.integrity) {
        if (isChatTransitionInProgress()) {
            console.debug('[ChatWrite] Group save dropped: chat transition in progress.');
            return false;
        }
        const resolvedGroupId = String(context?.groupId || groupId || '').trim();
        const group = groups.find(x => String(x?.id || '') === resolvedGroupId);
        if (!group || !group.chat_id) {
            console.debug('[ChatWrite] Group save dropped: no active group chat target.');
            return false;
        }
        consumePendingForceOverwrite(context?.target ?? { is_group: true, id: group.chat_id });
        console.error('[ChatWrite] Group save refused: chat not fully loaded (integrity missing).');
        toastr.error(
            t`Refusing to save: chat is not fully loaded. Reload the page to prevent data loss.`,
            t`Chat save aborted`,
            { timeOut: 15000, preventDuplicates: true },
        );
        return false;
    }

    const saveContext = context && typeof context === 'object' ? context : null;
    const resolvedGroupId = String(saveContext?.groupId || groupId || '').trim();
    const group = groups.find(x => String(x?.id || '') === resolvedGroupId);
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
    group.date_last_chat = Date.now();
    const messagesSnapshotFromContext = Array.isArray(saveContext?.messagesSnapshot);
    const liveMessagesSnapshot = messagesSnapshotFromContext
        ? saveContext.messagesSnapshot
        : chat;
    // Freeze a stable deep clone before any await: third-party plugins mutate chat[i] in place
    // during the network round-trip, and a live reference would let those mutations leak into the
    // snapshot via the post-success seed — producing test/N guards on the next write that BE has
    // no chance of matching. Retry callers already pass a cloned snapshot through saveContext.
    const messagesSnapshot = messagesSnapshotFromContext
        ? liveMessagesSnapshot
        : (cloneAsJsonWire(liveMessagesSnapshot) ?? liveMessagesSnapshot);
    /** @type {ChatHeader} */
    const chatHeader = {
        chat_metadata: { ...metadataSnapshot },
        user_name: 'unused',
        character_name: 'unused',
    };
    const target = saveContext?.target || { is_group: true, id: chatId };
    // Consume the force-overwrite marker set by a prior 409 recovery so this
    // save carries force:true — the server skips its integrity check and
    // accepts the overwrite. Consumed once per save; the recursive retry below
    // re-runs executeGroupChatSaveAttempt which consumes its own marker if a
    // fresh 409 sets one.
    const forceRecovery = consumePendingForceOverwrite(target);
    const effectiveForce = force || Boolean(forceRecovery);
    const previousMessages = getChatMessageSnapshot(target);
    let response = null;
    /** @type {{endpoint: string, opSummary: string|null} | null} */
    let requestSummary = null;

    const lukerAckPayload = buildLukerGenerationAckPayload(saveContext);

    if (!effectiveForce && Array.isArray(previousMessages)) {
        const operations = await buildChatMessagePatchOperations(previousMessages, messagesSnapshot, {
            nextIsWireForm: true,
            previousIsWireForm: true,
        });
        if (operations.length > 0) {
            // Pull live integrity in case a concurrent save advanced it after saveContext was captured.
            refreshSnapshotIntegrityFromActiveLive(target, metadataSnapshot);
            requestSummary = { endpoint: 'chats/group/patch', opSummary: formatPatchOpPreview(operations) };
            // Commit the snapshot to the projected post-patch state BEFORE the fetch so the
            // snapshot reflects what BE will hold once it applies our ops, not whatever chat[]
            // has been mutated into by plugins while we await.
            seedChatMessageSnapshot(target, messagesSnapshot, { takeOwnership: true });
            const patchExpectedCount = hasTopLevelMessageAddOp(operations)
                ? { expected_message_count: previousMessages.length }
                : {};
            response = await fetchImpl('/api/chats/group/patch', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    id: chatId,
                    operations,
                    chat_metadata: { ...metadataSnapshot },
                    integrity: metadataSnapshot?.integrity,
                    force: effectiveForce,
                    ...patchExpectedCount,
                    ...lukerAckPayload,
                }),
            });
        } else {
            const previousMetadata = getChatMetadataSnapshot(target);
            const metadataOperations = await buildChatMetadataPatchOperationsAsync(previousMetadata, metadataSnapshot);
            if (metadataOperations.length === 0) {
                refreshSnapshotIntegrityFromActiveLive(target, metadataSnapshot);
                response = { ok: true };
            } else {
                refreshSnapshotIntegrityFromActiveLive(target, metadataSnapshot);
                requestSummary = { endpoint: 'chats/group/meta/patch', opSummary: formatPatchOpPreview(metadataOperations) };
                response = await fetchImpl('/api/chats/group/meta/patch', {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({
                        id: chatId,
                        operations: metadataOperations,
                        integrity: metadataSnapshot?.integrity,
                        force: effectiveForce,
                    }),
                });
            }
        }
    }

    if (!response || (!response.ok && response.status !== 409)) {
        // Refresh + rebuild chatHeader so the embedded chat_metadata.integrity
        // (which trySaveChat reads from chatData[0]) matches the live token.
        refreshSnapshotIntegrityFromActiveLive(target, metadataSnapshot);
        chatHeader.chat_metadata = { ...metadataSnapshot };
        requestSummary = {
            endpoint: 'chats/group/save (full)',
            opSummary: `full ${Array.isArray(messagesSnapshot) ? messagesSnapshot.length : 0} msgs`,
        };
        // Same pre-await commit as the patch path: snapshot must represent what we are sending,
        // not whatever chat[] looks like after plugins mutate it during the round-trip.
        seedChatMessageSnapshot(target, messagesSnapshot, { takeOwnership: true });
        response = await fetchImpl('/api/chats/group/save', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({
                id: chatId,
                chat: [chatHeader, ...messagesSnapshot],
                force: effectiveForce,
                ...lukerAckPayload,
            }),
        });
    }

    if (response.ok && requestSummary) {
        const payload = await validateChatWriteAcknowledgement(response);
        applyIntegrityFromWritePayloadToTarget(payload, target, metadataSnapshot);
    }

    if (!response.ok) {
        const conflictSnapshot = { attempted: false, snapshot: null, error: null, corrupted: false };
        const conflictResolution = !effectiveForce
            ? await resolveChatWriteConflictForTarget(response, target, metadataSnapshot, retryAttempt, {
                endpoint: requestSummary?.endpoint ?? 'group save',
                opSummary: requestSummary?.opSummary ?? null,
                sentIntegrity: metadataSnapshot?.integrity,
                onServerSnapshot: (result) => {
                    conflictSnapshot.attempted = true;
                    conflictSnapshot.snapshot = result?.snapshot ?? null;
                    conflictSnapshot.error = result?.error ?? null;
                    conflictSnapshot.corrupted = Boolean(result?.corrupted);
                },
            })
            : 'none';
        if (conflictResolution !== 'none') {
            if (conflictResolution === 'integrity' || conflictResolution === 'snapshot') {
                // Reuse the single /api/chats/group/get result fetched during conflict
                // diagnostics; rethrow read failures to abort the retry rather than
                // overwriting concurrent server edits.
                let serverSnapshot = null;
                if (conflictSnapshot.attempted) {
                    if (conflictSnapshot.error) {
                        throw conflictSnapshot.error;
                    }
                    serverSnapshot = conflictSnapshot.snapshot;
                } else if (conflictResolution === 'integrity') {
                    const loaded = await loadGroupChat(chatId);
                    if (loaded.length === 0) {
                        serverSnapshot = { metadata: {}, messages: [], existsOnServer: false };
                    } else {
                        const rawMeta = loaded[0]?.chat_metadata;
                        const loadedMetadata = (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta))
                            ? rawMeta
                            : {};
                        const loadedMessages = Object.hasOwn(loaded[0] ?? {}, 'chat_metadata') ? loaded.slice(1) : loaded;
                        serverSnapshot = { metadata: loadedMetadata, messages: loadedMessages, existsOnServer: true };
                    }
                }
                if (serverSnapshot) {
                    if (serverSnapshot.existsOnServer === false) {
                        invalidateChatWriteSnapshot(target);
                    } else {
                        seedChatMetadataSnapshot(target, serverSnapshot.metadata);
                        seedChatMessageSnapshot(target, serverSnapshot.messages);
                        applyIntegrityFromWritePayloadToTarget(serverSnapshot.metadata, target, metadataSnapshot);
                    }
                }
            }
            return await executeGroupChatSaveAttempt({
                ...params,
                groupId: resolvedGroupId,
                retryAttempt: retryAttempt + 1,
                context: {
                    ...(saveContext ?? {}),
                    target,
                    groupId: resolvedGroupId,
                    metadataSnapshot,
                    messagesSnapshot,
                },
            });
        }

        if (response.status !== 409) {
            // Optimistic snapshot commit + non-409 failure: force=true skips the resolver,
            // so invalidate explicitly here so the next save re-syncs from BE truth.
            invalidateChatWriteSnapshot(target);
            consumePendingForceOverwrite(target);
            toastr.error(t`Check the server connection and reload the page to prevent data loss.`, t`Group Chat could not be saved`);
            console.error('Group chat could not be saved', response);
            return false;
        }
        // 409 + resolver returned 'none' (retryAttempt > 0): the resolver's
        // early-return doesn't invalidate, but the optimistic commit is stale.
        invalidateChatWriteSnapshot(target);
        consumePendingForceOverwrite(target);
        toastr.error(t`Group chat changed on server. Reloaded once and save still failed.`, t`Group Chat could not be saved`);
        return false;
    }

    seedChatMetadataSnapshot(target, metadataSnapshot);
    // Snapshot already committed optimistically before each fetch above.

    if (shouldSaveGroup) {
        await editGroup(resolvedGroupId, false, false);
    }
    return true;
}

/**
 * Creates the host-bound solo/group chat persistence controller for incremental
 * append, patch, metadata save, full save, and chat-switch coordination.
 * @param {object} host Live state accessors and collaborator callbacks.
 */
export function createChatPersistenceController(host) {
    const getChat = () => chat;
    const getChatMetadata = () => chat_metadata;
    const getCharacters = () => characters;
    const getThisChid = () => this_chid;
    const getName2 = () => name2;
    const getIsChatSaving = () => isChatSaving;
    const setIsChatSaving = setChatSaving;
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

    let activeSaveCount = 0;
    let unscopedSaveCount = 0;
    const activeScopedContexts = new Set();

    function syncIsChatSaving() {
        if (typeof setIsChatSaving === 'function') {
            setIsChatSaving(activeSaveCount > 0);
        }
    }

    async function trackChatSaving(task, { context = null } = {}) {
        const contextToken = (context && typeof context === 'object') ? { context } : null;
        activeSaveCount += 1;
        if (contextToken) {
            activeScopedContexts.add(contextToken);
        } else {
            unscopedSaveCount += 1;
        }
        syncIsChatSaving();
        try {
            return await task();
        } finally {
            activeSaveCount = Math.max(0, activeSaveCount - 1);
            if (contextToken) {
                activeScopedContexts.delete(contextToken);
            } else {
                unscopedSaveCount = Math.max(0, unscopedSaveCount - 1);
            }
            syncIsChatSaving();
        }
    }

    /**
     * Appends new chat messages to server-side chat storage.
     * Falls back to legacy full-save callers when this returns false.
     * @param {ChatMessage[]} messages Messages to append.
     * @returns {Promise<boolean>} True on successful append.
     */
    async function appendChatMessagesInternal(messages, retryCount = 0, context = null) {
        if (!Array.isArray(messages) || messages.length === 0) {
            return true;
        }

        // Data-loss guard: refuse to append when chat is not fully loaded (see
        // saveChatInternal for full rationale). appendChatMessagesInternal returns
        // boolean; return false so the caller's saveChatConditional fallback also
        // trips the guard in saveChatInternal instead of full-saving an empty body.
        // Without a resolvable save target there is nothing to overwrite, so drop
        // the write silently instead of raising a data-loss alert.
        const metadata = context?.metadataSnapshot ?? cloneAsJsonWire(getChatMetadata());
        if (!metadata?.integrity) {
            if (isChatTransitionInProgress()) {
                console.debug('[ChatWrite] Append dropped: chat transition in progress.');
                return false;
            }
            if (!resolveChatStateTarget()) {
                console.debug('[ChatWrite] Append dropped: no active chat target.');
                return false;
            }
            console.error('[ChatWrite] Append refused: chat not fully loaded (integrity missing).');
            toastr.error(
                t`Refusing to save: chat is not fully loaded. Reload the page to prevent data loss.`,
                t`Chat save aborted`,
                { timeOut: 15000, preventDuplicates: true },
            );
            return false;
        }

        /** @type {ReturnType<typeof resolveChatStateTarget> | null} */
        let target = null;
        try {
            target = context?.target ?? resolveChatStateTarget();
            const generationIds = summarizeLukerGenerationIdsForMessages(messages);

            // Optimistic snapshot commit: set BEFORE the fetch to what BE state will
            // be once it applies our append. `chat[]` is irrelevant here — only the
            // bytes we hand to BE matter.
            const previousMessages = target ? chatIntegrityStore.getRawMessageSnapshot(target) : null;
            // An unacknowledged group initialization needs the caller's complete
            // save, not an append that would omit its displayed greeting.
            if (target?.is_group && !Array.isArray(previousMessages)) {
                return false;
            }
            const appendAnchorPayload = Array.isArray(previousMessages)
                ? {
                    expected_message_count: previousMessages.length,
                    expected_tail_message: previousMessages.length > 0 ? previousMessages[previousMessages.length - 1] : null,
                }
                : {};
            if (Array.isArray(previousMessages) && target) {
                // rememberChatMessageSnapshot deep-clones internally, so spreading
                // raw references is safe here — they get frozen on `.set`.
                rememberChatMessageSnapshot(target, [...previousMessages, ...messages]);
            }

            const lukerAckPayload = buildLukerGenerationAckPayload(context);

            if (target?.is_group) {
                const groupChatId = target.id;
                refreshSnapshotIntegrityFromActiveLive(target, metadata);
                const response = await doFetch('/api/chats/group/append', {
                    method: 'POST',
                    cache: 'no-cache',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({
                        id: groupChatId,
                        messages: messages,
                        chat_metadata: { ...metadata },
                        integrity: metadata.integrity,
                        ...appendAnchorPayload,
                        ...lukerAckPayload,
                    }),
                });

                if (response.ok) {
                    const payload = await response.json().catch(() => null);
                    const ack = validateChatWriteAckPayload(payload, { requireAppended: true });
                    if (!ack.valid) {
                        // Truncated or malformed 200 body: do not misinterpret as server dedup
                        // and trigger a full snapshot fetch; drop optimistic snapshot so caller falls back.
                        invalidateChatWriteSnapshot(target);
                        return false;
                    }
                    const appendedCount = ack.appended;
                    const skippedCount = Number(payload?.skipped || 0);
                    console.debug('[ChatWrite]', {
                        phase: 'append_result',
                        target: { kind: 'group', id: String(groupChatId) },
                        generation_ids: generationIds,
                        appended: appendedCount,
                        skipped: skippedCount,
                        matched_existing_generation_id: Boolean(payload?.matched_existing_generation_id),
                    });
                    if (appendedCount < messages.length) {
                        // BE dedup happened: refresh from server truth to realign snapshots
                        // before the next write builds diffs against phantom entries.
                        const refreshed = await refreshChatWriteSnapshotsFromServer(target);
                        if (!refreshed) {
                            invalidateChatWriteSnapshot(target);
                            return false;
                        }
                        return Boolean(isEqual(refreshed.messages, context.messagesSnapshot));
                    }
                    if (typeof payload.integrity !== 'string' || !payload.integrity.trim()) {
                        invalidateChatWriteSnapshot(target);
                        return false;
                    }
                    applyIntegrityFromWritePayloadToTarget(payload, target, metadata);
                    return true;
                }
                // Any 409 surfaces via resolveChatWriteConflictForTarget; returning false lets
                // the caller's saveChatConditional fallback do a full save.
                await resolveChatWriteConflictForTarget(response, target, metadata, retryCount, {
                    endpoint: 'chats/group/append',
                    opSummary: summarizeAppendedMessages(messages),
                    sentIntegrity: metadata.integrity,
                });
                return false;
            }

            const characters = getCharacters();
            const thisChid = getThisChid();
            const fileName = String(target?.file_name || context?.fileName || characters[thisChid]?.chat || '').trim();
            const avatar = String(target?.avatar_url || context?.avatarUrl || characters[thisChid]?.avatar || '').trim();
            const charName = String(target?.char_name || context?.charName || getCharacterName(characters[thisChid]) || '').trim();

            if (!fileName || !avatar || !charName) {
                return false;
            }

            const response = await doFetch('/api/chats/append', {
                method: 'POST',
                cache: 'no-cache',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    ch_name: charName,
                    file_name: fileName,
                    messages: messages,
                    avatar_url: avatar,
                    chat_metadata: { ...metadata },
                    integrity: metadata.integrity,
                    ...appendAnchorPayload,
                    ...lukerAckPayload,
                }),
            });

            if (response.ok) {
                const payload = await response.json().catch(() => null);
                const ack = validateChatWriteAckPayload(payload, { requireAppended: true });
                if (!ack.valid) {
                    // Truncated or malformed 200 body: drop optimistic snapshot so caller falls back.
                    invalidateChatWriteSnapshot(target);
                    return false;
                }
                const appendedCount = ack.appended;
                const skippedCount = Number(payload?.skipped || 0);
                console.debug('[ChatWrite]', {
                    phase: 'append_result',
                    target: { kind: 'character', avatar_url: String(avatar), file_name: String(fileName) },
                    generation_ids: generationIds,
                    appended: appendedCount,
                    skipped: skippedCount,
                    matched_existing_generation_id: Boolean(payload?.matched_existing_generation_id),
                });
                if (appendedCount < messages.length) {
                    const refreshed = await refreshChatWriteSnapshotsFromServer(target);
                    if (!refreshed) {
                        // Drop the optimistic snapshot on refresh failure so the caller's
                        // fallback does not compute an empty diff and skip persistence.
                        invalidateChatWriteSnapshot(target);
                        return false;
                    }
                    return Boolean(isEqual(refreshed.messages, getChat()));
                }
                if (typeof payload.integrity !== 'string' || !payload.integrity.trim()) {
                    invalidateChatWriteSnapshot(target);
                    return false;
                }
                applyIntegrityFromWritePayloadToTarget(payload, target, metadata);
                return true;
            }
            await resolveChatWriteConflictForTarget(response, target, metadata, retryCount, {
                endpoint: 'chats/append',
                opSummary: summarizeAppendedMessages(messages),
                sentIntegrity: metadata.integrity,
            });
            return false;
        } catch (error) {
            console.warn('Incremental chat append failed', error);
            if (target) {
                invalidateChatWriteSnapshot(target);
            }
            return false;
        }
    }

    async function appendChatMessages(messages, retryCount = 0, options = {}) {
        const queuedMessages = cloneAsJsonWire(messages) ?? messages;
        const lukerGenerationId = (options && typeof options === 'object' && typeof options.lukerGenerationId === 'string')
            ? options.lukerGenerationId.trim()
            : '';
        const lukerGenerationIds = (options && typeof options === 'object' && Array.isArray(options.lukerGenerationIds))
            ? options.lukerGenerationIds.map(id => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)
            : [];
        const selectedGroup = getSelectedGroup();
        const baseContext = buildActiveChatSaveContext({ withMessages: false });
        if (selectedGroup && !baseContext) return false;
        const hasAckMeta = Boolean(lukerGenerationId || lukerGenerationIds.length > 0);
        const context = hasAckMeta
            ? {
                ...(baseContext || {}),
                ...(lukerGenerationId ? { lukerGenerationId } : {}),
                ...(lukerGenerationIds.length > 0 ? { lukerGenerationIds } : {}),
            }
            : baseContext;
        return await trackChatSaving(() => runSerializedChatWrite(() => appendChatMessagesInternal(queuedMessages, retryCount, context)));
    }

    /**
     * Applies incremental patch operations to chat messages on server-side chat storage.
     * Falls back to legacy full-save callers when this returns false.
     * @param {object[]|object} operations Patch operations (single op or op array).
     * @returns {Promise<boolean>} True on successful patch.
     */
    async function patchChatMessagesInternal(operations, retryCount = 0, context = null) {
        const normalizedOperations = Array.isArray(operations)
            ? operations
            : (operations && typeof operations === 'object' ? [operations] : []);

        if (normalizedOperations.length === 0) {
            return true;
        }

        const metadata = context?.metadataSnapshot ?? cloneAsJsonWire(getChatMetadata());
        if (!metadata?.integrity) {
            if (isChatTransitionInProgress()) {
                console.debug('[ChatWrite] Patch dropped: chat transition in progress.');
                return false;
            }
            if (!resolveChatStateTarget()) {
                console.debug('[ChatWrite] Patch dropped: no active chat target.');
                return false;
            }
            console.error('[ChatWrite] Patch refused: chat not fully loaded (integrity missing).');
            toastr.error(
                t`Refusing to save: chat is not fully loaded. Reload the page to prevent data loss.`,
                t`Chat save aborted`,
                { timeOut: 15000, preventDuplicates: true },
            );
            return false;
        }

        /** @type {ReturnType<typeof resolveChatStateTarget> | null} */
        let target = null;
        try {
            target = context?.target ?? resolveChatStateTarget();
            const previousMessages = target ? chatIntegrityStore.getRawMessageSnapshot(target) : null;
            const guardedOperations = attachChatMessagePatchTests(previousMessages, normalizedOperations);

            if (Array.isArray(previousMessages) && target) {
                try {
                    const patchResult = applyJsonPatch(previousMessages, normalizedOperations, false, false);
                    if (Array.isArray(patchResult?.newDocument)) {
                        rememberChatMessageSnapshot(target, patchResult.newDocument);
                    }
                } catch (error) {
                    console.debug('[ChatWrite] optimistic snapshot simulation failed', error);
                }
            }

            const lukerAckPayload = buildLukerGenerationAckPayload(context);

            const patchExpectedCount = Array.isArray(previousMessages) && hasTopLevelMessageAddOp(guardedOperations)
                ? { expected_message_count: previousMessages.length }
                : {};

            if (target?.is_group) {
                const groupChatId = target.id;
                refreshSnapshotIntegrityFromActiveLive(target, metadata);
                const sentMetadata = { ...metadata };
                const response = await doFetch('/api/chats/group/patch', {
                    method: 'POST',
                    cache: 'no-cache',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({
                        id: groupChatId,
                        operations: guardedOperations,
                        chat_metadata: sentMetadata,
                        integrity: sentMetadata.integrity,
                        ...patchExpectedCount,
                        ...lukerAckPayload,
                    }),
                });

                if (response.ok) {
                    const payload = await response.json().catch(() => null);
                    if (!validateChatWriteAckPayload(payload).valid) {
                        invalidateChatWriteSnapshot(target);
                        return false;
                    }
                    applyIntegrityFromWritePayloadToTarget(payload, target, metadata);
                    const previousMetadata = chatIntegrityStore.getRawMetadataSnapshot(target);
                    const acknowledgedIntegrity = typeof payload?.integrity === 'string' && payload.integrity.trim()
                        ? { integrity: payload.integrity.trim() }
                        : {};
                    rememberChatMetadataSnapshot(
                        target,
                        previousMetadata && typeof previousMetadata === 'object'
                            ? { ...previousMetadata, ...sentMetadata, ...acknowledgedIntegrity }
                            : { ...sentMetadata, ...acknowledgedIntegrity },
                    );
                    return true;
                }
                await resolveChatWriteConflictForTarget(response, target, metadata, retryCount, {
                    endpoint: 'chats/group/patch',
                    opSummary: formatPatchOpPreview(guardedOperations),
                    sentIntegrity: metadata.integrity,
                });
                return false;
            }

            const characters = getCharacters();
            const thisChid = getThisChid();
            const fileName = String(target?.file_name || context?.fileName || characters[thisChid]?.chat || '').trim();
            const avatar = String(target?.avatar_url || context?.avatarUrl || characters[thisChid]?.avatar || '').trim();
            const charName = String(target?.char_name || context?.charName || getCharacterName(characters[thisChid]) || '').trim();

            if (!fileName || !avatar || !charName) {
                return false;
            }

            const sentMetadata = { ...metadata };
            const response = await doFetch('/api/chats/patch', {
                method: 'POST',
                cache: 'no-cache',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    ch_name: charName,
                    file_name: fileName,
                    operations: guardedOperations,
                    avatar_url: avatar,
                    chat_metadata: sentMetadata,
                    integrity: sentMetadata.integrity,
                    ...patchExpectedCount,
                    ...lukerAckPayload,
                }),
            });

            if (response.ok) {
                const payload = await response.json().catch(() => null);
                if (!validateChatWriteAckPayload(payload).valid) {
                    invalidateChatWriteSnapshot(target);
                    return false;
                }
                applyIntegrityFromWritePayloadToTarget(payload, target, metadata);
                const previousMetadata = chatIntegrityStore.getRawMetadataSnapshot(target);
                const acknowledgedIntegrity = typeof payload?.integrity === 'string' && payload.integrity.trim()
                    ? { integrity: payload.integrity.trim() }
                    : {};
                rememberChatMetadataSnapshot(
                    target,
                    previousMetadata && typeof previousMetadata === 'object'
                        ? { ...previousMetadata, ...sentMetadata, ...acknowledgedIntegrity }
                        : { ...sentMetadata, ...acknowledgedIntegrity },
                );
                return true;
            }
            await resolveChatWriteConflictForTarget(response, target, metadata, retryCount, {
                endpoint: 'chats/patch',
                opSummary: formatPatchOpPreview(guardedOperations),
                sentIntegrity: metadata.integrity,
            });
            return false;
        } catch (error) {
            console.warn('Incremental chat patch failed', error);
            if (target) {
                invalidateChatWriteSnapshot(target);
            }
            return false;
        }
    }

    async function patchChatMessages(operations, retryCount = 0, options = {}) {
        const queuedOperations = cloneAsJsonWire(operations) ?? operations;
        const lukerGenerationId = (options && typeof options === 'object' && typeof options.lukerGenerationId === 'string')
            ? options.lukerGenerationId.trim()
            : '';
        const lukerGenerationIds = (options && typeof options === 'object' && Array.isArray(options.lukerGenerationIds))
            ? options.lukerGenerationIds.map(id => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)
            : [];
        const selectedGroup = getSelectedGroup();
        const baseContext = buildActiveChatSaveContext({ withMessages: false });
        if (selectedGroup && !baseContext) return false;
        const hasAckMeta = Boolean(lukerGenerationId || lukerGenerationIds.length > 0);
        const context = hasAckMeta
            ? {
                ...(baseContext || {}),
                ...(lukerGenerationId ? { lukerGenerationId } : {}),
                ...(lukerGenerationIds.length > 0 ? { lukerGenerationIds } : {}),
            }
            : baseContext;
        return await trackChatSaving(() => runSerializedChatWrite(() => patchChatMessagesInternal(queuedOperations, retryCount, context)));
    }

    function buildActiveChatSaveContext({ withMetadata = undefined, chatName = undefined, mesId = undefined, chatData = undefined, withMessages = true } = {}) {
        const activeTarget = resolveChatStateTarget();
        if (!activeTarget) {
            return null;
        }

        const chatMetadata = getChatMetadata();
        const sourceMessages = Array.isArray(chatData) ? chatData : getChat();
        const metadataPatch = isPlainObject(withMetadata)
            ? (cloneAsJsonWire(withMetadata) ?? withMetadata)
            : {};
        const baseMetadata = isPlainObject(chatMetadata)
            ? (cloneAsJsonWire(chatMetadata) ?? chatMetadata)
            : {};
        const metadataSnapshot = {
            ...baseMetadata,
            ...metadataPatch,
        };
        const requestedChatId = typeof chatName === 'string'
            ? chatName.trim()
            : (chatName != null ? String(chatName).trim() : '');
        const chatIdSnapshot = requestedChatId || String(getCurrentChatId() || '').trim() || null;
        const endIndex = resolveMessageSliceEnd(sourceMessages, mesId);
        const slicedMessages = sourceMessages.slice(0, endIndex);
        const messagesSnapshot = withMessages
            ? (cloneAsJsonWire(slicedMessages) ?? slicedMessages)
            : null;

        if (activeTarget.is_group) {
            const groupId = String(getSelectedGroup() || '').trim();
            const group = getGroups().find(x => String(x?.id || '') === groupId);
            if (!groupId || !group?.chat_id) {
                return null;
            }

            return {
                kind: 'group',
                target: activeTarget,
                groupId,
                chatIdSnapshot,
                metadataSnapshot,
                messagesSnapshot,
            };
        }

        const characters = getCharacters();
        const characterId = getThisChid();
        const avatarUrl = String(activeTarget.avatar_url || '').trim();
        const fileName = requestedChatId || String(activeTarget.file_name || '').trim();
        const charName = String(activeTarget.char_name || getCharacterName(characters[characterId]) || '').trim();
        if (characterId === undefined || !avatarUrl || !fileName || !charName) {
            return null;
        }

        const target = { is_group: false, avatar_url: avatarUrl, file_name: fileName, char_name: charName };
        if (!chatIntegrityStore.isActiveTarget(target) && !Object.hasOwn(metadataPatch, 'integrity')) {
            const targetSnapshotIntegrity = chatIntegrityStore.getMetadataSnapshot(target)?.integrity;
            if (typeof targetSnapshotIntegrity === 'string' && targetSnapshotIntegrity.trim()) {
                metadataSnapshot.integrity = targetSnapshotIntegrity.trim();
            } else {
                delete metadataSnapshot.integrity;
            }
        }

        return {
            kind: 'character',
            target,
            characterId,
            avatarUrl,
            fileName,
            charName,
            chatIdSnapshot,
            metadataSnapshot,
            messagesSnapshot,
        };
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
        if (unscopedSaveCount > 0) {
            return true;
        }
        return !getActiveChatSaveContext() && activeScopedContexts.size === 0;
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
     * Updates only chat metadata on server-side chat storage.
     * Falls back to legacy full-save callers when this returns false.
     * @param {object} [withMetadata] Optional metadata patch to merge before save.
     * @returns {Promise<boolean>} True on successful metadata save.
     */
    async function saveChatMetadataInternal(withMetadata = undefined, retryCount = 0, context = null) {
        const liveChatMetadata = getChatMetadata();
        const effectiveIntegrity = context?.metadataSnapshot?.integrity ?? liveChatMetadata?.integrity;
        if (!effectiveIntegrity) {
            if (isChatTransitionInProgress()) {
                console.debug('[ChatWrite] Metadata save dropped: chat transition in progress.');
                return false;
            }
            if (!context?.target && !resolveChatStateTarget()) {
                console.debug('[ChatWrite] Metadata save dropped: no active chat target.');
                return false;
            }
            const guardTarget = context?.target ?? resolveChatStateTarget();
            if (guardTarget) {
                consumePendingForceOverwrite(guardTarget);
            }
            console.error('[ChatWrite] Metadata save refused: chat not fully loaded (integrity missing).');
            toastr.error(
                t`Refusing to save: chat is not fully loaded. Reload the page to prevent data loss.`,
                t`Chat save aborted`,
                { timeOut: 15000, preventDuplicates: true },
            );
            return false;
        }

        let resolvedTarget = null;
        try {
            const saveContext = context ?? buildActiveChatSaveContext({ withMetadata });
            if (!saveContext?.target) {
                return false;
            }
            const metadata = isPlainObject(saveContext.metadataSnapshot)
                ? saveContext.metadataSnapshot
                : {};
            const target = saveContext.target;
            resolvedTarget = target;
            const forceRecovery = consumePendingForceOverwrite(target);
            const effectiveForce = Boolean(forceRecovery);

            const previousMetadata = target ? chatIntegrityStore.getRawMetadataSnapshot(target) : null;
            const operations = await defaultBuildChatMetadataPatchOperationsAsync(previousMetadata, metadata, {
                leftAlreadyNormalized: true,
            });

            if (operations.length === 0) {
                return true;
            }

            if (target.is_group) {
                refreshSnapshotIntegrityFromActiveLive(target, metadata);
                const response = await doFetch('/api/chats/group/meta/patch', {
                    method: 'POST',
                    cache: 'no-cache',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({
                        id: target.id,
                        operations,
                        integrity: metadata?.integrity,
                        force: effectiveForce,
                    }),
                });

                if (response.ok) {
                    const payload = await response.json().catch(() => null);
                    if (!validateChatWriteAckPayload(payload).valid) {
                        invalidateChatWriteSnapshot(target);
                        return false;
                    }
                    applyIntegrityFromWritePayloadToTarget(payload, target, metadata);
                    rememberChatMetadataSnapshot(target, metadata);
                    return true;
                }
                const conflictSnapshot = { attempted: false, snapshot: null, error: null, corrupted: false };
                const conflictResolution = await resolveChatWriteConflictForTarget(response, target, metadata, retryCount, {
                    endpoint: 'chats/group/meta/patch',
                    opSummary: formatPatchOpPreview(operations),
                    sentIntegrity: metadata?.integrity,
                    onServerSnapshot: (result) => {
                        conflictSnapshot.attempted = true;
                        conflictSnapshot.snapshot = result?.snapshot ?? null;
                        conflictSnapshot.error = result?.error ?? null;
                        conflictSnapshot.corrupted = Boolean(result?.corrupted);
                    },
                });
                if (conflictResolution !== 'none') {
                    let appliedSnapshot = null;
                    if (conflictResolution === 'integrity') {
                        appliedSnapshot = await applyOrRefreshConflictSnapshot(target, conflictSnapshot, metadata);
                    } else if (conflictResolution === 'snapshot' && conflictSnapshot.attempted) {
                        if (conflictSnapshot.error) {
                            throw conflictSnapshot.error;
                        }
                        if (conflictSnapshot.snapshot) {
                            appliedSnapshot = applyServerChatSnapshot(conflictSnapshot.snapshot, metadata);
                        }
                    }
                    if (appliedSnapshot?.existsOnServer === false) {
                        consumePendingForceOverwrite(target);
                        return false;
                    }
                    return await saveChatMetadataInternal(withMetadata, retryCount + 1, {
                        ...(saveContext ?? {}),
                        metadataSnapshot: cloneAsJsonWire(metadata) ?? metadata,
                    });
                }
                if (response.status === 409) {
                    const conflictErr = new Error('Chat metadata conflict could not be resolved.');
                    conflictErr.exhaustedConflict = true;
                    throw conflictErr;
                }
            } else {
                const characters = getCharacters();
                const thisChid = getThisChid();
                const charName = String(saveContext.charName || target.char_name || getCharacterName(characters[thisChid]) || '').trim();
                if (!charName) {
                    return false;
                }
                refreshSnapshotIntegrityFromActiveLive(target, metadata);
                const response = await doFetch('/api/chats/meta/patch', {
                    method: 'POST',
                    cache: 'no-cache',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({
                        ch_name: charName,
                        file_name: target.file_name,
                        avatar_url: target.avatar_url,
                        operations,
                        integrity: metadata?.integrity,
                        force: effectiveForce,
                    }),
                });

                if (response.ok) {
                    const payload = await response.json().catch(() => null);
                    if (!validateChatWriteAckPayload(payload).valid) {
                        invalidateChatWriteSnapshot(target);
                        return false;
                    }
                    applyIntegrityFromWritePayloadToTarget(payload, target, metadata);
                    rememberChatMetadataSnapshot(target, metadata);
                    return true;
                }
                const conflictSnapshot = { attempted: false, snapshot: null, error: null, corrupted: false };
                const conflictResolution = await resolveChatWriteConflictForTarget(response, target, metadata, retryCount, {
                    endpoint: 'chats/meta/patch',
                    opSummary: formatPatchOpPreview(operations),
                    sentIntegrity: metadata?.integrity,
                    onServerSnapshot: (result) => {
                        conflictSnapshot.attempted = true;
                        conflictSnapshot.snapshot = result?.snapshot ?? null;
                        conflictSnapshot.error = result?.error ?? null;
                        conflictSnapshot.corrupted = Boolean(result?.corrupted);
                    },
                });
                if (conflictResolution !== 'none') {
                    let appliedSnapshot = null;
                    if (conflictResolution === 'integrity') {
                        appliedSnapshot = await applyOrRefreshConflictSnapshot(target, conflictSnapshot, metadata);
                    } else if (conflictResolution === 'snapshot' && conflictSnapshot.attempted) {
                        if (conflictSnapshot.error) {
                            throw conflictSnapshot.error;
                        }
                        if (conflictSnapshot.snapshot) {
                            appliedSnapshot = applyServerChatSnapshot(conflictSnapshot.snapshot, metadata);
                        }
                    }
                    if (appliedSnapshot?.existsOnServer === false) {
                        consumePendingForceOverwrite(target);
                        return false;
                    }
                    return await saveChatMetadataInternal(withMetadata, retryCount + 1, {
                        ...(saveContext ?? {}),
                        metadataSnapshot: cloneAsJsonWire(metadata) ?? metadata,
                    });
                }
                if (response.status === 409) {
                    const conflictErr = new Error('Chat metadata conflict could not be resolved.');
                    conflictErr.exhaustedConflict = true;
                    throw conflictErr;
                }
            }

            return false;
        } catch (error) {
            if (resolvedTarget) {
                invalidateChatWriteSnapshot(resolvedTarget);
                consumePendingForceOverwrite(resolvedTarget);
            }
            if (error?.exhaustedConflict) {
                throw error;
            }
            console.warn('Incremental chat metadata save failed', error);
            return false;
        }
    }

    async function saveChatMetadataForContext(withMetadata, retryCount, context) {
        if (context?.kind !== 'group') {
            return await saveChatMetadataInternal(withMetadata, retryCount, context);
        }
        // A metadata-only acknowledgement cannot establish unsaved messages.
        // An acknowledged empty message array is a valid existing conversation.
        if (Array.isArray(getChatMessageSnapshot(context.target))) {
            const saved = await saveChatMetadataInternal(withMetadata, retryCount, context);
            if (saved) return true;
        }
        return await saveGroupChat(context.groupId, true, false, 0, { ...context, skipSerialization: true });
    }

    async function saveChatMetadata(withMetadata = undefined, retryCount = 0) {
        const metadataPatch = cloneAsJsonWire(withMetadata) ?? withMetadata;
        const selectedGroup = getSelectedGroup();
        const context = buildActiveChatSaveContext({ withMetadata: metadataPatch, withMessages: Boolean(selectedGroup) });
        if (selectedGroup && !context) return false;
        return await trackChatSaving(() => runSerializedChatWrite(() => saveChatMetadataForContext(metadataPatch, retryCount, context)));
    }

    /**
     * Saves the solo chat to the server via patch -> metadata-patch -> full save.
     * @param {object|string} [options] Options object or legacy positional chatName.
     * @returns {Promise<void>}
     */
    async function saveChatInternal(...rawArgs) {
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
        const explicitChatName = typeof chatName === 'string'
            ? chatName.trim()
            : (chatName != null ? String(chatName).trim() : '');

        const liveChatMetadata = getChatMetadata();
        const effectiveIntegrity = _context?.metadataSnapshot?.integrity ?? liveChatMetadata?.integrity;
        if (!effectiveIntegrity) {
            if (isChatTransitionInProgress()) {
                console.debug('[ChatWrite] Save dropped: chat transition in progress.');
                return;
            }
            const hasExplicitTarget = Boolean(explicitChatName) || Boolean(_context?.target);
            if (!hasExplicitTarget && !resolveChatStateTarget()) {
                console.debug('[ChatWrite] Save dropped: no active chat target.');
                return;
            }
            const activeTarget = resolveChatStateTarget();
            const guardTarget = _context?.target
                ?? (explicitChatName && activeTarget && !activeTarget.is_group
                    ? { ...activeTarget, file_name: explicitChatName }
                    : activeTarget);
            if (guardTarget) {
                consumePendingForceOverwrite(guardTarget);
            }
            console.error('[ChatWrite] Save refused: chat not fully loaded (integrity missing).');
            toastr.error(
                t`Refusing to save: chat is not fully loaded. Reload the page to prevent data loss.`,
                t`Chat save aborted`,
                { timeOut: 15000, preventDuplicates: true },
            );
            if (throwOnError) {
                throw new Error('Refusing to save: chat is not fully loaded.');
            }
            return;
        }

        const saveContext = _context ?? buildActiveChatSaveContext({
            withMetadata,
            chatName: explicitChatName || undefined,
            mesId,
            chatData,
        });
        const target = saveContext?.target ?? resolveChatStateTarget();

        if (target?.is_group) {
            consumePendingForceOverwrite(target);
            toastr.error(t`Operation was aborted to prevent data corruption.`, t`saveChat called for a group chat`);
            throw new Error('saveChat called for a group chat');
        }

        const characters = getCharacters();
        const thisChid = getThisChid();
        const chat = getChat();
        const fileName = String(explicitChatName || saveContext?.fileName || characters[thisChid]?.chat || '').trim();

        if (!fileName && getName2() === neutralCharacterName) {
            if (target) consumePendingForceOverwrite(target);
            return;
        }

        if (!fileName) {
            if (target) consumePendingForceOverwrite(target);
            console.warn('saveChat called without chat_name and no chat file found');
            return;
        }

        const charName = String(saveContext?.charName || target?.char_name || getCharacterName(characters[thisChid]) || '').trim();
        const avatar = String(saveContext?.avatarUrl || target?.avatar_url || characters[thisChid]?.avatar || '').trim();
        if (!charName || !avatar) {
            if (target) consumePendingForceOverwrite(target);
            console.warn('saveChat called without active character identity');
            return;
        }

        const resolvedWriteTarget = { is_group: false, avatar_url: avatar, file_name: fileName, char_name: charName };
        const metadataPatch = isPlainObject(withMetadata)
            ? (cloneAsJsonWire(withMetadata) ?? withMetadata)
            : {};
        const metadata = isPlainObject(saveContext?.metadataSnapshot)
            ? saveContext.metadataSnapshot
            : {
                ...(isPlainObject(liveChatMetadata) ? (cloneAsJsonWire(liveChatMetadata) ?? liveChatMetadata) : {}),
                ...metadataPatch,
            };
        if (_retryAttempt === 0
            && !_context
            && !chatIntegrityStore.isActiveTarget(resolvedWriteTarget)
            && !Object.hasOwn(metadataPatch, 'integrity')) {
            const targetSnapshotIntegrity = chatIntegrityStore.getMetadataSnapshot(resolvedWriteTarget)?.integrity;
            if (typeof targetSnapshotIntegrity === 'string' && targetSnapshotIntegrity.trim()) {
                metadata.integrity = targetSnapshotIntegrity.trim();
            } else {
                delete metadata.integrity;
            }
        }

        if (saveContext?.characterId !== undefined && characters[saveContext.characterId]) {
            characters[saveContext.characterId].date_last_chat = Date.now();
        } else if (characters[thisChid]) {
            characters[thisChid].date_last_chat = Date.now();
        }

        const useStagedContextMessages = Array.isArray(saveContext?.messagesSnapshot)
            && (_retryAttempt > 0 || !Array.isArray(chatData));
        const sourceMessages = Array.isArray(chatData) ? chatData : chat;
        const endIndex = resolveMessageSliceEnd(sourceMessages, mesId);
        const liveTrimmedChat = useStagedContextMessages
            ? saveContext.messagesSnapshot
            : sourceMessages.slice(0, endIndex);
        const trimmedChat = useStagedContextMessages
            ? liveTrimmedChat
            : (cloneAsJsonWire(liveTrimmedChat) ?? liveTrimmedChat);

        /** @type {ChatHeader} */
        const chatHeader = {
            chat_metadata: metadata,
            user_name: 'unused',
            character_name: 'unused',
        };

        /** @type {{is_group:boolean, avatar_url?:string, file_name?:string, char_name?:string, id?:string} | null} */
        let writeTarget = null;
        try {
            // "Save as branch/checkpoint" writes to a different chat file, so snapshot keys must follow the destination file.
            writeTarget = target?.is_group ? target : resolvedWriteTarget;
            const forceRecovery = consumePendingForceOverwrite(writeTarget);
            const effectiveForce = force || Boolean(forceRecovery);
            const previousMessages = chatIntegrityStore.getRawMessageSnapshot(writeTarget);

            const lukerAckPayload = buildLukerGenerationAckPayload(saveContext);

            const buildRetryContext = () => ({
                ...(saveContext ?? { kind: 'character' }),
                target: writeTarget,
                fileName,
                charName,
                avatarUrl: avatar,
                metadataSnapshot: cloneAsJsonWire(metadata) ?? metadata,
                messagesSnapshot: trimmedChat,
            });

            if (!effectiveForce && Array.isArray(previousMessages)) {
                const operations = await defaultBuildChatMessagePatchOperations(previousMessages, trimmedChat, {
                    nextIsWireForm: true,
                    previousIsWireForm: true,
                });

                if (operations.length > 0) {
                    refreshSnapshotIntegrityFromActiveLive(writeTarget, metadata);
                    const patchExpectedCount = hasTopLevelMessageAddOp(operations)
                        ? { expected_message_count: previousMessages.length }
                        : {};
                    rememberChatMessageSnapshot(writeTarget, trimmedChat, { takeOwnership: true });
                    const patchResult = await doFetch('/api/chats/patch', {
                        method: 'POST',
                        cache: 'no-cache',
                        headers: getRequestHeaders(),
                        body: JSON.stringify({
                            ch_name: charName,
                            file_name: fileName,
                            operations,
                            avatar_url: avatar,
                            chat_metadata: metadata,
                            integrity: metadata?.integrity,
                            force: effectiveForce,
                            ...patchExpectedCount,
                            ...lukerAckPayload,
                        }),
                    });

                    if (patchResult.ok) {
                        const payload = await patchResult.json().catch(() => null);
                        if (validateChatWriteAckPayload(payload).valid) {
                            applyIntegrityFromWritePayloadToTarget(payload, writeTarget, metadata);
                            rememberChatMetadataSnapshot(writeTarget, metadata);
                            return;
                        }
                        // Unverified patch acknowledgement: drop optimistic snapshot and fall
                        // through to full /api/chats/save instead of trusting the write.
                        invalidateChatWriteSnapshot(writeTarget);
                    } else if (!effectiveForce) {
                        const conflictSnapshot = { attempted: false, snapshot: null, error: null, corrupted: false };
                        const conflictResolution = await resolveChatWriteConflictForTarget(patchResult, writeTarget, metadata, _retryAttempt, {
                            endpoint: 'chats/patch (save-internal)',
                            opSummary: formatPatchOpPreview(operations),
                            sentIntegrity: metadata?.integrity,
                            onServerSnapshot: (result) => {
                                conflictSnapshot.attempted = true;
                                conflictSnapshot.snapshot = result?.snapshot ?? null;
                                conflictSnapshot.error = result?.error ?? null;
                                conflictSnapshot.corrupted = Boolean(result?.corrupted);
                            },
                        });
                        if (conflictResolution !== 'none') {
                            if (conflictResolution === 'integrity') {
                                await applyOrRefreshConflictSnapshot(writeTarget, conflictSnapshot, metadata, { allowNonForcedReadFailure: true });
                            } else if (conflictResolution === 'snapshot' && conflictSnapshot.attempted) {
                                if (conflictSnapshot.error) {
                                    throw conflictSnapshot.error;
                                }
                                if (conflictSnapshot.snapshot) {
                                    applyServerChatSnapshot(conflictSnapshot.snapshot, metadata);
                                }
                            }
                            await saveChatInternal({
                                chatName,
                                withMetadata,
                                mesId,
                                force,
                                chatData,
                                _retryAttempt: _retryAttempt + 1,
                                throwOnError,
                                _context: buildRetryContext(),
                            });
                            return;
                        }
                    }
                } else {
                    const metadataSaved = await saveChatMetadataInternal(withMetadata, _retryAttempt, buildRetryContext());
                    if (metadataSaved) {
                        rememberChatMessageSnapshot(writeTarget, trimmedChat, { takeOwnership: true });
                        return;
                    }
                }
            }

            refreshSnapshotIntegrityFromActiveLive(writeTarget, metadata);
            rememberChatMessageSnapshot(writeTarget, trimmedChat, { takeOwnership: true });
            const saveChatRequest = await compressRequest({
                method: 'POST',
                cache: 'no-cache',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    ch_name: charName,
                    file_name: fileName,
                    chat: [chatHeader, ...trimmedChat],
                    avatar_url: avatar,
                    force: effectiveForce,
                    ...lukerAckPayload,
                }),
            });
            const result = await doFetch('/api/chats/save', saveChatRequest);

            if (result.ok) {
                const payload = await validateChatWriteAcknowledgement(result, { useGenericSaveToast: true });
                applyIntegrityFromWritePayloadToTarget(payload, writeTarget, metadata);
                rememberChatMetadataSnapshot(writeTarget, metadata);
                return;
            }

            if (!effectiveForce) {
                const conflictSnapshot = { attempted: false, snapshot: null, error: null, corrupted: false };
                const conflictResolution = await resolveChatWriteConflictForTarget(result, writeTarget, metadata, _retryAttempt, {
                    endpoint: 'chats/save (full)',
                    opSummary: `full ${Array.isArray(trimmedChat) ? trimmedChat.length : 0} msgs`,
                    sentIntegrity: metadata?.integrity,
                    onServerSnapshot: (snapshotResult) => {
                        conflictSnapshot.attempted = true;
                        conflictSnapshot.snapshot = snapshotResult?.snapshot ?? null;
                        conflictSnapshot.error = snapshotResult?.error ?? null;
                        conflictSnapshot.corrupted = Boolean(snapshotResult?.corrupted);
                    },
                });
                if (conflictResolution !== 'none') {
                    if (conflictResolution === 'integrity') {
                        await applyOrRefreshConflictSnapshot(writeTarget, conflictSnapshot, metadata, { allowNonForcedReadFailure: true });
                    } else if (conflictResolution === 'snapshot' && conflictSnapshot.attempted) {
                        if (conflictSnapshot.error) {
                            throw conflictSnapshot.error;
                        }
                        if (conflictSnapshot.snapshot) {
                            applyServerChatSnapshot(conflictSnapshot.snapshot, metadata);
                        }
                    }
                    await saveChatInternal({
                        chatName,
                        withMetadata,
                        mesId,
                        force,
                        chatData,
                        _retryAttempt: _retryAttempt + 1,
                        throwOnError,
                        _context: buildRetryContext(),
                    });
                    return;
                }
            }

            let serverError = '';
            try {
                const payload = await result.json();
                if (payload && typeof payload.error === 'string') {
                    serverError = payload.error.trim();
                }
            } catch { /* not JSON */ }
            throw new Error(serverError || result.statusText);
        } catch (error) {
            console.error(error);
            const detail = error?.corrupted
                ? t`Chat data is corrupted. Reload the page to retry.`
                : (!error?.useGenericSaveToast && error?.message ? String(error.message).trim() : '');
            toastr.error(detail || t`Check the server connection and reload the page to prevent data loss.`, t`Chat could not be saved`);
            if (writeTarget) {
                invalidateChatWriteSnapshot(writeTarget);
                consumePendingForceOverwrite(writeTarget);
            }
            if (throwOnError) {
                throw error;
            }
        }
    }

    async function saveChat() {
        const args = cloneAsJsonWire(Array.from(arguments)) ?? Array.from(arguments);
        return await trackChatSaving(() => runSerializedChatWrite(() => saveChatInternal(...args)));
    }

    async function saveMetadata(options = {}) {
        const withMetadata = (options && typeof options === 'object') ? options.withMetadata : undefined;
        const throwOnError = Boolean(options && typeof options === 'object' && options.throwOnError);

        try {
            // Both solo and group metadata failures can fall back to full saveChatInternal / saveGroupChat.
            // Always snapshot messages upfront before an awaited request can outlive the active target.
            const saveContext = buildActiveChatSaveContext({ withMetadata, withMessages: true });
            if (!saveContext) {
                return;
            }

            await trackChatSaving(() => runSerializedChatWrite(async () => {
                setActiveChatSaveContext?.(saveContext);
                try {
                    const saved = await saveChatMetadataForContext(withMetadata, 0, saveContext);
                    if (!saved) {
                        if (saveContext.kind === 'group') {
                            if (throwOnError) {
                                throw new Error(t`Group chat metadata could not be saved.`);
                            }
                        } else {
                            await saveChatInternal({ withMetadata, _context: saveContext, throwOnError });
                        }
                    }

                    finishActiveChatSaveContext(saveContext);
                } finally {
                    if (getActiveChatSaveContext?.() === saveContext) {
                        setActiveChatSaveContext?.(null);
                    }
                }
            }), { context: saveContext });
        } catch (error) {
            console.error('Error saving chat metadata', error);
            if (throwOnError) {
                throw error;
            }
        }
    }

    async function saveChatConditional(options = {}) {
        try {
            cancelDebouncedChatSave?.();
            const saveContext = buildActiveChatSaveContext();
            if (!saveContext) {
                return;
            }
            const lukerGenerationId = (options && typeof options === 'object' && typeof options.lukerGenerationId === 'string')
                ? options.lukerGenerationId.trim()
                : '';
            if (lukerGenerationId) {
                saveContext.lukerGenerationId = lukerGenerationId;
            }
            const lukerGenerationIds = (options && typeof options === 'object' && Array.isArray(options.lukerGenerationIds))
                ? options.lukerGenerationIds.map(id => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)
                : [];
            if (lukerGenerationIds.length > 0) {
                saveContext.lukerGenerationIds = lukerGenerationIds;
            }

            await trackChatSaving(() => runSerializedChatWrite(async () => {
                setActiveChatSaveContext?.(saveContext);
                try {
                    if (saveContext.kind === 'group') {
                        await saveGroupChat(saveContext.groupId, true, false, 0, { ...saveContext, skipSerialization: true });
                    } else {
                        await saveChatInternal({ _context: saveContext });
                    }

                    finishActiveChatSaveContext(saveContext);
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
        trackChatSaving,
        shouldBlockChatSwitchWhileSaving,
        waitForChatSwitchAvailability,
        buildActiveChatSaveContext,
        finishActiveChatSaveContext,
    };
}
