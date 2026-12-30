import {
    characters,
    confirmChatSwitchGuard,
    this_chid,
    openCharacterChat,
    chat_metadata,
    getRequestHeaders,
    chat,
    saveChatConditional,
    saveItemizedPrompts,
    setActiveGroup,
    eventSource,
    event_types,
    getCharacterName,
    getCurrentChatDetails,
    getChatTransitionEpoch,
    isChatTransitionInProgress,
    watchChatOpens,
    flushPendingSettingsSave,
    reconcileServerSettingsDelta,
    applyIntegrityFromWritePayloadToTarget,
    resolveChatStateTarget,
    seedChatMetadataSnapshot,
    seedChatMessageSnapshot,
    refreshChatWriteSnapshotsFromServer,
    printCharacters,
} from '../script.js';
import { settleBranchCreated } from './floor-state.js';
import {
    groups,
    openGroupById,
    openGroupChat,
    selected_group,
} from './group-chats.js';
import { getChatStateTargetKey } from './lib/chat-integrity-recovery.js';
import { createIdempotencyHeaders } from './lib/idempotency.js';
import { loader } from './action-loader.js';
import { getLastMessageId } from './macros.js';
import { Popup } from './popup.js';
import { SlashCommand } from './slash-commands/SlashCommand.js';
import { ARGUMENT_TYPE, SlashCommandArgument, SlashCommandNamedArgument } from './slash-commands/SlashCommandArgument.js';
import { commonEnumProviders } from './slash-commands/SlashCommandCommonEnumsProvider.js';
import { SlashCommandParser } from './slash-commands/SlashCommandParser.js';
import { renderTemplateAsync } from './templates.js';
import { t } from './i18n.js';

import {
    getUniqueName,
    isTrueBoolean,
} from './utils.js';

const bookmarkNameToken = 'Checkpoint #';
let branchMutationInFlight = false;

function setBranchMutationButtonsDisabled(disabled) {
    if (typeof $ !== 'function') {
        return;
    }
    const buttons = $('.mes_create_branch, .mes_create_bookmark');
    buttons.toggleClass('disabled', disabled);
    if (disabled) {
        buttons.attr('aria-disabled', 'true');
    } else {
        buttons.removeAttr('aria-disabled');
    }
}

async function runExclusiveBranchMutation(task, fallbackReturnValue = null) {
    if (branchMutationInFlight) {
        return fallbackReturnValue;
    }
    branchMutationInFlight = true;
    setBranchMutationButtonsDisabled(true);
    try {
        return await task();
    } finally {
        branchMutationInFlight = false;
        setBranchMutationButtonsDisabled(false);
    }
}

function buildBranchSourceContext(mesId) {
    const isGroup = Boolean(selected_group);
    const groupId = isGroup ? String(selected_group || '').trim() : '';
    const avatarUrl = isGroup ? '' : String(characters?.[this_chid]?.avatar || '').trim();
    const mainChat = isGroup
        ? groups?.find(x => x.id == selected_group)?.chat_id
        : characters?.[this_chid]?.chat;
    const sourceChatFile = String(mainChat || '').trim();
    const sourceTarget = isGroup
        ? (sourceChatFile ? { is_group: true, id: sourceChatFile } : null)
        : (avatarUrl && sourceChatFile
            ? { is_group: false, avatar_url: avatarUrl, file_name: sourceChatFile }
            : null);

    return {
        isGroup,
        groupId,
        avatarUrl,
        sourceChatFile,
        sourceTarget,
        sourceTargetKey: getChatStateTargetKey(sourceTarget),
        assistantMessageCount: countAssistantMessagesThroughIndex(mesId),
    };
}

function buildBranchTargetFromSource(sourceContext, chatName) {
    const targetChatId = String(chatName || '').trim();
    if (!targetChatId || !sourceContext) {
        return null;
    }
    if (sourceContext.isGroup) {
        return { is_group: true, id: targetChatId };
    }
    return sourceContext.avatarUrl
        ? { is_group: false, avatar_url: sourceContext.avatarUrl, file_name: targetChatId }
        : null;
}

