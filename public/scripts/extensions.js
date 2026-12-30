import { Popper } from '../lib.js';
import { resumeCustomProviderOwner, suspendCustomProviderOwner } from './custom-providers.js';

import { eventSource, event_types, saveSettings, saveSettingsDebounced, getRequestHeaders, animation_duration, EXTENSIONS_CLIENT_VERSION, buildObjectPatchOperationsAsync, buildObjectPatchOperations, cloneAsJsonWire, isChatLoadFailed, isChatSavesPaused, isChatTransitionInProgress, resolveChatStateTarget, watchChatOpens } from '../script.js';
import { createTargetBoundDebouncedSave } from './chats/persistence.js';
import { getChatStateTargetKey } from './lib/chat-integrity-recovery.js';
import { POPUP_RESULT, POPUP_TYPE, Popup, callGenericPopup } from './popup.js';
import { renderTemplate, renderTemplateAsync } from './templates.js';
import { delay, deleteValueByPath, equalsIgnoreCaseAndAccents, escapeHtml, isSubsetOf, sanitizeSelector, setValueByPath, versionCompare } from './utils.js';
import { getContext } from './st-context.js';
import { isAdmin } from './user.js';
import { addLocaleData, getCurrentLocale, t } from './i18n.js';
import { debounce_timeout } from './constants.js';
import { accountStorage } from './util/AccountStorage.js';
import { SimpleMutex } from './util/SimpleMutex.js';
import { STATE_ERROR_REASONS, makeStateError, makeStateOk } from './lib/state-errors.js';
import { invalidateStateResources, readStateEnvelope } from './state-resource.js';
import { BULK_RESOURCE_READ_CONCURRENCY, mapWithConcurrency } from './util/concurrent-map.js';
import { transientSessionHeaders } from './lib/transient-session.js';
import {
    formatHttpErrorHint,
    formatTransportErrorHint,
    formatConflictHint,
    formatValidationArgsHint,
} from './lib/state-errors-format.js';
import {
    UNSET_VALUE,
    createExtensionFieldWriter,
} from './lib/extension-field-writer.js';
import {
    compareManifestsByName,
    compareManifestsByOrder,
    findLoadedExtensionScript,
    groupExtensionsByLoadingOrder,
    loadExtensionStylesheet,
    normalizeExtensionLoadingOrder,
} from './lib/extension-loading.js';
import { ensureLegacySelect2Loaded, installLazySelect2Hook } from './lib/legacy-select2-loader.js';
import { startupDiagnostics } from './lib/startup-diagnostics.js';

installLazySelect2Hook();

export {
    UNSET_VALUE,
    getContext,
    SimpleMutex as ModuleWorkerWrapper,
};

/** @type {string[]} */
export let extensionNames = [];

/**
 * Holds the type of each extension.
 * Don't use this directly, use getExtensionType instead!
 * @type {Record<string, string>}
 */
export let extensionTypes = {};

/**
 * Registry for extension APIs.
 * Core extensions and third-party plugins can register public APIs here,
 * making them accessible to other extensions via getContext().getExtensionApi(name).
 * @type {Record<string, object>}
 */
const extensionApis = {};

/**
 * Register a public API for an extension.
 * @param {string} name - Unique extension identifier (e.g. 'card-app', 'memory-graph')
 * @param {object} api - Object containing the public API methods/properties
 */
export function registerExtensionApi(name, api) {
    if (extensionApis[name]) {
        console.warn(`[extensions] Overwriting existing API for '${name}'`);
    }
    extensionApis[name] = api;
}

/**
 * Get the registered API for an extension.
 * @param {string} name - Extension identifier
 * @returns {object|undefined} The registered API, or undefined if not registered
 */
export function getExtensionApi(name) {
    return extensionApis[name];
}

/**
 * A set of active extensions.
 * @type {Set<string>}
 */
const activeExtensions = new Set();

/**
 * Errors that occurred while loading extensions.
 * @type {Set<string>}
 */
const extensionLoadErrors = new Set();

const sortManifestsByOrder = compareManifestsByOrder;
const sortManifestsByName = compareManifestsByName;
let pendingExtensionBootstrap = null;
let extensionBootstrapPromise = null;

/**
 * Holds manifest data for each extension.
 * @type {Record<string, object>}
 */
let manifests = {};

/**
 * Checks if the extension is officially supported by its URL pattern.
 * @param {string} url URL to check
 * @returns {boolean} True if the URL matches the pattern, false otherwise (or not a valid URL)
 */
export const isOfficialExtension = (url) => {
    try {
        return /^https:\/\/github\.com\/(SillyTavern|funnycups)\/(.+)$/i.test(new URL(url).href);
    } catch (e) {
        return false;
    }
};


let requiresReload = false;
let stateChanged = false;
const extensionsPopupReloadBypassIds = new Set();

const debouncedMetadataSaver = createTargetBoundDebouncedSave({
    delayMs: debounce_timeout.relaxed,
    getTargetKey: () => getChatStateTargetKey(resolveChatStateTarget()),
    watchChatOpens: () => watchChatOpens(),
    isChatTransitionInProgress: () => isChatTransitionInProgress(),
    isWriteSuspended: () => isChatLoadFailed() || isChatSavesPaused(),
    onAbort: (reason) => {
        if (reason === 'no_active_target') {
            console.debug('Metadata save debounce skipped (no active target).');
            return;
        }
        console.warn(`Metadata save timeout aborted (${reason})`);
    },
    onFire: async () => {
        console.debug('Saving metadata...');
        await getContext().saveMetadata();
        console.debug('Saved metadata...');
    },
});

export function cancelDebouncedMetadataSave() {
    if (debouncedMetadataSaver.cancel()) {
        console.debug('Debounced metadata save cancelled');
    }
}

export function saveMetadataDebounced() {
    debouncedMetadataSaver.schedule();
}

/**
 * Provides an ability for extensions to render HTML templates synchronously.
 * Templates sanitation and localization is forced.
 * @param {string} extensionName Extension name
 * @param {string} templateId Template ID
 * @param {object} templateData Additional data to pass to the template
 * @returns {string} Rendered HTML
 *
 * @deprecated Use renderExtensionTemplateAsync instead.
 */
export function renderExtensionTemplate(extensionName, templateId, templateData = {}, sanitize = true, localize = true) {
    return renderTemplate(`scripts/extensions/${extensionName}/${templateId}.html`, templateData, sanitize, localize, true);
}

/**
 * Provides an ability for extensions to render HTML templates asynchronously.
 * Templates sanitation and localization is forced.
 * @param {string} extensionName Extension name
 * @param {string} templateId Template ID
 * @param {object} templateData Additional data to pass to the template
 * @returns {Promise<string>} Rendered HTML
 */
export function renderExtensionTemplateAsync(extensionName, templateId, templateData = {}, sanitize = true, localize = true) {
    return renderTemplateAsync(`scripts/extensions/${extensionName}/${templateId}.html`, templateData, sanitize, localize, true);
}

export const extension_settings = {
    notifyUpdates: false,
    disabledExtensions: [],
    expressionOverrides: [],
    memory: {},
    note: {
        default: '',
        chara: [],
        wiAddition: [],
    },
    caption: {
        refine_mode: false,
    },
    expressions: {
        /** @type {number} see `EXPRESSION_API` */
        api: undefined,
        /** @type {string[]} */
        custom: [],
        showDefault: false,
        translate: false,
        /** @type {string} */
        fallback_expression: undefined,
        /** @type {string} */
        llmPrompt: undefined,
        allowMultiple: true,
        rerollIfSame: false,
        promptType: 'raw',
    },
    connectionManager: {
        selectedProfile: '',
        /** @type {import('./extensions/connection-manager/index.js').ConnectionProfile[]} */
        profiles: [],
    },
    dice: {},
    /** @type {import('./char-data.js').RegexScriptData[]} */
    regex: [],
    /** @type {import('./extensions/regex/index.js').RegexPreset[]} */
    regex_presets: [],
    /** Whether slow regex scripts are detected, paused, and reported. */
    regex_perf_detection: true,
    /** @type {string[]} */
    character_allowed_regex: [],
    /** @type {Record<string, string[]>} */
    preset_allowed_regex: {},
    tts: {},
    sd: {
        prompts: {},
        character_prompts: {},
        character_negative_prompts: {},
    },
    chromadb: {},
    translate: {},
    objective: {},
    quickReply: {},
    randomizer: {
        controls: [],
        fluctuation: 0.1,
        enabled: false,
    },
    speech_recognition: {},
    rvc: {},
    hypebot: {},
    vectors: {},
    variables: {
        global: {},
    },
    /**
     * @type {import('./chats.js').FileAttachment[]}
     */
    attachments: [],
    /**
     * @type {Record<string, import('./chats.js').FileAttachment[]>}
     */
    character_attachments: {},
    /**
     * @type {string[]}
     */
    disabled_attachments: [],
    gallery: {
        /** @type {{[characterKey: string]: string}} */
        folders: {},
        /** @type {string} */
        sort: 'dateAsc',
    },
};

function showHideExtensionsMenu() {
    // Get the number of menu items that are not hidden
    const hasMenuItems = $('#extensionsMenu').children().filter((_, child) => $(child).css('display') !== 'none').length > 0;

    // We have menu items, so we can stop checking
    if (hasMenuItems) {
        clearInterval(menuInterval);
    }

    // Show or hide the menu button
    $('#extensionsMenuButton').toggle(hasMenuItems);
}

// Periodically check for new extensions
const menuInterval = setInterval(showHideExtensionsMenu, 1000);

/**
 * Gets the type of an extension based on its external ID.
 * @param {string} externalId External ID of the extension (excluding or including the leading 'third-party/')
 * @returns {string} Type of the extension (global, local, system, or empty string if not found)
 */
function getExtensionType(externalId) {
    const id = Object.keys(extensionTypes).find(id => id === externalId || (id.startsWith('third-party') && id.endsWith(externalId)));
    return id ? extensionTypes[id] : '';
}

/**
 * Gets the folder name of a third-party extension.
 * @param {string} name Extension name, with or without the leading 'third-party/' or '/'
 * @returns {string} Folder name
 */
