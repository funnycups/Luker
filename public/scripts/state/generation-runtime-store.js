/**
 * Creates an empty world-info prompt snapshot record.
 * @returns {{ chatId: string, worldInfoBeforeEntries: any[], worldInfoAfterEntries: any[] }}
 */
export function createEmptyWorldInfoPromptSnapshot() {
    return {
        chatId: '',
        worldInfoBeforeEntries: [],
        worldInfoAfterEntries: [],
    };
}

/** @type {any} */
export let deliveryClient = null;
/** @type {any} */
export let streamingProcessor = null;
/** @type {AbortController} */
export let abortStatusCheck = new AbortController();
/** @type {string} */
export let online_status = 'no_connection';
/** @type {boolean} */
export let is_send_press = false;
/** @type {number} */
export let amount_gen = 80;
/** @type {number} */
export let max_context = 2048;
/** @type {Record<string, any>} */
export let extension_prompts = {};
/** @type {string|undefined} */
export let main_api;

/** @type {boolean} */
export let is_group_generating = false;
/** @type {Date} */
export let generation_started = new Date();
/** @type {boolean} */
export let isSendTextareaComposing = false;
/** @type {string|null} */
export let pendingUserInputText = null;
/** @type {{ chatId: string, worldInfoBeforeEntries: any[], worldInfoAfterEntries: any[] }} */
export let activeWorldInfoPromptSnapshot = createEmptyWorldInfoPromptSnapshot();
/** @type {AbortController} */
export let abortController = new AbortController();
/** @type {AbortController|null} */
export let quietAbortController = null;
/** @type {string} */
export let kobold_horde_model = '';
/** @type {string} */
export let activeGenerationTypeForStopButton = '';
/** @type {number} */
export let autoContinueOnTruncatedCount = 0;

/** @type {Set<() => void>} */
const generationSettledListeners = new Set();

/**
 * Returns whether direct send generation, group generation, and active streaming processor have all settled.
 * @returns {boolean}
 */
export function isGenerationRuntimeSettled() {
    return !is_send_press && !is_group_generating && !streamingProcessor;
}

function notifyIfGenerationRuntimeSettled(wasSettled) {
    if (wasSettled || !isGenerationRuntimeSettled() || generationSettledListeners.size === 0) {
        return;
    }
    for (const listener of [...generationSettledListeners]) {
        try {
            listener();
        } catch (err) {
            console.error('[generation-runtime-store] Generation settled listener failed:', err);
        }
    }
}

/**
 * Subscribes to transitions where `is_send_press`, `is_group_generating`, and
 * `streamingProcessor` all settle to idle (`!is_send_press && !is_group_generating && !streamingProcessor`).
 *
 * @param {() => void} listener
 * @returns {() => void} Unsubscribe callback.
 */
export function onGenerationRuntimeSettled(listener) {
    if (typeof listener !== 'function') {
        throw new TypeError('onGenerationRuntimeSettled: listener must be a function');
    }
    generationSettledListeners.add(listener);
    return () => {
        generationSettledListeners.delete(listener);
    };
}

/**
 * @param {any} client
 * @returns {any}
 */
export function setDeliveryClient(client) {
    deliveryClient = client ?? null;
    return deliveryClient;
}

/**
 * @param {any} processor
 * @returns {any}
 */
export function setStreamingProcessor(processor) {
    const wasSettled = isGenerationRuntimeSettled();
    streamingProcessor = processor;
    notifyIfGenerationRuntimeSettled(wasSettled);
    return streamingProcessor;
}

/**
 * @param {AbortController} controller
 * @returns {AbortController}
 */
export function setAbortStatusCheck(controller) {
    abortStatusCheck = controller;
    return abortStatusCheck;
}

/**
 * Replaces `abortStatusCheck` with a fresh `AbortController`.
 * @returns {AbortController}
 */
export function resetAbortStatusCheck() {
    abortStatusCheck = new AbortController();
    return abortStatusCheck;
}

/**
 * @param {string} status
 * @returns {string}
 */
export function setOnlineStatusValue(status) {
    online_status = status;
    return online_status;
}