function countAssistantMessagesThroughIndex(messageIndex) {
    const endIndex = Math.max(0, Math.floor(Number(messageIndex || 0)));
    let count = 0;
    for (let index = 0; index <= endIndex && index < chat.length; index++) {
        const message = chat[index];
        if (!message || message.is_system || message.is_user) {
            continue;
        }
        count += 1;
    }
    return count;
}

/**
 * Gets the names of existing chats for the current character or group.
 * @returns {Promise<string[]>} - Returns a promise that resolves to an array of existing chat names.
 */
async function getExistingChatNames() {
    if (selected_group) {
        const group = groups.find(x => x.id == selected_group);
        if (group && Array.isArray(group.chats)) {
            return [...group.chats];
        }

        return [];
    }

    if (this_chid === undefined) {
        return [];
    }

    const character = characters[this_chid];
    if (!character) {
        return [];
    }

    const response = await fetch('/api/characters/chats', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ avatar_url: character.avatar, simple: true }),
    });

    if (response.ok) {
        const data = await response.json();
        const chats = Object.values(data).map(x => x.file_name.replace(/\.jsonl$/i, ''));
        return [...chats];
    }

    return [];
}

/**
 * Checks whether the checkpoint chat linked to a message still exists.
 * If the list of chats can't be retrieved, the checkpoint is assumed to exist.
 * @param {string} checkpointName - Name of the checkpoint chat.
 * @returns {Promise<boolean>} - Whether the checkpoint chat exists.
 */
async function checkpointChatExists(checkpointName) {
    const existingChats = await getExistingChatNames();
    return existingChats.length === 0 || existingChats.includes(checkpointName);
}

async function getBookmarkName({ isReplace = false, forceName = null } = {}) {
    const mainChatName = (getCurrentChatDetails()).sessionName;

    function buildCheckpointName(name, i) {
        // See buildBranchName: same `.jsonl` leak defeats the digit-anchored
        // suffix regex below and causes each checkpoint cycle to accumulate a
        // fresh extension segment.
        let cleanName = name.replace(/\.jsonl$/i, '');
        // Strip off existing suffixes, then build new name
        cleanName = cleanName.replace(new RegExp(` - ${bookmarkNameToken}\\d+$`), '');
        // Strip off legacy old name prefix too
        cleanName = cleanName.replace(new RegExp(`^${bookmarkNameToken}\\d+ - `), '');
        return `${cleanName} - ${bookmarkNameToken}${i}`;
    }
    const existingChats = await getExistingChatNames();
    const suggestedName = getUniqueName(mainChatName, (x) => existingChats.includes(x), { nameBuilder: buildCheckpointName, startIndex: 1 });

    const body = await renderTemplateAsync('createCheckpoint', { isReplace: isReplace, suggestedName: suggestedName });
    let name = forceName ?? await Popup.show.input('Create Checkpoint', body, suggestedName);
    // Special handling for confirmed empty input (=> auto-generate name)
    if (name === '') {
        name = suggestedName;
    }
    if (!name) {
        return null;
    }

    return name;
}

function getMainChatName() {
    if (chat_metadata) {
        if (chat_metadata.main_chat) {
            return chat_metadata.main_chat;
        } else if (selected_group) {
            // groups didn't support bookmarks before chat metadata was introduced
            return null;
        } else if (characters[this_chid].chat && characters[this_chid].chat.includes(bookmarkNameToken)) {
            const tokenIndex = characters[this_chid].chat.lastIndexOf(bookmarkNameToken);
            chat_metadata.main_chat = characters[this_chid].chat.substring(0, tokenIndex).trim();
            return chat_metadata.main_chat;
        }
    }
    return null;
}

