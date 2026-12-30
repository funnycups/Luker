// SPDX-License-Identifier: AGPL-3.0-or-later

import { deduplicateBoundLorebooks } from '../character/delete-character-flow.js';
import { createIdempotencyHeaders } from '../lib/idempotency.js';
import { commitTrashToken, restoreTrashToken } from '../lib/trash-client.js';

async function confirmPermanentDeleteResource(deps, message) {
    if (typeof deps.confirmPermanentDelete === 'function') {
        return Boolean(await deps.confirmPermanentDelete(message));
    }
    if (typeof document === 'undefined') {
        return false;
    }
    const { Popup } = await import('../popup.js');
    if (typeof Popup?.show?.confirm !== 'function') {
        return false;
    }
    return Boolean(await Popup.show.confirm(deps.t`Permanently delete unreadable files?`, message));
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
        if (Array.isArray(updated.members)) {
            existing.members = [...updated.members];
        }
        if (Array.isArray(updated.disabled_members)) {
            existing.disabled_members = [...updated.disabled_members];
        }
        if (Array.isArray(updated.chats)) {
            existing.chats = [...updated.chats];
        }
        if (updated.chat_id !== undefined) {
            existing.chat_id = updated.chat_id;
        }
    }
}

function notifyTrashRestoreError(error, deps, fallbackMessage) {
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
        deps.toastr.error(fallbackMessage);
    }
}

function logTrashCommitFailure(scopeLabel, error) {
    if (error?.status === 404 || error?.code === 'trash_not_found') {
        return;
    }
    const statusDetail = error?.status ? ` (HTTP ${error.status})` : '';
    console.error(`Failed to commit ${scopeLabel} trash token${statusDetail}: ${error?.message || error}`, error);
}

async function resolveChatDeletionExtras(deps, candidateRequest, { confirmLabel, skipLabel, errorTitle }) {
    let mediaPaths = [];
    let deleteLorebooks = [];
    try {
        const candidates = await deps.fetchMediaDeletionCandidates(candidateRequest);
        const items = (candidates?.groups || []).flatMap((group) => group?.items || []);
        if (items.length > 0) {
            const decision = await deps.promptMediaDeletion({
                groups: [{ kind: 'image', title: deps.t`Images`, items }],
                confirmLabel,
                skipLabel,
            });
            if (decision?.action === 'cancel') {
                return { cancelled: true, mediaPaths: [], deleteLorebooks: [] };
            }
            if (decision?.action === 'delete' && Array.isArray(decision.paths)) {
                mediaPaths = [...new Set(decision.paths)];
            }
        }

        const boundLorebookEntries = deduplicateBoundLorebooks(candidates?.boundLorebooks);
        if (boundLorebookEntries.length > 0) {
            const confirmedLorebook = await deps.promptBoundLorebooksDeletion(boundLorebookEntries);
            if (confirmedLorebook) {
                deleteLorebooks = boundLorebookEntries.map((entry) => entry.name);
            }
        }
    } catch (error) {
        const detail = String(error?.message || error || '').trim();
        console.error('Failed to inspect chat deletion candidates:', error);
        if (detail) {
            deps.toastr.error(detail, errorTitle);
        } else {
            deps.toastr.error(errorTitle);
        }
        return { cancelled: true, mediaPaths: [], deleteLorebooks: [] };
    }
    return { cancelled: false, mediaPaths, deleteLorebooks };
}

