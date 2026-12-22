export const default_avatar = 'img/ai4.png';
export const system_avatar = 'img/logo.png';
export const comment_avatar = 'img/quill.png';
export const default_user_avatar = 'img/user-default.png';

export const talkativeness_default = 0.5;
export const depth_prompt_depth_default = 4;
export const depth_prompt_role_default = 'system';
export const per_page_default = 50;

/**
 * Creates a fresh default character creation draft object matching `create_save`.
 * @returns {Record<string, any>}
 */
export function createDefaultCharacterSaveDraft() {
    return {
        name: '',
        description: '',
        creator_notes: '',
        post_history_instructions: '',
        character_version: '',
        system_prompt: '',
        tags: '',
        creator: '',
        personality: '',
        first_message: '',
        /** @type {FileList|null} */
        avatar: null,
        scenario: '',
        mes_example: '',
        world: '',
        talkativeness: talkativeness_default,
        alternate_greetings: [],
        depth_prompt_prompt: '',
        depth_prompt_depth: depth_prompt_depth_default,
        depth_prompt_role: depth_prompt_role_default,
        extensions: {},
        extra_books: [],
    };
}

/** @type {any[]} */
export let characters = [];
/**
 * Stringified index of the currently chosen entity in the `characters` array.
 * @type {string|undefined}
 */
export let this_chid;
/** @type {Record<string, any>} */
export let create_save = createDefaultCharacterSaveDraft();

/** @type {boolean} */
export let fav_ch_checked = false;
/** @type {boolean} */
export let isCharacterDeletionInProgress = false;

/**
 * Replaces the contents of the live `characters` array in place when given an
 * array so external references cached on `characters` remain synchronized.
 * @param {any[]} nextCharacters
 * @returns {any[]}
 */
export function replaceCharacters(nextCharacters) {
    if (Array.isArray(nextCharacters)) {
        if (nextCharacters !== characters) {
            characters.length = 0;
            for (const item of nextCharacters) {
                characters.push(item);
            }
        }
        return characters;
    }
    characters = nextCharacters;
    return characters;
}

/**
 * Replaces the `characters` array binding reference directly.
 * @param {any[]} nextCharacters
 * @returns {any[]}
 */
export function setCharacters(nextCharacters) {
    characters = nextCharacters;
    return characters;
}

/**
 * Sets `this_chid` (stringified index or `undefined`), matching `setCharacterId` coercion.
 * @param {string|number|undefined} id
 * @returns {string|undefined}
 */
export function setThisChid(id) {
    this_chid = id === undefined ? undefined : String(id);
    return this_chid;
}

/**
 * Replaces the live `create_save` draft object binding.
 * @param {Record<string, any>} nextDraft
 * @returns {Record<string, any>}
 */
export function setCreateSave(nextDraft) {
    create_save = nextDraft;
    return create_save;
}

/**
 * Mutates fields on the current `create_save` draft object in place.
 * @param {Record<string, any>} patch
 * @returns {Record<string, any>}
 */
export function patchCreateSave(patch) {
    Object.assign(create_save, patch);
    return create_save;
}

/**
 * Resets `create_save` to a fresh default draft object.
 * @returns {Record<string, any>}
 */
export function resetCreateSave() {
    create_save = createDefaultCharacterSaveDraft();
    return create_save;
}

/**
 * @param {boolean} checked
 * @returns {boolean}
 */
export function setFavChChecked(checked) {
    fav_ch_checked = Boolean(checked);
    return fav_ch_checked;
}

/**
 * @param {boolean} inProgress
 * @returns {boolean}
 */
export function setIsCharacterDeletionInProgress(inProgress) {
    isCharacterDeletionInProgress = Boolean(inProgress);
    return isCharacterDeletionInProgress;
}

/**
 * Resets all character catalog bindings back to their initial boot defaults.
 */
export function resetCharacterCatalogStore() {
    if (Array.isArray(characters) && !Object.isFrozen(characters)) {
        characters.length = 0;
    } else {
        characters = [];
    }
    this_chid = undefined;
    create_save = createDefaultCharacterSaveDraft();
    fav_ch_checked = false;
    isCharacterDeletionInProgress = false;
}

export const characterCatalogState = Object.freeze({
    get characters() { return characters; },
    set characters(value) { replaceCharacters(value); },
    get this_chid() { return this_chid; },
    set this_chid(value) { setThisChid(value); },
    get create_save() { return create_save; },
    set create_save(value) { setCreateSave(value); },
    get fav_ch_checked() { return fav_ch_checked; },
    set fav_ch_checked(value) { setFavChChecked(value); },
    get isCharacterDeletionInProgress() { return isCharacterDeletionInProgress; },
    set isCharacterDeletionInProgress(value) { setIsCharacterDeletionInProgress(value); },
});