function getExtensionFolder(name) {
    return name.replace(/^third-party(?=\/)/, '').replace(/^\//, '');
}

/**
 * Generates a CSS selector for an extension based on its name, allowing omission of a common prefix.
 * @param {string} name Name of the extension, with or without the "third-party" prefix
 * @param {object} [options] Optional parameters
 * @param {string} [options.prefix] Optional prefix to ignore when generating the selector (e.g. "third-party")
 * @returns {string} CSS selector for the extension, with the prefix removed if it was present and specified in options
 */
function getNameSelector(name, { prefix = 'third-party' } = {}) {
    const nameWithoutPrefix = prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
    return CSS.escape(nameWithoutPrefix);
}

/**
 * Discovers extensions from the API.
 * @param {object} [options] Discovery options
 * @param {boolean} [options.includeManifests=true] Request inline manifest objects in the discovery response
 * @returns {Promise<{name: string, type: string, manifest?: object | null}[]>}
 */
async function discoverExtensions({ includeManifests = true } = {}) {
    try {
        const query = includeManifests ? '?includeManifests=true' : '';
        const response = await fetch(`/api/extensions/discover${query}`);

        if (response.ok) {
            const extensions = await response.json();
            return extensions;
        } else {
            return [];
        }
    } catch (err) {
        console.error(err);
        return [];
    }
}

function onDisableExtensionClick() {
    const name = $(this).data('name');
    disableExtension(name, false);
}

function onEnableExtensionClick() {
    const name = $(this).data('name');
    enableExtension(name, false);
}

/**
 * Handles toggling all extensions on or off.
 * @param {Object[]} extensionsToToggle
 * @param {JQuery<HTMLElement>} toggleContainer
 * @returns {Object[]} Updated extensionsToToggle array
 */
function onToggleAllExtensions(extensionsToToggle, toggleContainer) {
    const extensionNames = Object.keys(manifests);
    const thirdPartyExtensions = extensionNames.filter(name => ['local', 'global'].includes(getExtensionType(name)));

    const checkIfDisabled = (name) => {
        const toggle = extensionsToToggle.find(ext => ext.name === name);
        return toggle
            ? !toggle.enable
            : extension_settings.disabledExtensions.includes(name);
    };

    if (thirdPartyExtensions.length === 0) return [];

    let enable = true;

    for (const name of thirdPartyExtensions) {
        const isEnabled = !checkIfDisabled(name);

        if (isEnabled) {
            enable = false;
            break;
        }
    }

    const toggleHandler = enable ? enableExtension : disableExtension;

    for (const name of thirdPartyExtensions) {
        const isDisabled = checkIfDisabled(name);
        const doToggleExtension = enable ? isDisabled : !isDisabled;

        if (doToggleExtension) {
            const toggle = extensionsToToggle.find(ext => ext.name === name);

            if (toggle) {
                toggle.toggleHandler = toggleHandler;
                toggle.enable = enable;
            } else {
                extensionsToToggle.push({ name, toggleHandler, enable });
            }

            toggleContainer
                .find(`.extension_block[data-name="${getNameSelector(name)}"] .extension_toggle input`)
                .prop('checked', enable)
                .toggleClass('toggle_enable', !enable)
                .toggleClass('toggle_disable', enable)
                .toggleClass('checkbox_disabled', !enable);
        }
    }

    return extensionsToToggle;
}

/**
 * Checks whether an extension has a specific hook defined in its manifest.
 * @param {string} name Extension name (with or without 'third-party' prefix)
 * @param {'install' | 'update' | 'delete' | 'clean' | 'enable' | 'disable' | 'activate'} hookName The hook to check
 * @returns {boolean}
 */
function hasExtensionHook(name, hookName) {
    const fullName = name.startsWith('third-party') ? name : `third-party${name}`;
    const manifest = manifests[fullName];
    if (!manifest || !manifest.hooks || typeof manifest.hooks !== 'object') {
        return false;
    }
    const hookFunctionName = manifest.hooks[hookName];
    return typeof hookFunctionName === 'string' && hookFunctionName.length > 0;
}

/**
 * Calls a manifest hook for an extension.
 * Hooks are optional function names exported from the extension's JS entry point module.
 * The hook function can optionally return a Promise that will be awaited.
 * @param {string} name Extension name
 * @param {'install' | 'update' | 'delete' | 'clean' | 'enable' | 'disable' | 'activate'} hookName The hook to call
 * @returns {Promise<void>}
 */
async function callExtensionHook(name, hookName) {
    if (['disable', 'delete', 'clean'].includes(hookName)) suspendCustomProviderOwner(name);
    if (['activate', 'enable'].includes(hookName)) resumeCustomProviderOwner(name);
    const manifest = manifests[name];

    if (!manifest) {
        console.debug(`callExtensionHook: Extension "${name}" has no manifest, skipping hook "${hookName}"`);
        return;
    }

    if (!manifest.hooks || typeof manifest.hooks !== 'object') {
        return;
    }

    if (!Object.hasOwn(manifest.hooks, hookName)) {
        return;
    }

    const hookFunctionName = manifest.hooks[hookName];

    if (typeof hookFunctionName !== 'string' || !hookFunctionName) {
        console.warn(`callExtensionHook: Extension "${name}" hook "${hookName}" is not a valid string`);
        return;
    }

    if (!manifest.js) {
        console.warn(`callExtensionHook: Extension "${name}" has hook "${hookName}" but no JS entry point defined in manifest`);
        return;
    }

    const { url } = resolveExtensionJsUrl(name, manifest.js);
    console.debug(`callExtensionHook: Calling hook "${hookName}" (function "${hookFunctionName}") for extension "${name}"`);

    try {
        if (isThirdPartyExtension(name)) {
            await ensureLegacySelect2Loaded();
        }
        const module = await import(url);

        if (typeof module[hookFunctionName] !== 'function') {
            console.warn(`callExtensionHook: Extension "${name}" hook "${hookName}" references "${hookFunctionName}" which is not an exported function`);
            return;
        }

        const hookCallResult = module[hookFunctionName]();
        await (hookCallResult instanceof Promise ? hookCallResult : Promise.resolve(hookCallResult));
        console.debug(`callExtensionHook: Hook "${hookName}" completed for extension "${name}"`);
    } catch (error) {
        console.error(`callExtensionHook: Error calling hook "${hookName}" for extension "${name}":`, error);
    }
}

/**
 * Enables an extension by name.
 * @param {string} name Extension name
 * @param {boolean} [reload=true] If true, reload the page after enabling the extension
 */
export async function enableExtension(name, reload = true) {
    const previousDisabled = Array.isArray(extension_settings.disabledExtensions)
        ? [...extension_settings.disabledExtensions]
        : [];
    await callExtensionHook(name, 'enable');
    extension_settings.disabledExtensions = previousDisabled.filter(x => x !== name);
    stateChanged = true;
    if (!(await saveSettings()).ok) {
        extension_settings.disabledExtensions = previousDisabled;
        if (previousDisabled.includes(name)) {
            suspendCustomProviderOwner(name);
        }
        stateChanged = false;
        return;
    }
    stateChanged = false;
    if (reload) {
        location.reload();
    } else {
        requiresReload = true;
    }
}

/**
 * Disables an extension by name.
 * @param {string} name Extension name
 * @param {boolean} [reload=true] If true, reload the page after disabling the extension
 */
export async function disableExtension(name, reload = true) {
    const previousDisabled = Array.isArray(extension_settings.disabledExtensions)
        ? [...extension_settings.disabledExtensions]
        : [];
    await callExtensionHook(name, 'disable');
    extension_settings.disabledExtensions = previousDisabled.includes(name)
        ? [...previousDisabled]
        : [...previousDisabled, name];
    stateChanged = true;
    if (!(await saveSettings()).ok) {
        extension_settings.disabledExtensions = previousDisabled;
        if (!previousDisabled.includes(name)) {
            resumeCustomProviderOwner(name);
        }
        stateChanged = false;
        return;
    }
    stateChanged = false;
    if (reload) {
        location.reload();
    } else {
        requiresReload = true;
    }
}

/**
 * Finds an extension by name, allowing omission of the "third-party/" prefix.
 *
 * @param {string} name - The name of the extension to find
 * @returns {{name: string, enabled: boolean}|null} Object with name and enabled properties, or null if not found
 */
export function findExtension(name) {
    const internalExtensionName = extensionNames.find(extName => {
        return equalsIgnoreCaseAndAccents(extName, name) || equalsIgnoreCaseAndAccents(extName, `third-party/${name}`);
    });
    if (!internalExtensionName) return null;
    const isEnabled = !extension_settings.disabledExtensions.includes(internalExtensionName);
    return { name: internalExtensionName, enabled: isEnabled };
}

/**
 * Returns a deep clone of the manifest for the given extension name.
 * Accepts either the short name (e.g. `SillyTavern-MyExtension`) or the full internal key
 * (e.g. `third-party/SillyTavern-MyExtension`). Returns null if the extension is not found.
 * @param {string} name - Extension name or internal key
 * @returns {object|null} Cloned manifest object, or null if not found
 */
export function getExtensionManifest(name) {
    const found = extensionNames.find(extName =>
        equalsIgnoreCaseAndAccents(extName, name) || equalsIgnoreCaseAndAccents(extName, `third-party/${name}`),
    );
    const manifest = found ? manifests[found] : null;
    return manifest ? structuredClone(manifest) : null;
}

/**
 * Loads manifest.json files for extensions.
 * @param {string[]} names Array of extension names
 * @returns {Promise<Record<string, object>>} Object with extension names as keys and their manifests as values
 */
async function getManifests(names) {
    const obj = {};
    await mapWithConcurrency(names, BULK_RESOURCE_READ_CONCURRENCY, async (name) => {
        try {
            const response = await fetch(`/scripts/extensions/${name}/manifest.json`);
            if (response.ok) {
                obj[name] = await response.json();
            }
        } catch (err) {
            console.log('Could not load manifest.json for ' + name, err);
        }
    }, { abortOnError: false });
    return obj;
}

/**
 * Evaluates whether an extension is eligible to be prefetched and activated in the current pass.
 * @param {string} name Extension identifier
 * @param {object} manifest Extension manifest
 * @param {string[]} allExtensionNames All discovered extension identifiers
 * @param {string} clientVersion Current client version string
 * @returns {{
 *   eligible: boolean,
 *   isAlreadyActive: boolean,
 *   isDisabled: boolean,
 *   meetsClientMinimumVersion: boolean,
 *   meetsExtensionDeps: boolean,
 *   missingDependencies: string[],
 *   disabledDependencies: string[],
 *   hasInvalidDependenciesField: boolean,
 *   normalizedOrder: number,
 * }}
 */
function evaluateExtensionEligibility(name, manifest, allExtensionNames, clientVersion) {
    const extensionDependencies = manifest.dependencies;
    const minClientVersion = manifest.minimum_client_version;
    const isAlreadyActive = activeExtensions.has(name);
    const isDisabled = extension_settings.disabledExtensions.includes(name);
    const normalizedOrder = normalizeExtensionLoadingOrder(manifest);

    // Client version requirement: pass if 'minimum_client_version' is undefined.
    const meetsClientMinimumVersion = minClientVersion !== undefined
        ? versionCompare(clientVersion, minClientVersion)
        : true;

    // Extension dependencies: pass if 'dependencies' is undefined or not an array;
    // check subset and disabled status when it is an array.
    let meetsExtensionDeps = true;
    let missingDependencies = [];
    let disabledDependencies = [];
    let hasInvalidDependenciesField = false;

    if (extensionDependencies !== undefined) {
        if (Array.isArray(extensionDependencies)) {
            meetsExtensionDeps = isSubsetOf(allExtensionNames, extensionDependencies);
            missingDependencies = extensionDependencies.filter(dep => !allExtensionNames.includes(dep));
            if (meetsExtensionDeps) {
                disabledDependencies = extensionDependencies.filter(dep => extension_settings.disabledExtensions.includes(dep));
                if (disabledDependencies.length > 0) {
                    meetsExtensionDeps = false;
                }
            }
        } else {
            hasInvalidDependenciesField = true;
        }
    }

    return {
        eligible: !isAlreadyActive && meetsExtensionDeps && meetsClientMinimumVersion && !isDisabled,
        isAlreadyActive,
        isDisabled,
        meetsClientMinimumVersion,
        meetsExtensionDeps,
        missingDependencies,
        disabledDependencies,
        hasInvalidDependenciesField,
        normalizedOrder,
    };
}

/**
 * Ensures a prefetch `<link>` exists once in `document.head` for the exact href.
 * @param {'modulepreload' | 'preload'} rel Link relation
 * @param {string} href Target URL attribute value
 * @param {string} [asValue=''] Optional `as` attribute for `rel="preload"`
 * @returns {HTMLLinkElement}
 */
function ensureHeadPrefetchLink(rel, href, asValue = '') {
    const selector = asValue ? `link[rel="${rel}"][as="${asValue}"]` : `link[rel="${rel}"]`;
    for (const existing of document.head.querySelectorAll(selector)) {
        if (existing.getAttribute('href') === href) {
            return /** @type {HTMLLinkElement} */ (existing);
        }
    }
    const link = document.createElement('link');
    link.rel = rel;
    if (asValue) {
        link.as = asValue;
        link.setAttribute('as', asValue);
    }
    link.href = href;
    document.head.appendChild(link);
    return link;
}

/**
 * Starts parallel network prefetch for all eligible extensions before wave execution begins.
 * JS uses `<link rel="modulepreload">` (never `import()`), CSS uses `<link rel="preload" as="style">`
 * (never attaching `<link rel="stylesheet">`), and locale JSON starts `fetch()` into a Map
 * (never calling `addLocaleData()`).
 * @param {Array<[string, object]>} eligibleExtensions Eligible `[name, manifest]` entries
 * @param {string} currentLocale Active locale code
 * @returns {Map<string, Promise<object | null>>} In-flight locale promises keyed by extension name
 */
function prefetchEligibleExtensionAssets(eligibleExtensions, currentLocale) {
    /** @type {Map<string, Promise<object | null>>} */
    const localePromises = new Map();

    for (const [name, manifest] of eligibleExtensions) {
        if (manifest.js) {
            const { url } = resolveExtensionJsUrl(name, manifest.js);
            ensureHeadPrefetchLink('modulepreload', url);
        }
        if (manifest.css) {
            const url = resolveExtensionAssetUrl(name, manifest.css);
            ensureHeadPrefetchLink('preload', url, 'style');
        }
        const localePromise = fetchExtensionLocaleData(name, manifest, currentLocale);
        if (localePromise) {
            localePromises.set(name, localePromise);
        }
    }

    return localePromises;
}

/**
 * Tries to activate all available extensions that are not already active.
 *
 * Eligible extensions have their JS, CSS, and locale assets prefetched in parallel
 * before wave execution starts, while side effects (`addLocaleData()`, attaching
 * `<link rel="stylesheet">`, JS `import()`, and `activate` hooks) execute strictly
 * in `loading_order` waves (ascending): within the same `loading_order`, activation
 * runs in parallel; between different `loading_order` values, the next group only
 * starts after the previous group's activate hooks have all settled. This preserves
 * the upstream contract that an extension with lower `loading_order` finishes
 * initializing — including event listener registration — before any
 * higher-`loading_order` extension starts, while still parallelizing
 * extensions that share an order.
 *
 * Cross-order ordering matters in practice: one extension may register a
 * `USER_MESSAGE_RENDERED` listener that rewrites `.mes_text` via
 * `updateMessageBlock`, while another registers a listener that wraps
 * `<pre>` into an iframe. If the iframe-wrapping listener runs first and
 * the DOM-rewriting one runs second, the iframe is destroyed; the only
 * thing keeping that order stable is `loading_order`-driven serial init.
 * @returns {Promise<void>}
 */
async function activateExtensions() {
    extensionLoadErrors.clear();
    const clientVersion = EXTENSIONS_CLIENT_VERSION.split(':')[1];
    const extensions = Object.entries(manifests).sort((a, b) => sortManifestsByOrder(a[1], b[1]));
    const discoveredExtensionNames = extensions.map(x => x[0]);
    const currentLocale = getCurrentLocale();

    const eligibleExtensions = extensions.filter(([name, manifest]) =>
        evaluateExtensionEligibility(name, manifest, discoveredExtensionNames, clientVersion).eligible,
    );
    const prefetchedLocales = prefetchEligibleExtensionAssets(eligibleExtensions, currentLocale);

    async function activateOne(name, manifest) {
        const minClientVersion = manifest.minimum_client_version;
        const displayName = manifest.display_name || name;
        const status = evaluateExtensionEligibility(name, manifest, discoveredExtensionNames, clientVersion);

        if (status.isAlreadyActive) {
            return;
        }
        if (status.hasInvalidDependenciesField) {
            console.warn(`Extension ${name}: manifest.json 'dependencies' field is not an array. Loading allowed, but any intended requirements were not verified to exist.`);
        }

        const {
            eligible,
            isDisabled,
            meetsClientMinimumVersion,
            meetsExtensionDeps,
            missingDependencies,
            disabledDependencies,
            normalizedOrder,
        } = status;

        if (eligible) {
            startupDiagnostics.extensionStart(name, normalizedOrder);
            try {
                console.debug('Activating extension', name);
                await addExtensionLocale(name, manifest, { localePromises: prefetchedLocales, currentLocale });

                const hasJs = Boolean(manifest.js);
                const hasCss = Boolean(manifest.css);
                if (hasJs && hasCss) {
                    let scriptSettled = false;
                    let styleSettled = false;
                    startupDiagnostics.extensionStep(name, 'script+style');
                    const scriptPromise = addExtensionScript(name, manifest).finally(() => {
                        scriptSettled = true;
                        if (!styleSettled) {
                            startupDiagnostics.extensionStep(name, 'style');
                        }
                    });
                    const stylePromise = addExtensionStyle(name, manifest).finally(() => {
                        styleSettled = true;
                        if (!scriptSettled) {
                            startupDiagnostics.extensionStep(name, 'script');
                        }
                    });
                    await Promise.all([scriptPromise, stylePromise]);
                } else if (hasJs) {
                    startupDiagnostics.extensionStep(name, 'script');
                    await addExtensionScript(name, manifest);
                } else if (hasCss) {
                    startupDiagnostics.extensionStep(name, 'style');
                    await addExtensionStyle(name, manifest);
                }

                activeExtensions.add(name);
                startupDiagnostics.extensionStep(name, 'activate-hook');
                await callExtensionHook(name, 'activate');
                startupDiagnostics.extensionDone(name);
            } catch (err) {
                console.error('Could not activate extension', name, err);
                startupDiagnostics.extensionFailed(name, err);
                extensionLoadErrors.add(t`Extension "${displayName}" failed to load: ${formatExtensionLoadError(err)}`);
            }
        } else if (isDisabled) {
            startupDiagnostics.extensionSkipped(name, normalizedOrder, 'disabled');
        } else if (!meetsExtensionDeps && !isDisabled) {
            startupDiagnostics.extensionSkipped(name, normalizedOrder, disabledDependencies.length > 0 ? 'disabled_dependencies' : 'missing_dependencies');
            if (disabledDependencies.length > 0) {
                console.warn(t`Extension "${name}" did not load. Required extensions exist but are disabled: "${disabledDependencies.join(', ')}". Enable them first, then reload.`);
                extensionLoadErrors.add(t`Extension "${displayName}" did not load. Required extensions exist but are disabled: "${disabledDependencies.join(', ')}". Enable them first, then reload.`);
            } else {
                console.warn(t`Extension "${name}" did not load. Missing required extensions: "${missingDependencies.join(', ')}"`);
                extensionLoadErrors.add(t`Extension "${displayName}" did not load. Missing required extensions: "${missingDependencies.join(', ')}"`);
            }
        } else if (!meetsClientMinimumVersion && !isDisabled) {
            startupDiagnostics.extensionSkipped(name, normalizedOrder, 'minimum_client_version');
            console.warn(t`Extension "${name}" did not load. Requires ST client version ${minClientVersion}, but current version is ${clientVersion}.`);
            extensionLoadErrors.add(t`Extension "${displayName}" did not load. Requires ST client version ${minClientVersion}, but current version is ${clientVersion}.`);
        }
    }

    // Walk the loading_order-sorted list and flush each same-order run as a
    // parallel batch before starting the next. Manifests without an explicit
    // numeric loading_order normalize to +Infinity and batch together at the end.
    const groups = groupExtensionsByLoadingOrder(extensions);
    for (const group of groups) {
        const groupPromises = group
            .map(([name, manifest]) => activateOne(name, manifest))
            .filter(Boolean);
        await Promise.allSettled(groupPromises);
    }

    $('#extensions_details').toggleClass('warning', extensionLoadErrors.size > 0);
}

async function addExtensionsButtonAndMenu() {
    const buttonHTML = await renderTemplateAsync('wandButton');
    const extensionsMenuHTML = await renderTemplateAsync('wandMenu');

    $(document.body).append(extensionsMenuHTML);
    $('#leftSendForm').append(buttonHTML);

    const button = $('#extensionsMenuButton');
    const dropdown = $('#extensionsMenu');
    let isDropdownVisible = false;

    let popper = Popper.createPopper(button.get(0), dropdown.get(0), {
        placement: 'top-start',
    });

    $(button).on('click', function () {
        if (isDropdownVisible) {
            dropdown.fadeOut(animation_duration);
            isDropdownVisible = false;
        } else {
            dropdown.fadeIn(animation_duration);
            isDropdownVisible = true;
        }
        popper.update();
    });

    $('html').on('click', function (e) {
        if (!isDropdownVisible) return;
        const clickTarget = $(e.target);
        const noCloseTargets = ['#sd_gen', '#extensionsMenuButton', '#roll_dice'];
        if (!noCloseTargets.some(id => clickTarget.closest(id).length > 0)) {
            dropdown.fadeOut(animation_duration);
            isDropdownVisible = false;
        }
    });
}

function notifyUpdatesInputHandler() {
    extension_settings.notifyUpdates = !!$('#extensions_notify_updates').prop('checked');
    saveSettingsDebounced();

    if (extension_settings.notifyUpdates) {
        checkForExtensionUpdates(true);
    }
}

/**
 * Formats extension loader errors into a readable string.
 * Module script load failures often surface as plain Event objects.
 * @param {unknown} err
 * @param {string} fallbackUrl
 * @returns {string}
 */
function formatExtensionLoadError(err, fallbackUrl = '') {
    if (err instanceof Error) {
        return err.message || String(err);
    }

    if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string') {
        return err.message;
    }

    if (err instanceof Event) {
        const target = err.target instanceof Element ? err.target : null;
        const resourceUrl = target?.getAttribute?.('src') || target?.getAttribute?.('href') || fallbackUrl;
        const tagName = String(target?.tagName || '').toUpperCase();

        if (tagName === 'SCRIPT') {
            return resourceUrl
                ? `Script load error: ${resourceUrl} (or one of its imports)`
                : 'Script load error';
        }

        if (tagName === 'LINK') {
            return resourceUrl
                ? `Stylesheet load error: ${resourceUrl}`
                : 'Stylesheet load error';
        }

        return resourceUrl
            ? `Resource load error: ${resourceUrl}`
            : 'Resource load error';
    }

    return String(err);
}