/**
 * Executes atomic solo character chat deletion against `POST /api/chats/delete-atomic`
 * with single-precheck media/lorebook prompts, settings flush barrier, idempotency key,
 * server-selected fallback chat, and server-trash Undo Toast.
 *
 * @param {object} deps Runtime dependencies injected by `public/script.js`
 * @param {string|number} characterId
 * @param {string} fileName
 * @param {{ mediaPrompt?: boolean, skipSwitchGuard?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
export async function executeDeleteCharacterChatFlow(
    deps,
    characterId,
    fileName,
    { mediaPrompt = true, skipSwitchGuard = false } = {},
) {
    await deps.unshallowCharacter(characterId);

    const character = deps.characters[characterId];
    if (!character) {
        console.warn(`Character with ID ${characterId} not found.`);
        return false;
    }

    const previousSelectedChat = String(character.chat || '');
    const chatFileBase = String(fileName || '').replace(/\.jsonl$/i, '');
    const deletedCurrentChat = previousSelectedChat.replace(/\.jsonl$/i, '') === chatFileBase;

    let guardPromise = null;
    let guardTransitionEpoch = null;
    try {
        if (deletedCurrentChat && !deps.getSelectedGroup() && Number(characterId) === Number(deps.getThisChid())) {
            guardPromise = deps.confirmChatSwitchGuard({ skipConfirmation: skipSwitchGuard });
            const confirmed = await guardPromise;
            guardTransitionEpoch = guardPromise?.getBumpedEpoch?.() ?? null;
            if (!confirmed) {
                return false;
            }
        }

        let mediaPaths = [];
        let deleteLorebooks = [];
        if (mediaPrompt) {
            const extras = await resolveChatDeletionExtras(
                deps,
                {
                    scope: 'chat',
                    char_dir: String(character.avatar || '').replace(/\.png$/i, ''),
                    chat_name: chatFileBase,
                },
                {
                    confirmLabel: deps.t`Delete chat and selected images`,
                    skipLabel: deps.t`Delete chat only`,
                    errorTitle: deps.t`Failed to delete chat.`,
                },
            );
            if (extras.cancelled) {
                return false;
            }
            mediaPaths = extras.mediaPaths;
            deleteLorebooks = extras.deleteLorebooks;
        }

        const fetchFn = deps.fetch || globalThis.fetch;
        await deps.flushPendingSettingsSave();

        const postDeleteChat = (undoable) => fetchFn('/api/chats/delete-atomic', {
            method: 'POST',
            headers: createIdempotencyHeaders(deps.getRequestHeaders()),
            body: JSON.stringify({
                avatarUrl: character.avatar,
                chatFile: chatFileBase,
                mediaPaths,
                ...(deleteLorebooks.length > 0 ? { deleteLorebooks } : {}),
                selectFallbackChat: deletedCurrentChat,
                undoable,
            }),
            cache: 'no-cache',
        });

        let response = await postDeleteChat(true);

        if (!response.ok) {
            let errPayload = await response.json().catch(() => null);
            if (response.status === 422 && errPayload?.code === 'invalid_resource') {
                const confirmedPermanent = await confirmPermanentDeleteResource(
                    deps,
                    deps.t`This chat contains unreadable data and cannot be moved to trash. Permanently delete it? This cannot be undone.`,
                );
                if (!confirmedPermanent) {
                    return false;
                }
                response = await postDeleteChat(false);
                if (!response.ok) {
                    errPayload = await response.json().catch(() => null);
                }
            }
            if (!response.ok) {
                if (response.status === 503 || errPayload?.error === 'storage_read_only') {
                    deps.toastr.error(deps.t`Storage is currently read-only.`);
                } else if (response.status === 404 || errPayload?.code === 'chat_not_found') {
                    deps.toastr.error(deps.t`This chat no longer exists. Reload the chat list and try again.`);
                } else {
                    deps.toastr.error(deps.t`Failed to delete chat.`);
                }
                console.error('Failed to delete chat for character.');
                return false;
            }
        }

        const result = await response.json();
        const hasDeletedLorebooks = Boolean(result.deletedLorebook)
        || (Array.isArray(result.deletedLorebooks) && result.deletedLorebooks.length > 0);
        deps.reconcileServerSettingsDelta(result.settingsDelta?.operations || []);
        if (hasDeletedLorebooks) {
            await deps.syncAfterLorebooksMutated?.();
        }

        const nextChatFile = typeof result.nextChatFile === 'string' && result.nextChatFile ? result.nextChatFile : '';
        const replacementChatName = nextChatFile || deps.buildDefaultChatName(character);

        if (deletedCurrentChat) {
            if (Number(characterId) === Number(deps.getThisChid())) {
                await deps.transitionToReplacementChat(characterId, replacementChatName);
            } else {
                character.chat = replacementChatName;
            }
        }

        const undoToken = typeof result?.undoToken === 'string' && result.undoToken ? result.undoToken : null;
        if (!undoToken) {
            deps.toastr.success(deps.t`Chat deleted.`);
            await deps.emitEvent(deps.eventTypes.CHAT_DELETED, fileName);
            return true;
        }

        if (deps.eventTypes?.CHAT_TRASHED) {
            await deps.emitEvent(deps.eventTypes.CHAT_TRASHED, fileName);
        }

        deps.showUndoToast({
            message: deps.t`Chat deleted.`,
            onUndo: async () => {
                try {
                    await deps.flushPendingSettingsSave();
                    const restoreResult = await restoreTrashToken(undoToken, {
                        getRequestHeaders: deps.getRequestHeaders,
                        fetchImpl: fetchFn,
                    });

                    deps.reconcileServerSettingsDelta(restoreResult.settingsDelta?.operations || []);
                    const lorebookRestored = Array.isArray(restoreResult.restored?.repoRecords)
                    && restoreResult.restored.repoRecords.some((rec) => rec?.kind === 'world_info');
                    if (lorebookRestored || hasDeletedLorebooks) {
                        await deps.syncAfterLorebooksMutated?.();
                    }

                    const restoredPointer = Array.isArray(restoreResult.updatedCharacters)
                        ? restoreResult.updatedCharacters.find((c) => c?.avatar === character.avatar)?.chat
                        : undefined;

                    if (deletedCurrentChat) {
                        if (Number(characterId) !== Number(deps.getThisChid())) {
                            if (restoredPointer || String(character.chat || '') === replacementChatName) {
                                character.chat = restoredPointer || chatFileBase;
                            }
                        } else if (restoredPointer || String(character.chat || '') === replacementChatName) {
                            character.chat = restoredPointer || chatFileBase;
                            await deps.reopenRestoredChat(characterId, chatFileBase);
                        }
                    }

                    await deps.refreshVisibleDeletedChatViews(fileName);
                    if (deps.eventTypes?.CHAT_RESTORED) {
                        await deps.emitEvent(deps.eventTypes.CHAT_RESTORED, fileName);
                    }
                } catch (error) {
                    console.error('Failed to restore chat from server trash', error);
                    notifyTrashRestoreError(error, deps, deps.t`Failed to restore chat.`);
                }
            },
            onCommit: async () => {
                try {
                    await commitTrashToken(undoToken, {
                        getRequestHeaders: deps.getRequestHeaders,
                        fetchImpl: fetchFn,
                    });
                } catch (error) {
                    logTrashCommitFailure('chat', error);
                }
                await deps.emitEvent(deps.eventTypes.CHAT_DELETED, fileName);
            },
        });

        return true;
    } finally {
        if (!guardPromise?.releaseBumpedEpoch?.() && guardTransitionEpoch !== null) {
            deps.releaseChatTransition?.(guardTransitionEpoch);
        }
    }
}

/**
 * Executes atomic group chat deletion against `POST /api/chats/group/delete-atomic`
 * with single-precheck media/lorebook prompts, settings flush barrier, idempotency key,
 * atomic GroupRepo update, and server-trash Undo Toast (emitting `GROUP_CHAT_DELETED`
 * only on commit after confirmed server success).
 *
 * @param {object} deps Runtime dependencies injected by `public/scripts/group-chats.js`
 * @param {string} groupId
 * @param {string} chatId
 * @param {{ jumpToNewChat?: boolean, mediaPrompt?: boolean, skipSwitchGuard?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
export async function executeDeleteGroupChatFlow(
    deps,
    groupId,
    chatId,
    { jumpToNewChat = true, mediaPrompt = true, skipSwitchGuard = false } = {},
) {
    const group = deps.groups.find((x) => x.id === groupId);
    if (!group || !group.chats.includes(chatId)) {
        return false;
    }

    const previousGroupChatId = String(group.chat_id || '');
    const deletedCurrentChat = previousGroupChatId === chatId;
    let guardPromise = null;
    let guardTransitionEpoch = null;
    try {
        if (deletedCurrentChat && deps.getSelectedGroup() === groupId && jumpToNewChat) {
            guardPromise = deps.confirmChatSwitchGuard({ skipConfirmation: skipSwitchGuard });
            const confirmed = await guardPromise;
            guardTransitionEpoch = guardPromise?.getBumpedEpoch?.() ?? null;
            if (!confirmed) {
                return false;
            }
        }

        let mediaPaths = [];
        let deleteLorebooks = [];
        if (mediaPrompt) {
            const extras = await resolveChatDeletionExtras(
                deps,
                {
                    scope: 'chat',
                    is_group: true,
                    chat_name: String(chatId),
                },
                {
                    confirmLabel: deps.t`Delete group chat and selected images`,
                    skipLabel: deps.t`Delete group chat only`,
                    errorTitle: deps.t`Group chat could not be deleted`,
                },
            );
            if (extras.cancelled) {
                return false;
            }
            mediaPaths = extras.mediaPaths;
            deleteLorebooks = extras.deleteLorebooks;
        }

        const fetchFn = deps.fetch || globalThis.fetch;
        await deps.flushPendingSettingsSave();

        const postDeleteGroupChat = (undoable) => fetchFn('/api/chats/group/delete-atomic', {
            method: 'POST',
            headers: createIdempotencyHeaders(deps.getRequestHeaders()),
            body: JSON.stringify({
                groupId,
                chatFile: chatId,
                mediaPaths,
                ...(deleteLorebooks.length > 0 ? { deleteLorebooks } : {}),
                selectFallbackChat: deletedCurrentChat,
                undoable,
            }),
            cache: 'no-cache',
        });

        let response = await postDeleteGroupChat(true);

        if (!response.ok) {
            let errPayload = await response.json().catch(() => null);
            if (response.status === 422 && errPayload?.code === 'invalid_resource') {
                const confirmedPermanent = await confirmPermanentDeleteResource(
                    deps,
                    deps.t`This chat contains unreadable data and cannot be moved to trash. Permanently delete it? This cannot be undone.`,
                );
                if (!confirmedPermanent) {
                    return false;
                }
                response = await postDeleteGroupChat(false);
                if (!response.ok) {
                    errPayload = await response.json().catch(() => null);
                }
            }
            if (!response.ok) {
                if (response.status === 503 || errPayload?.error === 'storage_read_only') {
                    deps.toastr.error(deps.t`Storage is currently read-only.`);
                } else {
                    deps.toastr.error(
                        deps.t`Check the server connection and reload the page to prevent data loss.`,
                        deps.t`Group chat could not be deleted`,
                    );
                }
                console.error('Group chat could not be deleted');
                return false;
            }
        }

        const result = await response.json();
        const hasDeletedLorebooks = Boolean(result.deletedLorebook)
        || (Array.isArray(result.deletedLorebooks) && result.deletedLorebooks.length > 0);
        deps.reconcileServerSettingsDelta(result.settingsDelta?.operations || []);
        if (hasDeletedLorebooks) {
            await deps.syncAfterLorebooksMutated?.();
        }

        if (result.updatedGroup && typeof result.updatedGroup === 'object') {
            group.chats = Array.isArray(result.updatedGroup.chats) ? [...result.updatedGroup.chats] : [];
            group.chat_id = result.updatedGroup.chat_id ?? '';
        } else {
            group.chats = group.chats.filter((name) => name !== chatId);
        }

        if (deletedCurrentChat) {
            if (deps.getSelectedGroup() === groupId && jumpToNewChat) {
                deps.updateChatMetadata({}, true);
                if (group.chats.length > 0) {
                    const fallbackChatId = (typeof result.nextChatFile === 'string' && result.nextChatFile)
                        ? result.nextChatFile
                        : group.chats[group.chats.length - 1];
                    await deps.openGroupChat(groupId, fallbackChatId, { skipSwitchGuard: true });
                } else {
                    await deps.createNewGroupChat(groupId);
                }
            }
        }

        const replacementChatId = String(group.chat_id || '');
        const undoToken = typeof result?.undoToken === 'string' && result.undoToken ? result.undoToken : null;

        if (!undoToken) {
            deps.toastr.success(deps.t`Group chat deleted.`);
            await deps.emitEvent(deps.eventTypes.GROUP_CHAT_DELETED, chatId);
            return true;
        }

        if (deps.eventTypes?.GROUP_CHAT_TRASHED) {
            await deps.emitEvent(deps.eventTypes.GROUP_CHAT_TRASHED, chatId);
        }

        deps.showUndoToast({
            message: deps.t`Group chat deleted.`,
            onUndo: async () => {
                try {
                    await deps.flushPendingSettingsSave();
                    const restoreResult = await restoreTrashToken(undoToken, {
                        getRequestHeaders: deps.getRequestHeaders,
                        fetchImpl: fetchFn,
                    });

                    deps.reconcileServerSettingsDelta(restoreResult.settingsDelta?.operations || []);
                    const liveGroupChatIdBeforeApply = String(group.chat_id || '');
                    applyUpdatedGroupsInPlace(deps.groups, restoreResult.updatedGroups);

                    const lorebookRestored = Array.isArray(restoreResult.restored?.repoRecords)
                    && restoreResult.restored.repoRecords.some((rec) => rec?.kind === 'world_info');
                    if (lorebookRestored || hasDeletedLorebooks) {
                        await deps.syncAfterLorebooksMutated?.();
                    }

                    const restoredEntry = Array.isArray(restoreResult.updatedGroups)
                        ? restoreResult.updatedGroups.find((g) => String(g?.id) === String(groupId))
                        : null;
                    const shouldReopenDeletedChat = deletedCurrentChat
                    && deps.getSelectedGroup() === groupId
                    && (liveGroupChatIdBeforeApply === replacementChatId || Boolean(restoredEntry?.chatIdRestored));

                    if (shouldReopenDeletedChat) {
                        await deps.openGroupChat(groupId, chatId, { skipSwitchGuard: true });
                    } else if (deps.isPastChatsPopupVisible?.()) {
                        await deps.displayPastChats([chatId]);
                    }

                    await deps.refreshWelcomeScreenIfVisible?.();
                    if (deps.eventTypes?.GROUP_CHAT_RESTORED) {
                        await deps.emitEvent(deps.eventTypes.GROUP_CHAT_RESTORED, chatId);
                    }
                } catch (error) {
                    console.error('Failed to restore group chat from server trash', error);
                    notifyTrashRestoreError(error, deps, deps.t`Failed to restore group chat.`);
                }
            },
            onCommit: async () => {
                try {
                    await commitTrashToken(undoToken, {
                        getRequestHeaders: deps.getRequestHeaders,
                        fetchImpl: fetchFn,
                    });
                } catch (error) {
                    logTrashCommitFailure('group chat', error);
                }
                await deps.emitEvent(deps.eventTypes.GROUP_CHAT_DELETED, chatId);
            },
        });

        return true;
    } finally {
        if (!guardPromise?.releaseBumpedEpoch?.() && guardTransitionEpoch !== null) {
            deps.releaseChatTransition?.(guardTransitionEpoch);
        }
    }
}

/**
 * Executes atomic group deletion against `POST /api/groups/delete-atomic`
 * with settings flush barrier, idempotency key, settings delta reconciliation,
 * server-trash Undo Toast, and deferred `GROUP_CHAT_DELETED` emission on commit
 * after confirmed server success.
 *
 * @param {object} deps Runtime dependencies injected by `public/scripts/group-chats.js`
 * @param {string} id Group ID
 * @returns {Promise<boolean>}
 */
