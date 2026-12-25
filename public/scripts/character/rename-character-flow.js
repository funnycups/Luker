// SPDX-License-Identifier: AGPL-3.0-or-later

import { createIdempotencyHeaders } from '../lib/idempotency.js';

/**
 * Executes the client-side atomic character rename flow using explicit UI/storage
 * dependencies so tests can drive the real `/api/characters/rename-atomic` cascade
 * without loading the full `script.js` shell.
 *
 * @param {number|string} characterId Character array index.
 * @param {string} newValue Display name.
 * @param {object} [options]
 * @param {boolean} [options.silent=false] Suppress prompts and toasts.
 * @param {boolean?} [options.renameChats=null] Rename past chats; null prompts when not silent.
 * @param {string} [options.previousDisplayName=''] Old display name, used to match auto-generated chat file names.
 * @param {boolean} [options.renameChatFiles=false] Rename auto-generated chat files to the new name.
 * @param {boolean} [options.deferSelection=false] Skip selecting/reloading the renamed character when the caller opens the chat itself.
 * @param {object} deps Runtime dependencies from `public/script.js`.
 * @returns {Promise<string>} New avatar filename.
 */
export async function executeCharacterRename(
    characterId,
    newValue,
    { silent = false, renameChats = null, previousDisplayName = '', renameChatFiles = false, deferSelection = false } = {},
    deps,
) {
    const {
        characters,
        getCharacterName,
        sanitizeDisplayName,
        getRequestHeaders,
        flushPendingSettingsSave,
        reconcileServerSettingsDelta,
        renameGroupMember,
        accountStorage,
        invalidateCharacterResource,
        invalidatePresetStateCache,
        eventSource,
        event_types,
        toastr,
        Popup,
        POPUP_RESULT,
        t,
        setCharacterId,
        printCharacters,
        selectCharacterById,
        updateSelectedChatPole,
        delay,
        getThisChid,
    } = deps;

    const oldAvatar = characters[characterId].avatar;
    const previousChatPointer = String(characters[characterId]?.chat || '');
    const previousDisplayNameResolved = previousDisplayName || getCharacterName(characters[characterId]) || '';

    const renamePastChatsConfirm = renameChats !== null
        ? Boolean(renameChats)
        : silent
            ? false
            : await Popup.show.confirm(
                t`Rename Character`,
                `<p>${t`Past chats will still contain the old character name. Would you like to update the character name in previous chats as well?`}</p>`,
            ) == POPUP_RESULT.AFFIRMATIVE;

    const renameHeaders = createIdempotencyHeaders(getRequestHeaders());
    await flushPendingSettingsSave();

    const activeChatBefore = previousChatPointer.replace(/\.jsonl$/i, '');
    const response = await fetch('/api/characters/rename-atomic', {
        method: 'POST',
        headers: renameHeaders,
        body: JSON.stringify({
            avatarUrl: oldAvatar,
            newName: String(newValue),
            renameChats: renamePastChatsConfirm,
            renameSprites: true,
            previousDisplayName: previousDisplayNameResolved,
            renameChatFiles: Boolean(renameChatFiles),
            activeChat: activeChatBefore,
        }),
        cache: 'no-cache',
    });

    if (!response.ok) {
        const errPayload = await response.json().catch(() => null);
        throw new Error(errPayload?.error || 'Could not rename the character');
    }

    const data = await response.json();
    const newAvatar = data.newAvatar;

    // Reconcile server-mutated settings first so CHARACTER_RENAMED listeners
    // (such as gallery folder re-binding) observe the migrated state without
    // scheduling redundant debounced saves.
    reconcileServerSettingsDelta(data.settingsDelta?.operations || []);

    let newChId = characters.findIndex(c => c?.avatar === oldAvatar);
    if (newChId === -1 && characters[characterId]?.avatar === oldAvatar) {
        newChId = Number(characterId);
    }

    if (data.character && typeof data.character === 'object') {
        const nextChar = data.character;
        nextChar.name = sanitizeDisplayName(getCharacterName(nextChar));
        if (!nextChar.chat && previousChatPointer) {
            nextChar.chat = previousChatPointer;
        }
        nextChar.chat = String(nextChar.chat ?? '');
        if (newChId >= 0) {
            characters[newChId] = nextChar;
        } else {
            newChId = characters.length;
            characters.push(nextChar);
        }
    } else if (newChId === -1) {
        throw new Error('Newly renamed character was lost?');
    }

    // Migrate per-character alert flags keyed by avatar filename so renaming
    // or replacing with a new name does not re-trigger first-open alerts.
    if (oldAvatar && newAvatar && oldAvatar !== newAvatar) {
        for (const [oldKey, newKey] of [
            [`AlertWI_${oldAvatar}`, `AlertWI_${newAvatar}`],
            [`AlertRegex_${oldAvatar}`, `AlertRegex_${newAvatar}`],
            [`mediaWarningShown:${oldAvatar}`, `mediaWarningShown:${newAvatar}`],
            [`AlertSkills_${oldAvatar}`, `AlertSkills_${newAvatar}`],
        ]) {
            const existing = accountStorage.getItem(oldKey);
            if (existing !== null) {
                accountStorage.setItem(newKey, existing);
                accountStorage.removeItem(oldKey);
            }
        }
    }

    await invalidateCharacterResource(oldAvatar);
    if (newAvatar && newAvatar !== oldAvatar) {
        await invalidateCharacterResource(newAvatar);
        if (typeof invalidatePresetStateCache === 'function') {
            await invalidatePresetStateCache({ target: { avatar: oldAvatar } });
            await invalidatePresetStateCache({ target: { avatar: newAvatar } });
        }
    }

    await eventSource.emit(event_types.CHARACTER_RENAMED, oldAvatar, newAvatar);

    const nextDisplayName = (data.character ? getCharacterName(data.character) : '') || String(newValue);
    await renameGroupMember(oldAvatar, newAvatar, nextDisplayName, { updatedGroups: data.updatedGroups || [] });

    for (const failed of data.failedChatFiles || []) {
        const fileName = String(failed?.file_name || '');
        if (fileName) {
            toastr.error(t`Past chat could not be updated: ${fileName}`);
        }
    }
    for (const entry of data.renamedChatFiles || []) {
        const oldBase = String(entry?.oldBase || '').replace(/\.jsonl$/i, '');
        const newBase = String(entry?.newBase || '').replace(/\.jsonl$/i, '');
        if (!oldBase || !newBase) {
            continue;
        }
        if (String(characters[newChId]?.chat || '').replace(/\.jsonl$/i, '') === oldBase) {
            characters[newChId].chat = newBase;
            updateSelectedChatPole(newBase);
        } else if (String(characters[newChId]?.chat || '').replace(/\.jsonl$/i, '') === newBase) {
            updateSelectedChatPole(newBase);
        }
        await eventSource.emit(event_types.CHAT_RENAMED, {
            avatarId: newAvatar,
            groupId: null,
            oldFileName: `${oldBase}.jsonl`,
            newFileName: `${newBase}.jsonl`,
        });
    }

    setCharacterId(newChId);
    await printCharacters(false);

    if (!deferSelection) {
        // Clear this_chid briefly so selectCharacterById loads the renamed
        // character's chat cleanly once.
        setCharacterId(undefined);
        await selectCharacterById(newChId, { skipSwitchGuard: true });
        await delay(1);

        if (getThisChid() === undefined) {
            throw new Error('New character not selected');
        }
    }

    if (!silent) {
        if (renamePastChatsConfirm) {
            toastr.success(t`Character renamed and past chats updated!`, t`Rename Character`);
        } else {
            toastr.success(t`Character renamed!`, t`Rename Character`);
        }
    }

    return newAvatar;
}