/**
 * Returns whether an extension identifier refers to a third-party extension.
 * @param {string} name Extension identifier
 * @returns {boolean}
 */
function isThirdPartyExtension(name) {
    return String(name || '').startsWith('third-party/');
}

/**
 * Returns the normalized immutable static asset prefix for built-in assets.
 * @returns {string}
 */
function getBuiltInAssetBase() {
    const raw = globalThis.__LUKER_ASSET_BASE__;
    if (typeof raw !== 'string') {
        return '';
    }
    return raw.trim().replace(/\/+$/, '');
}

/**
 * Builds the canonical unbundled public URL for an extension asset.
 * @param {string} name Extension identifier
 * @param {string} relativePath Asset path relative to the extension folder
 * @returns {string}
 */
function getOriginalExtensionAssetUrl(name, relativePath) {
    return `/scripts/extensions/${name}/${relativePath}`;
}

/**
 * Resolves the JS entry URL for an extension.
 * Built-in extensions use their bundled entry URL from `__LUKER_EXT_BUNDLES__` when available;
 * third-party extensions always keep their original `/scripts/extensions/third-party/...` URL.
 * @param {string} name Extension identifier
 * @param {string} jsFile Entry JS path from the manifest
 * @returns {{ url: string, originalUrl: string }}
 */
function resolveExtensionJsUrl(name, jsFile) {
    const originalUrl = getOriginalExtensionAssetUrl(name, jsFile);
    if (isThirdPartyExtension(name)) {
        return { url: originalUrl, originalUrl };
    }
    const bundles = globalThis.__LUKER_EXT_BUNDLES__;
    const bundled = bundles && typeof bundles === 'object' && Object.hasOwn(bundles, name)
        ? bundles[name]
        : undefined;
    if (typeof bundled === 'string' && bundled.trim().length > 0) {
        return { url: bundled.trim(), originalUrl };
    }
    return { url: originalUrl, originalUrl };
}

/**
 * Resolves a non-JS static asset URL (CSS or locale JSON) for an extension.
 * Built-in extensions prefix with `__LUKER_ASSET_BASE__` when present;
 * third-party extensions always keep their original `/scripts/extensions/third-party/...` URL.
 * @param {string} name Extension identifier
 * @param {string} relativePath Asset path relative to the extension folder
 * @returns {string}
 */
function resolveExtensionAssetUrl(name, relativePath) {
    const originalUrl = getOriginalExtensionAssetUrl(name, relativePath);
    if (isThirdPartyExtension(name)) {
        return originalUrl;
    }
    const assetBase = getBuiltInAssetBase();
    return assetBase ? `${assetBase}${originalUrl}` : originalUrl;
}

/**
 * Adds a CSS file for an extension.
 * @param {string} name Extension name
 * @param {object} manifest Extension manifest
 * @returns {Promise<void>} When the CSS is loaded
 */
function addExtensionStyle(name, manifest) {
    if (!manifest.css) {
        return Promise.resolve();
    }

    const url = resolveExtensionAssetUrl(name, manifest.css);
    const id = sanitizeSelector(`${name}-css`);
    return loadExtensionStylesheet({
        doc: document,
        url,
        id,
        formatError: formatExtensionLoadError,
    });
}

/** @type {Map<string, Promise<void>>} */
const extensionScriptLoadPromises = new Map();

/**
 * Loads a JS file for an extension with single-flight deduplication per URL.
 * @param {string} name Extension name
 * @param {object} manifest Extension manifest
 * @returns {Promise<void>} When the script is loaded
 */
async function addExtensionScript(name, manifest) {
    if (!manifest.js) {
        return;
    }

    const { url, originalUrl } = resolveExtensionJsUrl(name, manifest.js);
    const inFlight = extensionScriptLoadPromises.get(originalUrl);
    if (inFlight) {
        return inFlight;
    }

    if (findLoadedExtensionScript({ doc: document, url: originalUrl })) {
        return;
    }

    const loadPromise = (async () => {
        if (isThirdPartyExtension(name)) {
            await ensureLegacySelect2Loaded();
            if (findLoadedExtensionScript({ doc: document, url: originalUrl })) {
                return;
            }
        }

        const id = sanitizeSelector(`${name}-js`);
        // Non-executable marker element for de-dup + DOM inspection. Setting a
        // non-JS MIME type prevents the browser from fetching/evaluating the
        // script a second time while keeping `src` on `document.scripts` for
        // third-party extensions that self-locate by scanning their own src.
        const marker = document.createElement('script');
        marker.id = id;
        marker.type = 'application/x-luker-extension-marker';
        marker.src = url;
        marker.dataset.extensionSrc = originalUrl;
        document.body.appendChild(marker);

        try {
            await import(new URL(url, window.location.href).href);
        } catch (err) {
            marker.remove();
            throw err;
        }
    })().finally(() => {
        if (extensionScriptLoadPromises.get(originalUrl) === loadPromise) {
            extensionScriptLoadPromises.delete(originalUrl);
        }
    });

    extensionScriptLoadPromises.set(originalUrl, loadPromise);
    return loadPromise;
}

/**
 * Starts fetching the localization JSON for an extension without applying it yet.
 * @param {string} name Extension identifier
 * @param {object} manifest Manifest object
 * @param {string} currentLocale Active locale code
 * @returns {Promise<object | null> | null} Null when the manifest has no file for the locale
 */