export function showBookmarksButtons() {
    try {
        if (selected_group) {
            $('#option_convert_to_group').hide();
        } else {
            $('#option_convert_to_group').show();
        }

        if (chat_metadata.main_chat) {
            // In bookmark chat
            $('#option_back_to_main').show();
            $('#option_new_bookmark').show();
        } else if (!selected_group && !characters[this_chid].chat) {
            // No chat recorded on character
            $('#option_back_to_main').hide();
            $('#option_new_bookmark').hide();
        } else {
            // In main chat
            $('#option_back_to_main').hide();
            $('#option_new_bookmark').show();
        }
    } catch {
        $('#option_back_to_main').hide();
        $('#option_new_bookmark').hide();
        $('#option_convert_to_group').hide();
    }
}

async function saveBookmarkMenu() {
    if (!chat.length) {
        toastr.warning(t`The chat is empty.`, 'Checkpoint creation failed');
        return;
    }

    return await createNewBookmark(chat.length - 1);
}

async function readAtomicErrorPayload(response) {
    try {
        return await response.json();
    } catch {
        return null;
    }
}

function notifyAtomicMutationError(response, errPayload, title, fallbackMessage) {
    if (response.status === 503 || errPayload?.error === 'storage_read_only') {
        toastr.error(t`Storage is currently read-only.`, title);
        return;
    }
    toastr.error(errPayload?.error || fallbackMessage, title);
}

function syncUpdatedGroupChats(updatedGroup, groupId = selected_group) {
    if (!groupId || !updatedGroup || !Array.isArray(updatedGroup.chats)) {
        return;
    }
    const group = groups?.find(x => String(x?.id) === String(groupId));
    if (group) {
        group.chats = [...updatedGroup.chats];
    }
}

async function executeAtomicChatBranch({
    mesId,
    mode,
    swipeId = null,
    targetChatFile = undefined,
    bookmarkName = undefined,
    title,
    fallbackErrorMessage,
}) {
    const sourceContext = buildBranchSourceContext(mesId);
    if (!sourceContext.sourceChatFile || !sourceContext.sourceTarget) {
        toastr.warning('No active chat file.', title);
        return null;
    }

    const isOpenOutdated = watchChatOpens();
    const initialEpoch = getChatTransitionEpoch();
    const isStillOnSourceChat = () => !isOpenOutdated()
        && getChatTransitionEpoch() === initialEpoch
        && !isChatTransitionInProgress()
        && getChatStateTargetKey(resolveChatStateTarget()) === sourceContext.sourceTargetKey;

    const saved = await saveChatConditional();

    if (saved === false || !isStillOnSourceChat()) {
        return null;
    }

    const requestBody = {
        isGroup: sourceContext.isGroup,
        ...(sourceContext.isGroup
            ? { groupId: sourceContext.groupId }
            : { avatarUrl: sourceContext.avatarUrl }),
        sourceChatFile: sourceContext.sourceChatFile,
        mesId: Number(mesId),
        mode,
        ...(swipeId !== null && swipeId !== undefined ? { swipeId } : {}),
        ...(targetChatFile !== undefined ? { targetChatFile } : {}),
        ...(bookmarkName !== undefined ? { bookmarkName } : {}),
    };

    const response = await fetch('/api/chats/branch', {
        method: 'POST',
        headers: createIdempotencyHeaders(getRequestHeaders()),
        body: JSON.stringify(requestBody),
        cache: 'no-cache',
    });

    if (!response.ok) {
        const errPayload = await readAtomicErrorPayload(response);
        notifyAtomicMutationError(response, errPayload, title, fallbackErrorMessage);
        return null;
    }

    const data = await response.json();
    const createdName = String(data?.newChatFile || '').trim();
    if (!createdName) {
        console.error('Missing branched chat filename in server response.');
        toastr.error(fallbackErrorMessage, title);
        return null;
    }

    syncUpdatedGroupChats(data?.updatedGroup, sourceContext.groupId);

    const sourceIntegrity = typeof data?.sourceIntegrity === 'string' ? data.sourceIntegrity.trim() : '';
    const branchIntegrity = typeof data?.branchIntegrity === 'string' ? data.branchIntegrity.trim() : '';
    const stillOnSource = isStillOnSourceChat();

    if (stillOnSource) {
        const lastMes = chat[mesId];
        if (lastMes && data?.sourceMessageExtra && typeof data.sourceMessageExtra === 'object') {
            lastMes.extra = structuredClone(data.sourceMessageExtra);
        }

        if (sourceIntegrity) {
            applyIntegrityFromWritePayloadToTarget({ integrity: sourceIntegrity }, sourceContext.sourceTarget, null);
            if (typeof chat_metadata?.integrity === 'string' && chat_metadata.integrity.trim()) {
                seedChatMetadataSnapshot(sourceContext.sourceTarget, chat_metadata);
                seedChatMessageSnapshot(sourceContext.sourceTarget, chat);
            }
        } else {
            await refreshChatWriteSnapshotsFromServer(sourceContext.sourceTarget);
        }
    }

    return {
        createdName,
        sourceIntegrity,
        branchIntegrity,
        sourceContext,
        stillOnSource,
    };
}

