import { SWIPE_DIRECTION, SWIPE_STATE } from '../constants.js';

export const systemUserName = 'Luker System';
export const neutralCharacterName = 'Assistant';
export const DEFAULT_USER_NAME = 'User';

/** @type {string} */
export let default_user_name = DEFAULT_USER_NAME;
/** @type {string} */
export let name1 = default_user_name;
/** @type {string} */
export let name2 = systemUserName;
/** @type {any[]} */
export let chat = [];
/** @type {Record<string, any>} */
export let chat_metadata = {};
/** @type {import('../constants.js').SWIPE_STATE} */
export let swipeState = SWIPE_STATE.NONE;
/** @type {boolean} */
export let isChatSaving = false;
/** Set when a chat could not be loaded. The page reloads next, and until then its chat must not be saved. @type {boolean} */
export let chatLoadFailed = false;
/** Set while a chat load has emptied the chat and not yet replaced it with the loaded messages. @type {boolean} */
export let isChatLoading = false;
/** @type {boolean} */
export let swipes = true;
/** @type {boolean} */
export let swipesHidden = false;
/** @type {{ now: number, direction: string }} */
export let lastSwipeInfo = { now: performance.now(), direction: SWIPE_DIRECTION.RIGHT };
/** @type {number} */
export let recentSwipes = 0;
/**
 * Tag of the active character (not the numeric index).
 * @type {string}
 */
export let active_character = '';
/**
 * Tag/ID of the active group.
 * @type {string}
 */
export let active_group = '';

/** @type {ReturnType<typeof setTimeout>|undefined} */
export let chatSaveTimeout;
/** @type {Record<string, any>|null} */
export let activeChatSaveContext = null;
/** @type {boolean} */
export let is_delete_mode = false;
/** @type {boolean} */
export let scrollLock = false;
/** @type {number|null} */
export let lastAutoScrollTop = null;
/** @type {string} */
export let this_edit_mes_chname = '';
/** @type {number|undefined} */
export let this_edit_mes_id = undefined;

/**
 * @param {string} value
 * @returns {string}
 */
export function setDefaultUserName(value) {
    default_user_name = value;
    return default_user_name;
}

/**
 * @param {string} value
 * @returns {string}
 */
export function setName1(value) {
    name1 = value;
    return name1;
}

/**
 * @param {string} value
 * @returns {string}
 */
export function setName2(value) {
    name2 = value;
    return name2;
}

/**
 * Replaces the contents of the live `chat` array in place when given an array
 * so external references cached on `chat` remain synchronized.
 * @param {any[]} nextChat
 * @returns {any[]}
 */
export function replaceChat(nextChat) {
    if (Array.isArray(nextChat)) {
        if (nextChat !== chat) {
            chat.length = 0;
            for (const item of nextChat) {
                chat.push(item);
            }
        }
        return chat;
    }
    chat = nextChat;
    return chat;
}

/**
 * Replaces the `chat` array binding reference directly.
 * @param {any[]} nextChat
 * @returns {any[]}
 */
export function setChat(nextChat) {
    chat = nextChat;
    return chat;
}

/**
 * Clears all entries from the live `chat` array in place so cached references
 * remain synchronized.
 * @returns {any[]}
 */
export function clearChatMessages() {
    chat.length = 0;
    return chat;
}

/**
 * Replaces the live `chat_metadata` object binding reference.
 * @param {Record<string, any>} nextMetadata
 * @returns {Record<string, any>}
 */
export function setChatMetadata(nextMetadata) {
    chat_metadata = nextMetadata;
    return chat_metadata;
}

/**
 * @param {import('../constants.js').SWIPE_STATE} nextState
 * @returns {import('../constants.js').SWIPE_STATE}
 */
export function setSwipeState(nextState) {
    swipeState = nextState;
    return swipeState;
}

/**
 * @param {boolean} flag
 * @returns {boolean}
 */
export function setChatSaving(flag) {
    isChatSaving = Boolean(flag);
    return isChatSaving;
}

/**
 * @param {boolean} flag
 * @returns {boolean}
 */
export function setChatLoadFailed(flag) {
    chatLoadFailed = Boolean(flag);
    return chatLoadFailed;
}

/**
 * @param {boolean} flag
 * @returns {boolean}
 */
export function setChatLoading(flag) {
    isChatLoading = Boolean(flag);
    return isChatLoading;
}

/**
 * @param {boolean} flag
 * @returns {boolean}
 */
export function setSwipesEnabled(flag) {
    swipes = Boolean(flag);
    return swipes;
}

/**
 * @param {boolean} flag
 * @returns {boolean}
 */
export function setSwipesHidden(flag) {
    swipesHidden = Boolean(flag);
    return swipesHidden;
}

/**
 * @param {{ now: number, direction: string }} nextInfo
 * @returns {{ now: number, direction: string }}
 */
export function setLastSwipeInfo(nextInfo) {
    lastSwipeInfo = nextInfo;
    return lastSwipeInfo;
}

/**
 * @param {number} count
 * @returns {number}
 */
export function setRecentSwipes(count) {
    recentSwipes = count;
    return recentSwipes;
}

/**
 * @param {string} tag
 * @returns {string}
 */
export function setActiveCharacterValue(tag) {
    active_character = tag;
    return active_character;
}