function fetchExtensionLocaleData(name, manifest, currentLocale) {
    if (!manifest.i18n || typeof manifest.i18n !== 'object') {
        return null;
    }

    const localeFile = manifest.i18n[currentLocale];
    if (!localeFile) {
        return null;
    }

    return fetch(resolveExtensionAssetUrl(name, localeFile))
        .then(async response => {
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}: ${response.statusText}`);
            }

            const data = await response.json();
            return data && typeof data === 'object' ? data : null;
        })
        .catch(err => {
            console.log('Could not load extension locale data for ' + name, err);
            return null;
        });
}

/**
 * Adds localization data for an extension, reusing a prefetched Promise when provided.
 * @param {string} name Extension name
 * @param {object} manifest Manifest object
 * @param {object} [options] Optional prefetch context
 * @param {Map<string, Promise<object | null>>} [options.localePromises] Pre-wave locale fetch map
 * @param {string} [options.currentLocale] Active locale captured before wave execution
 */
function addExtensionLocale(name, manifest, { localePromises = null, currentLocale = getCurrentLocale() } = {}) {
    const localePromise = localePromises?.has(name)
        ? localePromises.get(name)
        : fetchExtensionLocaleData(name, manifest, currentLocale);

    if (!localePromise) {
        return Promise.resolve();
    }

    return localePromise.then(data => {
        if (data && typeof data === 'object') {
            addLocaleData(currentLocale, data);
        }
    });
}

/**
 * Whether an extension's manifest dependencies and minimum client version are satisfied.
 * @param {object} manifest
 * @returns {boolean}
 */
function canExtensionBeActivated(manifest) {
    const minClientVersion = manifest?.minimum_client_version;
    if (minClientVersion) {
        const clientVersion = EXTENSIONS_CLIENT_VERSION.split(':')[1];
        if (!versionCompare(clientVersion, minClientVersion)) {
            return false;
        }
    }
    const deps = manifest?.dependencies;
    if (Array.isArray(deps)) {
        if (!isSubsetOf(extensionNames, deps)) return false;
        if (deps.some(dep => extension_settings.disabledExtensions.includes(dep))) return false;
    }
    return true;
}

/**
 * Generates an element for displaying an extension in the UI.
 *
 * @param {string} name - The name of the extension.
 * @param {object} manifest - The manifest of the extension.
 * @param {boolean} isActive - Whether the extension is active or not.
 * @param {boolean} isDisabled - Whether the extension is disabled or not.
 * @param {boolean} isExternal - Whether the extension is external or not.
 * @param {string} checkboxClass - The class for the checkbox HTML element.
 * @return {HTMLElement} - The element that represents the extension.
 */
function generateExtensionElement(name, manifest, isActive, isDisabled, isExternal, checkboxClass) {
    function getExtensionIcon() {
        const type = getExtensionType(name);
        const icon = document.createElement('i');
        icon.classList.add('fa-sm', 'fa-fw', 'fa-solid');
        switch (type) {
            case 'global':
                icon.classList.add('fa-server');
                icon.title = t`This is a global extension, available for all users.`;
                break;
            case 'local':
                icon.classList.add('fa-user');
                icon.title = t`This is a local extension, available only for you.`;
                break;
            case 'system':
                icon.classList.add('fa-cog');
                icon.title = t`This is a built-in extension. It cannot be deleted and updates with the app.`;
                break;
            default:
                icon.classList.add('fa-question');
                icon.title = t`Unknown extension type.`;
                break;
        }
        return icon;
    }

    const isUserAdmin = isAdmin();
    const displayName = manifest.display_name;
    const displayVersion = manifest.version || '';
    const externalId = name.replace('third-party', '');

    // Root block
    const block = document.createElement('div');
    block.classList.add('extension_block');
    block.dataset.name = externalId;

    // Toggle reflects user intent (!isDisabled), not runtime activation — so popup
    // re-renders during the pending-reload window don't drop a freshly toggled state.
    const shouldBeEnabled = !isDisabled;
    const canActivate = canExtensionBeActivated(manifest);
    const canBeToggled = isActive || isDisabled || canActivate;

    const toggleDiv = document.createElement('div');
    toggleDiv.classList.add('extension_toggle');
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.dataset.name = name;
    if (canBeToggled) {
        toggle.title = t`Click to toggle`;
        toggle.classList.add(shouldBeEnabled ? 'toggle_disable' : 'toggle_enable');
        if (checkboxClass) toggle.classList.add(checkboxClass);
        toggle.checked = shouldBeEnabled;
    } else {
        toggle.title = t`Cannot enable extension`;
        toggle.classList.add('extension_missing');
        if (checkboxClass) toggle.classList.add(checkboxClass);
        toggle.disabled = true;
    }
    toggleDiv.appendChild(toggle);
    block.appendChild(toggleDiv);

    // Icon
    const iconDiv = document.createElement('div');
    iconDiv.classList.add('extension_icon');
    iconDiv.appendChild(getExtensionIcon());
    block.appendChild(iconDiv);

    // Text block
    const textBlock = document.createElement('div');
    textBlock.classList.add('flexGrow', 'extension_text_block');

    const statusSpan = document.createElement('span');
    statusSpan.className = !shouldBeEnabled ? 'extension_disabled' : (canActivate || isActive) ? 'extension_enabled' : 'extension_missing';

    const nameSpan = document.createElement('span');
    nameSpan.classList.add('extension_name');
    nameSpan.textContent = displayName;

    const authorSpan = document.createElement('span');
    authorSpan.classList.add('extension_author');

    const versionSpan = document.createElement('span');
    versionSpan.classList.add('extension_version');
    versionSpan.textContent = displayVersion;

    statusSpan.append(nameSpan, authorSpan, versionSpan);

    // if external, wrap the name in a link to the repo
    if (isExternal) {
        const originLink = document.createElement('a');
        originLink.appendChild(statusSpan);
        textBlock.appendChild(originLink);
    } else {
        textBlock.appendChild(statusSpan);
    }

    block.appendChild(textBlock);

    // Actions
    const actionsDiv = document.createElement('div');
    actionsDiv.classList.add('extension_actions', 'flex-container', 'alignItemsCenter');

    /**
     * Helper function to create an action button for an extension.
     * @param {string} cls Class name
     * @param {string} dataName Name of the extension
     * @param {string} title Title of the button
     * @param {string} iconClasses Classes for the icon
     * @returns {HTMLButtonElement} The created button element
     */
    function makeActionButton(cls, dataName, title, iconClasses) {
        const btn = document.createElement('button');
        btn.classList.add(cls, 'menu_button');
        btn.dataset.name = dataName;
        btn.title = title;
        const icon = document.createElement('i');
        icon.classList.add(...iconClasses.split(' '));
        btn.appendChild(icon);
        return btn;
    }

    if (isExternal) {
        const updateBtn = makeActionButton('btn_update', externalId, t`Update available`, 'fa-solid fa-download fa-fw');
        updateBtn.classList.add('displayNone');
        actionsDiv.appendChild(updateBtn);
    }

    if (isExternal && hasExtensionHook(externalId, 'clean')) {
        actionsDiv.appendChild(makeActionButton('btn_clean', externalId,  t`Clean extension data`, 'fa-fw fa-solid fa-broom'));
    }

    if (isExternal && isUserAdmin) {
        actionsDiv.appendChild(makeActionButton('btn_branch', externalId, t`Switch branch`, 'fa-solid fa-code-branch fa-fw'));
        actionsDiv.appendChild(makeActionButton('btn_move', externalId, t`Move`, 'fa-solid fa-folder-tree fa-fw'));
    }

    if (isExternal) {
        actionsDiv.appendChild(makeActionButton('btn_delete', externalId, t`Delete`, 'fa-fw fa-solid fa-trash-can'));
    }

    block.appendChild(actionsDiv);

    return block;
}

/**
 * Gets extension data and generates the corresponding element for displaying the extension.
 *
 * @param {Array} extension - An array where the first element is the extension name and the second element is the extension manifest.
 * @return {{isExternal: boolean, extensionElement: HTMLElement}} - An object with 'isExternal' indicating whether the extension is external, and 'extensionElement' for the extension's HTML element.
 */
function getExtensionData(extension) {
    const name = extension[0];
    const manifest = extension[1];
    const isActive = activeExtensions.has(name);
    const isDisabled = extension_settings.disabledExtensions.includes(name);
    const isExternal = name.startsWith('third-party');

    const checkboxClass = isDisabled ? 'checkbox_disabled' : '';
    const extensionElement = generateExtensionElement(name, manifest, isActive, isDisabled, isExternal, checkboxClass);

    return { isExternal, extensionElement };
}


/**
 * Generates HTMLElement for the extension load errors.
 * @returns {HTMLElement} - The element containing the extension load errors.
 */
function getExtensionLoadErrors() {
    if (extensionLoadErrors.size === 0) {
        return document.createElement('div');
    }

    const container = document.createElement('div');
    container.classList.add('info-block', 'error');

    for (const error of extensionLoadErrors) {
        const errorElement = document.createElement('div');
        errorElement.textContent = error;
        container.appendChild(errorElement);
    }

    return container;
}

/**
 * Generates the HTML strings for all extensions and displays them in a popup.
 */
async function showExtensionsDetails() {
    const abortController = new AbortController();
    let popupPromise;
    /** @type {Popup?} */
    let popup = null;
    try {
        // If we are updating an extension, the "old" popup is still active. We should close that.
        let initialScrollTop = 0;
        const oldPopup = Popup.util.popups.find(popup => popup.content.querySelector('.extensions_info'));
        if (oldPopup) {
            initialScrollTop = oldPopup.content.scrollTop;
            extensionsPopupReloadBypassIds.add(oldPopup.id);
            await oldPopup.completeCancelled();
        }
        const errors = getExtensionLoadErrors();

        const defaultContainer = document.createElement('div');
        defaultContainer.classList.add('marginBot10');
        const defaultHeading = document.createElement('h3');
        defaultHeading.textContent = t`Built-in Extensions:`;
        defaultContainer.appendChild(defaultHeading);

        const externalContainer = document.createElement('div');
        externalContainer.classList.add('marginBot10');
        const externalHeader = document.createElement('div');
        externalHeader.classList.add('flex-container', 'alignitemscenter', 'spaceBetween', 'flexnowrap', 'marginBot10');
        const externalHeading = document.createElement('h3');
        externalHeading.classList.add('margin0');
        externalHeading.textContent = t`Installed Extensions:`;
        const thirdPartyToolbar = document.createElement('div');
        thirdPartyToolbar.classList.add('flex-container', 'third_party_toolbar');
        externalHeader.append(externalHeading, thirdPartyToolbar);
        externalContainer.appendChild(externalHeader);

        const loadingEl = document.createElement('div');
        loadingEl.classList.add('flex-container', 'alignItemsCenter', 'justifyCenter', 'marginTop10', 'marginBot5');
        const loadingIcon = document.createElement('i');
        loadingIcon.classList.add('fa-solid', 'fa-spinner', 'fa-spin');
        const loadingSpan = document.createElement('span');
        loadingSpan.textContent = t`Loading third-party extensions... Please wait...`;
        loadingEl.append(loadingIcon, loadingSpan);

        externalContainer.appendChild(loadingEl);

        const sortOrderKey = 'extensions_sortByName';
        const sortByName = accountStorage.getItem(sortOrderKey) === 'true';
        const sortFn = sortByName ? sortManifestsByName : sortManifestsByOrder;
        const extensions = Object.entries(manifests).sort((a, b) => sortFn(a[1], b[1])).map(getExtensionData);
        let extensionsToToggle = [];

        extensions.forEach(value => {
            const { isExternal, extensionElement } = value;
            const container = isExternal ? externalContainer : defaultContainer;
            container.appendChild(extensionElement);
        });

        const extensionsMenu = $('<div></div>')
            .addClass('extensions_info')
            .append(errors)
            .append(defaultContainer)
            .append(externalContainer);

        {
            const updateAction = async (force) => {
                requiresReload = true;
                await autoUpdateExtensions(force);
                await popup.complete(POPUP_RESULT.AFFIRMATIVE);
            };

            const toolbar = document.createElement('div');
            toolbar.classList.add('extensions_toolbar');

            const updateAllButton = document.createElement('button');
            updateAllButton.classList.add('menu_button', 'menu_button_icon');
            updateAllButton.textContent = t`Update all`;
            updateAllButton.addEventListener('click', () => updateAction(true));

            const updateEnabledOnlyButton = document.createElement('button');
            updateEnabledOnlyButton.classList.add('menu_button', 'menu_button_icon');
            updateEnabledOnlyButton.textContent = t`Update enabled`;
            updateEnabledOnlyButton.addEventListener('click', () => updateAction(false));

            const toggleAllExtensionsButton = document.createElement('div');
            toggleAllExtensionsButton.classList.add('menu_button', 'menu_button_icon');
            toggleAllExtensionsButton.title = t`Bulk toggle third-party extensions.`;
            const toggleAllLabel = document.createElement('span');
            toggleAllLabel.textContent = t`Toggle extensions`;
            const toggleAllIcon = document.createElement('div');
            toggleAllIcon.classList.add('fa-solid', 'fa-circle-info', 'opacity50p');
            toggleAllExtensionsButton.append(toggleAllLabel, toggleAllIcon);

            const restoreBulkToggledExtensionsButton = document.createElement('div');
            restoreBulkToggledExtensionsButton.classList.add('menu_button', 'menu_button_icon', 'fa-solid', 'fa-arrow-right-rotate', 'displayNone');
            restoreBulkToggledExtensionsButton.title = t`Restore toggled extensions.\n\nIt does not restore extensions toggled individually.`;

            toggleAllExtensionsButton.addEventListener('click', () => {
                extensionsToToggle = onToggleAllExtensions(extensionsToToggle, $(externalContainer));

                for (const extension of extensionsToToggle) {
                    const { name } = extension;

                    $(externalContainer)
                        .find(`.extension_block[data-name="${getNameSelector(name)}"] .extension_toggle input`)
                        .off('click')
                        .one('click', () => {
                            extensionsToToggle = extensionsToToggle.filter(ext => ext.name !== name);
                        });
                }

                const restoreButtonHandler = extensionsToToggle.length > 0 ? 'remove' : 'add';

                restoreBulkToggledExtensionsButton.classList[restoreButtonHandler]('displayNone');
            });

            restoreBulkToggledExtensionsButton.addEventListener('click', () => {
                for (const extension of extensionsToToggle) {
                    const { name } = extension;
                    const isDisabled = extension_settings.disabledExtensions.includes(name);

                    $(externalContainer)
                        .find(`.extension_block[data-name="${getNameSelector(name)}"] .extension_toggle input`)
                        .prop('checked', !isDisabled)
                        .toggleClass('toggle_enable', isDisabled)
                        .toggleClass('toggle_disable', !isDisabled)
                        .toggleClass('checkbox_disabled', isDisabled);
                }

                extensionsToToggle = [];
                restoreBulkToggledExtensionsButton.classList.add('displayNone');
            });

            const flexExpander = document.createElement('div');
            flexExpander.classList.add('expander');

            const sortOrderButton = document.createElement('button');
            sortOrderButton.classList.add('menu_button', 'menu_button_icon');
            sortOrderButton.textContent = sortByName ? t`Sort: Display Name` : t`Sort: Loading Order`;
            sortOrderButton.addEventListener('click', async () => {
                abortController.abort();
                accountStorage.setItem(sortOrderKey, sortByName ? 'false' : 'true');
                await showExtensionsDetails();
            });

            toolbar.append(updateAllButton, updateEnabledOnlyButton, flexExpander, sortOrderButton);
            thirdPartyToolbar.append(restoreBulkToggledExtensionsButton, toggleAllExtensionsButton);
            extensionsMenu.prepend(toolbar);
        }

        let waitingForSave = false;

        popup = new Popup(extensionsMenu, POPUP_TYPE.TEXT, '', {
            okButton: t`Close`,
            wide: true,
            large: true,
            customButtons: [],
            allowVerticalScrolling: true,
            onClosing: async () => {
                if (waitingForSave) {
                    return false;
                }

                for (const extension of extensionsToToggle) {
                    const { name, toggleHandler, enable } = extension;
                    const isDisabled = extension_settings.disabledExtensions.includes(name);

                    try {
                        if (isDisabled && !enable) continue;
                        if (!isDisabled && enable) continue;

                        requiresReload = true;

                        await toggleHandler(name, false);
                    } catch (error) {
                        console.error(`Could not toggle extension ${name}:`, error);
                        toastr.error(t`Could not toggle extension ${name}. See console for details.`);
                    }
                }

                if (stateChanged) {
                    waitingForSave = true;
                    const toast = toastr.info(t`The page will be reloaded shortly...`, t`Extensions state changed`);
                    const outcome = await saveSettings();
                    toastr.clear(toast);
                    waitingForSave = false;
                    if (!outcome.ok) return false;
                    stateChanged = false;
                    requiresReload = true;
                }

                return true;
            },
        });
        popupPromise = popup.show();
        popup.content.scrollTop = initialScrollTop;
        checkForUpdatesManual(sortFn, abortController.signal).finally(() => loadingEl.remove());
    } catch (error) {
        toastr.error(t`Error loading extensions. See browser console for details.`);
        console.error(error);
    }
    if (popupPromise) {
        await popupPromise;
        abortController.abort();
    }
    if (popup && extensionsPopupReloadBypassIds.delete(popup.id)) {
        return;
    }
    if (requiresReload) {
        location.reload();
    }
}

/**
 * Handles the click event for the update button of an extension.
 * This function makes a POST request to '/api/extensions/update' with the extension's name.
 * If the extension is already up to date, it displays a success message.
 * If the extension is not up to date, it updates the extension and displays a success message with the new commit hash.
 */
async function onUpdateClick() {
    const isCurrentUserAdmin = isAdmin();
    const extensionName = $(this).data('name');
    const isGlobal = getExtensionType(extensionName) === 'global';
    if (isGlobal && !isCurrentUserAdmin) {
        toastr.error(t`You don't have permission to update global extensions.`);
        return;
    }

    const icon = $(this).find('i');
    icon.addClass('fa-spin');
    await updateExtension(extensionName, false);
    // updateExtension eats the error, but we can at least stop the spinner
    icon.removeClass('fa-spin');
}

/**
 * Updates a third-party extension via the API.
 * @param {string} extensionName Extension folder name
 * @param {boolean} quiet If true, don't show a success message
 * @param {number?} timeout Timeout in milliseconds to wait for the update to complete. If null, no timeout is set.
 */
async function updateExtension(extensionName, quiet, timeout = null, force = false) {
    try {
        const signal = timeout ? AbortSignal.timeout(timeout) : undefined;
        const response = await fetch('/api/extensions/update', {
            method: 'POST',
            signal: signal,
            headers: getRequestHeaders(),
            body: JSON.stringify({
                extensionName,
                global: getExtensionType(extensionName) === 'global',
                force: force === true,
            }),
        });

        if (!response.ok) {
            const text = await response.text();
            if (response.status === 422 && quiet) {
                nonGitExtensions.add(extensionName);
                return 'skipped_non_git';
            }
            if (response.status === 409 && !force && !quiet) {
                const confirmForce = await callGenericPopup(
                    t`Extension update conflict detected. Force update will discard local extension changes and reinstall from remote. Continue?`,
                    POPUP_TYPE.CONFIRM,
                );
                if (confirmForce === POPUP_RESULT.AFFIRMATIVE) {
                    return await updateExtension(extensionName, quiet, timeout, true);
                }
            }
            toastr.error(text || response.statusText, t`Extension update failed`, { timeOut: 5000 });
            console.error('Extension update failed', response.status, response.statusText, text);
            return 'error';
        }

        const data = await response.json();

        if (!quiet) {
            void showExtensionsDetails();
        }

        if (data.isUpToDate) {
            if (!quiet) {
                toastr.success(t`Extension is already up to date`);
            }
        } else {
            const fullExtensionName = extensionName.startsWith('third-party') ? extensionName : `third-party${extensionName}`;
            await callExtensionHook(fullExtensionName, 'update');
            if (data?.forced === true) {
                toastr.success(t`Extension ${extensionName} force-updated to ${data.shortCommitHash}`, t`Reload the page to apply updates`);
            } else {
                toastr.success(t`Extension ${extensionName} updated to ${data.shortCommitHash}`, t`Reload the page to apply updates`);
            }
        }
    } catch (error) {
        console.error('Extension update error:', error);
        if (!quiet) {
            toastr.error(String(error?.message || error), t`Extension update failed`, { timeOut: 5000 });
        }
        return 'error';
    }
}

/**
 * Handles the click event for the delete button of an extension.
 * This function makes a POST request to '/api/extensions/delete' with the extension's name.
 * If the extension is deleted, it displays a success message.
 * Creates a popup for the user to confirm before delete.
 * If the extension has a 'clean' hook, an optional checkbox to also run the cleanup is shown.
 */
