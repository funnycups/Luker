/**
 * CardApp Extension - enables character cards to carry custom frontend UI.
 */

import { i18n as t, i18nFormat as tFormat } from './i18n.js';
import { ensureCardAppSettingsLightweight } from './settings-defaults.js';
import { STUDIO_SESSION_NAMESPACE, STUDIO_SESSION_VERSION, sessionBodyNamespace } from './studio-session-ns.js';
import {
    allowCardApp,
    isCardAppAllowed,
    normalizeCardAppKey,
    renameCardAppAllowance,
    revokeCardAppAllowance,
} from './trust.js';
import { readTaskAiAssignment, writeTaskAiAssignment } from '../../lens-shared/model/task-ai-assignment.js';
import { subscribeBindingLifecycle, syncNamedBinding } from '../../lib/binding-lifecycle.js';

const __ctx = Luker.getContext();
const eventSource = __ctx.eventSource;
const event_types = __ctx.eventTypes;
const getRequestHeaders = __ctx.getRequestHeaders;
const getContext = Luker.getContext;
const registerExtensionApi = __ctx.registerExtensionApi;
const registerCardBindingSlot = __ctx.registerCardBindingSlot;
const updateCharacterState = __ctx.updateCharacterState;

const MODULE_NAME = 'card-app';

// Namespace owned by CardApp Studio. CardApp init errors are
// appended here as a system message so the next Studio session can self-diagnose
// without the user having to read DevTools or paste stack traces.

// State
let isCardAppActive = false;
let isContainerMounted = false;
let activationGeneration = 0;
let currentCtx = null;
let loadedCardAppRuntime = null;
let activeTrustPopup = null;
let pendingCreatedCardApp = false;
/** @type {Set<string> | null} */
let knownCharsBeforeCreate = null;
/** @type {Set<string>} Session-only dismissals keyed by normalized charId */
const sessionDismissedChars = new Set();

function cancelActiveTrustPopup() {
    const popup = activeTrustPopup;
    activeTrustPopup = null;
    if (popup && typeof popup.completeCancelled === 'function') {
        void popup.completeCancelled().catch(() => {});
    }
}

function decodeTextIfUtf8(bytes) {
    if (bytes.includes(0)) {
        return { isBinary: true, text: null };
    }
    try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return { isBinary: false, text };
    } catch {
        return { isBinary: true, text: null };
    }
}

/**
 * Fetch the file metadata list for an untrusted CardApp before showing the
 * confirmation popup. Does not download individual file contents.
 *
 * @param {string} charId
 * @returns {Promise<Array<{ path: string, size: number }>>}
 */
async function fetchCardAppFileList(charId) {
    const listResponse = await fetch(`/api/card-app/${encodeURIComponent(charId)}/files`, {
        headers: getRequestHeaders(),
        cache: 'no-cache',
    });
    if (!listResponse.ok) {
        throw new Error(`Failed to list CardApp files (HTTP ${listResponse.status})`);
    }
    const payload = await listResponse.json();
    const rawEntries = Array.isArray(payload?.files) ? payload.files : [];
    return rawEntries
        .filter(entry => entry && entry.type === 'file' && typeof entry.path === 'string' && entry.path.length > 0)
        .map(entry => ({
            path: entry.path,
            size: Number.isFinite(entry.size) ? entry.size : 0,
        }))
        .sort((a, b) => (a.path < b.path ? -1 : (a.path > b.path ? 1 : 0)));
}

/**
 * Fetch and decode a single CardApp file on demand when expanded in the trust
 * review dialog.
 *
 * @param {string} charId
 * @param {string} filePath
 * @returns {Promise<{ size: number, isBinary: boolean, text: string | null }>}
 */
async function fetchCardAppPreviewFile(charId, filePath) {
    const encodedFilePath = String(filePath).split('/').map(encodeURIComponent).join('/');
    const resp = await fetch(`/api/card-app/${encodeURIComponent(charId)}/${encodedFilePath}`, {
        headers: getRequestHeaders(),
        cache: 'no-cache',
    });
    if (!resp.ok) {
        throw new Error(`Failed to read CardApp file "${filePath}" (HTTP ${resp.status})`);
    }
    const bytes = new Uint8Array(await resp.arrayBuffer());
    const decoded = decodeTextIfUtf8(bytes);
    return {
        size: bytes.byteLength,
        isBinary: decoded.isBinary,
        text: decoded.text,
    };
}