/**
 * @param {boolean} flag
 * @returns {boolean}
 */
export function setIsSendPress(flag) {
    const wasSettled = isGenerationRuntimeSettled();
    is_send_press = Boolean(flag);
    notifyIfGenerationRuntimeSettled(wasSettled);
    return is_send_press;
}

/**
 * @param {boolean} flag
 * @returns {boolean}
 */
export function setIsGroupGenerating(flag) {
    const wasSettled = isGenerationRuntimeSettled();
    is_group_generating = Boolean(flag);
    notifyIfGenerationRuntimeSettled(wasSettled);
    return is_group_generating;
}

/**
 * Returns whether either direct chat send generation or group generation is active.
 * @returns {boolean}
 */
export function isGenerationInFlight() {
    return Boolean(is_send_press || is_group_generating);
}

/**
 * @param {number} amount
 * @returns {number}
 */
export function setAmountGen(amount) {
    amount_gen = amount;
    return amount_gen;
}

/**
 * @param {number} contextTokens
 * @returns {number}
 */
export function setMaxContext(contextTokens) {
    max_context = contextTokens;
    return max_context;
}

/**
 * Replaces the live `extension_prompts` dictionary binding.
 * @param {Record<string, any>} nextPrompts
 * @returns {Record<string, any>}
 */
export function setExtensionPrompts(nextPrompts) {
    extension_prompts = nextPrompts;
    return extension_prompts;
}

/**
 * Sets a single prompt entry on the live `extension_prompts` dictionary.
 * @param {string} key
 * @param {any} entry
 * @returns {any}
 */
export function setExtensionPromptValue(key, entry) {
    extension_prompts[key] = entry;
    return entry;
}

/**
 * Deletes a single prompt entry from `extension_prompts`.
 * @param {string} key
 * @returns {boolean}
 */
export function deleteExtensionPromptValue(key) {
    return delete extension_prompts[key];
}

/**
 * @param {string|undefined} api
 * @returns {string|undefined}
 */
export function setMainApi(api) {
    main_api = api;
    return main_api;
}

/**
 * @param {Date} startedAt
 * @returns {Date}
 */
export function setGenerationStarted(startedAt) {
    generation_started = startedAt;
    return generation_started;
}

/**
 * @param {boolean} composing
 * @returns {boolean}
 */
export function setIsSendTextareaComposing(composing) {
    isSendTextareaComposing = Boolean(composing);
    return isSendTextareaComposing;
}

/**
 * @param {string|null} text
 * @returns {string|null}
 */
export function setPendingUserInputText(text) {
    pendingUserInputText = text;
    return pendingUserInputText;
}

/**
 * @param {{ chatId: string, worldInfoBeforeEntries: any[], worldInfoAfterEntries: any[] }} snapshot
 * @returns {{ chatId: string, worldInfoBeforeEntries: any[], worldInfoAfterEntries: any[] }}
 */
export function setActiveWorldInfoPromptSnapshot(snapshot) {
    activeWorldInfoPromptSnapshot = snapshot;
    return activeWorldInfoPromptSnapshot;
}

/**
 * @returns {{ chatId: string, worldInfoBeforeEntries: any[], worldInfoAfterEntries: any[] }}
 */
export function resetActiveWorldInfoPromptSnapshot() {
    activeWorldInfoPromptSnapshot = createEmptyWorldInfoPromptSnapshot();
    return activeWorldInfoPromptSnapshot;
}

/**
 * @param {AbortController} controller
 * @returns {AbortController}
 */
export function setAbortController(controller) {
    abortController = controller;
    return abortController;
}

/**
 * Replaces `abortController` with a fresh `AbortController`.
 * @returns {AbortController}
 */
export function resetAbortController() {
    abortController = new AbortController();
    return abortController;
}

/**
 * @param {AbortController|null} controller
 * @returns {AbortController|null}
 */
export function setQuietAbortController(controller) {
    quietAbortController = controller;
    return quietAbortController;
}

/**
 * @param {string} modelName
 * @returns {string}
 */