async function onDeleteClick() {
    const extensionName = $(this).data('name');
    const isCurrentUserAdmin = isAdmin();
    const isGlobal = getExtensionType(extensionName) === 'global';
    if (isGlobal && !isCurrentUserAdmin) {
        toastr.error(t`You don't have permission to delete global extensions.`);
        return;
    }

    const hasCleanHook = hasExtensionHook(extensionName, 'clean');

    /** @type {import('./popup.js').CustomPopupInput[]} */
    const customInputs = hasCleanHook ? [{ id: 'extension_delete_cleanup', label: t`Also clean up extension data`, defaultState: false }] : null;

    const popup = new Popup(t`Are you sure you want to delete ${escapeHtml(extensionName)}?`, POPUP_TYPE.CONFIRM, '', { customInputs });
    const confirmation = await popup.show();
    if (confirmation === POPUP_RESULT.AFFIRMATIVE) {
        const shouldClean = hasCleanHook && Boolean(popup.inputResults?.get('extension_delete_cleanup'));
        const deleted = await deleteExtension(extensionName, shouldClean);
        if (!deleted) {
            return;
        }

        await loadExtensionSettings({}, false, false);
        void showExtensionsDetails();
    }
}

/**
 * Handles the click event for the clean button of an extension.
 * Runs the extension's 'clean' hook after user confirmation, then reloads the page.
 */
async function onCleanClick() {
    const extensionName = $(this).data('name');

    const confirmation = await Popup.show.confirm(t`Clean extension data`, t`Are you sure you want to clean up data for ${escapeHtml(extensionName)}? This action cannot be undone.`);
    if (!confirmation) {
        return;
    }

    await cleanExtension(extensionName);
}

/**
 * Runs the 'clean' hook for an extension and reloads the page.
 * @param {string} extensionName Extension name (without 'third-party' prefix)
 * @returns {Promise<void>}
 */
async function cleanExtension(extensionName) {
    const fullExtensionName = extensionName.startsWith('third-party') ? extensionName : `third-party${extensionName}`;
    await callExtensionHook(fullExtensionName, 'clean');

    // Clean might have updated settings, which could race with the page reload, so we'll force save here
    if (!(await saveSettings()).ok) return;

    toastr.success(t`Extension ${extensionName} data cleaned`);
    delay(1000).then(() => location.reload());
}

async function onBranchClick() {
    const extensionName = $(this).data('name');
    const isCurrentUserAdmin = isAdmin();
    const isGlobal = getExtensionType(extensionName) === 'global';
    if (isGlobal && !isCurrentUserAdmin) {
        toastr.error(t`You don't have permission to switch branch.`);
        return;
    }

    let newBranch = '';

    const branches = await getExtensionBranches(extensionName, isGlobal);
    const selectElement = document.createElement('select');
    selectElement.classList.add('text_pole', 'wide100p');
    selectElement.addEventListener('change', function () {
        newBranch = this.value;
    });
    for (const branch of branches) {
        const option = document.createElement('option');
        option.value = branch.name;
        const hasLabel = Boolean(branch.label && branch.label !== branch.name);
        option.textContent = hasLabel
            ? `${branch.name} (${branch.commit}) [${branch.label}]`
            : `${branch.name} (${branch.commit})`;
        option.selected = branch.current;
        selectElement.appendChild(option);
    }

    const popup = new Popup(selectElement, POPUP_TYPE.CONFIRM, '', {
        okButton: t`Switch`,
        cancelButton: t`Cancel`,
    });
    const popupResult = await popup.show();

    if (!popupResult || !newBranch) {
        return;
    }

    await switchExtensionBranch(extensionName, isGlobal, newBranch);
}

async function onMoveClick() {
    const extensionName = $(this).data('name');
    const isCurrentUserAdmin = isAdmin();
    const isGlobal = getExtensionType(extensionName) === 'global';
    if (isGlobal && !isCurrentUserAdmin) {
        toastr.error(t`You don't have permission to move extensions.`);
        return;
    }

    const source = getExtensionType(extensionName);
    const destination = source === 'global' ? 'local' : 'global';

    const confirmationHeader = t`Move extension`;
    const confirmationText = source == 'global'
        ? t`Are you sure you want to move ${escapeHtml(extensionName)} to your local extensions? This will make it available only for you.`
        : t`Are you sure you want to move ${escapeHtml(extensionName)} to the global extensions? This will make it available for all users.`;

    const confirmation = await Popup.show.confirm(confirmationHeader, confirmationText);

    if (!confirmation) {
        return;
    }

    const icon = $(this).find('i');
    icon.addClass('fa-spin');
    try {
        await moveExtension(extensionName, source, destination);
    } finally {
        icon.removeClass('fa-spin');
    }
}

/**
 * Moves an extension via the API.
 * @param {string} extensionName Extension name
 * @param {string} source Source type
 * @param {string} destination Destination type
 * @returns {Promise<void>}
 */
async function moveExtension(extensionName, source, destination) {
    try {
        const result = await fetch('/api/extensions/move', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({
                extensionName,
                source,
                destination,
            }),
        });

        if (!result.ok) {
            const text = await result.text();
            toastr.error(text || result.statusText, t`Extension move failed`, { timeOut: 5000 });
            console.error('Extension move failed', result.status, result.statusText, text);
            return;
        }

        toastr.success(t`Extension ${extensionName} moved.`);
        await loadExtensionSettings({}, false, false);
        void showExtensionsDetails();
    } catch (error) {
        console.error('Extension move error:', error);
        toastr.error(String(error?.message || error), t`Extension move failed`, { timeOut: 5000 });
    }
}

/**
 * Deletes an extension via the API.
 * @param {string} extensionName Extension name to delete, with or without the leading 'third-party/'
 * @param {boolean} [shouldClean=false] Whether to also run the 'clean' hook before deleting
 * @returns {Promise<boolean>} True if the extension was deleted
 */
export async function deleteExtension(extensionName, shouldClean = false) {
    const folderName = getExtensionFolder(extensionName);
    const fullExtensionName = `third-party/${folderName}`;

    if (shouldClean) {
        await callExtensionHook(fullExtensionName, 'clean');
    }

    await callExtensionHook(fullExtensionName, 'delete');

    try {
        const response = await fetch('/api/extensions/delete', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({
                extensionName: folderName,
                global: getExtensionType(fullExtensionName) === 'global',
            }),
        });

        if (!response.ok) {
            const text = await response.text();
            toastr.error(text || response.statusText, t`Extension delete failed`, { timeOut: 5000 });
            console.error('Extension delete failed', response.status, response.statusText, text);
            return false;
        }
    } catch (error) {
        console.error('Extension deletion failed:', error);
        toastr.error(t`Extension ${folderName} could not be deleted. See the browser console for details.`);
        return false;
    }

    // Delete or clean might have updated settings, which could race with the page reload, so we'll force save here
    if (!(await saveSettings()).ok) return false;

    requiresReload = true;
    toastr.success(t`Extension ${folderName} deleted`, t`Reload the page to apply changes`);
    return true;
}

/**
 * Fetches the version details of a specific extension.
 *
 * @param {string} extensionName - The name of the extension.
 * @param {AbortSignal} [abortSignal] - The signal to abort the operation.
 * @return {Promise<object>} - An object containing the extension's version details.
 * This object includes the currentBranchName, currentCommitHash, isUpToDate, and remoteUrl.
 * @throws {error} - If there is an error during the fetch operation, it logs the error to the console.
 */
async function getExtensionVersion(extensionName, abortSignal) {
    try {
        const response = await fetch('/api/extensions/version', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({
                extensionName,
                global: getExtensionType(extensionName) === 'global',
            }),
            signal: abortSignal,
        });

        const data = await response.json();
        return data;
    } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
            return;
        }
        console.error('Error:', error);
    }
}

/**
 * Gets the list of branches for a specific extension.
 * @param {string} extensionName The name of the extension
 * @param {boolean} isGlobal Whether the extension is global or not
 * @returns {Promise<ExtensionBranch[]>} List of branches for the extension
 * @typedef {object} ExtensionBranch
 * @property {string} name The name of the branch
 * @property {string} commit The commit hash of the branch
 * @property {boolean} current Whether this branch is the current one
 * @property {string} label The commit label of the branch
 */
async function getExtensionBranches(extensionName, isGlobal) {
    try {
        const response = await fetch('/api/extensions/branches', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({
                extensionName,
                global: isGlobal,
            }),
        });

        if (!response.ok) {
            const text = await response.text();
            toastr.error(text || response.statusText, t`Extension branches fetch failed`);
            console.error('Extension branches fetch failed', response.status, response.statusText, text);
            return [];
        }

        return await response.json();
    } catch (error) {
        console.error('Error:', error);
        return [];
    }
}

/**
 * Switches the branch of an extension.
 * @param {string} extensionName The name of the extension
 * @param {boolean} isGlobal If the extension is global
 * @param {string} branch Branch name to switch to
 * @returns {Promise<void>}
 */
async function switchExtensionBranch(extensionName, isGlobal, branch) {
    try {
        const response = await fetch('/api/extensions/switch', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({
                extensionName,
                branch,
                global: isGlobal,
            }),
        });

        if (!response.ok) {
            const text = await response.text();
            toastr.error(text || response.statusText, t`Extension branch switch failed`);
            console.error('Extension branch switch failed', response.status, response.statusText, text);
            return;
        }

        toastr.success(t`Extension ${extensionName} switched to ${branch}`, t`Reload the page to apply updates`);
        await loadExtensionSettings({}, false, false);
        void showExtensionsDetails();
    } catch (error) {
        console.error('Extension branch switch error:', error);
        toastr.error(String(error?.message || error), t`Extension branch switch failed`);
    }
}

/**
 * Installs a third-party extension via the API.
 * @param {string} url Extension repository URL
 * @param {boolean} global Is the extension global?
 * @param {string} [branch] Optional branch to install, if not provided the default branch will be used
 * @returns {Promise<boolean>} True if the extension was installed successfully, false otherwise
 */
export async function installExtension(url, global, branch = '', replace = false) {
    try {
        const parsedUrl = new URL(url);
        if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
            throw new Error('Invalid URL protocol');
        }

        // Normalize the URL (resolve relative paths, remove redundant segments, etc.)
        url = parsedUrl.href;
    } catch (error) {
        console.error('Invalid URL:', error);
        toastr.error(t`Only valid HTTP and HTTPS URLs are allowed.`, t`Invalid URL`);
        return false;
    }

    if (!isOfficialExtension(url)) {
        const extensionInstallationWarningKey = 'extensionInstallationWarningShown';
        if (accountStorage.getItem(extensionInstallationWarningKey)) {
            console.debug('Bypassed URL check for third-party extension (account preference).', url);
        } else {
            let dismissWarning = false;
            const confirmation = await Popup.show.confirm(
                t`Install a third-party extension?`,
                await renderTemplateAsync('thirdPartyExtensionWarning'),
                {
                    customInputs: [{ id: 'dontAskAgain', type: 'checkbox', label: t`Don't show this warning again`, defaultState: false }],
                    onClose: (popup) => {
                        if (!popup.result) {
                            return;
                        }
                        dismissWarning = Boolean(popup.inputResults?.get('dontAskAgain') ?? false);
                    },
                    okButton: t`Yes, install it`,
                    cancelButton: t`No, cancel`,
                });
            if (!confirmation) {
                return false;
            }
            if (dismissWarning) {
                accountStorage.setItem(extensionInstallationWarningKey, '1');
            }
        }
    }

    console.debug('Extension installation started', url);

    toastr.info(t`Please wait...`, t`Installing extension`);

    const request = await fetch('/api/extensions/install', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({
            url,
            global,
            branch,
            replace,
        }),
    });

    if (!request.ok) {
        const text = await request.text();
        if (!replace && request.status === 409) {
            const overwrite = await Popup.show.confirm(
                t`Extension folder already exists`,
                t`The extension directory already exists. Do you want to remove it and reinstall?`,
            );
            if (overwrite) {
                await installExtension(url, global, branch, true);
                return;
            }
        }
        toastr.warning(text || request.statusText, t`Extension installation failed`, { timeOut: 5000 });
        console.error('Extension installation failed', request.status, request.statusText, text);
        return false;
    }

    const response = await request.json();
    toastr.success(t`Extension '${response.display_name}' has been installed successfully!`, t`Extension installation successful`);
    console.debug(`Extension "${response.display_name}" has been installed successfully at ${response.extensionPath}`);
    await loadExtensionSettings({}, false, false);
    await eventSource.emit(event_types.EXTENSION_SETTINGS_LOADED, response);

    if (response.folderName) {
        const extensionName = `third-party/${response.folderName}`;
        await callExtensionHook(extensionName, 'install');
    }

    return true;
}

/**
 * Loads extension settings from the app settings.
 * @param {object} settings App Settings
 * @param {boolean} versionChanged Is this a version change?
 * @param {boolean} enableAutoUpdate Enable auto-update
 */
export function primeExtensionSettings(settings, versionChanged, enableAutoUpdate) {
    if (settings.extension_settings) {
        Object.assign(extension_settings, settings.extension_settings);
    }

    delete extension_settings.apiUrl;
    delete extension_settings.apiKey;
    delete extension_settings.autoConnect;
    $('#extensions_notify_updates').prop('checked', extension_settings.notifyUpdates);

    pendingExtensionBootstrap = {
        enableAutoUpdate,
        versionChanged,
    };
}

export async function bootstrapExtensions(options = null) {
    const bootstrapOptions = options ?? pendingExtensionBootstrap;
    if (!bootstrapOptions) {
        return;
    }

    if (extensionBootstrapPromise) {
        return await extensionBootstrapPromise;
    }

    extensionBootstrapPromise = (async () => {
        installLazySelect2Hook();
        const { enableAutoUpdate, versionChanged } = bootstrapOptions;

        // Activate offline extensions
        await eventSource.emit(event_types.EXTENSIONS_FIRST_LOAD);
        const extensions = await discoverExtensions({ includeManifests: true });
        extensionNames = extensions.map(x => x.name);
        extensionTypes = Object.fromEntries(extensions.map(x => [x.name, x.type]));

        // Hydrate manifests returned inline by discover; only fetch individually when omitted
        // by a server that did not include the field. An explicit `manifest: null` means the
        // server already inspected manifest.json and rejected it as unreadable or invalid.
        const inlineManifests = {};
        const namesMissingInlineManifest = [];
        for (const ext of extensions) {
            if (!Object.hasOwn(ext, 'manifest') || ext.manifest === undefined) {
                namesMissingInlineManifest.push(ext.name);
            } else if (ext.manifest && typeof ext.manifest === 'object' && !Array.isArray(ext.manifest)) {
                inlineManifests[ext.name] = ext.manifest;
            }
        }
        const fetchedManifests = namesMissingInlineManifest.length > 0
            ? await getManifests(namesMissingInlineManifest)
            : {};
        manifests = { ...inlineManifests, ...fetchedManifests };

        // An extension without a loadable manifest cannot be used: drop it so state queries
        // and the extensions list do not report a ghost entry (e.g. leftover folder on disk)
        const namesWithoutManifest = extensionNames.filter(name => !Object.hasOwn(manifests, name));
        if (namesWithoutManifest.length) {
            console.warn('Ignoring extensions without a loadable manifest.json:', namesWithoutManifest);
            extensionNames = extensionNames.filter(name => Object.hasOwn(manifests, name));
            namesWithoutManifest.forEach(name => delete extensionTypes[name]);
        }

        startupDiagnostics.recordExtensionDiscovery({
            discoveredCount: extensions.length,
            manifestCount: Object.keys(manifests).length,
            missingManifests: namesWithoutManifest,
        });

        if (versionChanged && enableAutoUpdate) {
            startupDiagnostics.setExtensionAutoUpdateStatus('running');
            try {
                await autoUpdateExtensions(false);
                startupDiagnostics.setExtensionAutoUpdateStatus('done');
            } catch (error) {
                console.error('[extensions] autoUpdateExtensions failed:', error);
                startupDiagnostics.setExtensionAutoUpdateStatus('failed', error);
            }
        }

        await activateExtensions();
        startupDiagnostics.markExtensionsActivated();
        await eventSource.emit(event_types.EXTENSION_SETTINGS_LOADED);
        startupDiagnostics.markExtensionSettingsLoaded();
    })();

    try {
        await extensionBootstrapPromise;
        pendingExtensionBootstrap = null;
    } finally {
        extensionBootstrapPromise = null;
    }
}