/**
 * Check whether `charId` is currently allowed in persisted CardApp settings.
 *
 * @param {string} charId
 * @returns {boolean}
 */
function isCardAppAllowedForChar(charId) {
    const key = normalizeCardAppKey(charId);
    if (!key) return false;
    const context = getContext();
    const settings = ensureCardAppSettingsLightweight(context);
    return isCardAppAllowed(settings, key);
}

/**
 * Idempotently authorize `charId` in memory and persist only when `allowedApps`
 * actually changes. Zero network requests.
 *
 * @param {string} charId
 * @returns {boolean} True when newly added to `allowedApps`
 */
function allowCardAppForChar(charId) {
    const key = normalizeCardAppKey(charId);
    if (!key) {
        throw new Error('allowCardApp: non-empty charId is required');
    }
    const context = getContext();
    const settings = ensureCardAppSettingsLightweight(context);
    const changed = allowCardApp(settings, key);
    sessionDismissedChars.delete(key);
    if (changed) {
        context?.saveSettingsDebounced?.();
    }
    return changed;
}

/**
 * Revoke persisted allowance for `charId` and clear any session dismissal.
 *
 * @param {string} charId
 * @returns {boolean}
 */
function revokeCardAppAllowanceForChar(charId) {
    const key = normalizeCardAppKey(charId);
    if (!key) return false;
    sessionDismissedChars.delete(key);
    const context = getContext();
    const settings = ensureCardAppSettingsLightweight(context);
    const removed = revokeCardAppAllowance(settings, key);
    if (removed) {
        context?.saveSettingsDebounced?.();
    }
    return removed;
}

/**
 * Migrate persisted allowance and session dismissal across character renames.
 *
 * @param {string} oldCharId
 * @param {string} newCharId
 * @returns {boolean}
 */
function renameCardAppAllowanceForChar(oldCharId, newCharId) {
    const oldKey = normalizeCardAppKey(oldCharId);
    const newKey = normalizeCardAppKey(newCharId);
    if (!oldKey || !newKey || oldKey === newKey) return false;
    if (sessionDismissedChars.delete(oldKey)) {
        sessionDismissedChars.add(newKey);
    }
    const context = getContext();
    const settings = ensureCardAppSettingsLightweight(context);
    const renamed = renameCardAppAllowance(settings, oldKey, newKey);
    if (renamed) {
        context?.saveSettingsDebounced?.();
    }
    return renamed;
}

async function loadCardAppRuntime() {
    if (!loadedCardAppRuntime) {
        const [loaderMod, contextMod, rendererMod] = await Promise.all([
            import('./loader.js'),
            import('./context.js'),
            import('./renderer.js'),
        ]);
        loadedCardAppRuntime = {
            createContainer: loaderMod.createContainer,
            destroyContainer: loaderMod.destroyContainer,
            injectScopedCSS: loaderMod.injectScopedCSS,
            loadEntryModule: loaderMod.loadEntryModule,
            showError: loaderMod.showError,
            buildContext: contextMod.buildContext,
            activateRendererBridge: rendererMod.activateRendererBridge,
            deactivateRendererBridge: rendererMod.deactivateRendererBridge,
        };
    }
    return loadedCardAppRuntime;
}

/**
 * Check if the current character has a CardApp enabled.
 * @returns {object|null} The card_app config or null
 */
function getCardAppConfig() {
    const context = getContext();
    if (!context.characterId && context.characterId !== 0) return null;
    const character = context.characters[context.characterId];
    if (!character) return null;
    const cardApp = character?.data?.extensions?.card_app;
    if (!cardApp?.enabled) return null;
    return cardApp;
}

/**
 * Get the character's avatar-based ID (without .png extension).
 * @returns {string|null}
 */
function getCharId() {
    const context = getContext();
    if (!context.characterId && context.characterId !== 0) return null;
    const character = context.characters[context.characterId];
    if (!character?.avatar) return null;
    return normalizeCardAppKey(character.avatar) || null;
}

/**
 * Find and fetch CSS files for a CardApp.
 * @param {string} charId
 * @returns {Promise<string[]>} Array of CSS content strings
 */
async function findCSSFiles(charId) {
    const cssFiles = [];
    try {
        const response = await fetch(`/api/card-app/${encodeURIComponent(charId)}/style.css`, {
            headers: getRequestHeaders(),
            cache: 'no-cache',
        });
        if (response.ok) {
            cssFiles.push(await response.text());
        }
    } catch {
        // Optional style.css absent or unreachable
    }
    return cssFiles;
}

