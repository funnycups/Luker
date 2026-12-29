import { saveSettingsDebounced } from '../../script.js';

const MIGRATED_MARKER = '__migrated';
const LOCAL_STORAGE_PREFIX = 'luker:accountStorage';
const DEFAULT_ACCOUNT_HANDLE = 'default-user';

const MIGRATABLE_KEYS = [
    /^AlertRegex_/,
    /^AlertWI_/,
    /^Assets_SkipConfirm_/,
    /^Characters_PerPage$/,
    /^DataBank_sortField$/,
    /^DataBank_sortOrder$/,
    /^extension_update_nag$/,
    /^extensions_sortByName$/,
    /^FeatherlessModels_PerPage$/,
    /^GroupMembers_PerPage$/,
    /^GroupCandidates_PerPage$/,
    /^LNavLockOn$/,
    /^LNavOpened$/,
    /^mediaWarningShown:/,
    /^NavLockOn$/,
    /^NavOpened$/,
    /^Personas_PerPage$/,
    /^Personas_GridView$/,
    /^Proxy_SkipConfirm_/,
    /^qr--executeShortcut$/,
    /^qr--syntax$/,
    /^qr--tabSize$/,
    /^qr--wrap$/,
    /^RegenerateWithCtrlEnter$/,
    /^SelectedNavTab$/,
    /^sendAsNamelessWarningShown$/,
    /^StoryStringValidationCache$/,
    /^WINavOpened$/,
    /^WI_PerPage$/,
    /^world_info_sort_order$/,
];

const LOCAL_ONLY_KEY_EXACT = new Set([
    'LNavOpened',
    'NavOpened',
    'WINavOpened',
    'LNavLockOn',
    'NavLockOn',
    'WINavLockOn',
    'SelectedNavTab',
    'characterSearchFormVisible',
    'WelcomePage_RecentChatsHidden',
    'Characters_PerPage',
    'Personas_PerPage',
    'WI_PerPage',
    'world_info_manager_page_size',
    'GroupMembers_PerPage',
    'GroupCandidates_PerPage',
    'FeatherlessModels_PerPage',
    'Personas_GridView',
    'world_info_sort_order',
    'world_info_search_mode',
    'world_info_search_advanced',
    'DataBank_sortField',
    'DataBank_sortOrder',
    'extensions_sortByName',
    'StoryStringValidationCache',
    'extension_update_nag',
]);

const LOCAL_ONLY_KEY_PATTERNS = [
    /^(?:CharacterList|GroupCandidates|GroupMembers)_(?:tag_|TagFilterState_)/,
    /_openrouter_code_verifier$/,
];

const DISCARD_LEGACY_SERVER_EXACT = new Set([
    'SelectedNavTab',
    'StoryStringValidationCache',
]);

const DISCARD_LEGACY_SERVER_PATTERNS = [
    /_openrouter_code_verifier$/,
];

/**
 * Returns whether a key is device/browser-local UI or ephemeral state that
 * should stay in account-scoped browser storage rather than `settings.json`.
 * @param {string} key
 * @returns {boolean}
 */