export async function loadExtensionSettings(settings, versionChanged, enableAutoUpdate) {
    primeExtensionSettings(settings, versionChanged, enableAutoUpdate);
    await bootstrapExtensions({ enableAutoUpdate, versionChanged });
}

export function doDailyExtensionUpdatesCheck() {
    setTimeout(() => {
        if (extension_settings.notifyUpdates) {
            checkForExtensionUpdates(false);
        }
    }, 1);
}

const concurrencyLimit = 5;
let activeRequestsCount = 0;
const versionCheckQueue = [];
const nonGitExtensions = new Set();

function enqueueVersionCheck(fn) {
    return new Promise((resolve, reject) => {
        versionCheckQueue.push(() => fn().then(resolve).catch(reject));
        processVersionCheckQueue();
    });
}

function processVersionCheckQueue() {
    if (activeRequestsCount >= concurrencyLimit || versionCheckQueue.length === 0) {
        return;
    }
    activeRequestsCount++;
    const fn = versionCheckQueue.shift();
    fn().finally(() => {
        activeRequestsCount--;
        processVersionCheckQueue();
    });
}

/**
 * Performs a manual check for updates on all 3rd-party extensions.
 * @param {function} sortFn Sort function
 * @param {AbortSignal} abortSignal Signal to abort the operation
 * @returns {Promise<any[]>}
 */
async function checkForUpdatesManual(sortFn, abortSignal) {
    nonGitExtensions.clear();
    const promises = [];
    for (const id of Object.keys(manifests).filter(x => x.startsWith('third-party')).sort((a, b) => sortFn(manifests[a], manifests[b]))) {
        const externalId = id.replace('third-party', '');
        const promise = enqueueVersionCheck(async () => {
            try {
                const data = await getExtensionVersion(externalId, abortSignal);
                if (!data) {
                    return;
                }
                const selector = getNameSelector(externalId, { prefix: '' });
                const extensionBlock = document.querySelector(`.extension_block[data-name="${selector}"]`);
                if (extensionBlock && data) {
                    if (data.isGitRepo === false) {
                        nonGitExtensions.add(externalId);
                        const branchButton = extensionBlock.querySelector('.btn_branch');
                        if (branchButton) {
                            branchButton.classList.add('displayNone');
                        }
                        const versionElement = extensionBlock.querySelector('.extension_version');
                        if (versionElement) {
                            const notice = t`Not a Git repository (reinstall to enable updates)`;
                            versionElement.textContent = versionElement.textContent
                                ? `${versionElement.textContent} · ${notice}`
                                : notice;
                        }
                        return;
                    }
                    nonGitExtensions.delete(externalId);

                    if (data.isUpToDate === false) {
                        const buttonElement = extensionBlock.querySelector('.btn_update');
                        if (buttonElement) {
                            buttonElement.classList.remove('displayNone');
                        }
                        const nameElement = extensionBlock.querySelector('.extension_name');
                        if (nameElement) {
                            nameElement.classList.add('update_available');
                        }
                    }
                    let branch = data.currentBranchName;
                    let commitHash = data.currentCommitHash;
                    let origin = data.remoteUrl;

                    const originLink = extensionBlock.querySelector('a');
                    if (originLink && origin) {
                        try {
                            const url = new URL(origin);
                            if (!['https:', 'http:'].includes(url.protocol)) {
                                throw new Error('Invalid protocol');
                            }
                            originLink.href = url.href;
                            originLink.target = '_blank';
                            originLink.rel = 'noopener noreferrer';
                        } catch (error) {
                            console.log('Error setting origin link', originLink, error);
                        }
                    }

                    const authorElement = extensionBlock.querySelector('.extension_author');
                    if (authorElement) {
                        const author = getAuthorFromUrl(origin) || EMPTY_AUTHOR;
                        if (author.name) {
                            const icon = document.createElement('i');
                            icon.classList.add('fa-solid', 'fa-at', 'fa-xs');
                            const name = document.createElement('span');
                            name.textContent = author.name;
                            authorElement.append(icon, name);
                        }
                    }

                    const versionElement = extensionBlock.querySelector('.extension_version');
                    if (versionElement) {
                        const shortHash = commitHash ? commitHash.substring(0, 7) : '';
                        const gitRefLabel = branch && shortHash
                            ? `${branch}-${shortHash}`
                            : (branch || shortHash);
                        if (gitRefLabel) {
                            versionElement.textContent += ` (${gitRefLabel})`;
                        }
                    }
                }
            } catch (error) {
                console.error('Error checking for extension updates', error);
            }
        });
        promises.push(promise);
    }
    return Promise.allSettled(promises);
}

/**
 * Checks if there are updates available for enabled 3rd-party extensions.
 * @param {boolean} force Skip nag check
 * @returns {Promise<any>}
 */
async function checkForExtensionUpdates(force) {
    if (!force) {
        const STORAGE_NAG_KEY = 'extension_update_nag';
        const currentDate = new Date().toDateString();

        // Don't nag more than once a day
        if (accountStorage.getItem(STORAGE_NAG_KEY) === currentDate) {
            return;
        }

        accountStorage.setItem(STORAGE_NAG_KEY, currentDate);
    }

    const isCurrentUserAdmin = isAdmin();
    const updatesAvailable = [];
    const promises = [];

    for (const [id, manifest] of Object.entries(manifests)) {
        const isDisabled = extension_settings.disabledExtensions.includes(id);
        if (isDisabled) {
            console.debug(`Skipping extension: ${manifest.display_name} (${id}) for non-admin user`);
            continue;
        }
        const isGlobal = getExtensionType(id) === 'global';
        if (isGlobal && !isCurrentUserAdmin) {
            console.debug(`Skipping global extension: ${manifest.display_name} (${id}) for non-admin user`);
            continue;
        }

        if (manifest.auto_update && id.startsWith('third-party')) {
            const promise = enqueueVersionCheck(async () => {
                try {
                    const data = await getExtensionVersion(id.replace('third-party', ''));
                    if (!data) {
                        return;
                    }
                    if (!data.isUpToDate) {
                        updatesAvailable.push(manifest.display_name);
                    }
                } catch (error) {
                    console.error('Error checking for extension updates', error);
                }
            });
            promises.push(promise);
        }
    }

    await Promise.allSettled(promises);

    if (updatesAvailable.length > 0) {
        toastr.info(`${updatesAvailable.map(x => `• ${x}`).join('\n')}`, t`Extension updates available`);
    }
}

/**
 * Updates all enabled 3rd-party extensions that have auto-update enabled.
 * @param {boolean} forceAll Include disabled and not auto-updating
 * @returns {Promise<void>}
 */
async function autoUpdateExtensions(forceAll) {
    if (!Object.values(manifests).some(x => x.auto_update)) {
        return;
    }

    const banner = toastr.info(t`Auto-updating extensions. This may take several minutes.`, t`Please wait...`, { timeOut: 10000, extendedTimeOut: 10000 });
    const isCurrentUserAdmin = isAdmin();
    const promises = [];
    let skippedNonGitCount = 0;
    const autoUpdateTimeout = 60 * 1000;
    for (const [id, manifest] of Object.entries(manifests)) {
        const isDisabled = extension_settings.disabledExtensions.includes(id);
        if (!forceAll && isDisabled) {
            console.debug(`Skipping extension: ${manifest.display_name} (${id}) for non-admin user`);
            continue;
        }
        const isGlobal = getExtensionType(id) === 'global';
        if (isGlobal && !isCurrentUserAdmin) {
            console.debug(`Skipping global extension: ${manifest.display_name} (${id}) for non-admin user`);
            continue;
        }
        if ((forceAll || manifest.auto_update) && id.startsWith('third-party')) {
            const externalId = id.replace('third-party', '');
            if (nonGitExtensions.has(externalId)) {
                skippedNonGitCount += 1;
                continue;
            }
            console.debug(`Auto-updating 3rd-party extension: ${manifest.display_name} (${id})`);
            promises.push(
                updateExtension(externalId, true, autoUpdateTimeout).then((outcome) => {
                    if (outcome === 'skipped_non_git') {
                        skippedNonGitCount += 1;
                    }
                }),
            );
        }
    }
    await Promise.allSettled(promises);
    toastr.clear(banner);
    if (skippedNonGitCount > 0) {
        toastr.info(t`Skipped ${skippedNonGitCount} non-Git extension(s). Reinstall them from their repository URL to enable updates.`);
    }
}

/**
 * Runs the generate interceptors for all extensions.
 * @param {any[]} chat Chat array
 * @param {number} contextSize Context size
 * @param {string} type Generation type
 * @returns {Promise<boolean>} True if generation should be aborted
 */
export async function runGenerationInterceptors(chat, contextSize, type) {
    let aborted = false;
    let exitImmediately = false;

    const abort = (/** @type {boolean} */ immediately) => {
        aborted = true;
        exitImmediately = immediately;
    };

    for (const manifest of Object.values(manifests).filter(x => x.generate_interceptor).sort((a, b) => sortManifestsByOrder(a, b))) {
        const interceptorKey = manifest.generate_interceptor;
        if (typeof globalThis[interceptorKey] === 'function') {
            try {
                await globalThis[interceptorKey](chat, contextSize, abort, type);
            } catch (e) {
                console.error(`Failed running interceptor for ${manifest.display_name}`, e);
            }
        }

        if (exitImmediately) {
            break;
        }
    }

    return aborted;
}

/**
 * Sentinel value that signals a field should be completely removed (unset)
 * from the character card rather than being set to any value. Pass this as
 * the `value` argument to {@link writeExtensionField} or
 * {@link writeExtensionFieldBulk} to delete the key entirely.
 *
 * Using `null` as a value will set the field to `null` (the key remains).
 * Using this sentinel will delete the key from the character card.
 * @type {string}
 */
const extensionFieldWriter = createExtensionFieldWriter({
    getContext,
    getRequestHeaders,
    cloneAsJsonWire,
    setValueByPath,
    deleteValueByPath,
    syncActiveCharacterJsonData: (jsonData) => {
        $('#character_json_data').val(jsonData);
    },
});

/**
 * Writes `data.extensions[key]` on a character card and persists.
 * @param {number|string} characterId Index in the character array
 * @param {string} key Field name
 * @param {any|function(any): any} value Field value, deletion sentinel, or serialized read/modify/write callback
 * @param {object} [options]
 * @returns {Promise<boolean>}
 */
export async function writeExtensionField(characterId, key, value, options) {
    return extensionFieldWriter.writeExtensionField(characterId, key, value, options);
}

/**
 * Read character-level sidecar state for a given namespace.
 * Data is stored in a separate sidecar file alongside the character card,
 * without modifying the card JSON itself.
 * @param {string} avatar - Character avatar filename (e.g. 'xxx.png')
 * @param {string} namespace - Storage namespace (e.g. 'my_extension')
 * @returns {Promise<{ok: boolean, state: object|null, reason?: string, hint?: string}>}
 *          Envelope: `{ok: true, state}` on hit or empty miss; `{ok: false, state: null, reason, hint}` on failure.
 */
export async function getCharacterState(avatar, namespace) {
    const safeAvatar = String(avatar || '').trim();
    const safeNamespace = String(namespace || '').trim();
    if (!safeAvatar) {
        return { ok: false, state: null,
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
            hint: formatValidationArgsHint('avatar', 'is required') };
    }
    if (!safeNamespace) {
        return { ok: false, state: null,
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
            hint: formatValidationArgsHint('namespace', 'is required') };
    }
    try {
        const payload = await readStateEnvelope('/api/characters/state/get', {
            avatar: safeAvatar,
            namespace: safeNamespace,
        });
        const state = payload && typeof payload === 'object' ? payload.data : null;
        return { ok: true, state };
    } catch (error) {
        if (error?.status) {
            return { ok: false, state: null,
                reason: STATE_ERROR_REASONS.HTTP_ERROR,
                hint: formatHttpErrorHint(error.status, '', error.message) };
        }
        return { ok: false, state: null,
            reason: STATE_ERROR_REASONS.TRANSPORT_ERROR,
            hint: formatTransportErrorHint(error?.message || error) };
    }
}

/**
 * Write character-level sidecar state for a given namespace.
 * Pass null as data to delete the sidecar entry.
 * @param {string} avatar - Character avatar filename (e.g. 'xxx.png')
 * @param {string} namespace - Storage namespace (e.g. 'my_extension')
 * @param {any} data - Data to store (or null to delete)
 * @returns {Promise<{ok: boolean, state?: any, reason?: string, hint?: string}>}
 *          Envelope: `{ok: true, state}` on success; `{ok: false, reason, hint}` on failure.
 */
export async function setCharacterState(avatar, namespace, data) {
    const safeAvatar = String(avatar || '').trim();
    const safeNamespace = String(namespace || '').trim();
    if (!safeAvatar) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
            formatValidationArgsHint('avatar', 'is required'));
    }
    if (!safeNamespace) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
            formatValidationArgsHint('namespace', 'is required'));
    }
    let response;
    try {
        response = await fetch('/api/characters/state/set', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ avatar_url: safeAvatar, namespace: safeNamespace, data }),
            cache: 'no-cache',
        });
        if (response.ok) {
            await invalidateStateResources('/api/characters/state/get', { avatar: safeAvatar }, [safeNamespace]);
        }
    } catch (error) {
        return makeStateError(STATE_ERROR_REASONS.TRANSPORT_ERROR,
            formatTransportErrorHint(error?.message || error));
    }
    if (response.ok) return makeStateOk({ state: data });
    const bodyText = await response.text().catch(() => '');
    return makeStateError(STATE_ERROR_REASONS.HTTP_ERROR,
        formatHttpErrorHint(response.status, response.statusText, bodyText));
}