/**
 * Activate CardApp for the current character.
 * @param {object} [options]
 * @param {boolean} [options.ignoreSessionDismissal=false] Prompt again even if dismissed earlier in this session
 */
async function activateCardApp({ ignoreSessionDismissal = false } = {}) {
    const generation = ++activationGeneration;
    const isCurrent = () => generation === activationGeneration;

    const config = getCardAppConfig();
    const charId = getCharId();
    if (!config || !charId) return;

    const contextSnapshot = getContext();
    const character = contextSnapshot?.characters?.[contextSnapshot.characterId];
    const avatar = String(character?.avatar || '').trim();
    const characterName = String(character?.name || charId);
    const entry = config.entry || 'index.js';

    const settings = ensureCardAppSettingsLightweight(contextSnapshot);
    if (!isCardAppAllowed(settings, charId)) {
        if (!ignoreSessionDismissal && sessionDismissedChars.has(charId)) {
            return;
        }

        let files;
        try {
            files = await fetchCardAppFileList(charId);
        } catch (err) {
            if (!isCurrent()) return;
            console.error(`[${MODULE_NAME}] Failed to list CardApp files for ${charId}:`, err);
            globalThis.toastr?.error?.(tFormat('Failed to verify CardApp files: ${0}', String(err?.message || err)));
            return;
        }
        if (!isCurrent()) return;

        const { promptCardAppTrust } = await import('./trust-review.js');
        if (!isCurrent()) return;

        const approved = await promptCardAppTrust({
            context: getContext(),
            characterName,
            entry,
            files,
            readFile: (filePath) => fetchCardAppPreviewFile(charId, filePath),
            onPopupCreated: (popup) => {
                if (!isCurrent()) {
                    void popup?.completeCancelled?.().catch(() => {});
                    return;
                }
                activeTrustPopup = popup;
            },
            onPopupClosed: (popup) => {
                if (activeTrustPopup === popup) {
                    activeTrustPopup = null;
                }
            },
        });
        if (!isCurrent()) return;

        if (!approved) {
            sessionDismissedChars.add(charId);
            return;
        }

        allowCardAppForChar(charId);
    }

    if (!isCurrent()) return;

    console.log(`[${MODULE_NAME}] Activating CardApp for character: ${charId}`);

    const runtime = await loadCardAppRuntime();
    if (!isCurrent()) return;

    // 1. Create container and hide default chat UI
    const container = runtime.createContainer();
    isContainerMounted = true;

    // 2. Load and inject scoped CSS (if style.css exists)
    const cssFiles = await findCSSFiles(charId);
    if (!isCurrent()) return;
    for (const cssContent of cssFiles) {
        runtime.injectScopedCSS(cssContent);
    }

    // 3. Build context object
    const ctx = runtime.buildContext(container, charId, config);
    currentCtx = ctx;

    // 4. Load entry JS module and call init(ctx)
    let initSucceeded = false;
    try {
        const module = await runtime.loadEntryModule(charId, entry);
        if (!isCurrent()) return;

        if (typeof module.init !== 'function') {
            throw new Error('CardApp entry module does not export an init() function');
        }

        await module.init(ctx);
        if (!isCurrent()) {
            try {
                ctx._dispose();
            } catch (disposeErr) {
                console.error(`[${MODULE_NAME}] Context dispose error:`, disposeErr);
            }
            return;
        }
        initSucceeded = true;
    } catch (err) {
        if (!isCurrent()) return;
        console.error(`[${MODULE_NAME}] Failed to initialize CardApp:`, err);
        runtime.showError(container, err, () => deactivateCardApp());
        // Record the error so the next CardApp Studio session can read it as a
        // diagnostic system message and self-correct without the user having to
        // copy stack traces out of DevTools.
        try {
            const errorName = String(err?.name || 'Error');
            const errorMessage = String(err?.message || err || 'Unknown error');
            const stack = String(err?.stack || '');
            const content = [
                `CardApp init failed at ${new Date().toISOString()}.`,
                `Entry: ${entry}`,
                `Error: ${errorName}: ${errorMessage}`,
                '',
                'Stack:',
                stack,
                '',
                'This is an automatic diagnostic from the CardApp loader. The CardApp on disk does not run as written. Please read the failing file, identify the cause from the stack above, and patch the file so init() completes without throwing.',
            ].join('\n');
            await recordCardAppDiagnosticForStudio(content, avatar);
        } catch (recordErr) {
            console.warn(`[${MODULE_NAME}] Failed to record CardApp init error for Studio:`, recordErr);
        }
        if (!isCurrent()) return;
        // Still mark as active so deactivate can clean up
    }

    if (!isCurrent()) return;

    // Hook console.error and unhandled rejections so post-init runtime errors
    // (and AI debug output via console.error) also flow back into the Studio
    // session. Installed only after init succeeds — init throws are recorded
    // explicitly above, no need to double-record via the wrapper.
    if (initSucceeded) {
        installCardAppRuntimeErrorHooks(avatar);
    }

    // 5. Activate renderer bridge to push messages to CardApp
    runtime.activateRendererBridge(ctx);

    isCardAppActive = true;
}