export async function executeDeleteGroupFlow(deps, id) {
    const groupIdx = deps.groups.findIndex((x) => x.id === id);
    const group = groupIdx >= 0 ? deps.groups[groupIdx] : null;
    const wasSelectedGroup = deps.getSelectedGroup() === id;

    const fetchFn = deps.fetch || globalThis.fetch;
    await deps.flushPendingSettingsSave();

    const postDeleteGroup = (undoable) => fetchFn('/api/groups/delete-atomic', {
        method: 'POST',
        headers: createIdempotencyHeaders(deps.getRequestHeaders()),
        body: JSON.stringify({ groupId: id, undoable }),
        cache: 'no-cache',
    });

    let response = await postDeleteGroup(true);

    if (!response.ok) {
        let errPayload = await response.json().catch(() => null);
        if (response.status === 422 && errPayload?.code === 'invalid_resource') {
            const confirmedPermanent = await confirmPermanentDeleteResource(
                deps,
                deps.t`This group contains unreadable chat data and cannot be moved to trash. Permanently delete it? This cannot be undone.`,
            );
            if (!confirmedPermanent) {
                return false;
            }
            response = await postDeleteGroup(false);
            if (!response.ok) {
                errPayload = await response.json().catch(() => null);
            }
        }
        if (!response.ok) {
            if (response.status === 503 || errPayload?.error === 'storage_read_only') {
                deps.toastr.error(deps.t`Storage is currently read-only.`);
            } else if (response.status === 404 || errPayload?.code === 'group_not_found') {
                deps.toastr.error(deps.t`Group not found.`);
            } else {
                deps.toastr.error(deps.t`Failed to delete group.`);
            }
            return false;
        }
    }

    const result = await response.json();
    deps.reconcileServerSettingsDelta(result.settingsDelta?.operations || []);
    const deletedChatIds = Array.isArray(result.deletedChats)
        ? result.deletedChats
        : (group && Array.isArray(group.chats) ? [...group.chats] : []);

    if (wasSelectedGroup) {
        deps.bumpChatTransitionEpoch();
    }
    if (groupIdx >= 0) {
        deps.groups.splice(groupIdx, 1);
    }

    await deps.teardownDeletedGroupUI({ groupId: id, wasSelectedGroup });

    const emitGroupChatsDeleted = async () => {
        for (const chatId of deletedChatIds) {
            await deps.emitEvent(deps.eventTypes.GROUP_CHAT_DELETED, chatId);
        }
    };

    const undoToken = typeof result?.undoToken === 'string' && result.undoToken ? result.undoToken : null;
    if (!undoToken) {
        await emitGroupChatsDeleted();
        return true;
    }

    if (deps.eventTypes?.GROUP_CHAT_TRASHED) {
        for (const chatId of deletedChatIds) {
            await deps.emitEvent(deps.eventTypes.GROUP_CHAT_TRASHED, chatId);
        }
    }

    deps.showUndoToast({
        message: deps.t`Group deleted.`,
        onUndo: async () => {
            try {
                await deps.flushPendingSettingsSave();
                const restoreResult = await restoreTrashToken(undoToken, {
                    getRequestHeaders: deps.getRequestHeaders,
                    fetchImpl: fetchFn,
                });

                deps.reconcileServerSettingsDelta(restoreResult.settingsDelta?.operations || []);
                await deps.getGroups();
                await deps.printCharacters(false);

                if (wasSelectedGroup && !deps.getSelectedGroup() && deps.getThisChid() === undefined) {
                    await deps.openGroupById(id, { skipSwitchGuard: true });
                }
                if (deps.eventTypes?.GROUP_CHAT_RESTORED) {
                    for (const chatId of deletedChatIds) {
                        await deps.emitEvent(deps.eventTypes.GROUP_CHAT_RESTORED, chatId);
                    }
                }
            } catch (error) {
                console.error('Failed to restore group from server trash', error);
                notifyTrashRestoreError(error, deps, deps.t`Failed to restore group.`);
            }
        },
        onCommit: async () => {
            try {
                await commitTrashToken(undoToken, {
                    getRequestHeaders: deps.getRequestHeaders,
                    fetchImpl: fetchFn,
                });
            } catch (error) {
                logTrashCommitFailure('group', error);
            }
            await emitGroupChatsDeleted();
        },
    });

    return true;
}