async function emitBranchCreatedEvent(mesId, createdName, { sourceIntegrity = '', branchIntegrity = '', sourceContext = null } = {}) {
    const resolvedContext = sourceContext ?? buildBranchSourceContext(mesId);
    const sourceTarget = resolvedContext.sourceTarget;
    const targetTarget = buildBranchTargetFromSource(resolvedContext, createdName);
    const assistantMessageCount = resolvedContext.assistantMessageCount;
    if (sourceTarget && targetTarget) {
        const branchPayload = {
            mesId,
            branchName: createdName,
            assistantMessageCount,
            sourceTarget,
            targetTarget,
            ...(sourceIntegrity ? { sourceIntegrity } : {}),
            ...(branchIntegrity ? { branchIntegrity } : {}),
        };
        await settleBranchCreated(branchPayload);
        await eventSource.emit(event_types.CHAT_BRANCH_CREATED, branchPayload);
    }
}

async function createBranchInternal(mesId, { swipeId = null } = {}) {
    if (!chat.length) {
        toastr.warning(t`The chat is empty.`, 'Branch creation failed');
        return null;
    }

    if (mesId < 0 || mesId >= chat.length) {
        toastr.warning(t`Invalid message ID.`, 'Branch creation failed');
        return null;
    }

    const lastMes = chat[mesId];
    const selectedSwipeId = swipeId === null ? null : Number(swipeId);

    if (selectedSwipeId !== null && (!Number.isInteger(selectedSwipeId) || selectedSwipeId < 0 || selectedSwipeId >= (lastMes?.swipes?.length ?? 0))) {
        toastr.warning(t`Invalid swipe ID.`, 'Branch creation failed');
        return null;
    }

    const branchResult = await executeAtomicChatBranch({
        mesId,
        mode: 'branch',
        swipeId: selectedSwipeId,
        title: 'Branch creation failed',
        fallbackErrorMessage: 'Could not create branch.',
    });
    if (!branchResult?.createdName) {
        return null;
    }

    await emitBranchCreatedEvent(mesId, branchResult.createdName, branchResult);
    return branchResult;
}

// Export is used by Timelines extension. Do not remove.
export async function createBranch(mesId, { swipeId = null } = {}) {
    return await runExclusiveBranchMutation(async () => {
        const branchResult = await createBranchInternal(mesId, { swipeId });
        return branchResult?.createdName;
    }, undefined);
}