/**
 * Append a diagnostic system message to the latest CardApp Studio session for
 * this character so the next Studio AI run sees the failure and can fix it
 * without the user having to inspect DevTools.
 *
 * @param {string} content Pre-formatted diagnostic body
 * @param {string} [targetAvatar] Bound character avatar to avoid cross-card misrouting
 */
async function recordCardAppDiagnosticForStudio(content, targetAvatar = '') {
    let avatar = String(targetAvatar || '').trim();
    if (!avatar) {
        const context = getContext();
        const character = context?.characters?.[context.characterId];
        avatar = String(character?.avatar || '').trim();
    }
    if (!avatar) return;

    const diagnosticMessage = {
        role: 'system',
        content: String(content || ''),
    };

    const now = Date.now();
    let targetSessionId = '';
    let invalidFormat = false;
    let inlineToMigrate = [];
    const indexResult = await updateCharacterState(avatar, STUDIO_SESSION_NAMESPACE, (current) => {
        let sessions = [];
        if (current != null && Object.keys(current).length > 0) {
            if ((current.version !== 1 && current.version !== STUDIO_SESSION_VERSION) || !Array.isArray(current.sessions)) {
                invalidFormat = true;
                return null;
            }
            if (current.version === 1) {
                inlineToMigrate = current.sessions.filter(s => s?.id && 'messages' in s);
            }
            sessions = current.sessions.map(s => ({
                id: String(s?.id || ''),
                summary: String(s?.summary || 'New session'),
                createdAt: Number(s?.createdAt) || Number(s?.updatedAt) || now,
                updatedAt: Number(s?.updatedAt) || now,
            })).filter(s => s.id);
        }

        if (sessions.length === 0) {
            targetSessionId = `cardapp_diag_${now}`;
            sessions.push({
                id: targetSessionId,
                summary: 'CardApp diagnostic',
                createdAt: now,
                updatedAt: now,
            });
        } else {
            const latest = sessions[sessions.length - 1];
            targetSessionId = latest.id;
            latest.updatedAt = now;
        }

        return { version: STUDIO_SESSION_VERSION, sessions };
    });
    if (invalidFormat) {
        console.error(`[${MODULE_NAME}] diagnostic record aborted: CardApp Studio session storage has an unrecognized format`);
        return;
    }
    if (!indexResult?.ok) {
        console.error(`[${MODULE_NAME}] diagnostic record failed: ${indexResult?.reason || 'unknown'} ${indexResult?.hint || ''}`.trim());
        return;
    }

    for (const inline of inlineToMigrate) {
        const inlineNs = sessionBodyNamespace(inline.id);
        const inlineTs = Number(inline.updatedAt) || now;
        const inlineResult = await updateCharacterState(avatar, inlineNs, (existing) => {
            if (existing && typeof existing === 'object' && !Array.isArray(existing) && existing.id === inline.id && Array.isArray(existing.messages)) {
                return null;
            }
            return {
                id: String(inline.id),
                summary: String(inline.summary || 'New session'),
                createdAt: Number(inline.createdAt) || inlineTs,
                updatedAt: inlineTs,
                messages: Array.isArray(inline.messages) ? inline.messages : [],
            };
        });
        if (!inlineResult?.ok) {
            console.error(`[${MODULE_NAME}] diagnostic inline migration failed: ${inlineResult?.reason || 'unknown'} ${inlineResult?.hint || ''}`.trim());
        }
    }

    if (!targetSessionId) return;
    const bodyNs = sessionBodyNamespace(targetSessionId);
    const bodyResult = await updateCharacterState(avatar, bodyNs, (existing) => {
        const base = existing && typeof existing === 'object' && !Array.isArray(existing)
            ? { ...existing }
            : {
                id: targetSessionId,
                summary: 'CardApp diagnostic',
                createdAt: now,
                updatedAt: now,
                messages: [],
            };
        const messages = Array.isArray(base.messages) ? base.messages.slice() : [];
        messages.push(diagnosticMessage);
        return {
            ...base,
            id: targetSessionId,
            updatedAt: now,
            messages,
        };
    });
    if (!bodyResult?.ok) {
        console.error(`[${MODULE_NAME}] diagnostic body write failed: ${bodyResult?.reason || 'unknown'} ${bodyResult?.hint || ''}`.trim());
    }
}