/**
 * Apply RFC 6902 JSON Patch operations to a character state sidecar.
 * The server reads the current sidecar, applies the operations, and writes
 * the result back atomically. Returns an envelope; on success `applied` is
 * the count of ops applied and `created` is true when the sidecar did not
 * previously exist (seeded from `{}`).
 *
 * Returns `{ok: false, reason: CONFLICT}` when the server returns 409
 * (patch test/missing-parent failures — treat as "another writer changed
 * the sidecar; retry"). Returns `{ok: false, reason: HTTP_ERROR}` for other
 * non-2xx responses (e.g. 400 on malformed operations).
 *
 * @param {string} avatar - Character avatar filename
 * @param {string} namespace - Storage namespace
 * @param {Array<object>} operations - RFC 6902 patch operations
 * @returns {Promise<{ok: boolean, applied?: number, created?: boolean, reason?: string, hint?: string}>}
 */
export async function patchCharacterState(avatar, namespace, operations) {
    const safeAvatar = String(avatar || '').trim();
    const safeNamespace = String(namespace || '').trim();
    if (!safeAvatar) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
            formatValidationArgsHint('avatar', 'is required'));
    }
    if (!safeNamespace) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
            formatValidationArgsHint('namespace', 'is required'));
    }
    if (!Array.isArray(operations) || operations.length === 0) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
            formatValidationArgsHint('operations', 'must be a non-empty array'));
    }
    let response;
    try {
        response = await fetch('/api/characters/state/patch', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ avatar_url: safeAvatar, namespace: safeNamespace, operations }),
            cache: 'no-cache',
        });
        if (response.ok) {
            await invalidateStateResources('/api/characters/state/get', { avatar: safeAvatar }, [safeNamespace]);
        }
    } catch (error) {
        return makeStateError(STATE_ERROR_REASONS.TRANSPORT_ERROR,
            formatTransportErrorHint(error?.message || error));
    }
    if (response.ok) {
        const result = await response.json().catch(() => null);
        return makeStateOk({
            applied: Number(result?.applied) || 0,
            created: Boolean(result?.created),
        });
    }
    if (response.status === 409) {
        return makeStateError(STATE_ERROR_REASONS.CONFLICT, formatConflictHint(0));
    }
    const bodyText = await response.text().catch(() => '');
    return makeStateError(STATE_ERROR_REASONS.HTTP_ERROR,
        formatHttpErrorHint(response.status, response.statusText, bodyText));
}

/**
 * Read multiple character state namespaces in one round trip. Returns an
 * envelope with a per-namespace results map. Missing namespaces map to
 * `{ok: true, state: null}` (treated as empty miss). Top-level `ok` reflects
 * whole-batch transport/validation success.
 *
 * @param {string} avatar - Character avatar filename
 * @param {string[]} namespaces - Storage namespaces to read
 * @returns {Promise<{ok: boolean, results: Map<string, {ok: boolean, state: object|null, reason?: string, hint?: string}>, reason?: string, hint?: string}>}
 */
export async function getCharacterStateBatch(avatar, namespaces) {
    const safeAvatar = String(avatar || '').trim();
    if (!safeAvatar) {
        return { ok: false, results: new Map(),
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
            hint: formatValidationArgsHint('avatar', 'is required') };
    }
    const cleaned = Array.from(new Set(
        (Array.isArray(namespaces) ? namespaces : [])
            .map(n => String(n || '').trim())
            .filter(Boolean),
    ));
    if (cleaned.length === 0) {
        return { ok: true, results: new Map() };
    }

    try {
        const payloads = await mapWithConcurrency(
            cleaned,
            BULK_RESOURCE_READ_CONCURRENCY,
            (namespace, _index, signal) => readStateEnvelope('/api/characters/state/get', {
                avatar: safeAvatar,
                namespace,
            }, { signal }),
            { abortOnError: true },
        );
        const results = new Map();
        for (let index = 0; index < cleaned.length; index += 1) {
            const payload = payloads[index];
            const state = payload && typeof payload === 'object' ? payload.data : null;
            results.set(cleaned[index], { ok: true, state });
        }
        return { ok: true, results };
    } catch (error) {
        if (error?.status) {
            return { ok: false, results: new Map(),
                reason: STATE_ERROR_REASONS.HTTP_ERROR,
                hint: formatHttpErrorHint(error.status, '', error.message) };
        }
        return { ok: false, results: new Map(),
            reason: STATE_ERROR_REASONS.TRANSPORT_ERROR,
            hint: formatTransportErrorHint(error?.message || error) };
    }
}

/**
 * Read-modify-write helper for character state. The `updater` receives a
 * deep clone of the current sidecar (`{}` when none exists) and must return
 * the next state. The diff is computed with `buildObjectPatchOperationsAsync`
 * and shipped through `patchCharacterState` — only the changed slice crosses
 * the wire, not the whole document.
 *
 * Use this in preference to `setCharacterState` for any non-trivial payload.
 * Returning `null` / `undefined` from the updater is treated as "no change"
 * and resolves with `updated: false`.
 *
 * On a 409 (concurrent edit) the helper re-reads the sidecar and re-runs the
 * updater. The retry budget is controlled by `options.maxRetries` (default 1,
 * i.e. one re-attempt after the initial try). All failures — transport, HTTP,
 * conflict-after-retries, validation, reducer-throw — surface as `{ok: false,
 * reason, hint}` envelopes; this helper does not throw.
 *
 * @param {string} avatar - Character avatar filename
 * @param {string} namespace - Storage namespace
 * @param {(currentState: object, meta: { attempt: number, avatar: string, namespace: string }) => (object|null|undefined|Promise<object|null|undefined>)} updater
 * @param {object} [options]
 * @param {number} [options.maxOperations] - Cap on patch op count before falling back to a single replace op. Default 2000.
 * @param {number} [options.maxRetries] - Re-attempts on 409. Default 1.
 * @param {boolean} [options.asyncDiff] - When `false`, use the sync diff path (skips the worker).
 * @returns {Promise<{ok: boolean, state?: object|null, updated?: boolean, created?: boolean, reason?: string, hint?: string}>}
 */
export async function updateCharacterState(avatar, namespace, updater, options = {}) {
    const safeAvatar = String(avatar || '').trim();
    const safeNamespace = String(namespace || '').trim();
    if (!safeAvatar || !safeNamespace || typeof updater !== 'function') {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
            formatValidationArgsHint(!safeAvatar ? 'avatar' : !safeNamespace ? 'namespace' : 'updater',
                'is required / must be a function'));
    }

    const maxOperations = Number.isInteger(options?.maxOperations) && options.maxOperations > 0
        ? Number(options.maxOperations) : 2000;
    const maxRetries = Number.isInteger(options?.maxRetries) && options.maxRetries >= 0
        ? Number(options.maxRetries) : 1;

    let lastFailure = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            await invalidateStateResources('/api/characters/state/get', { avatar: safeAvatar }, [safeNamespace]);
        } catch (error) {
            return makeStateError(STATE_ERROR_REASONS.TRANSPORT_ERROR,
                formatTransportErrorHint(error?.message || error));
        }
        const readResult = await getCharacterState(safeAvatar, safeNamespace);
        if (!readResult.ok) {
            return { ok: false, reason: readResult.reason, hint: readResult.hint };
        }
        const currentRaw = readResult.state;
        const currentState = (currentRaw != null && typeof currentRaw === 'object' && !Array.isArray(currentRaw))
            ? cloneAsJsonWire(currentRaw) : {};
        let nextRaw;
        try {
            nextRaw = await updater(cloneAsJsonWire(currentState), {
                attempt, avatar: safeAvatar, namespace: safeNamespace,
            });
        } catch (reducerError) {
            return makeStateError(
                STATE_ERROR_REASONS.VALIDATION_ARGS,
                `reducer threw: ${String(reducerError?.message || reducerError).slice(0, 80)}`,
            );
        }
        if (nextRaw === undefined || nextRaw === null) {
            return makeStateOk({ state: currentState, updated: false });
        }
        if (!(nextRaw && typeof nextRaw === 'object' && !Array.isArray(nextRaw))) {
            return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
                'updater must return a plain object (or null/undefined to skip)');
        }
        const nextState = cloneAsJsonWire(nextRaw);
        const operations = options?.asyncDiff === false
            ? buildObjectPatchOperations(currentState, nextState, { maxOperations, alreadyNormalized: true })
            : await buildObjectPatchOperationsAsync(currentState, nextState, { maxOperations, alreadyNormalized: true });
        if (operations.length === 0) {
            return makeStateOk({ state: nextState, updated: false });
        }

        const patchResult = await patchCharacterState(safeAvatar, safeNamespace, operations);
        if (patchResult.ok) {
            return makeStateOk({
                state: nextState, updated: true, created: Boolean(patchResult.created),
            });
        }
        lastFailure = patchResult;
        if (patchResult.reason !== STATE_ERROR_REASONS.CONFLICT) return patchResult;
    }
    return lastFailure ?? makeStateError(STATE_ERROR_REASONS.CONFLICT, formatConflictHint(maxRetries));
}

/**
 * Remove a per-character state sidecar entry entirely. Use when an
 * adapter wants to wipe a legacy namespace; `setCharacterState(...null)`
 * is rejected by the server (the /state/set endpoint requires an object).
 *
 * @param {string} avatar
 * @param {string} namespace
 * @returns {Promise<{ok: boolean, reason?: string, hint?: string}>}
 */
export async function deleteCharacterState(avatar, namespace) {
    const safeAvatar = String(avatar || '').trim();
    const safeNamespace = String(namespace || '').trim();
    if (!safeAvatar || !safeNamespace) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
            formatValidationArgsHint(!safeAvatar ? 'avatar' : 'namespace', 'is required'));
    }
    let response;
    try {
        response = await fetch('/api/characters/state/delete', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ avatar_url: safeAvatar, namespace: safeNamespace }),
            cache: 'no-cache',
        });
        if (response.ok) {
            await invalidateStateResources('/api/characters/state/get', { avatar: safeAvatar }, [safeNamespace]);
        }
    } catch (error) {
        return makeStateError(STATE_ERROR_REASONS.TRANSPORT_ERROR,
            formatTransportErrorHint(error?.message || error));
    }
    if (response.ok) return makeStateOk();
    const bodyText = await response.text().catch(() => '');
    return makeStateError(STATE_ERROR_REASONS.HTTP_ERROR,
        formatHttpErrorHint(response.status, response.statusText, bodyText));
}

/**
 * Validate and normalize a global state namespace on the client.
 * Mirrors server-side `normalizeGlobalStateNamespace` rules for unsafe paths
 * and control characters so invalid callers fail fast with VALIDATION_ARGS.
 * @param {*} namespace
 * @returns {string} Trimmed namespace, or empty string if invalid.
 */
function normalizeGlobalStateNamespaceClient(namespace) {
    if (typeof namespace !== 'string') {
        return '';
    }
    const trimmed = namespace.trim();
    if (!trimmed) {
        return '';
    }
    if (
        trimmed.includes('/')
        || trimmed.includes('\\')
        || trimmed.includes('..')
        || trimmed.includes('\0')
        || trimmed.startsWith('.')
        || /[\x00-\x1f\x7f]/.test(trimmed)
    ) {
        return '';
    }
    return trimmed;
}

/**
 * Read per-user global state for a given namespace.
 * Data is stored in the user's globalStates repository bucket,
 * separate from settings.json.
 * @param {string} namespace - Storage namespace (e.g. 'my_extension')
 * @returns {Promise<{ok: boolean, state: object|null, reason?: string, hint?: string}>}
 *          Envelope: `{ok: true, state}` on hit or empty miss; `{ok: false, state: null, reason, hint}` on failure.
 */
export async function getGlobalState(namespace) {
    const safeNamespace = normalizeGlobalStateNamespaceClient(namespace);
    if (!safeNamespace) {
        return { ok: false, state: null,
            reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
            hint: formatValidationArgsHint('namespace', 'is required and must be a valid identifier') };
    }
    try {
        const payload = await readStateEnvelope('/api/state/get', {
            namespace: safeNamespace,
        });
        const state = payload && typeof payload === 'object' ? (payload.data ?? null) : null;
        return { ok: true, state };
    } catch (error) {
        if (error?.status) {
            return { ok: false, state: null,
                reason: STATE_ERROR_REASONS.HTTP_ERROR,
                hint: formatHttpErrorHint(error.status, '', error.message) };
        }
        return { ok: false, state: null,
            reason: STATE_ERROR_REASONS.TRANSPORT_ERROR,
            hint: formatTransportErrorHint(error?.message || error) };
    }
}

/**
 * Write per-user global state for a given namespace.
 * @param {string} namespace - Storage namespace (e.g. 'my_extension')
 * @param {object} data - Plain object data to store
 * @param {{transientSessionId?: string}} [options] - Optional media-session commit authority.
 * @returns {Promise<{ok: boolean, state?: object, reason?: string, hint?: string}>}
 *          Envelope: `{ok: true, state}` on success; `{ok: false, reason, hint}` on failure.
 */
export async function setGlobalState(namespace, data, options = {}) {
    const safeNamespace = normalizeGlobalStateNamespaceClient(namespace);
    if (!safeNamespace) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
            formatValidationArgsHint('namespace', 'is required and must be a valid identifier'));
    }
    let response;
    try {
        response = await fetch('/api/state/set', {
            method: 'POST',
            headers: { ...getRequestHeaders(), ...transientSessionHeaders(options.transientSessionId) },
            body: JSON.stringify({ namespace: safeNamespace, data }),
            cache: 'no-cache',
        });
        if (response.ok) {
            await invalidateStateResources('/api/state/get', {}, [safeNamespace]);
        }
    } catch (error) {
        return makeStateError(STATE_ERROR_REASONS.TRANSPORT_ERROR,
            formatTransportErrorHint(error?.message || error));
    }
    if (response.ok) return makeStateOk({ state: data });
    const bodyText = await response.text().catch(() => '');
    return makeStateError(STATE_ERROR_REASONS.HTTP_ERROR,
        formatHttpErrorHint(response.status, response.statusText, bodyText));
}

/**
 * Apply RFC 6902 JSON Patch operations to a per-user global state entry.
 * The server reads the current state, applies the operations, and writes
 * the result back atomically. Returns an envelope; on success `applied` is
 * the count of ops applied and `created` is true when the state did not
 * previously exist (seeded from `{}`).
 *
 * Returns `{ok: false, reason: CONFLICT}` when the server returns 409
 * (patch test/missing-parent failures — treat as "another writer changed
 * the state; retry"). Returns `{ok: false, reason: HTTP_ERROR}` for other
 * non-2xx responses (e.g. 400 on malformed operations).
 *
 * @param {string} namespace - Storage namespace
 * @param {Array<object>} operations - RFC 6902 patch operations
 * @param {{transientSessionId?: string}} [options] - Optional media-session commit authority.
 * @returns {Promise<{ok: boolean, applied?: number, created?: boolean, reason?: string, hint?: string}>}
 */