async function createNewBookmarkInternal(mesId, { forceName = null } = {}) {
    if (this_chid === undefined && !selected_group) {
        toastr.info(t`No character selected.`, 'Create Checkpoint');
        return null;
    }
    if (!chat.length) {
        toastr.warning(t`The chat is empty.`, 'Create Checkpoint');
        return null;
    }
    if (!chat[mesId]) {
        toastr.warning(t`Invalid message ID.`, 'Create Checkpoint');
        return null;
    }

    const lastMes = chat[mesId];

    if (typeof lastMes.extra !== 'object' || lastMes.extra === null) {
        lastMes.extra = {};
    }

    const isReplace = lastMes.extra.bookmark_link;

    let name = await getBookmarkName({ isReplace: isReplace, forceName: forceName });
    if (!name) {
        return null;
    }
    if (!chat[mesId]) {
        return null;
    }

    const branchResult = await executeAtomicChatBranch({
        mesId,
        mode: 'checkpoint',
        targetChatFile: name,
        bookmarkName: name,
        title: 'Create Checkpoint',
        fallbackErrorMessage: 'Checkpoint could not be created.',
    });
    if (!branchResult?.createdName) {
        return null;
    }

    const { createdName, stillOnSource } = branchResult;
    if (stillOnSource) {
        await saveItemizedPrompts(createdName);
    }
    await emitBranchCreatedEvent(mesId, createdName, branchResult);

    if (stillOnSource) {
        const mes = $(`.mes[mesid="${mesId}"]`);
        updateBookmarkDisplay(mes, createdName);
    }

    toastr.success(t`Click the flag icon next to the message to open the checkpoint chat.`, 'Create Checkpoint', { timeOut: 10000 });
    return createdName;
}

/**
 * Creates a new bookmark for a message.
 *
 * @param {number} mesId - The ID of the message.
 * @param {Object} [options={}] - Optional parameters.
 * @param {string?} [options.forceName=null] - The name to force for the bookmark.
 * @returns {Promise<string?>} - A promise that resolves to the bookmark name when the bookmark is created.
 */
export async function createNewBookmark(mesId, { forceName = null } = {}) {
    return await runExclusiveBranchMutation(
        () => createNewBookmarkInternal(mesId, { forceName }),
        null,
    );
}


/**
 * Updates the display of the bookmark on a chat message.
 * @param {JQuery<HTMLElement>} mes - The message element
 * @param {string?} [newBookmarkLink=null] - The new bookmark link (optional)
 */
export function updateBookmarkDisplay(mes, newBookmarkLink = null) {
    newBookmarkLink && mes.attr('bookmark_link', newBookmarkLink);
    const bookmarkFlag = mes.find('.mes_bookmark');
    bookmarkFlag.attr('title', `Checkpoint\n${mes.attr('bookmark_link')}\n\n${bookmarkFlag.data('tooltip')}`);
}

async function backToMainChat() {
    const mainChatName = getMainChatName();
    const allChats = await getExistingChatNames();

    if (allChats.includes(mainChatName)) {
        const opened = selected_group
            ? await openGroupChat(selected_group, mainChatName)
            : await openCharacterChat(mainChatName);
        return opened ? mainChatName : null;
    }

    return null;
}