/**
 * Format a console.error argument into a string suitable for diagnostic logs.
 * Errors get name + message + stack; objects get JSON; primitives stringified.
 */
function formatDiagnosticArg(arg) {
    if (arg instanceof Error) {
        return `${arg.name || 'Error'}: ${arg.message || ''}\n${arg.stack || ''}`;
    }
    if (arg && typeof arg === 'object') {
        try {
            return JSON.stringify(arg);
        } catch {
            return String(arg);
        }
    }
    return String(arg);
}

/**
 * Whether a stack trace string was produced by code running inside a CardApp
 * (modules served from /api/card-app/<charId>/...). Used to filter out
 * unrelated console.error / unhandledrejection events from other extensions.
 */
function isCardAppOriginatedStack(stack) {
    if (!stack) return false;
    return String(stack).includes('/api/card-app/');
}

let originalConsoleError = null;
let consoleErrorWrapper = null;
let cardAppUnhandledRejectionHandler = null;

/**
 * Install console.error and unhandledrejection hooks that mirror CardApp-
 * originated diagnostics into the Studio session. Pass-through to the original
 * console.error so DevTools and other listeners continue to see the message.
 */
function installCardAppRuntimeErrorHooks(targetAvatar = '') {
    if (consoleErrorWrapper) return;

    originalConsoleError = console.error;
    let recording = false;

    consoleErrorWrapper = function (...args) {
        try {
            originalConsoleError.apply(console, args);
        } catch {
            // ignore — original console.error should never block recording
        }
        if (recording) return;

        const callerStack = (new Error()).stack || '';
        const argText = args.map(formatDiagnosticArg).join(' ');
        if (!isCardAppOriginatedStack(callerStack) && !isCardAppOriginatedStack(argText)) {
            return;
        }

        recording = true;
        try {
            const content = `console.error from CardApp at ${new Date().toISOString()}:\n${argText}`;
            void recordCardAppDiagnosticForStudio(content, targetAvatar).catch(() => { /* swallow */ });
        } catch {
            // ignore formatting errors
        } finally {
            recording = false;
        }
    };
    console.error = consoleErrorWrapper;

    cardAppUnhandledRejectionHandler = (ev) => {
        const reason = ev?.reason;
        const stack = String(reason?.stack || '');
        const message = String(reason?.message ?? (reason ?? ''));
        if (!isCardAppOriginatedStack(stack) && !isCardAppOriginatedStack(message)) return;
        const content = `unhandledrejection from CardApp at ${new Date().toISOString()}:\n${message}\n${stack}`;
        void recordCardAppDiagnosticForStudio(content, targetAvatar).catch(() => { /* swallow */ });
    };
    window.addEventListener('unhandledrejection', cardAppUnhandledRejectionHandler);
}

/**
 * Remove the console.error wrapper and unhandledrejection handler installed by
 * installCardAppRuntimeErrorHooks(). Safe to call when nothing was installed.
 */
function uninstallCardAppRuntimeErrorHooks() {
    if (consoleErrorWrapper && console.error === consoleErrorWrapper) {
        console.error = originalConsoleError;
    }
    consoleErrorWrapper = null;
    originalConsoleError = null;
    if (cardAppUnhandledRejectionHandler) {
        window.removeEventListener('unhandledrejection', cardAppUnhandledRejectionHandler);
        cardAppUnhandledRejectionHandler = null;
    }
}

/**
 * Deactivate the current CardApp.
 */
