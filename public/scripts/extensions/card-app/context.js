/**
 * CardApp Context - builds the ctx object passed to CardApp's init() function.
 */

import {
    listCharacterStateNamespaces as listCharacterStateNamespacesClient,
    listChatStateNamespaces as listChatStateNamespacesClient,
} from '../../lib/state-list-client.js';

const __ctx = Luker.getContext();
const eventSource = __ctx.eventSource;
const openCharacterChat = __ctx.openCharacterChat;
const doNewChat = __ctx.doNewChat;
const closeCurrentChat = __ctx.closeCurrentChat;
const getPastCharacterChats = __ctx.getPastCharacterChats;
const lukerDeleteMessage = __ctx.deleteMessage;
const deleteLastMessage = __ctx.deleteLastMessage;
const swipe_right = __ctx.swipe.right;
const saveMetadata = __ctx.saveMetadata;
const messageFormatting = __ctx.messageFormatting;
const lukerGetChatState = __ctx.getChatState;
const lukerUpdateChatState = __ctx.updateChatState;
const lukerPatchChatState = __ctx.patchChatState;
const lukerDeleteChatState = __ctx.deleteChatState;
const deleteCharacterChatByName = __ctx.deleteCharacterChat;
const lukerRenameChat = __ctx.renameChat;
const lukerSetVariable = __ctx.setVariable;
const getContext = Luker.getContext;
const extension_settings = __ctx.extensionSettings;
const lukerGetCharacterState = __ctx.getCharacterState;
const listPresetDocuments = __ctx.presets.listDocuments;
const readPresetDocument = __ctx.presets.readDocument;
const lukerSetCharacterState = __ctx.setCharacterState;
const lukerUpdateCharacterState = __ctx.updateCharacterState;
const lukerDeleteCharacterState = __ctx.deleteCharacterState;
const executeSlashCommandsWithOptions = __ctx.executeSlashCommandsWithOptions;
const removeReasoningFromString = __ctx.removeReasoningFromString;
const loadWorldInfo = __ctx.loadWorldInfo;
const createWorldInfoEntry = __ctx.worldInfoEntry.create;
const deleteWorldInfoEntry = __ctx.worldInfoEntry.delete;
const saveWorldInfo = __ctx.saveWorldInfo;
const createNewWorldInfo = __ctx.createWorldBook;
const getChatWorldInfoNames = __ctx.chatWorldInfo.getNames;
const setChatWorldInfoSelection = __ctx.chatWorldInfo.setSelection;
const getCharaAuxWorlds = __ctx.getCharaAuxWorlds;
const uuidv4 = __ctx.uuidv4;
const getCharaFilename = __ctx.getCharaFilename;

/**
 * Look up a sibling plugin's published Extension API. Returns the API
 * object if the plugin is loaded, or throws a clear error otherwise so
 * the caller surfaces "needs plugin X installed" instead of a generic
 * undefined-method crash.
 */
function requireExtensionApi(name) {
    const api = __ctx.getExtensionApi(name);
    if (!api) {
        throw new Error(`[CardApp] requires the '${name}' extension to be installed and enabled`);
    }
    return api;
}

function getRegexApi() {
    const api = (getContext?.() || __ctx)?.regex;
    if (!api) {
        throw new Error('[CardApp] Luker.getContext().regex is unavailable');
    }
    return api;
}

/**
 * Map a friendly regex scope label to the engine's SCRIPT_TYPES enum.
 * Card-level lives at character.data.extensions.regex_scripts; global at
 * extension_settings.regex. Throws on unknown scope rather than silently
 * defaulting — callers should be explicit about which storage they touch.
 * @param {'character'|'global'} scope
 * @returns {number}
 */
function regexScopeToScriptType(scope) {
    const { SCRIPT_TYPES } = getRegexApi();
    if (scope === 'character') return SCRIPT_TYPES.SCOPED;
    if (scope === 'global') return SCRIPT_TYPES.GLOBAL;
    throw new Error(`[CardApp] Unknown regex scope "${scope}" — use 'character' or 'global'`);
}

/**
 * Wrap a Layer 2 activityGuard API with CardApp-scoped defaults (`scope: 'chat'`)
 * and automatic cleanup registration on unmount.
 * @param {object|undefined|null} baseGuard
 * @param {(fn: () => void) => (() => void)|void} registerDispose
 * @returns {object|undefined}
 */
export function createScopedActivityGuard(baseGuard, registerDispose) {
    if (!baseGuard) return undefined;

    function wrapTrackedCleanup(rawCleanup) {
        let done = false;
        let unregister = () => {};
        const wrapped = () => {
            if (done) {
                return;
            }
            done = true;
            unregister();
            unregister = () => {};
            rawCleanup();
        };
        const maybeUnregister = typeof registerDispose === 'function' ? registerDispose(wrapped) : null;
        if (typeof maybeUnregister === 'function') {
            unregister = maybeUnregister;
        }
        return wrapped;
    }

    function acquire(options) {
        const normalizedOptions = (options && typeof options === 'object')
            ? (options.scope === undefined ? { ...options, scope: 'chat' } : options)
            : options;
        return wrapTrackedCleanup(baseGuard.acquire(normalizedOptions));
    }

    async function run(options, fn) {
        if (typeof fn !== 'function') {
            throw new TypeError('activityGuard.run: fn must be a function');
        }
        const release = acquire(options);
        try {
            return await fn();
        } finally {
            release();
        }
    }

    function subscribe(listener) {
        return wrapTrackedCleanup(baseGuard.subscribe(listener));
    }

    return Object.freeze({
        acquire,
        run,
        hasUnloadGuard: () => baseGuard.hasUnloadGuard(),
        hasChatSwitchGuard: () => baseGuard.hasChatSwitchGuard(),
        hasKeepAliveHold: (options) => baseGuard.hasKeepAliveHold(options),
        list: () => baseGuard.list(),
        subscribe,
    });
}

/**
 * Build the context object for a CardApp.
 * @param {HTMLElement} container - The CardApp container element
 * @param {string} charId - Character ID
 * @param {object} config - The card_app config from character data
 * @returns {object} The context object
 */