export async function convertSoloToGroupChat() {
    if (selected_group) {
        console.log('Already in group. No need for conversion');
        return;
    }

    if (this_chid === undefined) {
        console.log('Need to have a character selected');
        return;
    }

    const confirm = await Popup.show.confirm(t`Convert to group chat`, t`Are you sure you want to convert this chat to a group chat?` + '<br />' + t`This cannot be reverted.`);
    if (!confirm) {
        return;
    }

    let guardPromise = null;
    try {
        guardPromise = confirmChatSwitchGuard();
        if (!await guardPromise) {
            return;
        }

        const character = characters[this_chid];
        const avatarUrl = String(character?.avatar || '').trim();
        const chatFile = String(character?.chat || '').trim();
        if (!avatarUrl || !chatFile) {
            console.error('Missing active character avatar or chat file for group conversion');
            toastr.error(t`Group chat creation unsuccessful`);
            return;
        }

        const name = getUniqueName(`Group: ${getCharacterName(character)}`, y => groups.findIndex(x => x.name === y) !== -1);
        const members = [avatarUrl];

        const saved = await saveChatConditional();
        if (saved === false) {
            return;
        }
        await flushPendingSettingsSave();

        const response = await fetch('/api/chats/convert-to-group', {
            method: 'POST',
            headers: createIdempotencyHeaders(getRequestHeaders()),
            body: JSON.stringify({
                avatarUrl,
                chatFile,
                groupName: name,
                members,
            }),
            cache: 'no-cache',
        });

        if (!response.ok) {
            const errPayload = await readAtomicErrorPayload(response);
            console.error('Group conversion unsuccessful', errPayload);
            notifyAtomicMutationError(response, errPayload, 'Convert to group chat', 'Group chat creation unsuccessful');
            return;
        }

        const result = await response.json();
        const group = result?.group;
        if (!group || typeof group !== 'object' || !group.id) {
            console.error('Invalid group conversion response');
            toastr.error(t`Group chat creation unsuccessful`);
            return;
        }

        reconcileServerSettingsDelta(result.settingsDelta?.operations || []);

        const existingIdx = groups.findIndex((x) => String(x?.id) === String(group.id));
        if (existingIdx >= 0) {
            groups[existingIdx] = group;
        } else {
            groups.push(group);
        }

        await printCharacters(false);

        // Click on the freshly selected group to open it
        setActiveGroup(group.id);
        await openGroupById(group.id, { skipSwitchGuard: true });

        toastr.success(t`The chat has been successfully converted!`);
    } finally {
        guardPromise?.releaseBumpedEpoch?.();
    }
}

/**
 * Creates a new branch from the message with the given ID
 * @param {number} mesId Message ID
 * @param {{swipeId?: number|null}} [options={}] Branch options
 * @returns {Promise<string?>} Branch file name
 */
export async function branchChat(mesId, { swipeId = null } = {}) {
    return await runExclusiveBranchMutation(async () => {
        if (this_chid === undefined && !selected_group) {
            toastr.info(t`No character selected.`, 'Create Branch');
            return null;
        }

        let guardPromise = null;
        try {
            guardPromise = confirmChatSwitchGuard();
            if (!await guardPromise) {
                return null;
            }

            const branchResult = await createBranchInternal(mesId, { swipeId });
            if (!branchResult?.createdName) {
                return null;
            }

            const { createdName: fileName, stillOnSource, sourceContext } = branchResult;
            if (!stillOnSource) {
                return fileName;
            }

            await saveItemizedPrompts(fileName);

            if (sourceContext.isGroup) {
                await openGroupChat(sourceContext.groupId, fileName, { skipSwitchGuard: true });
            } else {
                await openCharacterChat(fileName, { skipSwitchGuard: true });
            }

            return fileName;
        } finally {
            guardPromise?.releaseBumpedEpoch?.();
        }
    }, null);
}