async function deactivateCardApp() {
    // Always invalidate any in-flight activateCardApp() before checking state.
    activationGeneration += 1;
    cancelActiveTrustPopup();
    if (!isCardAppActive && !isContainerMounted && !currentCtx) return;

    console.log(`[${MODULE_NAME}] Deactivating CardApp`);

    // Detach error backflow hooks so global console.error / unhandledrejection
    // returns to its original behavior when no CardApp is active.
    uninstallCardAppRuntimeErrorHooks();

    // Deactivate renderer bridge
    loadedCardAppRuntime?.deactivateRendererBridge?.();

    // Dispose context (cleans up intervals, timeouts, event listeners, user callbacks)
    if (currentCtx) {
        try {
            currentCtx._dispose();
        } catch (err) {
            console.error(`[${MODULE_NAME}] Context dispose error:`, err);
        }
        currentCtx = null;
    }

    // Remove container and restore default UI
    loadedCardAppRuntime?.destroyContainer?.();

    isContainerMounted = false;
    isCardAppActive = false;
}

/**
 * Handle chat changed event - check if we need to activate/deactivate CardApp.
 */
async function onChatChanged() {
    // Always deactivate first
    await deactivateCardApp();

    // Check if new character has CardApp
    const config = getCardAppConfig();
    if (config) {
        await activateCardApp();
    }
}

/**
 * Hot-reload the CardApp (deactivate then reactivate).
 * Used by CardApp Studio after file modifications.
 */
export async function reloadCardApp() {
    await deactivateCardApp();
    const config = getCardAppConfig();
    if (config) {
        await activateCardApp({ ignoreSessionDismissal: true });
    }
}

/**
 * Check if a CardApp is currently active.
 * @returns {boolean}
 */
export function isActive() {
    return isCardAppActive;
}

function handleExternalCharacterOverwrite(rawAvatar) {
    pendingCreatedCardApp = false;
    knownCharsBeforeCreate = null;
    const key = normalizeCardAppKey(rawAvatar);
    if (!key) return;
    revokeCardAppAllowanceForChar(key);
    if (key === getCharId() && (isCardAppActive || isContainerMounted || activeTrustPopup)) {
        void reloadCardApp();
    }
}

// Register event listeners
eventSource.on(event_types.CHAT_CHANGED, onChatChanged);

if (event_types.CHARACTER_IMPORTED) {
    eventSource.on(event_types.CHARACTER_IMPORTED, (payload) => {
        const importedAvatar = typeof payload === 'string'
            ? payload
            : (payload?.avatar || payload?.character?.avatar || '');
        handleExternalCharacterOverwrite(importedAvatar);
    });
}

if (event_types.CHARACTER_REPLACED) {
    eventSource.on(event_types.CHARACTER_REPLACED, (payload) => {
        const replacedAvatar = payload?.detail?.character?.avatar || payload?.character?.avatar || '';
        handleExternalCharacterOverwrite(replacedAvatar);
    });
}

if (event_types.CHARACTER_RENAMED) {
    eventSource.on(event_types.CHARACTER_RENAMED, (oldAvatar, newAvatar) => {
        renameCardAppAllowanceForChar(oldAvatar, newAvatar);
    });
}

if (event_types.CHARACTER_DELETED) {
    eventSource.on(event_types.CHARACTER_DELETED, (payload) => {
        const deletedAvatar = typeof payload === 'string'
            ? payload
            : (payload?.character?.avatar || payload?.avatar || '');
        if (deletedAvatar) {
            revokeCardAppAllowanceForChar(deletedAvatar);
        }
    });
}

if (event_types.CHARACTER_PAGE_LOADED) {
    eventSource.on(event_types.CHARACTER_PAGE_LOADED, () => {
        const ctx = getContext();
        if (!pendingCreatedCardApp || ctx?.menuType === 'create') return;
        const priorKeys = knownCharsBeforeCreate;
        pendingCreatedCardApp = false;
        knownCharsBeforeCreate = null;
        for (const character of (ctx?.characters || [])) {
            const key = normalizeCardAppKey(character?.avatar);
            if (key && !priorKeys?.has(key) && character?.data?.extensions?.card_app?.enabled) {
                allowCardAppForChar(key);
            }
        }
    });
}