export async function patchGlobalState(namespace, operations, options = {}) {
    const safeNamespace = normalizeGlobalStateNamespaceClient(namespace);
    if (!safeNamespace) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
            formatValidationArgsHint('namespace', 'is required and must be a valid identifier'));
    }
    if (!Array.isArray(operations) || operations.length === 0) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
            formatValidationArgsHint('operations', 'must be a non-empty array'));
    }
    let response;
    try {
        response = await fetch('/api/state/patch', {
            method: 'POST',
            headers: { ...getRequestHeaders(), ...transientSessionHeaders(options.transientSessionId) },
            body: JSON.stringify({ namespace: safeNamespace, operations }),
            cache: 'no-cache',
        });
        if (response.ok) {
            await invalidateStateResources('/api/state/get', {}, [safeNamespace]);
        }
    } catch (error) {
        return makeStateError(STATE_ERROR_REASONS.TRANSPORT_ERROR,
            formatTransportErrorHint(error?.message || error));
    }
    if (response.ok) {
        const result = await response.json().catch(() => null);
        return makeStateOk({
            applied: Number(result?.applied) || 0,
            created: Boolean(result?.created),
        });
    }
    if (response.status === 409) {
        return makeStateError(STATE_ERROR_REASONS.CONFLICT, formatConflictHint(0));
    }
    const bodyText = await response.text().catch(() => '');
    return makeStateError(STATE_ERROR_REASONS.HTTP_ERROR,
        formatHttpErrorHint(response.status, response.statusText, bodyText));
}

/**
 * Read multiple global state namespaces in one batch. Returns an envelope
 * with a per-namespace results map. Missing namespaces map to
 * `{ok: true, state: null}` (treated as empty miss). Top-level `ok` reflects
 * whole-batch transport/validation success.
 *
 * @param {string[]} namespaces - Storage namespaces to read
 * @returns {Promise<{ok: boolean, results: Map<string, {ok: boolean, state: object|null, reason?: string, hint?: string}>, reason?: string, hint?: string}>}
 */
export async function getGlobalStateBatch(namespaces) {
    const rawList = Array.isArray(namespaces) ? namespaces : [];
    if (rawList.length === 0) {
        return { ok: true, results: new Map() };
    }
    const seen = new Set();
    const cleaned = [];
    for (const entry of rawList) {
        const safeNamespace = normalizeGlobalStateNamespaceClient(entry);
        if (!safeNamespace) {
            return { ok: false, results: new Map(),
                reason: STATE_ERROR_REASONS.VALIDATION_ARGS,
                hint: formatValidationArgsHint('namespaces', 'contains an invalid namespace') };
        }
        if (!seen.has(safeNamespace)) {
            seen.add(safeNamespace);
            cleaned.push(safeNamespace);
        }
    }

    try {
        const payloads = await mapWithConcurrency(
            cleaned,
            BULK_RESOURCE_READ_CONCURRENCY,
            (namespace, _index, signal) => readStateEnvelope('/api/state/get', {
                namespace,
            }, { signal }),
            { abortOnError: true },
        );
        const results = new Map();
        for (let index = 0; index < cleaned.length; index += 1) {
            const payload = payloads[index];
            const state = payload && typeof payload === 'object' ? (payload.data ?? null) : null;
            results.set(cleaned[index], { ok: true, state });
        }
        return { ok: true, results };
    } catch (error) {
        if (error?.status) {
            return { ok: false, results: new Map(),
                reason: STATE_ERROR_REASONS.HTTP_ERROR,
                hint: formatHttpErrorHint(error.status, '', error.message) };
        }
        return { ok: false, results: new Map(),
            reason: STATE_ERROR_REASONS.TRANSPORT_ERROR,
            hint: formatTransportErrorHint(error?.message || error) };
    }
}

/**
 * Read-modify-write helper for per-user global state. The `updater` receives
 * a deep clone of the current state (`{}` when none exists) and must return
 * the next state. The diff is computed with `buildObjectPatchOperationsAsync`
 * and shipped through `patchGlobalState` — only the changed slice crosses
 * the wire, not the whole document.
 *
 * Use this in preference to `setGlobalState` for any non-trivial payload.
 * Returning `null` / `undefined` from the updater is treated as "no change"
 * and resolves with `updated: false`.
 *
 * On a 409 (concurrent edit) the helper re-reads the state and re-runs the
 * updater. The retry budget is controlled by `options.maxRetries` (default 1,
 * i.e. one re-attempt after the initial try). All failures — transport, HTTP,
 * conflict-after-retries, validation, reducer-throw — surface as `{ok: false,
 * reason, hint}` envelopes; this helper does not throw.
 *
 * @param {string} namespace - Storage namespace
 * @param {(currentState: object, meta: { attempt: number, namespace: string }) => (object|null|undefined|Promise<object|null|undefined>)} updater
 * @param {object} [options]
 * @param {number} [options.maxOperations] - Cap on patch op count before falling back to a single replace op. Default 2000.
 * @param {number} [options.maxRetries] - Re-attempts on 409. Default 1.
 * @param {boolean} [options.asyncDiff] - When `false`, use the sync diff path (skips the worker).
 * @param {string} [options.transientSessionId] - Optional media-session commit authority.
 * @returns {Promise<{ok: boolean, state?: object|null, updated?: boolean, created?: boolean, reason?: string, hint?: string}>}
 */
export async function updateGlobalState(namespace, updater, options = {}) {
    const safeNamespace = normalizeGlobalStateNamespaceClient(namespace);
    if (!safeNamespace || typeof updater !== 'function') {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
            formatValidationArgsHint(!safeNamespace ? 'namespace' : 'updater',
                'is required / must be a function'));
    }

    const maxOperations = Number.isInteger(options?.maxOperations) && options.maxOperations > 0
        ? Number(options.maxOperations) : 2000;
    const maxRetries = Number.isInteger(options?.maxRetries) && options.maxRetries >= 0
        ? Number(options.maxRetries) : 1;

    let lastFailure = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            await invalidateStateResources('/api/state/get', {}, [safeNamespace]);
        } catch (error) {
            return makeStateError(STATE_ERROR_REASONS.TRANSPORT_ERROR,
                formatTransportErrorHint(error?.message || error));
        }
        const readResult = await getGlobalState(safeNamespace);
        if (!readResult.ok) {
            return { ok: false, reason: readResult.reason, hint: readResult.hint };
        }
        const currentRaw = readResult.state;
        const currentState = (currentRaw != null && typeof currentRaw === 'object' && !Array.isArray(currentRaw))
            ? cloneAsJsonWire(currentRaw) : {};
        let nextRaw;
        try {
            nextRaw = await updater(cloneAsJsonWire(currentState), {
                attempt, namespace: safeNamespace,
            });
        } catch (reducerError) {
            return makeStateError(
                STATE_ERROR_REASONS.VALIDATION_ARGS,
                `reducer threw: ${String(reducerError?.message || reducerError).slice(0, 80)}`,
            );
        }
        if (nextRaw === undefined || nextRaw === null) {
            return makeStateOk({ state: currentState, updated: false });
        }
        if (!(nextRaw && typeof nextRaw === 'object' && !Array.isArray(nextRaw))) {
            return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
                'updater must return a plain object (or null/undefined to skip)');
        }
        const nextState = cloneAsJsonWire(nextRaw);
        const operations = options?.asyncDiff === false
            ? buildObjectPatchOperations(currentState, nextState, { maxOperations, alreadyNormalized: true })
            : await buildObjectPatchOperationsAsync(currentState, nextState, { maxOperations, alreadyNormalized: true });
        if (operations.length === 0) {
            return makeStateOk({ state: nextState, updated: false });
        }

        const patchResult = await patchGlobalState(safeNamespace, operations, options);
        if (patchResult.ok) {
            return makeStateOk({
                state: nextState, updated: true, created: Boolean(patchResult.created),
            });
        }
        lastFailure = patchResult;
        if (patchResult.reason !== STATE_ERROR_REASONS.CONFLICT) return patchResult;
    }
    return lastFailure ?? makeStateError(STATE_ERROR_REASONS.CONFLICT, formatConflictHint(maxRetries));
}

/**
 * Remove a per-user global state entry entirely.
 *
 * @param {string} namespace
 * @returns {Promise<{ok: boolean, reason?: string, hint?: string}>}
 */
export async function deleteGlobalState(namespace) {
    const safeNamespace = normalizeGlobalStateNamespaceClient(namespace);
    if (!safeNamespace) {
        return makeStateError(STATE_ERROR_REASONS.VALIDATION_ARGS,
            formatValidationArgsHint('namespace', 'is required and must be a valid identifier'));
    }
    let response;
    try {
        response = await fetch('/api/state/delete', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ namespace: safeNamespace }),
            cache: 'no-cache',
        });
        if (response.ok) {
            await invalidateStateResources('/api/state/get', {}, [safeNamespace]);
        }
    } catch (error) {
        return makeStateError(STATE_ERROR_REASONS.TRANSPORT_ERROR,
            formatTransportErrorHint(error?.message || error));
    }
    if (response.ok) return makeStateOk();
    const bodyText = await response.text().catch(() => '');
    return makeStateError(STATE_ERROR_REASONS.HTTP_ERROR,
        formatHttpErrorHint(response.status, response.statusText, bodyText));
}

/**
 * @typedef {object} BulkExtensionFieldResult
 * @property {string[]} updated  Avatar filenames that were successfully updated
 * @property {string[]} skipped  Avatar filenames skipped (filter didn't match or unreadable)
 * @property {string[]} failed   Avatar filenames where the update failed
 */

/**
 * Writes (or deletes) an extension field for multiple characters in a
 * single bulk request. Like {@link writeExtensionField}, this uses
 * replace semantics — the `value` argument becomes the full
 * `data.extensions[key]` on each matching card, with no preservation
 * of stale sibling subkeys.
 *
 * When `value` is {@link UNSET_VALUE} the extension key is **deleted**
 * from each matching character card. Passing `null` sets the field to
 * `null` (the key is preserved).
 *
 * @param {string[]|null} avatars Avatar filenames to update. Pass `null` or an
 *   empty array to target **all** characters in the user's character directory.
 * @param {string} key Extension field name (e.g. "greeting_tools")
 * @param {any} value Field value, `null` to set null, or
 *   {@link UNSET_VALUE} to delete the key entirely
 * @param {object} [options={}] Optional settings
 * @param {string} [options.filterPath] Dot-path filter — the server will only
 *   update characters where this path is present and not `undefined`;
 *   `null` still counts as a match. Useful when the frontend has shallow
 *   character data and cannot pre-filter.
 *   Defaults to `data.extensions.<key>` when unsetting, so deletion requests
 *   automatically skip characters where the field is missing/`undefined`.
 * @returns {Promise<BulkExtensionFieldResult>} Summary of the bulk operation
 * @throws {Error} HTTP failures reject. Network failures also propagate.
 */
export async function writeExtensionFieldBulk(avatars, key, value, options) {
    return extensionFieldWriter.writeExtensionFieldBulk(avatars, key, value, options);
}

/**
 * Prompts the user to enter the Git URL of the extension to import.
 * After obtaining the Git URL, makes a POST request to '/api/extensions/install' to import the extension.
 * If the extension is imported successfully, a success message is displayed.
 * If the extension import fails, an error message is displayed and the error is logged to the console.
 * After successfully importing the extension, the extension settings are reloaded and a 'EXTENSION_SETTINGS_LOADED' event is emitted.
 * @param {string} [suggestUrl] Suggested URL to install
 * @returns {Promise<void>}
 */
export async function openThirdPartyExtensionMenu(suggestUrl = '') {
    const isCurrentUserAdmin = isAdmin();
    const html = await renderTemplateAsync('installExtension', { isCurrentUserAdmin });
    const okButton = isCurrentUserAdmin ? t`Install just for me` : t`Install`;

    let global = false;
    const installForAllButton = {
        text: t`Install for all users`,
        appendAtEnd: false,
        action: async () => {
            global = true;
            await popup.complete(POPUP_RESULT.AFFIRMATIVE);
        },
    };
    /** @type {import('./popup.js').CustomPopupInput} */
    const branchNameInput = {
        id: 'extension_branch_name',
        label: t`Branch or tag name (optional)`,
        type: 'text',
        tooltip: 'e.g. main, dev, v1.0.0',
    };

    const customButtons = isCurrentUserAdmin ? [installForAllButton] : [];
    const customInputs = [branchNameInput];
    const popup = new Popup(html, POPUP_TYPE.INPUT, suggestUrl ?? '', { okButton, customButtons, customInputs });
    const input = await popup.show();

    if (!input) {
        console.debug('Extension install cancelled');
        return;
    }

    const url = String(input).trim();
    const branchName = String(popup.inputResults.get('extension_branch_name') ?? '').trim();
    await installExtension(url, global, branchName);
}

/**
 * Sentinel value representing an empty author, used when author information cannot be extracted from a URL.
 * @type {{name: string, url: string}}
 */
export const EMPTY_AUTHOR = Object.freeze({
    name: '',
    url: '',
});

/**
 * Extracts the repository author from a given URL.
 * @param {string} url - The URL of the repository.
 * @returns {{name: string, url: string}} Object containing the author's name and URL, or empty strings if not found.
 */
export function getAuthorFromUrl(url) {
    const result = structuredClone(EMPTY_AUTHOR);

    try {
        const parsedUrl = new URL(url);
        const pathSegments = parsedUrl.pathname.split('/').filter(s => s.length > 0);

        // TODO: Handle non-GitHub URLs if needed
        if (parsedUrl.host === 'github.com' && pathSegments.length >= 2) {
            result.name = pathSegments[0];
            result.url = `${parsedUrl.protocol}//${parsedUrl.hostname}/${result.name}`;
        }
    } catch (error) {
        console.debug('Error parsing URL:', error);
    }

    return result;
}

export async function initExtensions() {
    await addExtensionsButtonAndMenu();
    $('#extensionsMenuButton').css('display', 'flex');

    $('#extensions_details').on('click', showExtensionsDetails);
    $('#extensions_notify_updates').on('input', notifyUpdatesInputHandler);
    $(document).on('click', '.extensions_info .extension_block .toggle_disable', onDisableExtensionClick);
    $(document).on('click', '.extensions_info .extension_block .toggle_enable', onEnableExtensionClick);
    $(document).on('click', '.extensions_info .extension_block .btn_update', onUpdateClick);
    $(document).on('click', '.extensions_info .extension_block .btn_delete', onDeleteClick);
    $(document).on('click', '.extensions_info .extension_block .btn_clean', onCleanClick);
    $(document).on('click', '.extensions_info .extension_block .btn_move', onMoveClick);
    $(document).on('click', '.extensions_info .extension_block .btn_branch', onBranchClick);

    /**
     * Handles the click event for the third-party extension import button.
     *
     * @listens #third_party_extension_button#click - The click event of the '#third_party_extension_button' element.
     */
    $('#third_party_extension_button').on('click', () => openThirdPartyExtensionMenu());
}