function registerBookmarksSlashCommands() {
    /**
     * Validates a message ID. (Is a number, exists as a message)
     *
     * @param {number} mesId - The message ID to validate.
     * @param {string} context - The context of the slash command. Will be used as the title of any toasts.
     * @returns {boolean} - Returns true if the message ID is valid, otherwise false.
     */
    function validateMessageId(mesId, context) {
        if (isNaN(mesId)) {
            toastr.warning(t`Invalid message ID was provided`, context);
            return false;
        }
        if (!chat[mesId]) {
            toastr.warning(`Message for id ${mesId} not found`, context);
            return false;
        }
        return true;
    }

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'branch-create',
        returns: 'Name of the new branch',
        callback: async (args, text) => {
            const mesId = Number(args.mesId ?? text ?? getLastMessageId());
            if (!validateMessageId(mesId, 'Create Branch')) return '';

            const branchName = await branchChat(mesId);
            return branchName ?? '';
        },
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'Message ID',
                typeList: [ARGUMENT_TYPE.NUMBER],
                enumProvider: commonEnumProviders.messages(),
            }),
        ],
        helpString: `
        <div>
            Create a new branch from the selected message. If no message id is provided, will use the last message.
        </div>
        <div>
            Creating a branch will automatically choose a name for the branch.<br />
            After creating the branch, the branch chat will be automatically opened.
        </div>
        <div>
            Use Checkpoints and <code>/checkpoint-create</code> instead if you do not want to jump to the new chat.
        </div>`,
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'checkpoint-create',
        returns: 'Name of the new checkpoint',
        callback: async (args, text) => {
            const mesId = Number(args.mesId ?? getLastMessageId());
            if (!validateMessageId(mesId, 'Create Checkpoint')) return '';

            if (typeof text !== 'string') {
                toastr.warning(t`Checkpoint name must be a string or empty`, 'Create Checkpoint');
                return '';
            }

            const checkPointName = await createNewBookmark(mesId, { forceName: text });
            return checkPointName ?? '';
        },
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'mesId',
                description: 'Message ID',
                typeList: [ARGUMENT_TYPE.NUMBER],
                enumProvider: commonEnumProviders.messages(),
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'Checkpoint name',
                typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
        helpString: `
        <div>
            Create a new checkpoint for the selected message with the provided name. If no message id is provided, will use the last message.<br />
            Leave the checkpoint name empty to auto-generate one.
        </div>
        <div>
            A created checkpoint will be permanently linked with the message.<br />
            If a checkpoint already exists, the link to it will be overwritten.<br />
            After creating the checkpoint, the checkpoint chat can be opened with the checkpoint flag,
            using the <code>/go</code> command with the checkpoint name or the <code>/checkpoint-go</code> command on the message.
        </div>
        <div>
            Use Branches and <code>/branch-create</code> instead if you do want to jump to the new chat.
        </div>
        <div>
            <strong>Example:</strong>
            <ul>
                <li>
                    <pre><code>/checkpoint-create mes={{lastCharMessage}} Checkpoint for char reply | /setvar key=rememberCheckpoint {{pipe}}</code></pre>
                    Will create a new checkpoint to the latest message of the current character, and save it as a local variable for future use.
                </li>
            </ul>
        </div>`,
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'checkpoint-go',
        returns: 'Name of the checkpoint',
        callback: async (args, text) => {
            const mesId = Number(args.mesId ?? text ?? getLastMessageId());
            if (!validateMessageId(mesId, 'Open Checkpoint')) return '';

            const checkPointName = chat[mesId].extra?.bookmark_link;
            if (!checkPointName) {
                toastr.warning(t`No checkpoint is linked to the selected message`, 'Open Checkpoint');
                return '';
            }

            if (!await checkpointChatExists(checkPointName)) {
                toastr.warning(t`The checkpoint chat linked to the selected message no longer exists.`, t`Open Checkpoint`);
                return '';
            }

            const opened = selected_group
                ? await openGroupChat(selected_group, checkPointName)
                : await openCharacterChat(checkPointName);

            return opened ? checkPointName : '';
        },
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'Message ID',
                typeList: [ARGUMENT_TYPE.NUMBER],
                enumProvider: commonEnumProviders.messages(),
            }),
        ],
        helpString: `
        <div>
            Open the checkpoint linked to the selected message. If no message id is provided, will use the last message.
        </div>
        <div>
            Use <code>/checkpoint-get</code> if you want to make sure that the selected message has a checkpoint.
        </div>`,
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'checkpoint-exit',
        returns: 'The name of the chat exited to. Returns an empty string if not in a checkpoint chat.',
        callback: async () => {
            const mainChat = await backToMainChat();
            return mainChat ?? '';
        },
        helpString: 'Exit the checkpoint chat.<br />If not in a checkpoint chat, returns empty string.',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'checkpoint-parent',
        returns: 'Name of the parent chat for this checkpoint',
        callback: async () => {
            const mainChatName = getMainChatName();
            return mainChatName ?? '';
        },
        helpString: 'Get the name of the parent chat for this checkpoint.<br />If not in a checkpoint chat, returns empty string.',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'checkpoint-get',
        returns: 'Name of the chat',
        callback: async (args, text) => {
            const mesId = Number(args.mesId ?? text ?? getLastMessageId());
            if (!validateMessageId(mesId, 'Get Checkpoint')) return '';

            const checkPointName = chat[mesId].extra?.bookmark_link;
            return checkPointName ?? '';
        },
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({
                description: 'Message ID',
                typeList: [ARGUMENT_TYPE.NUMBER],
                enumProvider: commonEnumProviders.messages(),
            }),
        ],
        helpString: `
        <div>
            Get the name of the checkpoint linked to the selected message. If no message id is provided, will use the last message.<br />
            If no checkpoint is linked, the result will be empty.
        </div>`,
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'checkpoint-list',
        returns: 'JSON array of all existing checkpoints in this chat, as an array',
        /** @param {{links?: string}} args @returns {Promise<string>} */
        callback: async (args, _) => {
            const result = Object.entries(chat)
                .filter(([_, message]) => message.extra?.bookmark_link)
                .map(([mesId, message]) => isTrueBoolean(args.links) ? message.extra.bookmark_link : Number(mesId));
            return JSON.stringify(result);
        },
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'links',
                description: 'Get a list of all links / chat names of the checkpoints, instead of the message ids',
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                enumList: commonEnumProviders.boolean('trueFalse')(),
                defaultValue: 'false',
            }),
        ],
        helpString: `
        <div>
            List all existing checkpoints in this chat.
        </div>
        <div>
            Returns a list of all message ids that have a checkpoint, or all checkpoint links if <code>links</code> is set to <code>true</code>.<br />
            The value will be a JSON array.
        </div>`,
    }));
}