// Respond to manual toggling of the character editor's CardApp enablement checkbox:
// local character creation records pending auto-allowance via context.menuType;
// editing an existing character auto-allows and activates when checked, or
// deactivates immediately when unchecked.
if (typeof document !== 'undefined') {
    document.addEventListener('change', (event) => {
        const target = event?.target;
        if (!target || target.id !== 'card_app_enabled') return;
        const ctx = getContext();
        if (ctx?.menuType === 'create') {
            pendingCreatedCardApp = Boolean(target.checked);
            knownCharsBeforeCreate = pendingCreatedCardApp
                ? new Set((ctx.characters || []).map(c => normalizeCardAppKey(c?.avatar)).filter(Boolean))
                : null;
            return;
        }
        const charId = getCharId();
        if (!charId) return;
        if (target.checked) {
            allowCardAppForChar(charId);
            if (!isCardAppActive) {
                void activateCardApp({ ignoreSessionDismissal: true });
            }
        } else {
            void deactivateCardApp();
        }
    });
}

// Expose public API for plugins (including CardApp Studio)
registerExtensionApi('card-app', {
    reloadCardApp,
    isActive,
    getCardAppConfig,
    getCharId,
    isCardAppAllowed: isCardAppAllowedForChar,
    allowCardApp: allowCardAppForChar,
    revokeCardAppAllowance: revokeCardAppAllowanceForChar,
});

const initSettingsUi = async () => {
    const context = getContext();
    ensureCardAppSettingsLightweight(context);
    const { CARD_APP_STUDIO_AI_SLOT_ID, createCardAppSettingsUi } = await import('./settings-ui.js');
    const settingsUi = createCardAppSettingsUi({ getContext });
    settingsUi.ensureUi();
    settingsUi.refreshUiState();
    const syncStudioSlot = (field, matcher, nextValue) => {
        const liveCtx = getContext();
        const slot = { ...readTaskAiAssignment(CARD_APP_STUDIO_AI_SLOT_ID, liveCtx) };
        if (syncNamedBinding(slot, field, matcher, nextValue)) {
            writeTaskAiAssignment(CARD_APP_STUDIO_AI_SLOT_ID, { [field]: slot[field] }, liveCtx);
            settingsUi.refreshUiState();
        }
    };
    if (context?.eventSource && context?.eventTypes) {
        subscribeBindingLifecycle(context.eventSource, context.eventTypes, {
            onChatConnectionRenamed: ({ oldName, newName }) => syncStudioSlot('connection', oldName, newName),
            onPresetRenamed: ({ oldName, newName }) => syncStudioSlot('preset', oldName, newName),
        });
        for (const evt of [
            context.eventTypes.CONNECTION_PROFILE_DELETED,
            context.eventTypes.PRESET_DELETED,
        ].filter(Boolean)) {
            context.eventSource.on(evt, () => settingsUi.refreshUiState());
        }
    }
};

if (typeof jQuery === 'function') {
    jQuery(() => {
        void initSettingsUi().catch(err => console.error(`[${MODULE_NAME}] Failed to mount settings`, err));
    });
} else if (typeof document !== 'undefined') {
    void initSettingsUi().catch(err => console.error(`[${MODULE_NAME}] Failed to mount settings`, err));
}

registerCardBindingSlot({
    id: 'card-app',
    label: () => t('CardApp (card enablement)'),
    read: character => {
        const config = character?.data?.extensions?.card_app;
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            return null;
        }
        return { enabled: config.enabled === true, entry: String(config.entry || '') };
    },
    isPresent: value => Boolean(value) && (value.enabled === true || value.entry !== ''),
    summarize: value => {
        if (value.enabled === true) {
            return value.entry ? `${t('Enabled')} · ${value.entry}` : t('Enabled');
        }
        return `${t('Entry configured')}${value.entry ? ` · ${value.entry}` : ''}`;
    },
    write: async (characterId, value) => {
        const context = getContext();
        const character = context.characters?.[characterId];
        if (!character) {
            throw new Error(`${MODULE_NAME}: character not found at index ${characterId}`);
        }
        const previous = character?.data?.extensions?.card_app;
        const next = { ...(previous && typeof previous === 'object' ? previous : {}), enabled: value.enabled === true };
        if (value.entry) {
            next.entry = value.entry;
        }
        if (await context.writeExtensionField(characterId, 'card_app', next) === false) {
            throw new Error('Failed to save CardApp binding');
        }
        if (next.enabled) {
            allowCardAppForChar(character.avatar);
        }
        if (context.characterId === characterId) {
            await reloadCardApp();
        }
    },
});

console.log(`[${MODULE_NAME}] Extension loaded`);