export function setKoboldHordeModel(modelName) {
    kobold_horde_model = modelName;
    return kobold_horde_model;
}

/**
 * @param {string} generationType
 * @returns {string}
 */
export function setActiveGenerationTypeForStopButton(generationType) {
    activeGenerationTypeForStopButton = generationType;
    return activeGenerationTypeForStopButton;
}

/**
 * @param {number} count
 * @returns {number}
 */
export function setAutoContinueOnTruncatedCount(count) {
    autoContinueOnTruncatedCount = count;
    return autoContinueOnTruncatedCount;
}

/**
 * Resets all generation runtime bindings back to their initial boot defaults.
 */
export function resetGenerationRuntimeStore() {
    const wasSettled = isGenerationRuntimeSettled();
    deliveryClient = null;
    streamingProcessor = null;
    abortStatusCheck?.abort?.();
    abortStatusCheck = new AbortController();
    online_status = 'no_connection';
    is_send_press = false;
    amount_gen = 80;
    max_context = 2048;
    extension_prompts = {};
    main_api = undefined;
    is_group_generating = false;
    generation_started = new Date();
    isSendTextareaComposing = false;
    pendingUserInputText = null;
    activeWorldInfoPromptSnapshot = createEmptyWorldInfoPromptSnapshot();
    abortController?.abort?.();
    abortController = new AbortController();
    quietAbortController?.abort?.();
    quietAbortController = null;
    kobold_horde_model = '';
    activeGenerationTypeForStopButton = '';
    autoContinueOnTruncatedCount = 0;
    notifyIfGenerationRuntimeSettled(wasSettled);
}

export const generationRuntimeState = Object.freeze({
    get deliveryClient() { return deliveryClient; },
    set deliveryClient(value) { setDeliveryClient(value); },
    get streamingProcessor() { return streamingProcessor; },
    set streamingProcessor(value) { setStreamingProcessor(value); },
    get abortStatusCheck() { return abortStatusCheck; },
    set abortStatusCheck(value) { setAbortStatusCheck(value); },
    get online_status() { return online_status; },
    set online_status(value) { setOnlineStatusValue(value); },
    get is_send_press() { return is_send_press; },
    set is_send_press(value) { setIsSendPress(value); },
    get is_group_generating() { return is_group_generating; },
    set is_group_generating(value) { setIsGroupGenerating(value); },
    get amount_gen() { return amount_gen; },
    set amount_gen(value) { setAmountGen(value); },
    get max_context() { return max_context; },
    set max_context(value) { setMaxContext(value); },
    get extension_prompts() { return extension_prompts; },
    set extension_prompts(value) { setExtensionPrompts(value); },
    get main_api() { return main_api; },
    set main_api(value) { setMainApi(value); },
    get generation_started() { return generation_started; },
    set generation_started(value) { setGenerationStarted(value); },
    get isSendTextareaComposing() { return isSendTextareaComposing; },
    set isSendTextareaComposing(value) { setIsSendTextareaComposing(value); },
    get pendingUserInputText() { return pendingUserInputText; },
    set pendingUserInputText(value) { setPendingUserInputText(value); },
    get activeWorldInfoPromptSnapshot() { return activeWorldInfoPromptSnapshot; },
    set activeWorldInfoPromptSnapshot(value) { setActiveWorldInfoPromptSnapshot(value); },
    get abortController() { return abortController; },
    set abortController(value) { setAbortController(value); },
    get quietAbortController() { return quietAbortController; },
    set quietAbortController(value) { setQuietAbortController(value); },
    get kobold_horde_model() { return kobold_horde_model; },
    set kobold_horde_model(value) { setKoboldHordeModel(value); },
    get activeGenerationTypeForStopButton() { return activeGenerationTypeForStopButton; },
    set activeGenerationTypeForStopButton(value) { setActiveGenerationTypeForStopButton(value); },
    get autoContinueOnTruncatedCount() { return autoContinueOnTruncatedCount; },
    set autoContinueOnTruncatedCount(value) { setAutoContinueOnTruncatedCount(value); },
});