export function isLocalOnlyAccountStorageKey(key) {
    if (typeof key !== 'string' || !key) {
        return false;
    }
    if (LOCAL_ONLY_KEY_EXACT.has(key)) {
        return true;
    }
    return LOCAL_ONLY_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

function shouldDiscardLegacyServerValue(key) {
    if (DISCARD_LEGACY_SERVER_EXACT.has(key)) {
        return true;
    }
    return DISCARD_LEGACY_SERVER_PATTERNS.some((pattern) => pattern.test(key));
}

function resolveDefaultLocalStorage() {
    if (typeof globalThis.window === 'undefined') {
        return null;
    }
    const storage = globalThis.window.localStorage;
    if (
        storage
        && typeof storage.getItem === 'function'
        && typeof storage.setItem === 'function'
        && typeof storage.removeItem === 'function'
    ) {
        return storage;
    }
    return null;
}

/**
 * Provides access to account storage of arbitrary key-value pairs.
 * Device-local UI/transient keys are transparently routed to account-scoped
 * browser localStorage without mutating server settings or triggering saves.
 */
export class AccountStorage {
    /**
     * @type {Record<string, string>} Server-persisted storage state
     */
    #state = {};

    /**
     * @type {boolean} If the storage was initialized
     */
    #ready = false;

    /**
     * @type {string} Current signed-in account handle for browser-local scoping
     */
    #accountHandle = DEFAULT_ACCOUNT_HANDLE;

    /**
     * @type {Storage | null | undefined} Optional injected storage for isolated runtimes
     */
    #customStorage;

    /**
     * @type {(() => void) | undefined} Optional save trigger override for isolated runtimes
     */
    #saveTrigger;

    /**
     * @type {Map<string, string>} Process-local store used only when no browser Storage exists
     */
    #memoryLocalStore = new Map();

    /**
     * @param {{ storage?: Storage | null, saveSettings?: () => void }} [options]
     */
    constructor(options = {}) {
        this.#customStorage = options.storage;
        this.#saveTrigger = options.saveSettings;
    }

    #getLocalStorage() {
        if (this.#customStorage !== undefined) {
            return this.#customStorage;
        }
        return resolveDefaultLocalStorage();
    }

    #triggerServerSave() {
        if (typeof this.#saveTrigger === 'function') {
            this.#saveTrigger();
            return;
        }
        saveSettingsDebounced();
    }

    #scopedLocalKey(key) {
        return `${LOCAL_STORAGE_PREFIX}:${this.#accountHandle}:${key}`;
    }

    #readLocalItem(key) {
        const scopedKey = this.#scopedLocalKey(key);
        const storage = this.#getLocalStorage();
        if (storage) {
            const value = storage.getItem(scopedKey);
            return value === null || value === undefined ? null : String(value);
        }
        return this.#memoryLocalStore.has(scopedKey) ? this.#memoryLocalStore.get(scopedKey) : null;
    }

    #writeLocalItem(key, value) {
        const scopedKey = this.#scopedLocalKey(key);
        const stringValue = String(value);
        const storage = this.#getLocalStorage();
        if (storage) {
            if (storage.getItem(scopedKey) === stringValue) {
                return;
            }
            storage.setItem(scopedKey, stringValue);
            return;
        }
        this.#memoryLocalStore.set(scopedKey, stringValue);
    }

    #removeLocalItem(key) {
        const scopedKey = this.#scopedLocalKey(key);
        const storage = this.#getLocalStorage();
        if (storage) {
            if (storage.getItem(scopedKey) !== null) {
                storage.removeItem(scopedKey);
            }
            return;
        }
        this.#memoryLocalStore.delete(scopedKey);
    }

    #migrateLocalStorage() {
        const storage = this.#getLocalStorage();
        if (!storage || typeof storage.length !== 'number' || typeof storage.key !== 'function') {
            return;
        }
        const localStorageKeys = [];
        for (let i = 0; i < storage.length; i++) {
            const key = storage.key(i);
            if (typeof key === 'string') {
                localStorageKeys.push(key);
            }
        }
        for (const key of localStorageKeys) {
            if (MIGRATABLE_KEYS.some(k => k.test(key))) {
                const value = storage.getItem(key);
                if (isLocalOnlyAccountStorageKey(key)) {
                    if (value !== null && !shouldDiscardLegacyServerValue(key) && this.#readLocalItem(key) === null) {
                        this.#writeLocalItem(key, value);
                    }
                } else if (value !== null) {
                    this.#state[key] = value;
                }
                storage.removeItem(key);
            }
        }
    }

    /**
     * Initialize the account storage.
     * @param {Object} state Initial state from server settings
     * @param {{ accountHandle?: string }} [options]
     */
    init(state, options = {}) {
        const handle = typeof options?.accountHandle === 'string' && options.accountHandle.trim()
            ? options.accountHandle.trim()
            : DEFAULT_ACCOUNT_HANDLE;
        this.#accountHandle = handle;
        this.#state = {};

        if (state && typeof state === 'object') {
            for (const [key, value] of Object.entries(state)) {
                if (isLocalOnlyAccountStorageKey(key)) {
                    if (
                        value !== null
                        && value !== undefined
                        && !shouldDiscardLegacyServerValue(key)
                        && this.#readLocalItem(key) === null
                    ) {
                        this.#writeLocalItem(key, value);
                    }
                    continue;
                }
                this.#state[key] = value;
            }
        }

        if (!Object.hasOwn(this.#state, MIGRATED_MARKER)) {
            this.#migrateLocalStorage();
            this.#state[MIGRATED_MARKER] = '1';
            this.#triggerServerSave();
        }

        this.#ready = true;
    }

    /**
     * Get the value of a key in account storage.
     * @param {string} key Key to get
     * @returns {string|null} Value of the key
     */
    getItem(key) {
        if (!this.#ready) {
            console.warn(`AccountStorage not ready (trying to read from ${key})`);
        }

        if (isLocalOnlyAccountStorageKey(key)) {
            return this.#readLocalItem(key);
        }

        return Object.hasOwn(this.#state, key) ? String(this.#state[key]) : null;
    }

    /**
     * Set a key in account storage.
     * @param {string} key Key to set
     * @param {string} value Value to set
     */
    setItem(key, value) {
        if (!this.#ready) {
            console.warn(`AccountStorage not ready (trying to write to ${key})`);
        }

        if (isLocalOnlyAccountStorageKey(key)) {
            this.#writeLocalItem(key, value);
            return;
        }

        const hasPropertySet = Object.hasOwn(this.#state, key) && this.#state[key] === String(value);

        if (hasPropertySet) {
            return;
        }

        this.#state[key] = String(value);
        this.#triggerServerSave();
    }

    /**
     * Remove a key from account storage.
     * @param {string} key Key to remove
     */
    removeItem(key) {
        if (!this.#ready) {
            console.warn(`AccountStorage not ready (trying to remove ${key})`);
        }

        if (isLocalOnlyAccountStorageKey(key)) {
            this.#removeLocalItem(key);
            return;
        }

        if (!Object.hasOwn(this.#state, key)) {
            return;
        }

        delete this.#state[key];
        this.#triggerServerSave();
    }

    /**
     * Gets a snapshot of the server-persisted storage state.
     * @returns {Record<string, string>} A deep clone of the server-persisted storage state
     */
    getState() {
        return structuredClone(this.#state);
    }
}

/**
 * Account storage instance.
 */
export const accountStorage = new AccountStorage();