/**
 * Executes atomic solo or group chat rename via `POST /api/chats/rename-atomic`,
 * updating character PNG pointer / group membership in memory without extra round trips.
 *
 * @param {object} deps Runtime dependencies injected by `public/script.js`
 * @param {{ characterId?: string|number, groupId?: string, oldFileName: string, newFileName: string, loader?: boolean }} params
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function executeRenameChatFlow(
    deps,
    { characterId, groupId, oldFileName, newFileName, loader: showLoader },
) {
    const currentChatId = deps.getCurrentChatId();
    const currentChatBase = String(currentChatId || '').replace(/\.jsonl$/i, '');
    const oldBase = String(oldFileName || '').replace(/\.jsonl$/i, '');
    const newBase = String(newFileName || '').trim().replace(/\.jsonl$/i, '');

    if (`${oldBase}.jsonl` === `${newBase}.jsonl`) {
        console.debug('Chat rename cancelled, old and new names are the same');
        return { ok: false, error: 'unchanged' };
    }
    if (deps.equalsIgnoreCaseAndAccents(`${oldBase}.jsonl`, `${newBase}.jsonl`)) {
        deps.toastr.warning(deps.t`Name not accepted, as it is the same as before (ignoring case and accents).`, deps.t`Rename Chat`);
        return { ok: false, error: 'unchanged' };
    }

    const fetchFn = deps.fetch || globalThis.fetch;
    const isGroup = Boolean(groupId);
    const avatarUrl = isGroup ? undefined : deps.characters[characterId]?.avatar;
    const selectedGroupId = typeof deps.getSelectedGroup === 'function' ? deps.getSelectedGroup() : null;
    const isRenamingActiveChat = Boolean(currentChatBase) && currentChatBase === oldBase && (
        isGroup
            ? String(selectedGroupId || '') === String(groupId)
            : (!selectedGroupId && String(characterId) === String(deps.getThisChid()))
    );

    if (isRenamingActiveChat && typeof deps.saveChatConditional === 'function') {
        const saved = await deps.saveChatConditional();
        if (saved === false) {
            return { ok: false, error: 'save_failed' };
        }
    }

    const loaderHandle = showLoader ? deps.loader.show({
        slug: 'chat-rename',
        title: deps.t`Rename Chat`,
        message: deps.t`Renaming chat…`,
        toastMode: deps.loader.ToastMode.STATIC,
    }) : null;

    try {
        const headers = createIdempotencyHeaders(deps.getRequestHeaders());
        const response = await fetchFn('/api/chats/rename-atomic', {
            method: 'POST',
            body: JSON.stringify({
                isGroup,
                avatarUrl,
                groupId: isGroup ? groupId : undefined,
                oldFileName: oldBase,
                newFileName: newBase,
            }),
            headers,
            cache: 'no-cache',
        });

        let payload = null;
        try {
            payload = await response.json();
        } catch {
            payload = null;
        }

        if (!response.ok || payload?.error) {
            throw Object.assign(new Error(`Chat rename request failed with HTTP ${response.status}`), {
                status: response.status,
                payload,
            });
        }

        const finalName = payload?.sanitizedFileName || newBase;

        if (isGroup) {
            deps.applyRenamedGroupChat(groupId, oldBase, finalName, payload?.updatedGroup || null);
        } else if (characterId !== undefined && deps.characters[characterId]) {
            const currentCharChat = String(deps.characters[characterId]?.chat || '').replace(/\.jsonl$/i, '');
            if (payload?.updatedCharacterChat || currentCharChat === oldBase) {
                deps.characters[characterId].chat = payload?.updatedCharacterChat || finalName;
                if (payload?.updatedCharacterChat && avatarUrl) {
                    deps.invalidateCharacterResource?.(avatarUrl);
                }
                if (String(characterId) === String(deps.getThisChid())) {
                    deps.updateSelectedChatPole?.(deps.characters[characterId].chat);
                }
            }
        }

        if (isRenamingActiveChat) {
            await deps.reloadCurrentChat();
        }

        const eventData = {
            avatarId: avatarUrl,
            groupId,
            oldFileName: `${oldBase}.jsonl`,
            newFileName: `${finalName}.jsonl`,
        };
        await deps.emitEvent(deps.eventTypes.CHAT_RENAMED, eventData);
        return { ok: true };
    } catch (rawError) {
        console.error('Chat rename error:', rawError);
        const status = Number(rawError?.status) || 0;
        const payload = rawError?.payload || null;
        const detail = [payload?.detail ?? payload?.message, status ? `HTTP ${status}` : ''].filter(Boolean).join('\n');
        await loaderHandle?.hide();
        await deps.delay(500);
        await deps.showRenameFailurePopup(status, payload, detail);
        return { ok: false, error: payload && typeof payload.error === 'string' ? payload.error : 'request_failed' };
    } finally {
        await loaderHandle?.hide();
    }
}

/**
 * Fetches all chat summaries for a group in a single batch call via `POST /api/chats/group/list`.
 *
 * @param {{ getRequestHeaders: () => Record<string, string>, fetch?: typeof fetch }} deps
 * @param {string} groupId
 * @returns {Promise<Array<object>>}
 */
export async function fetchGroupChatList(deps, groupId) {
    if (!groupId) {
        return [];
    }
    const fetchFn = deps.fetch || globalThis.fetch;
    try {
        const response = await fetchFn('/api/chats/group/list', {
            method: 'POST',
            headers: deps.getRequestHeaders(),
            body: JSON.stringify({ groupId }),
            cache: 'no-cache',
        });
        if (!response.ok) {
            return [];
        }
        const data = await response.json();
        return Array.isArray(data) ? data.filter((item) => item && item.file_name) : [];
    } catch (error) {
        console.error(error);
        return [];
    }
}
