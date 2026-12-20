import { debounce_timeout } from '../constants.js';

export const ANIMATION_DURATION_DEFAULT = 125;
export const DEFAULT_SAVE_EDIT_TIMEOUT = debounce_timeout.relaxed;
export const DEFAULT_PRINT_TIMEOUT = debounce_timeout.quick;
export const DEFAULT_DISPLAY_VERSION = 'Luker';
export const DEFAULT_CLIENT_VERSION = 'Luker:UNKNOWN:Cohee#1207';
export const DEFAULT_EXTENSIONS_CLIENT_VERSION = 'Luker:1.19.1:Cohee#1207';
export const DEFAULT_ANIMATION_EASING = 'ease-in-out';

/**
 * @typedef {'characters' | 'character_edit' | 'create' | 'group_edit' | 'group_create' | ''} MenuType
 */

/** @type {any} */
export let mesForShowdownParse;
/** @type {any} */
export let converter;
/** @type {boolean} */
export let settingsReady = false;
/** @type {string} */
export let displayVersion = DEFAULT_DISPLAY_VERSION;
/** @type {string} */
export let CLIENT_VERSION = DEFAULT_CLIENT_VERSION;
/** @type {string} */
export let EXTENSIONS_CLIENT_VERSION = DEFAULT_EXTENSIONS_CLIENT_VERSION;
/** @type {any} */
export let charDragDropHandler = null;
/** @type {any} */
export let chatDragDropHandler = null;
/** @type {MenuType} */
export let menu_type = '';
/** @type {string} */
export let selected_button = '';
/** @type {number} */
export let animation_duration = ANIMATION_DURATION_DEFAULT;
/** @type {string} */
export let animation_easing = DEFAULT_ANIMATION_EASING;
/** @type {Record<string, any>|undefined} */
export let settings;
/** @type {string|undefined} */
export let token;

/** @type {boolean} */
export let firstRun = false;
/** @type {boolean} */
export let firstRunAtBoot = false;
/** @type {boolean} */
export let firstRunAtBootCaptured = false;
/** @type {Promise<void>} */
export let firstRunOnboardingPromise = Promise.resolve();
/** @type {string} */
export let currentVersion = '0.0.0';
/** @type {Record<string, any>|null} */
export let latestClientVersionData = null;
/** @type {boolean} */
export let userControlsReady = false;
/** @type {((value?: any) => void)|null} */
export let dialogueResolve = null;
/** @type {boolean} */
export let dialogueCloseStop = false;
/** @type {string} */
export let popup_type = '';

/**
 * @param {any} value
 * @returns {any}
 */
export function setMesForShowdownParse(value) {
    mesForShowdownParse = value;
    return mesForShowdownParse;
}

/**
 * @param {any} nextConverter
 * @returns {any}
 */
export function setConverter(nextConverter) {
    converter = nextConverter;
    return converter;
}

/**
 * @param {boolean} ready
 * @returns {boolean}
 */
export function setSettingsReady(ready) {
    settingsReady = Boolean(ready);
    return settingsReady;
}

/**
 * @param {string} version
 * @returns {string}
 */
export function setDisplayVersion(version) {
    displayVersion = version;
    return displayVersion;
}

/**
 * @param {string} version
 * @returns {string}
 */
export function setClientVersion(version) {
    CLIENT_VERSION = version;
    return CLIENT_VERSION;
}

/**
 * @param {string} version
 * @returns {string}
 */
export function setExtensionsClientVersion(version) {
    EXTENSIONS_CLIENT_VERSION = version;
    return EXTENSIONS_CLIENT_VERSION;
}

/**
 * @param {any} handler
 * @returns {any}
 */
export function setCharDragDropHandler(handler) {
    charDragDropHandler = handler;
    return charDragDropHandler;
}

/**
 * @param {any} handler
 * @returns {any}
 */
export function setChatDragDropHandler(handler) {
    chatDragDropHandler = handler;
    return chatDragDropHandler;
}

/**
 * @param {MenuType} type
 * @returns {MenuType}
 */
export function setMenuType(type) {
    menu_type = type;
    return menu_type;
}

/**
 * Alias for `setMenuType` when imported alongside DOM-affecting `setMenuType` wrappers.
 * @param {MenuType} type
 * @returns {MenuType}
 */
export function setMenuTypeValue(type) {
    menu_type = type;
    return menu_type;
}

/**
 * @param {string} button
 * @returns {string}
 */
export function setSelectedButton(button) {
    selected_button = button;
    return selected_button;
}

/**
 * @param {number} duration
 * @returns {number}
 */
export function setAnimationDurationValue(duration) {
    animation_duration = duration;
    return animation_duration;
}

/**
 * @param {string} easing
 * @returns {string}
 */
export function setAnimationEasing(easing) {
    animation_easing = easing;
    return animation_easing;
}

/**
 * @param {Record<string, any>|undefined} nextSettings
 * @returns {Record<string, any>|undefined}
 */
export function setSettingsValue(nextSettings) {
    settings = nextSettings;
    return settings;
}

/**
 * @param {string|undefined} nextToken
 * @returns {string|undefined}
 */
export function setToken(nextToken) {
    token = nextToken;
    return token;
}

/**
 * @param {boolean} flag
 * @returns {boolean}
 */
export function setFirstRun(flag) {
    firstRun = Boolean(flag);
    return firstRun;
}

/**
 * @param {boolean} flag
 * @returns {boolean}
 */
export function setFirstRunAtBoot(flag) {
    firstRunAtBoot = Boolean(flag);
    return firstRunAtBoot;
}