export function buildContext(container, charId, config) {
    // Tracked resources for automatic cleanup
    const intervals = [];
    const timeouts = [];
    const eventListeners = [];
    const disposeCallbacks = [];
    const registerDispose = (fn) => {
        disposeCallbacks.push(fn);
        return () => {
            const idx = disposeCallbacks.indexOf(fn);
            if (idx !== -1) {
                disposeCallbacks.splice(idx, 1);
            }
        };
    };
    let scopedActivityGuard = null;
    let scopedActivityGuardBase = null;
    let cachedBuiltinPresetsMirror = null;
    let cachedBuiltinPresetsBase = null;
    let disposed = false;

    const normalizedCharId = String(charId || '').trim();
    const boundAvatar = normalizedCharId ? `${normalizedCharId}.png` : '';

    function resolveBoundCharacter(lukerCtx = getContext()) {
        const list = lukerCtx?.characters;
        if (Array.isArray(list)) {
            if (!normalizedCharId) return null;
            const index = list.findIndex((character) => {
                const avatar = String(character?.avatar || '');
                return avatar === boundAvatar || avatar.replace(/\.png$/i, '') === normalizedCharId;
            });
            if (index < 0 || !list[index]) return null;
            const character = list[index];
            return {
                characterId: index,
                character,
                avatar: String(character.avatar || '').trim(),
            };
        }
        const fallbackId = lukerCtx?.characterId;
        if (fallbackId !== undefined && fallbackId !== null && list?.[fallbackId]) {
            const character = list[fallbackId];
            const avatar = String(character.avatar || '').trim();
            if (!avatar || !normalizedCharId || avatar === boundAvatar || avatar.replace(/\.png$/i, '') === normalizedCharId) {
                return { characterId: fallbackId, character, avatar };
            }
        }
        return null;
    }

    function requireActiveWriteTarget(operation) {
        if (disposed) {
            throw new Error(`[CardApp] Cannot ${operation} after CardApp was disposed`);
        }
        const lukerCtx = getContext();
        const target = resolveBoundCharacter(lukerCtx);
        if (!target) {
            throw new Error(`[CardApp] Bound character "${normalizedCharId}" is not available`);
        }
        return { lukerCtx, ...target };
    }

    // Renderer registered by the CardApp
    let renderer = null;

    const ctx = {
        listPresetDocuments,
        readPresetDocument,
        listPresetGroups(collection) {
            return getContext().presets.getGroups(collection);
        },
        /** @type {HTMLElement} The CardApp container element */
        container,

        /** @type {string} The character ID */
        charId,

        /** @type {ReturnType<typeof getContext>['eventSource']} Luker event bus (direct reference) */
        eventSource,

        /**
         * Escape hatch: the full Luker/SillyTavern extension API (same object every other
         * extension gets via getContext()). Use this when ctx doesn't expose what you need.
         * Re-evaluated on each access so it always reflects current state.
         *
         * Examples: ctx.lukerContext.generate(), ctx.lukerContext.SlashCommandParser,
         * ctx.lukerContext.eventTypes, ctx.lukerContext.callGenericPopup, ...
         *
         * Prefer ctx.* methods when one exists - they handle lifecycle/cleanup correctly.
         */
        get lukerContext() { return getContext(); },

        /** Capture fixed prompt inputs for an independent generation task. */
        captureTaskPromptContext(options) {
            return getContext().captureTaskPromptContext(options);
        },

        /**
         * Read-only built-in plugin preset mirror. Delegates to
         * `getContext().presets.builtins` without exposing `copyToLibrary`.
         */
        get builtinPresets() {
            const base = getContext()?.presets?.builtins;
            if (!base) return undefined;
            if (cachedBuiltinPresetsMirror && cachedBuiltinPresetsBase === base) {
                return cachedBuiltinPresetsMirror;
            }
            cachedBuiltinPresetsBase = base;
            cachedBuiltinPresetsMirror = Object.freeze({
                IDS: base.IDS,
                REFS: base.REFS,
                CURRENT_PRESET_SENTINEL: base.CURRENT_PRESET_SENTINEL,
                list: (...args) => base.list(...args),
                getMeta: (...args) => base.getMeta(...args),
                isBuiltinRef: (...args) => base.isBuiltinRef(...args),
                isCurrentPresetSentinel: (...args) => base.isCurrentPresetSentinel(...args),
                resolvePluginPreset: (...args) => base.resolvePluginPreset(...args),
                load: (...args) => base.load(...args),
                getSync: (...args) => base.getSync(...args),
                ensureLoaded: (...args) => base.ensureLoaded(...args),
            });
            return cachedBuiltinPresetsMirror;
        },

        /**
         * Skills API namespace. Mirrors `getContext().skills` so CardApp
         * authors can list/read/install/write/transport skills without
         * reaching for `lukerContext`. Re-evaluated on each access so the
         * mirror stays in lockstep with the canonical surface in
         * st-context.js. See public/scripts/skills/api.js for the full
         * method list.
         */
        get skills() { return getContext().skills; },

        /**
         * Structured Image Generation API namespace. Mirrors `getContext().imageGeneration`
         * and defaults `attribution` to `'active_chat'` when invoked from a CardApp unless
         * explicitly overridden (`attribution: 'none'`).
         */
        get imageGeneration() {
            const base = getContext().imageGeneration;
            if (!base) return undefined;
            return {
                isAvailable: () => base.isAvailable(),
                generate: (requestOrPrompt, options = {}) => {
                    if (typeof requestOrPrompt === 'string') {
                        return base.generate(requestOrPrompt, { attribution: 'active_chat', ...options });
                    }
                    return base.generate({ attribution: 'active_chat', ...options, ...(requestOrPrompt || {}) });
                },
                getCapabilities: () => base.getCapabilities(),
                listPresets: () => base.listPresets(),
                getCurrentPreset: () => base.getCurrentPreset(),
                switchPreset: (idOrName) => base.switchPreset(idOrName),
                getAvailableLoras: () => base.getAvailableLoras(),
            };
        },

        /**
         * Lifecycle-scoped Activity Guard API. Mirrors `getContext().activityGuard`,
         * defaults `scope` to `'chat'`, and automatically releases active leases
         * and unsubscribes listeners when the CardApp disposes.
         */
        get activityGuard() {
            const base = getContext().activityGuard;
            if (!base) return undefined;
            if (scopedActivityGuard && scopedActivityGuardBase === base) {
                return scopedActivityGuard;
            }
            scopedActivityGuardBase = base;
            scopedActivityGuard = createScopedActivityGuard(base, registerDispose);
            return scopedActivityGuard;
        },

        // ==================== Renderer ====================

        /**
         * Register a renderer for message display.
         * @param {{renderMessage: Function, removeMessage: Function}} rendererObj
         */
        registerRenderer(rendererObj) {
            if (!rendererObj || typeof rendererObj.renderMessage !== 'function') {
                throw new Error('[CardApp] registerRenderer requires an object with renderMessage function');
            }
            renderer = rendererObj;
        },

        /**
         * Get the registered renderer (used internally by the bridge).
         * @returns {{renderMessage: Function, removeMessage: Function}|null}
         */
        getRenderer() {
            return renderer;
        },

        // ==================== Messages ====================

        /**
         * Send a message through Luker's message pipeline.
         *
         * @param {string} text - Message text
         * @param {object} [options] - Options
         * @param {boolean} [options.silent=false] - If true, the message
         *   runs as a one-shot quiet prompt: it is NOT written to chat
         *   history, and the LLM response is returned as a string. If
         *   false (default), the text appears as a user message in chat
         *   and the LLM responds visibly.
         * @returns {Promise<void | string>} silent mode returns the LLM
         *   response text; non-silent mode resolves to undefined.
         */
        async sendMessage(text, options = {}) {
            const { lukerCtx } = requireActiveWriteTarget('sendMessage');
            if (options.silent) {
                return await lukerCtx.generateQuietPrompt({ quietPrompt: String(text ?? '') });
            }
            return await lukerCtx.chatInput.send(String(text ?? ''));
        },

        /**
         * Get chat history.
         * @param {number} [limit] - Maximum number of messages to return
         * @param {number} [offset=0] - Offset from the end
         * @returns {Array} Chat messages
         */
        getHistory(limit, offset = 0) {
            const messages = __ctx.chat || [];
            if (limit) {
                const start = Math.max(0, messages.length - offset - limit);
                const end = messages.length - offset;
                return messages.slice(start, end);
            }
            return [...messages];
        },

        /**
         * Edit a message.
         * @param {number} messageId - Message index
         * @param {string} newText - New message text
         * @returns {Promise<void>}
         */
        async editMessage(messageId, newText) {
            const { lukerCtx: context } = requireActiveWriteTarget('editMessage');
            const activeChat = Array.isArray(context?.chat) ? context.chat : (__ctx.chat || []);
            if (!Number.isInteger(messageId) || messageId < 0 || messageId >= activeChat.length || !activeChat[messageId]) {
                return;
            }
            const targetMessage = activeChat[messageId];
            const patch = { mes: newText };
            if (Array.isArray(targetMessage.swipes) && Number.isInteger(targetMessage.swipe_id) && targetMessage.swipe_id >= 0) {
                const nextSwipes = [...targetMessage.swipes];
                nextSwipes[targetMessage.swipe_id] = newText;
                patch.swipes = nextSwipes;
            }
            await context.updateMessages([{ index: messageId, patch }]);
            if (context?.eventSource && context?.eventTypes?.MESSAGE_EDITED) {
                await context.eventSource.emit(context.eventTypes.MESSAGE_EDITED, messageId);
            }
        },

        /**
         * Delete a message.
         * @param {number} messageId - Message index
         * @returns {Promise<void>}
         */
        async deleteMessage(messageId) {
            requireActiveWriteTarget('deleteMessage');
            const activeChat = __ctx.chat || [];
            if (messageId >= 0 && messageId < activeChat.length) {
                await lukerDeleteMessage(messageId);
            }
        },

        /**
         * Delete the last message in the chat.
         * @returns {Promise<void>}
         */
        async deleteLastMessage() {
            requireActiveWriteTarget('deleteLastMessage');
            await deleteLastMessage();
        },

        /**
         * Trigger a swipe (regenerate last message).
         * @returns {Promise<void>}
         */
        async swipe() {
            requireActiveWriteTarget('swipe');
            await swipe_right();
        },

        /**
         * Regenerate the last AI message (delete and re-generate).
         * @returns {Promise<void>}
         */
        async regenerate() {
            requireActiveWriteTarget('regenerate');
            await __ctx.generate('regenerate');
        },

        /**
         * Return whether a generation is currently in progress.
         * @returns {boolean}
         */
        isGenerating() {
            return Boolean((getContext?.() || __ctx).isGenerating?.());
        },

        /**
         * Stop the current generation.
         */
        stopGeneration() {
            requireActiveWriteTarget('stopGeneration');
            return getContext().stopGeneration();
        },

        /**
         * Continue generation (append to last message).
         * @returns {Promise<void>}
         */
        async continueGeneration() {
            requireActiveWriteTarget('continueGeneration');
            await __ctx.generate('continue');
        },

        // ==================== Data ====================

        /**
         * Get current character data.
         * @returns {object|null}
         */
        getCharacterData() {
            return resolveBoundCharacter()?.character || null;
        },

        /**
         * Update character fields and save for this CardApp's bound character.
         *
         * Supported keys: name, description, personality, scenario, first_mes,
         * mes_example, system_prompt, post_history_instructions, creator_notes,
         * creator, character_version, tags (comma-separated string),
         * talkativeness (number), depth_prompt_prompt, depth_prompt_depth, depth_prompt_role
         *
         * @param {Object} fields - Key-value pairs of fields to update
         * @returns {Promise<void>}
         * @throws {Error} If disposed or bound character is unavailable
         */
        async updateCharacterFields(fields) {
            const { lukerCtx, characterId } = requireActiveWriteTarget('update character fields');
            await lukerCtx.character.updateFields(characterId, fields, {
                characters: lukerCtx.characters,
                unshallowCharacter: lukerCtx.unshallowCharacter,
                updateCharacterData: lukerCtx.updateCharacterData,
                writeExtensionField: lukerCtx.writeExtensionField,
            });
        },

        /**
         * Get a chat variable.
         * @param {string} key
         * @returns {*}
         */
        getVariable(key) {
            return __ctx.chatMetadata?.variables?.[key];
        },

        /**
         * Set a chat variable, optionally binding the write to a specific floor.
         *
         * Without `options.floor`: writes to `chat_metadata.variables[key]` —
         * the same bucket `{{getvar::key}}` reads. Chat-scoped, sticks until
         * something else overwrites it.
         *
         * With `options.floor`: appends a synthetic `setvar` op to that
         * floor's `extra.var_ops`, mirrored to its current swipe. swipe-out /
         * swipe-back / delete / branch all reconcile through the
         * variable-op-log rebuilder, so the value rolls back the same way an
         * AI-written `{{setvar}}` literal would. The value is coerced to a
         * string because var_ops only carry strings (which is what
         * `{{getvar}}` returns).
         *
         * For per-floor structured state with its own commit log / namespace,
         * use `ctx.lukerContext.createFloorState({ namespace })` instead.
         *
         * @param {string} key
         * @param {*} value
         * @param {{floor?: number}} [options]
         * @returns {Promise<*>} the value written
         */
        async setVariable(key, value, options = {}) {
            requireActiveWriteTarget('setVariable');
            return await lukerSetVariable(key, value, options);
        },

        /**
         * Read chat-bound sidecar state for a namespace. Same data the rest
         * of Luker reads via `getContext().getChatState` — chat-state is
         * persisted server-side under `/api/chats/state/`, NOT in
         * `chat_metadata`. Use `updateChatState` / `patchChatState` to write.
         *
         * For per-chat scalar state (HP, gold, affinity, inventory, quest
         * flags) prefer `setVariable` instead — chat variables are the right
         * surface for AI-mutable scalars and are exposed to macros via
         * `{{getvar::name}}`. Reach for chat-state when you need a
         * structured namespace not driven by macros (e.g. CardApp UI panels
         * that own their own settled object).
         *
         * Returns an envelope: `{ok: true, state}` on hit or empty miss (state
         * is `null` when nothing is stored); `{ok: false, state: null, reason,
         * hint}` on validation/transport/HTTP failure. The wrapper does not
         * throw — every failure mode is reported through `reason`/`hint`.
         *
         * @param {string} namespace
         * @param {object} [options] Optional `target` for cross-chat reads
         *   (e.g. branching scenarios). See script.js#getChatState.
         * @returns {Promise<{ok: true, state: object|null} | {ok: false, state: null, reason: string, hint: string}>}
         */
        async getChatState(namespace, options = {}) {
            return await lukerGetChatState(namespace, options);
        },

        /**
         * Update chat-bound sidecar state via reducer. The reducer receives
         * the current namespace value and returns the next one; the diff is
         * computed and patched server-side.
         *
         * Returns an envelope: `{ok: true, state, updated}` on success
         * (`updated` is `false` when the reducer returns `null`/`undefined`
         * or produces no net change); `{ok: false, reason, hint}` on
         * validation/transport/HTTP/conflict failure. The wrapper never
         * throws — inspect `result.ok` before consuming `result.state`.
         *
         * @param {string} namespace
         * @param {(current: object, meta?: { attempt: number, target: object, namespace: string }) => (object|null|undefined|Promise<object|null|undefined>)} updater
         *   Return `null`/`undefined` from the reducer to leave state
         *   unchanged.
         * @param {object} [options] Optional `target` / `maxOperations` /
         *   `maxRetries`. See script.js#updateChatState.
         * @returns {Promise<{ok: true, state: object|null, updated: boolean} | {ok: false, reason: string, hint: string}>}
         */
        async updateChatState(namespace, updater, options = {}) {
            requireActiveWriteTarget('updateChatState');
            return await lukerUpdateChatState(namespace, updater, options);
        },

        /**
         * Apply incremental JSON patch operations to chat-bound sidecar
         * state. Use `updateChatState` for the common read-modify-write
         * case — `patchChatState` is here for when you've already computed
         * patch ops yourself.
         *
         * Returns an envelope: `{ok: true}` on success;
         * `{ok: false, reason, hint}` on validation/transport/HTTP/conflict
         * failure. The wrapper never throws — branch on `result.ok` rather
         * than catching.
         *
         * @param {string} namespace
         * @param {object[]} operations JSON-Patch-style ops (with optional
         *   tests; see script.js#patchChatState).
         * @param {object} [options]
         * @returns {Promise<{ok: true} | {ok: false, reason: string, hint: string}>}
         */
        async patchChatState(namespace, operations, options = {}) {
            requireActiveWriteTarget('patchChatState');
            return await lukerPatchChatState(namespace, operations, options);
        },

        /**
         * Delete the entire chat-bound sidecar namespace. Idempotent at the
         * envelope level — succeeds even when the namespace was empty.
         *
         * Returns an envelope: `{ok: true}` on success;
         * `{ok: false, reason, hint}` on validation/transport/HTTP failure.
         * The wrapper never throws.
         *
         * @param {string} namespace
         * @param {object} [options]
         * @returns {Promise<{ok: true} | {ok: false, reason: string, hint: string}>}
         */
        async deleteChatState(namespace, options = {}) {
            requireActiveWriteTarget('deleteChatState');
            return await lukerDeleteChatState(namespace, options);
        },

        /**
         * List all chat-bound state namespaces for the active or specified chat.
         *
         * @param {object} [options] Optional `target` for cross-chat listing.
         * @returns {Promise<{ok: true, namespaces: string[]} | {ok: false, namespaces: [], reason: string, hint: string}>}
         */
        async listChatStateNamespaces(options = {}) {
            const hostCtx = getContext?.() || __ctx;
            return await listChatStateNamespacesClient(options, {
                resolveTarget: hostCtx?.resolveChatStateTarget,
                getHeaders: hostCtx?.getRequestHeaders,
            });
        },

        /**
         * Read character-bound sidecar state for the active character.
         * Avatar is resolved automatically from the active character; CardApp code
         * never has to pass it. Same storage as `getContext().getCharacterState(avatar, ns)`.
         *
         * Character-state survives across every chat with this character —
         * use it for plugin config that should follow the card, not the
         * conversation.
         *
         * Returns an envelope: `{ok: true, state}` on hit or empty miss
         * (`state` is `null` when nothing is stored); `{ok: false, state: null,
         * reason, hint}` on validation/transport/HTTP failure. The wrapper
         * never throws for state failures — only when no character is
         * active (which is a CardApp lifecycle bug, not a state failure).
         *
         * @param {string} namespace
         * @returns {Promise<{ok: true, state: object|null} | {ok: false, state: null, reason: string, hint: string}>}
         */
        async getCharacterState(namespace) {
            const target = resolveBoundCharacter();
            if (!target?.avatar) throw new Error('[CardApp] No active character');
            return await lukerGetCharacterState(target.avatar, namespace);
        },

        /**
         * Write character-bound sidecar state for the active character.
         * Pass `null` as `data` to delete the namespace. Whole-object write —
         * prefer `updateCharacterState` for non-trivial payloads so only the
         * changed slice crosses the wire.
         *
         * Returns an envelope: `{ok: true, state}` on success (state echoes
         * what was written); `{ok: false, reason, hint}` on validation /
         * transport / HTTP failure. The wrapper never throws for state
         * failures — only when no character is active.
         *
         * @param {string} namespace
         * @param {any} data
         * @returns {Promise<{ok: true, state: any} | {ok: false, reason: string, hint: string}>}
         */
        async setCharacterState(namespace, data) {
            const { avatar } = requireActiveWriteTarget('set character state');
            if (!avatar) throw new Error('[CardApp] No active character');
            return await lukerSetCharacterState(avatar, namespace, data);
        },

        /**
         * Reducer-style write of character-bound sidecar state. The `updater`
         * receives the current state (`{}` when none exists) and returns the
         * next state; the diff is computed and shipped, so only changed
         * fields cross the wire. Recommended for any non-trivial payload.
         *
         * Returns an envelope: `{ok: true, state, updated, created?}` on
         * success (`updated` is `false` when the reducer returns
         * `null`/`undefined` or produces no net change; `created` is `true`
         * the first time the sidecar is written); `{ok: false, reason, hint}`
         * on validation/transport/HTTP/conflict failure. The wrapper never
         * throws for state failures — only when no character is active.
         *
         * @param {string} namespace
         * @param {(current: object) => object | null | undefined | Promise<object | null | undefined>} updater
         * @param {object} [options] - { maxOperations?, maxRetries?, asyncDiff? }
         * @returns {Promise<{ok: true, state: object|null, updated: boolean, created?: boolean} | {ok: false, reason: string, hint: string}>}
         */
        async updateCharacterState(namespace, updater, options = {}) {
            const { avatar } = requireActiveWriteTarget('update character state');
            if (!avatar) throw new Error('[CardApp] No active character');
            return await lukerUpdateCharacterState(avatar, namespace, updater, options);
        },

        /**
         * Remove the character-state sidecar for this namespace. Idempotent
         * at the envelope level — succeeds when the sidecar does not exist.
         *
         * Returns an envelope: `{ok: true}` on success;
         * `{ok: false, reason, hint}` on validation/transport/HTTP failure.
         * The wrapper never throws for state failures — only when no
         * character is active.
         *
         * @param {string} namespace
         * @returns {Promise<{ok: true} | {ok: false, reason: string, hint: string}>}
         */
        async deleteCharacterState(namespace) {
            const { avatar } = requireActiveWriteTarget('delete character state');
            if (!avatar) throw new Error('[CardApp] No active character');
            return await lukerDeleteCharacterState(avatar, namespace);
        },

        /**
         * List all character-bound state namespaces for the active character.
         *
         * @returns {Promise<{ok: true, namespaces: string[]} | {ok: false, namespaces: [], reason: string, hint: string}>}
         */
        async listCharacterStateNamespaces() {
            const target = resolveBoundCharacter();
            if (!target?.avatar) throw new Error('[CardApp] No active character');
            const hostCtx = getContext?.() || __ctx;
            return await listCharacterStateNamespacesClient(target.avatar, {
                getHeaders: hostCtx?.getRequestHeaders,
            });
        },

        // ==================== Chat Management ====================

        /**
         * List all chats for the current character. Returned items are at
         * application-level — backend filesystem terms (`.jsonl`, raw
         * `file_name`) are stripped before they reach CardApp code so the
         * `chatId` value can flow back into `switchChat` / `deleteChat` /
         * `renameChat` without any client-side parsing.
         *
         * @returns {Promise<Array<{chatId: string, preview: string, lastUpdated: number, size: number|string}>>}
         *   `chatId` — stable identifier for this chat (no extension).
         *   `preview` — first message text snippet, suitable for a list cell.
         *   `lastUpdated` — last-modified timestamp from the server.
         *   `size` — formatted file size from the server (string like "12.3 KB").
         */
        async getChatList() {
            const target = resolveBoundCharacter();
            if (!target) return [];
            const raw = await getPastCharacterChats(target.characterId);
            return (Array.isArray(raw) ? raw : []).map(item => ({
                chatId: String(item?.file_id || String(item?.file_name || '').replace(/\.jsonl$/i, '') || ''),
                preview: String(item?.mes || ''),
                lastUpdated: Number(item?.last_mes ?? 0),
                size: item?.file_size ?? 0,
            }));
        },

        /**
         * Switch to a different chat by id. Accepts both the canonical
         * `chatId` (no extension) returned by `getChatList` and a raw
         * `*.jsonl` filename — the trailing extension is stripped before
         * dispatching, matching the server's expectation.
         * @param {string} chatId
         * @returns {Promise<void>}
         */
        async switchChat(chatId) {
            requireActiveWriteTarget('switchChat');
            const id = String(chatId || '').replace(/\.jsonl$/i, '');
            if (!id) return;
            await openCharacterChat(id);
        },

        /**
         * Create a new chat for the current character.
         * @returns {Promise<void>}
         */
        async newChat() {
            requireActiveWriteTarget('newChat');
            await doNewChat();
        },

        /**
         * Close the current chat (return to character list).
         * @returns {Promise<void>}
         */
        async closeChat() {
            requireActiveWriteTarget('closeChat');
            await closeCurrentChat();
        },

        /**
         * Delete a past chat by id. Accepts both the canonical `chatId`
         * (no extension) and a raw `*.jsonl` filename. Operates on this
         * CardApp's bound character; deletion is permanent.
         * @param {string} chatId
         * @returns {Promise<void>}
         */
        async deleteChat(chatId) {
            const id = String(chatId || '').replace(/\.jsonl$/i, '');
            if (!id) return;
            const { characterId } = requireActiveWriteTarget('delete chat');
            await deleteCharacterChatByName(String(characterId), id);
        },

        /**
         * Rename a past chat. Accepts canonical `chatId` (no extension);
         * `*.jsonl` suffix is tolerated on either argument and stripped.
         * @param {string} oldChatId
         * @param {string} newChatId
         * @returns {Promise<void>}
         */
        async renameChat(oldChatId, newChatId) {
            requireActiveWriteTarget('renameChat');
            const oldId = String(oldChatId || '').replace(/\.jsonl$/i, '');
            const newId = String(newChatId || '').replace(/\.jsonl$/i, '');
            if (!oldId || !newId) return;
            await lukerRenameChat(oldId, newId);
        },

        // ==================== Slash Commands ====================

        /**
         * Execute a slash command.
         * @param {string} command - The slash command string (e.g. '/sys Hello')
         * @returns {Promise<*>}
         */
        async executeSlashCommand(command) {
            requireActiveWriteTarget('executeSlashCommand');
            return await executeSlashCommandsWithOptions(command);
        },

        // ==================== Scoped Utilities ====================

        /**
         * Scoped setInterval - automatically cleared on dispose.
         * @param {Function} fn
         * @param {number} ms
         * @returns {number} Interval ID
         */
        setInterval(fn, ms) {
            if (disposed) {
                throw new Error('[CardApp] Cannot call setInterval after CardApp was disposed');
            }
            const id = window.setInterval(fn, ms);
            intervals.push(id);
            return id;
        },

        /**
         * Scoped setTimeout - automatically cleared on dispose.
         * @param {Function} fn
         * @param {number} ms
         * @returns {number} Timeout ID
         */
        setTimeout(fn, ms) {
            if (disposed) {
                throw new Error('[CardApp] Cannot call setTimeout after CardApp was disposed');
            }
            const id = window.setTimeout(fn, ms);
            timeouts.push(id);
            return id;
        },

        /**
         * Scoped addEventListener - automatically removed on dispose.
         * @param {EventTarget} target
         * @param {string} event
         * @param {Function} handler
         * @param {object} [options]
         */
        addEventListener(target, event, handler, options) {
            if (disposed) {
                throw new Error('[CardApp] Cannot call addEventListener after CardApp was disposed');
            }
            target.addEventListener(event, handler, options);
            eventListeners.push({ target, event, handler, options });
        },

        // ==================== Lifecycle ====================

        /**
         * Register a callback to run when the CardApp is disposed.
         * @param {Function} fn
         */
        onDispose(fn) {
            if (typeof fn !== 'function') return;
            if (disposed) {
                fn();
                return;
            }
            disposeCallbacks.push(fn);
        },

        // ==================== World Info ====================

        /**
         * Get world book names visible to this character. By default returns
         * a flat string[] for backward compatibility (character-bound primary
         * book + character-bound auxiliary books + chat-bound books +
         * globally activated books, deduped). Pass `{ withSource: true }` to
         * get structured entries that distinguish `'character'` (the card's
         * primary book), `'character_aux'` (auxiliary books bound to this
         * character via Luker's lorebook editor), `'chat'` (chat-bound books
         * from `chat_metadata.world_info`), and `'global'` (selected world
         * info active for every chat).
         *
         * @param {{ withSource?: boolean }} [options]
         * @returns {string[] | Array<{name: string, source: 'character'|'character_aux'|'chat'|'global'}>}
         */
        getWorldBooks(options = {}) {
            const withSource = !!options?.withSource;
            const entries = [];
            const seen = new Set();
            const push = (name, source) => {
                const trimmed = String(name || '').trim();
                if (!trimmed || seen.has(trimmed)) return;
                seen.add(trimmed);
                entries.push({ name: trimmed, source });
            };
            // Character-bound primary world book
            const boundTarget = resolveBoundCharacter();
            push(boundTarget?.character?.data?.extensions?.world, 'character');
            // Character-bound auxiliary world books (world_info.charLore[].extraBooks)
            for (const name of this.getCharacterAuxWorldBooks()) {
                push(name, 'character_aux');
            }
            // Chat-bound books (chat_metadata.world_info)
            try {
                for (const name of getChatWorldInfoNames(__ctx.chatMetadata)) {
                    push(name, 'chat');
                }
            } catch { /* extension or chat not ready */ }
            // Globally activated world books
            const globalSelection = __ctx.chatWorldInfo.globalSelection;
            if (Array.isArray(globalSelection)) {
                for (const name of globalSelection) push(name, 'global');
            }
            return withSource ? entries : entries.map((e) => e.name);
        },

        /**
         * Get the list of *auxiliary* world book names bound to the current
         * character. These live alongside the primary book (the one stored at
         * `character.data.extensions.world`) and are managed via Luker's
         * lorebook editor — they participate in prompt assembly the same way
         * the primary book does, so a CardApp that needs to reason about
         * "what lore does this character pull in?" should consider both.
         *
         * Returns `[]` when no character is active, or when the character has
         * no auxiliary books configured.
         * @param {{storedOnly?: boolean}} [options] - Read the saved binding instead of the active creation draft.
         * @returns {string[]}
         */
        getCharacterAuxWorldBooks(options = {}) {
            const boundTarget = resolveBoundCharacter();
            if (!boundTarget) return [];
            const fileName = getCharaFilename(boundTarget.characterId);
            return getCharaAuxWorlds(fileName, options);
        },

        /**
         * Get the list of world book names bound to the *current chat*
         * (stored in `chat_metadata.world_info`). Distinct from the
         * character-bound book — chat-bound books reset when the user
         * starts a new chat, so they are the right home for per-save
         * lore/state/NPCs that should not bleed across playthroughs.
         * @returns {string[]}
         */
        getChatWorldBooks() {
            try {
                return getChatWorldInfoNames(__ctx.chatMetadata);
            } catch {
                return [];
            }
        },

        /**
         * Replace the chat-bound world book list. Names that don't match an
         * existing world book are silently dropped (matches Luker's UI
         * behavior). Pass `[]` (or nothing) to clear.
         * @param {string[]} [names]
         * @returns {Promise<string[]>} the resolved list actually written
         */
        async setChatWorldBooks(names = []) {
            requireActiveWriteTarget('setChatWorldBooks');
            const list = Array.isArray(names) ? names : [names];
            const written = setChatWorldInfoSelection(list, __ctx.chatMetadata);
            await saveMetadata();
            return written;
        },

        /**
         * Add a world book to the chat-bound list (no-op if already there).
         * @param {string} name
         * @returns {Promise<string[]>}
         */
        async addChatWorldBook(name) {
            const target = String(name || '').trim();
            if (!target) return this.getChatWorldBooks();
            const current = this.getChatWorldBooks();
            if (current.includes(target)) return current;
            return await this.setChatWorldBooks([...current, target]);
        },

        /**
         * Remove a world book from the chat-bound list.
         * @param {string} name
         * @returns {Promise<string[]>}
         */
        async removeChatWorldBook(name) {
            const target = String(name || '').trim();
            if (!target) return this.getChatWorldBooks();
            const next = this.getChatWorldBooks().filter((n) => n !== target);
            return await this.setChatWorldBooks(next);
        },

        /**
         * Create a world book and bind it to the current chat. Idempotent: if
         * a book of that name already exists (any scope), skip creation and
         * just bind it — a CardApp that re-inits on the same chat will hit
         * the same name and should land on the same book.
         *
         * `setChatWorldBooks` silently drops names that don't exist on disk
         * yet, so create-then-bind order matters; this convenience exists to
         * make the dynamic-entries pattern hard to get wrong.
         *
         * @param {string} name
         * @returns {Promise<string>} the resolved book name
         */
        async createChatWorldBook(name) {
            requireActiveWriteTarget('createChatWorldBook');
            const target = String(name || '').trim();
            if (!target) throw new Error('[CardApp] createChatWorldBook: name required');
            if (!__ctx.getWorldInfoNames().includes(target)) {
                const ok = await createNewWorldInfo(target, { interactive: false });
                if (!ok) throw new Error(`[CardApp] Failed to create world book "${target}"`);
            }
            await this.addChatWorldBook(target);
            return target;
        },

        /**
         * Get all entries from a world book.
         * @param {string} bookName - World book name
         * @returns {Promise<Object|null>} The world info data object with entries, or null
         */
        async getWorldBookEntries(bookName) {
            if (!bookName) return null;
            return await loadWorldInfo(bookName);
        },

        /**
         * Create a new entry in a world book.
         * @param {string} bookName - World book name
         * @param {Object} [fields] - Initial field values (merged onto template)
         * @returns {Promise<Object|null>} The new entry object (with uid), or null on failure
         */
        async createWorldBookEntry(bookName, fields = {}) {
            requireActiveWriteTarget('createWorldBookEntry');
            const data = await loadWorldInfo(bookName);
            if (!data) throw new Error(`[CardApp] World book "${bookName}" not found`);
            const newEntry = createWorldInfoEntry(bookName, data);
            if (!newEntry) throw new Error(`[CardApp] Failed to create entry in "${bookName}"`);
            if (fields && typeof fields === 'object') {
                Object.assign(newEntry, fields);
            }
            await saveWorldInfo(bookName, data, true, { refreshEditor: true });
            return newEntry;
        },

        /**
         * Update a world book entry.
         * @param {string} bookName - World book name
         * @param {number} uid - Entry UID
         * @param {Object} patch - Fields to update (shallow merge)
         * @returns {Promise<void>}
         */
        async updateWorldBookEntry(bookName, uid, patch) {
            requireActiveWriteTarget('updateWorldBookEntry');
            const data = await loadWorldInfo(bookName);
            if (!data) throw new Error(`[CardApp] World book "${bookName}" not found`);
            const entry = data.entries?.[uid];
            if (!entry) throw new Error(`[CardApp] Entry UID ${uid} not found in "${bookName}"`);
            Object.assign(entry, patch);
            // Prevent uid from being overwritten
            entry.uid = uid;
            await saveWorldInfo(bookName, data, true, { refreshEditor: true });
        },

        /**
         * Delete a world book entry.
         * @param {string} bookName - World book name
         * @param {number} uid - Entry UID
         * @returns {Promise<void>}
         */
        async deleteWorldBookEntry(bookName, uid) {
            requireActiveWriteTarget('deleteWorldBookEntry');
            const data = await loadWorldInfo(bookName);
            if (!data) throw new Error(`[CardApp] World book "${bookName}" not found`);
            await deleteWorldInfoEntry(data, uid, { silent: true });
            await saveWorldInfo(bookName, data, true, { refreshEditor: true });
        },

        /**
         * Replace ALL entries in a world book with a fresh set. Destructive:
         * existing entries are wiped and replaced; uids are reassigned by the
         * system, so any references the caller held to old uids become invalid.
         * Top-level book metadata (`name`, `display_index`, etc.) is preserved.
         *
         * Use this for the "regenerate dynamic entries from a variable object"
         * pattern — pass the full target set on each call. Caller-supplied
         * `uid` fields are ignored on purpose (force fresh assignment to keep
         * uid space clean).
         *
         * @param {string} bookName - World book name
         * @param {Array<object>} entries - Partial entry fields (no uid). Any
         *   subset of `newWorldInfoEntryDefinition` keys; missing fields fall
         *   back to template defaults.
         * @returns {Promise<Array<object>>} the entries actually written, with
         *   their newly-assigned uids
         */
        async replaceWorldBookEntries(bookName, entries) {
            requireActiveWriteTarget('replaceWorldBookEntries');
            return await getContext().replaceWorldBookEntries(bookName, entries, { refreshEditor: true });
        },

        // ==================== Regex Scripts ====================

        /**
         * List regex scripts in the requested scope (read-only across both
         * scopes).
         *
         * - `'character'` reads `character.data.extensions.regex_scripts` for
         *   the active card (card-level scripts that travel with the
         *   character file).
         * - `'global'` reads `extension_settings.regex` (user-level scripts
         *   active for every chat regardless of character). Exposed read-only
         *   so a CardApp can inspect what's already in effect (e.g. avoid
         *   duplicating a rule the user already has globally) — ctx never
         *   *writes* to global state.
         *
         * Returns normalized script records — each one has at least `id`,
         * `scriptName`, `findRegex`, `replaceString`, `placement` (number[]),
         * plus the boolean gating fields (`disabled`, `markdownOnly`,
         * `promptOnly`, `runOnEdit`) and `pluginLanes` (array of `'request'`
         * and/or `'reply'`). Empty array if nothing is stored at that scope.
         *
         * @param {'character'|'global'} [scope='character']
         * @returns {Array<object>}
         */
        getRegexScripts(scope = 'character') {
            const { SCRIPT_TYPES, getScriptsByType, normalizePluginScriptRecord } = getRegexApi();
            const scriptType = regexScopeToScriptType(scope);
            if (scriptType === SCRIPT_TYPES.SCOPED) {
                const bound = resolveBoundCharacter();
                if (!bound) return [];
                return getScriptsByType(scriptType, { target: { scriptType, characterId: bound.characterId, character: bound.character, avatar: bound.avatar } }).map(normalizePluginScriptRecord);
            }
            return getScriptsByType(scriptType).map(normalizePluginScriptRecord);
        },

        /**
         * Create a new card-level regex script.
         *
         * Always writes to `character.data.extensions.regex_scripts` (via
         * Luker's `writeExtensionField`) — ctx intentionally has no path to
         * mutate the user's global regex list (`extension_settings.regex`),
         * matching the same character-scoped boundary applied to the
         * orchestrator and memory-graph overrides. To create a global
         * regex script, the user goes through the Regex extension's own UI
         * (or any tool the user explicitly invokes outside CardApp init).
         *
         * Pass any subset of script fields in `fields` — anything omitted
         * falls back to safe defaults.
         *
         * Field defaults:
         * - `id`: auto-generated UUID (any caller-supplied id is ignored)
         * - `scriptName`/`findRegex`/`replaceString`: empty string
         * - `trimStrings`: []
         * - `placement`: [] (the script will not fire on a message type
         *   until at least one placement is set, unless it has the reply
         *   plugin lane — see Luker's `regex_placement` enum:
         *   1=USER_INPUT, 2=AI_OUTPUT, 3=SLASH_COMMAND, 5=WORLD_INFO,
         *   6=REASONING)
         * - `disabled`/`markdownOnly`/`promptOnly`/`runOnEdit`: false
         * - `pluginLanes`: [] (select `'request'` for plugin request text,
         *   `'reply'` for the assistant text a plugin request returns)
         * - `substituteRegex`: 0 (NONE; 1=RAW macro substitution, 2=ESCAPED)
         * - `minDepth`/`maxDepth`: null (no depth gate)
         *
         * @param {object} [fields] - Field overrides merged on top of defaults
         * @returns {Promise<object>} The created script (with assigned id)
         */
        async createRegexScript(fields = {}) {
            const { SCRIPT_TYPES, getScriptsByType, omitLegacyPluginScope, saveScriptsByType } = getRegexApi();
            const scriptType = SCRIPT_TYPES.SCOPED;
            const bound = requireActiveWriteTarget('createRegexScript');
            const scopedOpts = { target: { scriptType, characterId: bound.characterId, character: bound.character, avatar: bound.avatar } };
            const current = getScriptsByType(scriptType, scopedOpts);
            const source = (fields && typeof fields === 'object') ? fields : {};
            const { id: _ignoredId, ...userFields } = omitLegacyPluginScope(source);
            const newScript = {
                scriptName: '',
                findRegex: '',
                replaceString: '',
                trimStrings: [],
                placement: [],
                disabled: false,
                markdownOnly: false,
                promptOnly: false,
                pluginLanes: [],
                runOnEdit: false,
                substituteRegex: 0,
                minDepth: null,
                maxDepth: null,
                ...userFields,
                id: uuidv4(),
            };
            const next = [...current, newScript];
            await saveScriptsByType(next, scriptType, scopedOpts);
            return newScript;
        },

        /**
         * Patch an existing card-level regex script by id. The patch is
         * shallow-merged onto the stored record; the id is preserved even
         * if the patch tries to overwrite it. Throws if no script with
         * that id exists on this character. Always character-scoped — see
         * {@link createRegexScript} for why ctx never writes global regex.
         *
         * @param {string} id - Script id (UUID)
         * @param {object} patch - Fields to merge
         * @returns {Promise<object>} The updated script
         */
        async updateRegexScript(id, patch) {
            const { SCRIPT_TYPES, getScriptsByType, omitLegacyPluginScope, normalizePluginScriptRecord, saveScriptsByType } = getRegexApi();
            const scriptType = SCRIPT_TYPES.SCOPED;
            const bound = requireActiveWriteTarget('updateRegexScript');
            const scopedOpts = { target: { scriptType, characterId: bound.characterId, character: bound.character, avatar: bound.avatar } };
            const idStr = String(id || '').trim();
            if (!idStr) throw new Error('[CardApp] updateRegexScript requires a script id');
            const current = getScriptsByType(scriptType, scopedOpts);
            const idx = current.findIndex((s) => String(s?.id || '') === idStr);
            if (idx < 0) throw new Error(`[CardApp] Regex script "${idStr}" not found on this character`);
            const safePatch = (patch && typeof patch === 'object') ? omitLegacyPluginScope(patch) : {};
            const updated = { ...normalizePluginScriptRecord(current[idx]), ...safePatch, id: idStr };
            const next = current.slice();
            next[idx] = updated;
            await saveScriptsByType(next, scriptType, scopedOpts);
            return normalizePluginScriptRecord(updated);
        },

        /**
         * Remove a card-level regex script by id. Throws if no script with
         * that id exists on this character (so typos don't silently
         * no-op). Always character-scoped.
         *
         * @param {string} id
         * @returns {Promise<void>}
         */
        async deleteRegexScript(id) {
            const { SCRIPT_TYPES, getScriptsByType, saveScriptsByType } = getRegexApi();
            const scriptType = SCRIPT_TYPES.SCOPED;
            const bound = requireActiveWriteTarget('deleteRegexScript');
            const scopedOpts = { target: { scriptType, characterId: bound.characterId, character: bound.character, avatar: bound.avatar } };
            const idStr = String(id || '').trim();
            if (!idStr) throw new Error('[CardApp] deleteRegexScript requires a script id');
            const current = getScriptsByType(scriptType, scopedOpts);
            const next = current.filter((s) => String(s?.id || '') !== idStr);
            if (next.length === current.length) {
                throw new Error(`[CardApp] Regex script "${idStr}" not found on this character`);
            }
            await saveScriptsByType(next, scriptType, scopedOpts);
        },

        regex: Object.freeze({
            isScopedAllowed: () => {
                const avatar = resolveBoundCharacter()?.avatar || '';
                if (!avatar) return false;
                return getRegexApi().isScopedAllowed(avatar);
            },
            setScopedAllowed: (allowed) => {
                const { avatar } = requireActiveWriteTarget('setScopedAllowed');
                return getRegexApi().setScopedAllowed(avatar, Boolean(allowed));
            },
            isPresetAllowed: (...args) => getRegexApi().isPresetAllowed(...args),
            setPresetAllowed: (...args) => {
                if (disposed) {
                    throw new Error('[CardApp] Cannot setPresetAllowed after CardApp was disposed');
                }
                return getRegexApi().setPresetAllowed(...args);
            },
            isScriptPaused: (...args) => getRegexApi().isScriptPaused(...args),
            testScript: (...args) => getRegexApi().testScript(...args),
        }),

        aiBridge: Object.freeze({
            getTabId: () => (getContext?.() || __ctx)?.aiBridge?.getTabId?.() ?? '',
            isConnected: () => Boolean((getContext?.() || __ctx)?.aiBridge?.isConnected?.()),
            flushPendingWrites: () => (getContext?.() || __ctx)?.aiBridge?.flushPendingWrites?.(),
            connect: () => (getContext?.() || __ctx)?.aiBridge?.connect?.(),
        }),

        // ==================== Orchestrator (per-character preset) ====================

        /**
         * Get the orchestrator preset state for the active character.
         * Returns a `{ mode, enabled }` view per active mode (or `null`
         * when no per-character preset library exists for that mode);
         * `enabled` reports whether the card's active slot is non-empty
         * (single-scope model — a non-empty slot means the card's preset
         * runs). Always character-scoped — never reads the global
         * `extension_settings.orchestrator`. The full per-mode preset
         * payload is read separately through the preset-library
         * accessors.
         *
         * @returns {object|null}
         */
        getOrchestratorOverride() {
            const lukerCtx = getContext();
            const avatar = resolveBoundCharacter(lukerCtx)?.avatar || '';
            if (!avatar) return null;
            const orch = requireExtensionApi('orchestrator');
            const savedMode = orch.getCharacterSavedExecutionModeByAvatar(lukerCtx, avatar);
            if (!savedMode) return null;
            return {
                mode: savedMode,
                enabled: orch.getRuntimePresetScope(lukerCtx, avatar, savedMode) === 'character',
            };
        },

        /**
         * Switch which preset runs for the saved execution mode.
         * Single-scope model: pass the card preset id to activate, or
         * `''` to fall back to the global active preset (the card's
         * preset library is preserved either way). Always
         * character-scoped.
         *
         * The mode must already have a preset library on the card
         * (otherwise there is nothing to switch between). Use the
         * orchestrator editor to populate it first.
         *
         * @param {{presetId:string}} options card preset id, or '' for global
         * @returns {Promise<boolean>} true when the card was switched and saved
         */
        async setOrchestratorOverride(options) {
            if (!options || typeof options !== 'object' || typeof options.presetId !== 'string') {
                throw new Error('[CardApp] setOrchestratorOverride requires { presetId: string }');
            }
            const { lukerCtx, avatar } = requireActiveWriteTarget('set orchestrator override');
            if (!avatar) throw new Error('[CardApp] No active character');
            const orch = requireExtensionApi('orchestrator');
            const result = await orch.setCharacterActivePresetForSavedMode(
                lukerCtx,
                extension_settings?.orchestrator,
                avatar,
                options.presetId,
            );
            if (result.reason === 'character_not_found') throw new Error('[CardApp] Character not found in context');
            return result.ok;
        },

        /**
         * Remove the orchestrator override from the active character card
         * so it falls back to global orchestrator settings. Wipes every
         * mode's preset library, active-preset id, enabled flag, and
         * the saved-mode pin. Always character-scoped.
         * @returns {Promise<boolean>} true on success
         */
        async clearOrchestratorOverride() {
            const { lukerCtx, avatar } = requireActiveWriteTarget('clear orchestrator override');
            if (!avatar) throw new Error('[CardApp] No active character');
            const orch = requireExtensionApi('orchestrator');
            const characterIndex = orch.getCharacterIndexByAvatar(lukerCtx, avatar);
            if (characterIndex < 0) throw new Error('[CardApp] Character not found in context');
            const previous = orch.getCharacterExtensionDataByAvatar(lukerCtx, avatar);
            const nextPayload = { ...previous };
            delete nextPayload.override;
            delete nextPayload.presetLibraries;
            delete nextPayload.activePresetIds;
            delete nextPayload.overrideEnabled;
            // If nothing else is left on the orchestrator blob, pass null
            // so persistOrchestratorCharacterExtension removes the whole
            // key server-side instead of leaving an empty {} behind.
            const finalPayload = Object.keys(nextPayload).length === 0 ? null : nextPayload;
            const ok = await orch.persistOrchestratorCharacterExtension(lukerCtx, characterIndex, finalPayload);
            if (ok) {
                orch.applyCharacterExecutionModeForAvatar(lukerCtx, extension_settings?.orchestrator, avatar);
            }
            return ok;
        },

        // ==================== Memory Graph (per-character override) ====================

        /**
         * Get the memory-graph configuration that will be in effect for this
         * character: the node-type schema (with character override applied
         * if present) and the advanced settings (global merged with the
         * character override). The `scope` field on each block reports
         * whether the value originated from a character-bound override
         * (`'character'`) or fell back to the global config (`'global'`).
         *
         * Always character-scoped — this returns the EFFECTIVE config for
         * the active card, never mutates the global memory-graph settings.
         *
         * @returns {{
         *   schema: { scope: 'global'|'character', hasOverride: boolean, schema: any[] },
         *   advanced: { scope: 'global'|'character', hasOverride: boolean, settings: object }
         * }}
         */
        getMemoryGraphSchema() {
            const lukerCtx = getContext();
            const bound = resolveBoundCharacter(lukerCtx);
            const scopedCtx = bound ? { ...lukerCtx, characterId: bound.characterId } : lukerCtx;
            const mg = requireExtensionApi('memory-graph');
            const schemaInfo = mg.getSchemaScopeInfo(scopedCtx);
            const advancedInfo = mg.getAdvancedScopeInfo(scopedCtx);
            return {
                schema: {
                    scope: schemaInfo.scope,
                    hasOverride: !!schemaInfo.hasOverride,
                    schema: schemaInfo.schema,
                },
                advanced: {
                    scope: advancedInfo.scope,
                    hasOverride: !!advancedInfo.hasOverride,
                    settings: advancedInfo.settings,
                },
            };
        },

        /**
         * Set or clear the memory-graph node-type schema override on the
         * active character card. Pass `null` to remove the override and
         * fall back to the global schema. The schema is sanitized through
         * memory-graph's `normalizeNodeTypeSchema` before write.
         * Always character-scoped — never touches the global schema.
         *
         * @param {Array|null} schema - Node-type descriptor array, or null to clear
         * @returns {Promise<boolean>}
         */
        async setMemoryGraphSchema(schema) {
            const { lukerCtx, avatar } = requireActiveWriteTarget('set memory graph schema');
            if (!avatar) throw new Error('[CardApp] No active character');
            const mg = requireExtensionApi('memory-graph');
            if (schema === null || schema === undefined) {
                return await mg.removeCharacterSchemaOverride(lukerCtx, avatar);
            }
            return await mg.persistCharacterSchemaOverride(lukerCtx, avatar, schema);
        },

        /**
         * Set or clear the memory-graph advanced-settings override on the
         * active character card. Pass `null` to remove the override and
         * fall back to global advanced settings. The patch is normalized
         * through memory-graph's `normalizeAdvancedSettings` before write.
         * Always character-scoped — never touches the global advanced
         * settings.
         *
         * @param {object|null} advanced - Advanced settings patch, or null to clear
         * @returns {Promise<boolean>}
         */
        async setMemoryGraphAdvanced(advanced) {
            const { lukerCtx, avatar } = requireActiveWriteTarget('set memory graph advanced settings');
            if (!avatar) throw new Error('[CardApp] No active character');
            const mg = requireExtensionApi('memory-graph');
            if (advanced === null || advanced === undefined) {
                return await mg.removeCharacterAdvancedOverride(lukerCtx, avatar);
            }
            return await mg.persistCharacterAdvancedOverride(lukerCtx, avatar, advanced);
        },

        // ==================== Rendering ====================

        /**
         * Render raw text through SillyTavern's formatting pipeline (markdown,
         * macro substitution, sanitization). Returns the html string
         * directly so callers can `el.innerHTML = ctx.renderText(...)`
         * without awaiting.
         *
         * Historically this was async and returned `{html}`. Both call shapes
         * are supported by returning a String subclass that carries an `.html`
         * property and is thenable:
         *
         *   el.innerHTML = ctx.renderText(x)          // sync, coerces to html
         *   el.innerHTML = (await ctx.renderText(x)).html   // awaited, `.html` read
         *   `${await ctx.renderText(x)}`              // awaited, coerces to html
         *
         * The thenable resolves to a wrapper that still carries `.html` but is
         * NOT itself thenable — resolving to the original wrapper would make
         * the promise chain try to unwrap it forever.
         * @param {string} rawText
         * @param {number} [messageId=-1]
         * @returns {string} html
         */
        renderText(rawText, messageId = -1) {
            // Strip reasoning prefix/suffix (auto-parse mode) so CardApp messages
            // mirror what the main chat shows — otherwise <thought>…</thought>
            // and similar reasoning blocks leak into the rendered body.
            const cleaned = removeReasoningFromString(String(rawText ?? ''));
            const html = messageFormatting(cleaned, '', false, false, messageId, {}, false);
            // `html` property for `(await x).html`; `then` for `await x`.
            // The settled wrapper deliberately has no `then` so awaiting twice
            // is stable and `await`ing the resolved value can't loop.
            const settled = new String(html);
            Object.defineProperty(settled, 'html', { value: html, enumerable: false });
            const result = new String(html);
            Object.defineProperty(result, 'html', { value: html, enumerable: false });
            Object.defineProperty(result, 'then', {
                value: (resolve) => resolve(settled),
                enumerable: false,
            });
            return result;
        },

        /**
         * Synchronous alias for renderText that returns a plain html string.
         * Use this when you want to avoid the String-wrapper compatibility
         * shim above (e.g. when the `.html` and thenable properties confuse
         * type checkers or downstream consumers).
         * @param {string} rawText
         * @param {number} [messageId=-1]
         * @returns {string} html
         */
        renderTextSync(rawText, messageId = -1) {
            const cleaned = removeReasoningFromString(String(rawText ?? ''));
            return messageFormatting(cleaned, '', false, false, messageId, {}, false);
        },
    };

    /**
     * Dispose all tracked resources.
     * Called internally when the CardApp is deactivated.
     */
    ctx._dispose = function () {
        disposed = true;
        // Run user-registered dispose callbacks (snapshot so self-unregistering callbacks don't skip siblings)
        for (const fn of [...disposeCallbacks]) {
            try {
                fn();
            } catch (err) {
                console.error('[CardApp] Dispose callback error:', err);
            }
        }

        // Clear all tracked intervals
        for (const id of intervals) {
            globalThis.clearInterval(id);
        }

        // Clear all tracked timeouts
        for (const id of timeouts) {
            globalThis.clearTimeout(id);
        }

        // Remove all tracked event listeners
        for (const { target, event, handler, options } of eventListeners) {
            try {
                target.removeEventListener(event, handler, options);
            } catch (err) {
                console.error('[CardApp] Failed to remove event listener:', err);
            }
        }

        // Clear arrays
        intervals.length = 0;
        timeouts.length = 0;
        eventListeners.length = 0;
        disposeCallbacks.length = 0;
        renderer = null;
    };

    return ctx;
}