/**
 * @param {string} tag
 * @returns {string}
 */
export function setActiveGroupValue(tag) {
    active_group = tag;
    return active_group;
}

/**
 * @param {ReturnType<typeof setTimeout>|undefined} timeoutId
 * @returns {ReturnType<typeof setTimeout>|undefined}
 */
export function setChatSaveTimeout(timeoutId) {
    chatSaveTimeout = timeoutId;
    return chatSaveTimeout;
}

/**
 * @param {Record<string, any>|null} context
 * @returns {Record<string, any>|null}
 */
export function setActiveChatSaveContext(context) {
    activeChatSaveContext = context;
    return activeChatSaveContext;
}

/**
 * @param {boolean} flag
 * @returns {boolean}
 */
export function setIsDeleteMode(flag) {
    is_delete_mode = Boolean(flag);
    return is_delete_mode;
}

/**
 * @param {boolean} flag
 * @returns {boolean}
 */
export function setScrollLock(flag) {
    scrollLock = Boolean(flag);
    return scrollLock;
}

/**
 * @param {number|null} scrollTop
 * @returns {number|null}
 */
export function setLastAutoScrollTop(scrollTop) {
    lastAutoScrollTop = scrollTop;
    return lastAutoScrollTop;
}

/**
 * @param {string} characterName
 * @returns {string}
 */
export function setThisEditMesChname(characterName) {
    this_edit_mes_chname = characterName;
    return this_edit_mes_chname;
}

/**
 * @param {number|undefined} messageId
 * @returns {number|undefined}
 */
export function setThisEditMesId(messageId) {
    this_edit_mes_id = messageId;
    return this_edit_mes_id;
}

/**
 * Resets all chat session bindings back to their initial boot defaults.
 */
export function resetChatSessionStore() {
    if (chatSaveTimeout !== undefined) {
        clearTimeout(chatSaveTimeout);
        chatSaveTimeout = undefined;
    }
    default_user_name = DEFAULT_USER_NAME;
    name1 = default_user_name;
    name2 = systemUserName;
    if (Array.isArray(chat) && !Object.isFrozen(chat)) {
        chat.length = 0;
    } else {
        chat = [];
    }
    chat_metadata = {};
    swipeState = SWIPE_STATE.NONE;
    isChatSaving = false;
    chatLoadFailed = false;
    isChatLoading = false;
    swipes = true;
    swipesHidden = false;
    lastSwipeInfo = { now: performance.now(), direction: SWIPE_DIRECTION.RIGHT };
    recentSwipes = 0;
    active_character = '';
    active_group = '';
    activeChatSaveContext = null;
    is_delete_mode = false;
    scrollLock = false;
    lastAutoScrollTop = null;
    this_edit_mes_chname = '';
    this_edit_mes_id = undefined;
}

export const chatSessionState = Object.freeze({
    get default_user_name() { return default_user_name; },
    set default_user_name(value) { setDefaultUserName(value); },
    get name1() { return name1; },
    set name1(value) { setName1(value); },
    get name2() { return name2; },
    set name2(value) { setName2(value); },
    get chat() { return chat; },
    set chat(value) { replaceChat(value); },
    get chat_metadata() { return chat_metadata; },
    set chat_metadata(value) { setChatMetadata(value); },
    get swipeState() { return swipeState; },
    set swipeState(value) { setSwipeState(value); },
    get isChatSaving() { return isChatSaving; },
    set isChatSaving(value) { setChatSaving(value); },
    get chatLoadFailed() { return chatLoadFailed; },
    set chatLoadFailed(value) { setChatLoadFailed(value); },
    get isChatLoading() { return isChatLoading; },
    set isChatLoading(value) { setChatLoading(value); },
    get swipes() { return swipes; },
    set swipes(value) { setSwipesEnabled(value); },
    get swipesHidden() { return swipesHidden; },
    set swipesHidden(value) { setSwipesHidden(value); },
    get lastSwipeInfo() { return lastSwipeInfo; },
    set lastSwipeInfo(value) { setLastSwipeInfo(value); },
    get recentSwipes() { return recentSwipes; },
    set recentSwipes(value) { setRecentSwipes(value); },
    get active_character() { return active_character; },
    set active_character(value) { setActiveCharacterValue(value); },
    get active_group() { return active_group; },
    set active_group(value) { setActiveGroupValue(value); },
    get chatSaveTimeout() { return chatSaveTimeout; },
    set chatSaveTimeout(value) { setChatSaveTimeout(value); },
    get activeChatSaveContext() { return activeChatSaveContext; },
    set activeChatSaveContext(value) { setActiveChatSaveContext(value); },
    get is_delete_mode() { return is_delete_mode; },
    set is_delete_mode(value) { setIsDeleteMode(value); },
    get scrollLock() { return scrollLock; },
    set scrollLock(value) { setScrollLock(value); },
    get lastAutoScrollTop() { return lastAutoScrollTop; },
    set lastAutoScrollTop(value) { setLastAutoScrollTop(value); },
    get this_edit_mes_chname() { return this_edit_mes_chname; },
    set this_edit_mes_chname(value) { setThisEditMesChname(value); },
    get this_edit_mes_id() { return this_edit_mes_id; },
    set this_edit_mes_id(value) { setThisEditMesId(value); },
});