/**
 * @param {boolean} flag
 * @returns {boolean}
 */
export function setFirstRunAtBootCaptured(flag) {
    firstRunAtBootCaptured = Boolean(flag);
    return firstRunAtBootCaptured;
}

/**
 * @param {Promise<void>} promise
 * @returns {Promise<void>}
 */
export function setFirstRunOnboardingPromise(promise) {
    firstRunOnboardingPromise = promise;
    return firstRunOnboardingPromise;
}

/**
 * @param {string} version
 * @returns {string}
 */
export function setCurrentVersion(version) {
    currentVersion = version;
    return currentVersion;
}

/**
 * @param {Record<string, any>|null} data
 * @returns {Record<string, any>|null}
 */
export function setLatestClientVersionData(data) {
    latestClientVersionData = data;
    return latestClientVersionData;
}

/**
 * @param {boolean} ready
 * @returns {boolean}
 */
export function setUserControlsReady(ready) {
    userControlsReady = Boolean(ready);
    return userControlsReady;
}

/**
 * @param {((value?: any) => void)|null} resolver
 * @returns {((value?: any) => void)|null}
 */
export function setDialogueResolve(resolver) {
    dialogueResolve = resolver;
    return dialogueResolve;
}

/**
 * @param {boolean} stop
 * @returns {boolean}
 */
export function setDialogueCloseStop(stop) {
    dialogueCloseStop = Boolean(stop);
    return dialogueCloseStop;
}

/**
 * @param {string} type
 * @returns {string}
 */
export function setPopupType(type) {
    popup_type = type;
    return popup_type;
}

/**
 * Resets all UI shell bindings back to their initial boot defaults.
 */
export function resetUiShellStore() {
    mesForShowdownParse = undefined;
    converter = undefined;
    settingsReady = false;
    displayVersion = DEFAULT_DISPLAY_VERSION;
    CLIENT_VERSION = DEFAULT_CLIENT_VERSION;
    EXTENSIONS_CLIENT_VERSION = DEFAULT_EXTENSIONS_CLIENT_VERSION;
    charDragDropHandler = null;
    chatDragDropHandler = null;
    menu_type = '';
    selected_button = '';
    animation_duration = ANIMATION_DURATION_DEFAULT;
    animation_easing = DEFAULT_ANIMATION_EASING;
    settings = undefined;
    token = undefined;
    firstRun = false;
    firstRunAtBoot = false;
    firstRunAtBootCaptured = false;
    firstRunOnboardingPromise = Promise.resolve();
    currentVersion = '0.0.0';
    latestClientVersionData = null;
    userControlsReady = false;
    dialogueResolve = null;
    dialogueCloseStop = false;
    popup_type = '';
}

export const uiShellState = Object.freeze({
    get mesForShowdownParse() { return mesForShowdownParse; },
    set mesForShowdownParse(value) { setMesForShowdownParse(value); },
    get converter() { return converter; },
    set converter(value) { setConverter(value); },
    get settingsReady() { return settingsReady; },
    set settingsReady(value) { setSettingsReady(value); },
    get displayVersion() { return displayVersion; },
    set displayVersion(value) { setDisplayVersion(value); },
    get CLIENT_VERSION() { return CLIENT_VERSION; },
    set CLIENT_VERSION(value) { setClientVersion(value); },
    get EXTENSIONS_CLIENT_VERSION() { return EXTENSIONS_CLIENT_VERSION; },
    set EXTENSIONS_CLIENT_VERSION(value) { setExtensionsClientVersion(value); },
    get charDragDropHandler() { return charDragDropHandler; },
    set charDragDropHandler(value) { setCharDragDropHandler(value); },
    get chatDragDropHandler() { return chatDragDropHandler; },
    set chatDragDropHandler(value) { setChatDragDropHandler(value); },
    get menu_type() { return menu_type; },
    set menu_type(value) { setMenuTypeValue(value); },
    get selected_button() { return selected_button; },
    set selected_button(value) { setSelectedButton(value); },
    get animation_duration() { return animation_duration; },
    set animation_duration(value) { setAnimationDurationValue(value); },
    get animation_easing() { return animation_easing; },
    set animation_easing(value) { setAnimationEasing(value); },
    get settings() { return settings; },
    set settings(value) { setSettingsValue(value); },
    get token() { return token; },
    set token(value) { setToken(value); },
    get firstRun() { return firstRun; },
    set firstRun(value) { setFirstRun(value); },
    get firstRunAtBoot() { return firstRunAtBoot; },
    set firstRunAtBoot(value) { setFirstRunAtBoot(value); },
    get firstRunAtBootCaptured() { return firstRunAtBootCaptured; },
    set firstRunAtBootCaptured(value) { setFirstRunAtBootCaptured(value); },
    get firstRunOnboardingPromise() { return firstRunOnboardingPromise; },
    set firstRunOnboardingPromise(value) { setFirstRunOnboardingPromise(value); },
    get currentVersion() { return currentVersion; },
    set currentVersion(value) { setCurrentVersion(value); },
    get latestClientVersionData() { return latestClientVersionData; },
    set latestClientVersionData(value) { setLatestClientVersionData(value); },
    get userControlsReady() { return userControlsReady; },
    set userControlsReady(value) { setUserControlsReady(value); },
    get dialogueResolve() { return dialogueResolve; },
    set dialogueResolve(value) { setDialogueResolve(value); },
    get dialogueCloseStop() { return dialogueCloseStop; },
    set dialogueCloseStop(value) { setDialogueCloseStop(value); },
    get popup_type() { return popup_type; },
    set popup_type(value) { setPopupType(value); },
});