export function initBookmarks() {
    $('#option_new_bookmark').on('click', saveBookmarkMenu);
    $('#option_back_to_main').on('click', backToMainChat);
    $('#option_convert_to_group').on('click', convertSoloToGroupChat);

    $(document).on('click', '.select_chat_block, .mes_bookmark', async function (e) {
        // If shift is held down, we are not following the bookmark, but creating a new one
        const mes = $(this).closest('.mes');
        if (e.shiftKey && mes.length) {
            const selectedMesId = mes.attr('mesid');
            await createNewBookmark(Number(selectedMesId));
            return;
        }

        const fileName = $(this).hasClass('mes_bookmark')
            ? $(this).closest('.mes').attr('bookmark_link')
            : $(this).attr('file_name');

        if (!fileName) {
            return;
        }

        if ($(this).hasClass('mes_bookmark') && !await checkpointChatExists(fileName)) {
            toastr.warning(t`The checkpoint chat no longer exists. Shift+click the flag to create a new checkpoint.`, t`Open Checkpoint`);
            return;
        }

        let guardPromise = null;
        try {
            guardPromise = confirmChatSwitchGuard();
            if (!await guardPromise) {
                return;
            }

            const loaderHandle = loader.show({
                slug: 'chat-load',
                title: t`Chat History`,
                message: t`Loading chat…`,
                toastMode: loader.ToastMode.STATIC,
            });

            let switched = false;
            try {
                if (selected_group) {
                    switched = await openGroupChat(selected_group, fileName, { skipSwitchGuard: true });
                } else {
                    switched = await openCharacterChat(fileName, { skipSwitchGuard: true });
                }
            } finally {
                await loaderHandle.hide();
            }

            if (switched) {
                $('#shadow_select_chat_popup').css('display', 'none');
            }
        } finally {
            guardPromise?.releaseBumpedEpoch?.();
        }
    });

    $(document).on('click', '.mes_create_bookmark', async function () {
        const mesId = $(this).closest('.mes').attr('mesid');
        if (mesId !== undefined) {
            await createNewBookmark(Number(mesId));
        }
    });

    $(document).on('click', '.mes_create_branch', async function () {
        const mesId = $(this).closest('.mes').attr('mesid');
        if (mesId !== undefined) {
            await branchChat(Number(mesId));
        }
    });

    registerBookmarksSlashCommands();
}
