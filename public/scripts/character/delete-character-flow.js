// SPDX-License-Identifier: AGPL-3.0-or-later

import { createIdempotencyHeaders } from '../lib/idempotency.js';
import { commitTrashToken, restoreTrashToken } from '../lib/trash-client.js';

function escapeHtmlBasic(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

async function confirmPermanentDeleteCharacters(deps, avatars) {
    if (typeof deps.confirmPermanentDelete === 'function') {
        return Boolean(await deps.confirmPermanentDelete(avatars));
    }
    if (typeof document === 'undefined') {
        return false;
    }
    const { Popup } = await import('../popup.js');
    if (typeof Popup?.show?.confirm !== 'function') {
        return false;
    }
    const listItems = (Array.isArray(avatars) ? avatars : [])
        .map((avatar) => `<li><code>${escapeHtmlBasic(avatar)}</code></li>`)
        .join('');
    const body = [
        `<p>${deps.t`One or more characters contain unreadable data and cannot be moved to trash. Permanently delete them? This cannot be undone.`}</p>`,
        listItems ? `<ul>${listItems}</ul>` : '',
    ].join('');
    return Boolean(await Popup.show.confirm(deps.t`Permanently delete unreadable files?`, body));
}

/**
 * Deduplicates `boundLorebooks` (`chatBound` + `characterImported`) by canonical name.
 * Preserves encounter order and combines source flags so the user is prompted once.
 *
 * @param {{ chatBound?: Array<{ name?: string }>, characterImported?: Array<{ name?: string }> } | null | undefined} boundLorebooks
 * @returns {Array<{ name: string, hasChatBound: boolean, hasCharacterImported: boolean }>}
 */
export function deduplicateBoundLorebooks(boundLorebooks) {
    /** @type {Map<string, { name: string, hasChatBound: boolean, hasCharacterImported: boolean }>} */
    const byName = new Map();

    const addEntry = (rawName, field) => {
        const name = typeof rawName === 'string' ? rawName.trim() : '';
        if (!name) {
            return;
        }
        let record = byName.get(name);
        if (!record) {
            record = { name, hasChatBound: false, hasCharacterImported: false };
            byName.set(name, record);
        }
        record[field] = true;
    };

    for (const item of boundLorebooks?.chatBound || []) {
        addEntry(item?.name, 'hasChatBound');
    }
    for (const item of boundLorebooks?.characterImported || []) {
        addEntry(item?.name, 'hasCharacterImported');
    }

    return Array.from(byName.values());
}

/**
 * Builds confirmation dialog HTML for one or more bound lorebooks.
 *
 * @param {Array<{ name: string, hasChatBound: boolean, hasCharacterImported: boolean }>} entries
 * @param {{ escapeHtml: (value: string) => string, t: Function }} helpers
 * @returns {string}
 */
export function buildBoundLorebooksPromptHtml(entries, { escapeHtml, t }) {
    if (!Array.isArray(entries) || entries.length === 0) {
        return '';
    }
    if (entries.length === 1) {
        const entry = entries[0];
        const safeName = escapeHtml(entry.name);
        if (entry.hasChatBound) {
            return [
                `<h3>${t`Delete bound lorebook too?`}</h3>`,
                `<p>${t`This chat is bound to lorebook:`} <code>${safeName}</code></p>`,
                `<p>${t`If this lorebook is shared by other chats or characters, they will lose that binding too.`}</p>`,
            ].join('');
        }
        return [
            `<h3>${t`Delete imported lorebook too?`}</h3>`,
            `<p>${t`This character is bound to lorebook:`} <code>${safeName}</code></p>`,
            `<p>${t`The character card includes an embedded lorebook for this binding.`}</p>`,
            `<p>${t`If this lorebook is shared by other chats or characters, they will lose that binding too.`}</p>`,
        ].join('');
    }

    const listItems = entries
        .map((entry) => `<li><code>${escapeHtml(entry.name)}</code></li>`)
        .join('');
    return [
        `<h3>${t`Delete bound lorebooks too?`}</h3>`,
        `<p>${t`The following bound lorebooks were found:`}</p>`,
        `<ul>${listItems}</ul>`,
        `<p>${t`If these lorebooks are shared by other chats or characters, they will lose those bindings too.`}</p>`,
    ].join('');
}

function applyUpdatedGroupsInPlace(groups, updatedGroups) {
    if (!Array.isArray(groups) || !Array.isArray(updatedGroups)) {
        return;
    }
    for (const updated of updatedGroups) {
        const existing = groups.find((g) => String(g?.id) === String(updated?.id));
        if (!existing) {
            continue;
        }
        existing.members = Array.isArray(updated.members) ? [...updated.members] : [];
        existing.disabled_members = Array.isArray(updated.disabled_members) ? [...updated.disabled_members] : [];
        if (Array.isArray(updated.chats)) {
            existing.chats = [...updated.chats];
        }
        if (updated.chat_id !== undefined) {
            existing.chat_id = updated.chat_id;
        }
    }
}

function captureAccountFlags(accountStorage, avatar) {
    if (!accountStorage?.getItem) {
        return null;
    }
    return {
        alertWI: accountStorage.getItem(`AlertWI_${avatar}`),
        alertRegex: accountStorage.getItem(`AlertRegex_${avatar}`),
        mediaWarning: accountStorage.getItem(`mediaWarningShown:${avatar}`),
        alertSkills: accountStorage.getItem(`AlertSkills_${avatar}`),
    };
}

function clearAccountFlagsForDelete(accountStorage, avatar) {
    if (!accountStorage?.removeItem) {
        return;
    }
    accountStorage.removeItem(`AlertWI_${avatar}`);
    accountStorage.removeItem(`AlertRegex_${avatar}`);
    accountStorage.removeItem(`mediaWarningShown:${avatar}`);
    accountStorage.removeItem(`AlertSkills_${avatar}`);
}

function restoreAccountFlags(accountStorage, avatar, flags) {
    if (!accountStorage || !flags) {
        return;
    }
    const entries = [
        [`AlertWI_${avatar}`, flags.alertWI],
        [`AlertRegex_${avatar}`, flags.alertRegex],
        [`mediaWarningShown:${avatar}`, flags.mediaWarning],
        [`AlertSkills_${avatar}`, flags.alertSkills],
    ];
    for (const [key, value] of entries) {
        if (value === null || value === undefined || value === '') {
            accountStorage.removeItem?.(key);
        } else {
            accountStorage.setItem?.(key, String(value));
        }
    }
}

async function emitLegacyDeletedEvents(deps, deletedAvatars, deletedChatsByAvatar, capturedMetaByAvatar) {
    for (const avatar of deletedAvatars) {
        const chatNames = Array.isArray(deletedChatsByAvatar?.[avatar]) ? deletedChatsByAvatar[avatar] : [];
        for (const chatName of chatNames) {
            await deps.emitEvent(deps.eventTypes.CHAT_DELETED, chatName);
        }
        const meta = capturedMetaByAvatar.get(avatar);
        await deps.emitEvent(deps.eventTypes.CHARACTER_DELETED, {
            id: meta?.id ?? -1,
            character: meta?.character ?? { avatar },
        });
    }
}

/**
 * Executes atomic batch character deletion with single pre-check, single settings
 * flush barrier, idempotent POST /api/characters/delete-batch, incremental local
 * state updates (no full getCharacters() reload), and server-backed trash undo.
 *
 * @param {object} deps Runtime dependencies injected by `public/script.js`
 * @param {string|string[]} characterKey Target avatar key(s)
 * @param {{ deleteChats?: boolean, mediaPrompt?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
export async function executeDeleteCharactersFlow(deps, characterKey, { deleteChats = true, mediaPrompt = true } = {}) {
    const rawKeys = Array.isArray(characterKey) ? characterKey : [characterKey];
    const normalizedKeys = rawKeys.map((key) => String(key || '').trim()).filter(Boolean);
    const uniqueCharacterKeys = normalizedKeys.filter((key, index) => normalizedKeys.indexOf(key) === index);
    if (uniqueCharacterKeys.length === 0) {
        return false;
    }

    const thisChid = deps.getThisChid();
    const selectedGroupId = deps.getSelectedGroup();
    const inspectedAvatarBeforeDelete = thisChid !== undefined && deps.characters[thisChid]
        ? String(deps.characters[thisChid]?.avatar || '')
        : '';
    const activeAvatarBeforeDelete = !selectedGroupId ? inspectedAvatarBeforeDelete : '';
    const isDeletingActiveCharacter = Boolean(activeAvatarBeforeDelete && uniqueCharacterKeys.includes(activeAvatarBeforeDelete));
    const isDeletingInspectedCharacterInGroup = Boolean(
        selectedGroupId && inspectedAvatarBeforeDelete && uniqueCharacterKeys.includes(inspectedAvatarBeforeDelete),
    );
    const activeGroup = selectedGroupId && Array.isArray(deps.groups)
        ? deps.groups.find((g) => g?.id === selectedGroupId) || null
        : null;
    const isDeletingActiveGroupMember = Boolean(
        activeGroup
        && Array.isArray(activeGroup.members)
        && activeGroup.members.some((member) => uniqueCharacterKeys.includes(String(member || '').trim())),
    );
    const inTempChat = !selectedGroupId && thisChid === undefined && deps.getName2() === deps.getNeutralCharacterName();

    let guardPromise = null;
    let guardTransitionEpoch = null;
    try {
        if (isDeletingActiveCharacter || isDeletingActiveGroupMember || inTempChat) {
            guardPromise = deps.confirmChatSwitchGuard();
            const confirmed = await guardPromise;
            guardTransitionEpoch = guardPromise?.getBumpedEpoch?.() ?? null;
            if (!confirmed) {
                return false;
            }
            if (!(await deps.waitForChatSwitchAvailability())) {
                return false;
            }
        }

        if (inTempChat) {
            if (!(await deps.confirmTempChatClose())) {
                return false;
            }
        }

        // Single pre-check aggregates media candidates + bound lorebooks across all target avatars.
        let mediaPathsToDelete = [];
        let deleteLorebooks = [];
        try {
            const candidates = await deps.fetchMediaDeletionCandidates({
                scope: 'characters',
                avatars: uniqueCharacterKeys,
                includeChats: Boolean(deleteChats),
            });

            const mediaGroups = Array.isArray(candidates?.groups) ? candidates.groups : [];
            const mediaItems = mediaGroups.flatMap((group) => group?.items || []);
            if (mediaPrompt && mediaItems.length > 0) {
                const notes = Array.isArray(candidates?.notes) ? candidates.notes : [];
                const decision = await deps.promptMediaDeletion({
                    groups: mediaGroups.map((group) => ({
                        ...group,
                        title: group.kind === 'sprite' ? deps.t`Sprites` : deps.t`Images`,
                    })),
                    notes: notes
                        .map((note) => (note === 'same_name_shared_folder_skipped'
                            ? deps.t`Another character shares this name — shared folders were skipped.`
                            : null))
                        .filter(Boolean),
                    confirmLabel: deps.t`Delete character and selected images`,
                    skipLabel: deps.t`Delete character only`,
                });
                if (decision?.action === 'cancel') {
                    return false;
                }
                if (decision?.action === 'delete' && Array.isArray(decision.paths)) {
                    mediaPathsToDelete = [...new Set(decision.paths)];
                }
            }

            const boundLorebookEntries = deduplicateBoundLorebooks(candidates?.boundLorebooks);
            if (boundLorebookEntries.length > 0) {
                const confirmedLorebooks = await deps.promptBoundLorebooksDeletion(boundLorebookEntries);
                if (confirmedLorebooks) {
                    deleteLorebooks = boundLorebookEntries.map((entry) => entry.name);
                }
            }
        } catch (error) {
            const detail = String(error?.message || error || '').trim();
            console.error('Failed to inspect character deletion candidates:', error);
            deps.toastr.error(
                detail ? deps.t`Failed to delete character: ${detail}` : deps.t`Failed to delete character`,
            );
            return false;
        }

        // Capture lightweight UI metadata before splicing `characters`.
        /** @type {Map<string, { id: number, character: object, accountFlags: object | null }>} */
        const capturedMetaByAvatar = new Map();
        for (const key of uniqueCharacterKeys) {
            const idx = deps.characters.findIndex((entry) => entry?.avatar === key);
            capturedMetaByAvatar.set(key, {
                id: idx,
                character: idx >= 0 ? deps.characters[idx] : { avatar: key },
                accountFlags: captureAccountFlags(deps.accountStorage, key),
            });
        }

        deps.cancelSaveCharacterDebounced();
        deps.setDeletionInProgress(true);
        try {
            await deps.flushPendingSettingsSave();

            const fetchFn = deps.fetch || globalThis.fetch;
            const postDeleteBatch = (avatarsToDelete, { undoable, mediaPaths, lorebooks }) => fetchFn('/api/characters/delete-batch', {
                method: 'POST',
                headers: createIdempotencyHeaders(deps.getRequestHeaders()),
                body: JSON.stringify({
                    avatars: avatarsToDelete,
                    deleteChats: Boolean(deleteChats),
                    mediaPaths,
                    skipAssetCascade: Boolean(mediaPrompt),
                    deleteLorebooks: lorebooks,
                    onlyIfUnboundLorebooks: true,
                    undoable,
                }),
                cache: 'no-cache',
            });

            const notifyDeleteFailure = (status, statusText, errPayload) => {
                if (status === 409 && errPayload?.code === 'world_in_use') {
                    const worldName = String(errPayload?.details?.name || '');
                    deps.toastr.error(
                        worldName
                            ? deps.t`Cannot delete lorebook "${worldName}" because another character still uses it.`
                            : deps.t`Lorebook could not be deleted.`,
                    );
                    return;
                }
                if (status === 503 || errPayload?.error === 'storage_read_only') {
                    deps.toastr.error(deps.t`Storage is currently read-only.`);
                    return;
                }
                if (status === 404 || errPayload?.code === 'not_found') {
                    deps.toastr.error(deps.t`Character not found.`);
                    return;
                }
                deps.toastr.error(`${status} ${statusText}`, deps.t`Failed to delete character`);
            };

            let response = await postDeleteBatch(uniqueCharacterKeys, {
                undoable: true,
                mediaPaths: mediaPathsToDelete,
                lorebooks: deleteLorebooks,
            });

            let retriedAsPermanent = false;
            if (!response.ok) {
                const errPayload = await response.json().catch(() => null);
                if (response.status === 422 && errPayload?.code === 'invalid_resource') {
                    const confirmedPermanent = await confirmPermanentDeleteCharacters(deps, uniqueCharacterKeys);
                    if (!confirmedPermanent) {
                        return false;
                    }
                    retriedAsPermanent = true;
                    response = await postDeleteBatch(uniqueCharacterKeys, {
                        undoable: false,
                        mediaPaths: mediaPathsToDelete,
                        lorebooks: deleteLorebooks,
                    });
                    if (!response.ok) {
                        const retryErrPayload = await response.json().catch(() => null);
                        notifyDeleteFailure(response.status, response.statusText, retryErrPayload);
                        return false;
                    }
                } else {
                    notifyDeleteFailure(response.status, response.statusText, errPayload);
                    return false;
                }
            }

            const result = await response.json();
            const failedItems = Array.isArray(result?.failed) ? result.failed : [];
            const invalidFailedItems = retriedAsPermanent
                ? []
                : failedItems.filter((item) => item?.code === 'invalid_resource' && item?.avatar);
            const otherFailedItems = retriedAsPermanent
                ? failedItems
                : failedItems.filter((item) => item?.code !== 'invalid_resource');

            for (const failedItem of otherFailedItems) {
                if (failedItem?.avatar) {
                    deps.toastr.warning(deps.t`Character ${failedItem.avatar} not found. Skipping deletion.`);
                }
            }

            const firstDeletedList = Array.isArray(result?.deleted) ? result.deleted : [];
            const undoToken = !retriedAsPermanent && typeof result?.undoToken === 'string' && result.undoToken
                ? result.undoToken
                : null;
            const undoableDeletedList = undoToken ? firstDeletedList : [];
            const undoableDeletedChats = undoToken ? { ...(result?.deletedChats || {}) } : {};

            let permanentDeletedList = undoToken ? [] : [...firstDeletedList];
            const permanentDeletedChats = undoToken ? {} : { ...(result?.deletedChats || {}) };
            const allUpdatedGroups = Array.isArray(result?.updatedGroups) ? [...result.updatedGroups] : [];
            const allSettingsDeltaOps = Array.isArray(result?.settingsDelta?.operations)
                ? [...result.settingsDelta.operations]
                : [];

            if (invalidFailedItems.length > 0) {
                const invalidAvatars = invalidFailedItems.map((item) => item.avatar);
                const confirmedPermanent = await confirmPermanentDeleteCharacters(deps, invalidAvatars);
                if (confirmedPermanent) {
                    const retryRes = await postDeleteBatch(invalidAvatars, {
                        undoable: false,
                        mediaPaths: firstDeletedList.length === 0 ? mediaPathsToDelete : [],
                        lorebooks: firstDeletedList.length === 0 ? deleteLorebooks : [],
                    });
                    if (!retryRes.ok) {
                        const retryErrPayload = await retryRes.json().catch(() => null);
                        notifyDeleteFailure(retryRes.status, retryRes.statusText, retryErrPayload);
                    } else {
                        const retryResult = await retryRes.json();
                        const retryDeleted = Array.isArray(retryResult?.deleted) ? retryResult.deleted : [];
                        permanentDeletedList = [...new Set([...permanentDeletedList, ...retryDeleted])];
                        Object.assign(permanentDeletedChats, retryResult?.deletedChats || {});
                        if (Array.isArray(retryResult?.updatedGroups)) {
                            allUpdatedGroups.push(...retryResult.updatedGroups);
                        }
                        if (Array.isArray(retryResult?.settingsDelta?.operations)) {
                            allSettingsDeltaOps.push(...retryResult.settingsDelta.operations);
                        }
                    }
                }
            }

            const deletedList = [...new Set([...undoableDeletedList, ...permanentDeletedList])];
            if (deletedList.length === 0) {
                return false;
            }

            const deletedAvatarSet = new Set(deletedList);
            for (const avatar of deletedList) {
                clearAccountFlagsForDelete(deps.accountStorage, avatar);
                const charObj = capturedMetaByAvatar.get(avatar)?.character;
                deps.notifyInfoCharDelete(deps.getCharacterName(charObj) || avatar);
            }

            applyUpdatedGroupsInPlace(deps.groups, allUpdatedGroups);
            deps.reconcileServerSettingsDelta(allSettingsDeltaOps);
            if (deleteLorebooks.length > 0) {
                await deps.syncAfterLorebooksMutated?.();
            }

            for (let i = deps.characters.length - 1; i >= 0; i--) {
                if (deletedAvatarSet.has(deps.characters[i]?.avatar)) {
                    deps.characters.splice(i, 1);
                }
            }

            if (isDeletingActiveCharacter || inTempChat) {
                await deps.teardownActiveChatUI();
            } else {
                if (isDeletingInspectedCharacterInGroup) {
                    deps.setCharacterId(undefined);
                    deps.selectGroupMenu?.(selectedGroupId);
                } else if (inspectedAvatarBeforeDelete) {
                    const shiftedIndex = deps.characters.findIndex((entry) => entry?.avatar === inspectedAvatarBeforeDelete);
                    deps.setCharacterId(shiftedIndex >= 0 ? shiftedIndex : undefined);
                }
                if (selectedGroupId && allUpdatedGroups.some((g) => g?.id === selectedGroupId)) {
                    await deps.refreshActiveGroupMembers?.(selectedGroupId);
                }
                await deps.printCharacters(false);
            }

            if (permanentDeletedList.length > 0) {
                await emitLegacyDeletedEvents(deps, permanentDeletedList, permanentDeletedChats, capturedMetaByAvatar);
            }

            if (!undoToken || undoableDeletedList.length === 0) {
                return true;
            }

            if (deps.eventTypes?.CHAT_TRASHED) {
                for (const avatar of undoableDeletedList) {
                    const chatNames = Array.isArray(undoableDeletedChats?.[avatar]) ? undoableDeletedChats[avatar] : [];
                    for (const chatName of chatNames) {
                        await deps.emitEvent(deps.eventTypes.CHAT_TRASHED, chatName);
                    }
                }
            }

            const deletedCharacterCount = undoableDeletedList.length;
            deps.showUndoToast({
                message: deletedCharacterCount > 1 ? deps.t`Characters deleted.` : deps.t`Character deleted.`,
                onUndo: async () => {
                    try {
                        await deps.flushPendingSettingsSave();
                        const restoreResult = await restoreTrashToken(undoToken, {
                            getRequestHeaders: deps.getRequestHeaders,
                            fetchImpl: fetchFn,
                        });

                        deps.reconcileServerSettingsDelta(restoreResult.settingsDelta?.operations || []);
                        applyUpdatedGroupsInPlace(deps.groups, restoreResult.updatedGroups);

                        for (const avatar of undoableDeletedList) {
                            restoreAccountFlags(deps.accountStorage, avatar, capturedMetaByAvatar.get(avatar)?.accountFlags);
                        }

                        const worldInfoRestored = Array.isArray(restoreResult.restored?.repoRecords)
                        && restoreResult.restored.repoRecords.some((rec) => rec?.kind === 'world_info');
                        if (worldInfoRestored || deleteLorebooks.length > 0) {
                            await deps.syncAfterLorebooksMutated?.();
                        }

                        // Preserve any surviving active character selection across array reinsertion.
                        const survivingActiveAvatar = deps.getThisChid() !== undefined && deps.characters[deps.getThisChid()]
                            ? String(deps.characters[deps.getThisChid()].avatar || '')
                            : '';

                        const orderedTargets = undoableDeletedList
                            .map((avatar) => ({ avatar, meta: capturedMetaByAvatar.get(avatar) }))
                            .sort((a, b) => (a.meta?.id ?? Number.MAX_SAFE_INTEGER) - (b.meta?.id ?? Number.MAX_SAFE_INTEGER));

                        for (const { avatar, meta } of orderedTargets) {
                            const getResponse = await fetchFn('/api/characters/get', {
                                method: 'POST',
                                headers: deps.getRequestHeaders(),
                                body: JSON.stringify({ avatar_url: avatar }),
                                cache: 'no-cache',
                            });
                            if (!getResponse.ok) {
                                throw new Error(`Failed to load restored character ${avatar} (${getResponse.status})`);
                            }
                            const charObj = await getResponse.json();
                            if (charObj && typeof charObj === 'object') {
                                charObj.name = deps.sanitizeCharacterName(deps.getCharacterName(charObj));
                                const prevChat = meta?.character?.chat;
                                charObj.chat = String(charObj.chat || prevChat || deps.buildDefaultChatName(charObj));
                                const existingIdx = deps.characters.findIndex((c) => c?.avatar === charObj.avatar);
                                if (existingIdx >= 0) {
                                    deps.characters[existingIdx] = charObj;
                                } else if (Number.isInteger(meta?.id) && meta.id >= 0 && meta.id <= deps.characters.length) {
                                    deps.characters.splice(meta.id, 0, charObj);
                                } else {
                                    deps.characters.push(charObj);
                                }
                                await deps.invalidateCharacterResource?.(avatar);
                            }
                        }

                        if (
                            isDeletingActiveCharacter
                        && activeAvatarBeforeDelete
                        && undoableDeletedList.includes(activeAvatarBeforeDelete)
                        && deps.getThisChid() === undefined
                        && !deps.getSelectedGroup()
                        ) {
                            const restoredIndex = deps.characters.findIndex((entry) => entry?.avatar === activeAvatarBeforeDelete);
                            if (restoredIndex >= 0) {
                                await deps.selectCharacterById(restoredIndex, { skipSwitchGuard: true });
                            }
                        } else if (survivingActiveAvatar) {
                            const shiftedIndex = deps.characters.findIndex((entry) => entry?.avatar === survivingActiveAvatar);
                            if (shiftedIndex >= 0) {
                                deps.setCharacterId(shiftedIndex);
                            }
                        }

                        await deps.printCharacters(false);
                        if (deps.eventTypes?.CHAT_RESTORED) {
                            for (const avatar of undoableDeletedList) {
                                const chatNames = Array.isArray(undoableDeletedChats?.[avatar]) ? undoableDeletedChats[avatar] : [];
                                for (const chatName of chatNames) {
                                    await deps.emitEvent(deps.eventTypes.CHAT_RESTORED, chatName);
                                }
                            }
                        }
                    } catch (error) {
                        console.error('Failed to restore deleted characters from server trash', error);
                        if (error?.status === 409 || error?.code === 'restore_collision') {
                            const conflictName = String(error?.conflicts?.[0]?.target || error?.conflicts?.[0]?.name || '');
                            deps.toastr.error(
                                conflictName
                                    ? deps.t`Cannot undo deletion because ${conflictName} already exists.`
                                    : deps.t`Cannot undo deletion because a target with the same name already exists.`,
                            );
                        } else if (error?.status === 404 || error?.code === 'trash_not_found') {
                            deps.toastr.error(deps.t`Undo window expired or deleted data is no longer available.`);
                        } else if (error?.status === 503 || error?.code === 'storage_read_only') {
                            deps.toastr.error(deps.t`Storage is currently read-only.`);
                        } else {
                            deps.toastr.error(deletedCharacterCount > 1 ? deps.t`Failed to restore characters.` : deps.t`Failed to restore character.`);
                        }
                    }
                },
                onCommit: async () => {
                    try {
                        await commitTrashToken(undoToken, {
                            getRequestHeaders: deps.getRequestHeaders,
                            fetchImpl: fetchFn,
                        });
                    } catch (error) {
                        if (error?.status !== 404 && error?.code !== 'trash_not_found') {
                            const statusDetail = error?.status ? ` (HTTP ${error.status})` : '';
                            console.error(`Failed to commit character trash token${statusDetail}: ${error?.message || error}`, error);
                        }
                    }
                    await emitLegacyDeletedEvents(deps, undoableDeletedList, undoableDeletedChats, capturedMetaByAvatar);
                },
            });

            return true;
        } finally {
            deps.setDeletionInProgress(false);
        }
    } finally {
        if (!guardPromise?.releaseBumpedEpoch?.() && guardTransitionEpoch !== null) {
            deps.releaseChatTransition?.(guardTransitionEpoch);
        }
    }
}
