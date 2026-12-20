// SPDX-License-Identifier: AGPL-3.0-or-later

import { isPlainObject } from '../lib/chat-integrity-recovery.js';
import {
    buildObjectPatchOperations,
    diffSerializedSettingsWithWorker,
    getActiveObjectPatchWorker,
    registerObjectPatchWorkerResetListener,
} from '../lib/object-patch-worker.js';
import {
    createLiveSettingsDeltaController,
    createSettingsSaveCoordinator,
    createSettingsSnapshotStore,
    persistFirstRunCompletion,
} from '../lib/settings-save-coordinator.js';
import { BACKGROUND_PRELOAD_CONCURRENCY, BULK_RESOURCE_READ_CONCURRENCY } from '../util/concurrent-map.js';
import { applyCommittedSnapshotOperations } from '../util/fast-json-patch.js';
import { listHydratedIndexedPresetNames, listHydratedOrderedPresetNames } from '../util/preset-hydration.js';
import { shouldUseSettingsPatch } from '../util/settings-patch-threshold.js';
import { syncLukerSelect } from '../lens-shared/select.js';
import {
    active_character,
    active_group,
    name1,
    setActiveCharacterValue,
    setActiveGroupValue,
    setName1,
    setSwipesEnabled,
    swipes,
} from '../state/chat-session-store.js';
import {
    amount_gen,
    main_api,
    max_context,
    setAmountGen,
    setMainApi,
    setMaxContext,
} from '../state/generation-runtime-store.js';
import {
    firstRun,
    firstRunAtBootCaptured,
    setFirstRun,
    setFirstRunAtBoot,
    setFirstRunAtBootCaptured,
    setFirstRunOnboardingPromise,
    setSelectedButton,
    setSettingsReady,
    setSettingsValue,
    setUserControlsReady,
    settings,
    settingsReady,
} from '../state/ui-shell-store.js';

export const SETTINGS_GET_ENDPOINT = '/api/settings/get';
export const TEMPLATE_API_IDS = Object.freeze(['context', 'instruct', 'sysprompt', 'reasoning']);

/**
 * Checks whether a fetch invocation targets same-origin `POST /api/settings/get`.
 * @param {RequestInfo | URL} input Fetch request target.
 * @param {RequestInit} [init] Optional fetch init object.
 * @param {string} [origin] Origin to compare against; defaults to current window/location origin.
 * @returns {boolean} True when the request is a same-origin `POST /api/settings/get`.
 */
export function isSettingsGetRequest(
    input,
    init = {},
    origin = globalThis.window?.location?.origin ?? globalThis.location?.origin,
) {
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : null;
    const method = String(init?.method ?? request?.method ?? 'GET').toUpperCase();
    if (method !== 'POST' || !origin) {
        return false;
    }

    try {
        const requestUrl = request?.url ?? String(input);
        const url = new URL(requestUrl, origin);
        return url.origin === origin && url.pathname === SETTINGS_GET_ENDPOINT;
    } catch {
        return false;
    }
}

/**
 * Normalizes save options for `saveSettings`, applying an optional one-shot
 * async-diff override.
 * @param {object | null} [options] Caller-supplied save options.
 * @param {{ forceAsyncDiff?: boolean }} [state] Optional override flags.
 * @returns {{ onSaved: Function | undefined, asyncDiff: boolean, directSave: boolean }}
 */
export function normalizeSettingsSaveOptions(options = null, { forceAsyncDiff = false } = {}) {
    return {
        onSaved: options?.onSaved,
        asyncDiff: forceAsyncDiff ? true : (options?.asyncDiff !== false && options?.diffMode !== 'sync'),
        directSave: options?.directSave === true,
    };
}

/**
 * Creates the settings bootstrap, full-settings hydration, snapshot,
 * delta-reconciliation, and save orchestration controller.
 * @param {object} host Live state accessors and UI/loader callbacks supplied by the host module.
 */
export function createSettingsBootstrapController(host) {
    const {
        loadSettingsEnvelope,
        loadPresetResources,
        presetApiIds,
        hydrateKoboldPresetData,
        hydrateNovelPresetData,
        hydrateTextGenPresetData,
        hydrateOpenAIPresetData,
        getPresetCollections,
        ensureAllContextPresetsHydrated,
        ensureAllInstructPresetsHydrated,
        ensureAllSystemPromptsHydrated,
        ensureAllReasoningTemplatesHydrated,
        ensureOpenAIPresetHydrated,
        ensureKoboldPresetHydrated,
        ensureNovelPresetHydrated,
        ensureTextGenPresetHydrated,
        getMirrors,
        getPrefixMirrors,
        getExtraRawSettingsFields,
        getSelectedWorldInfo,
        getWorldInfo,
        getRequestHeaders,
        saveSettingsDebounced,
        isTempResponseLengthCustomized,
        restoreTempResponseLength,
        captureCharacterBoundSettingsSave,
        compressRequest,
        eventSource,
        event_types,
        toastr,
        t,
        setFrontendConsoleDebugLoggingEnabled,
        setUserControls,
        syncUpdateCenterControls,
        setRequestCompressionConfig,
        refreshSwipeButtons,
        loadKoboldSettings,
        loadNovelSettings,
        loadTextGenSettings,
        loadOpenAISettings,
        loadHordeSettings,
        loadPowerUserSettings,
        applyPowerUserSettings,
        loadTagsSettings,
        loadBackgroundSettings,
        loadProxyPresets,
        changeMainAPI,
        initUserAvatar,
        setPersonaDescription,
        setWorldInfoSettings,
        initMacros,
        initVariableOpLog,
        initVarOpsPanelHandler,
        primeExtensionSettings,
        isLoaderVisible,
        hideLoader,
        doOnboarding,
        validateDisabledSamplers,
    } = host;

    const settingsSnapshotStore = createSettingsSnapshotStore();
    registerObjectPatchWorkerResetListener(() => settingsSnapshotStore.markWorkerReset());

    let settingsSaveBlockedForImport = false;
    let forceAsyncDiffForNextSettingsSave = false;
    let forceAsyncDiffForNextSettingsSaveTimer = null;
    const loadedPresetApis = new Set();
    const presetApiPreloadPromises = new Map();
    let initialStartupReady = false;
    let settingsGetRequestInterceptorInstalled = false;
    let settingsReadPublication = 0;
    let persistedSettingsSynced = false;
    let primedCharacters = null;

    function reloadLoop(error) {
        const storage = globalThis.sessionStorage;
        // downstream-limit(protocol): caps automatic page reload retries per tab session so persistent /api/settings/get failures cannot trap browser in an infinite navigation loop
        const MAX_RELOADS = 5;
        let reloads = Number(storage?.getItem('reloads') || 0);
        if (reloads < MAX_RELOADS) {
            reloads++;
            storage?.setItem('reloads', String(reloads));
            globalThis.window?.location?.reload?.();
            return;
        }
        console.error(`Settings bootstrap failed after ${reloads} reload attempts:`, error);
        (toastr ?? globalThis.toastr)?.error?.(t`Settings could not be loaded after multiple attempts. Please try again later.`);
    }

    async function loadSettingsEnvelopeOnFreshSnapshot({ bootstrap = false, signal = undefined, isOverlapped = null } = {}) {
        try {
            return await loadSettingsEnvelope({ bootstrap, signal });
        } catch (error) {
            if (error?.code !== 'read_conflict' || isOverlapped?.()) {
                throw error;
            }
            return await loadSettingsEnvelope({ bootstrap, signal });
        }
    }

    function installSettingsGetRequestInterceptor() {
        if (settingsGetRequestInterceptorInstalled) {
            return;
        }

        const targetWindow = globalThis.window;
        const baseFetch = targetWindow.fetch.bind(targetWindow);
        targetWindow.fetch = async function settingsGetRequestInterceptor(input, init) {
            if (!isSettingsGetRequest(input, init, targetWindow.location?.origin)) {
                return await baseFetch(input, init);
            }

            const request = typeof Request !== 'undefined' && input instanceof Request ? input : null;
            const signal = init?.signal ?? request?.signal;
            try {
                const envelope = await loadSettingsEnvelopeOnFreshSnapshot({ bootstrap: false, signal });
                return new Response(JSON.stringify(envelope), {
                    headers: { 'Content-Type': 'application/json; charset=utf-8' },
                    status: 200,
                    statusText: 'OK',
                });
            } catch (error) {
                if (error?.name === 'AbortError' || !Number.isInteger(error?.status)) {
                    throw error;
                }
                return new Response(JSON.stringify({
                    code: error.code || 'http_error',
                    detail: error.detail || error.message || '',
                }), {
                    headers: { 'Content-Type': 'application/json; charset=utf-8' },
                    status: error.status,
                });
            }
        };
        settingsGetRequestInterceptorInstalled = true;
    }

    async function fetchBootstrapSnapshot() {
        try {
            const response = await globalThis.fetch('/api/bootstrap', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({ includeSettings: false }),
                cache: 'no-cache',
            });

            if (!response.ok) {
                throw new Error(`Error getting bootstrap snapshot: ${response.status}`);
            }

            return await response.json();
        } catch (error) {
            console.warn('Initial bootstrap snapshot unavailable', error);
            return null;
        }
    }

    function hydrateFullSettingsPresetData(data, options = {}) {
        if (Object.prototype.hasOwnProperty.call(data, 'koboldai_settings')) {
            hydrateKoboldPresetData(data, options);
            loadedPresetApis.add('kobold');
        }
        if (Object.prototype.hasOwnProperty.call(data, 'novelai_settings')) {
            hydrateNovelPresetData(data, options);
            loadedPresetApis.add('novel');
        }
        if (Object.prototype.hasOwnProperty.call(data, 'textgenerationwebui_presets')) {
            hydrateTextGenPresetData(data, options);
            loadedPresetApis.add('textgenerationwebui');
        }
        if (Object.prototype.hasOwnProperty.call(data, 'openai_settings')) {
            hydrateOpenAIPresetData(data, options);
            loadedPresetApis.add('openai');
        }
    }

    function collectHydratedPresetNamesByApi() {
        const collections = getPresetCollections();
        return {
            novel: listHydratedIndexedPresetNames(collections.novelai_setting_names, collections.novelai_settings),
            openai: listHydratedIndexedPresetNames(collections.openai_setting_names, collections.openai_settings),
            textgenerationwebui: listHydratedOrderedPresetNames(collections.textgenerationwebui_preset_names, collections.textgenerationwebui_presets),
            kobold: listHydratedIndexedPresetNames(collections.koboldai_setting_names, collections.koboldai_settings),
        };
    }

    async function hydrateTemplateApi(apiId, { concurrency } = {}) {
        try {
            switch (apiId) {
                case 'context':
                    await ensureAllContextPresetsHydrated({ concurrency });
                    return true;
                case 'instruct':
                    await ensureAllInstructPresetsHydrated({ concurrency });
                    return true;
                case 'sysprompt':
                    await ensureAllSystemPromptsHydrated({ concurrency });
                    return true;
                case 'reasoning':
                    await ensureAllReasoningTemplatesHydrated({ concurrency });
                    return true;
                default:
                    return true;
            }
        } catch (error) {
            console.warn(`Deferred template preload failed for "${apiId}"`, error);
            return false;
        }
    }

    async function ensureActivePresetHydratedForApi(apiId) {
        if (!initialStartupReady) {
            return;
        }
        const mirrors = getMirrors();
        try {
            switch (apiId) {
                case 'openai':
                    if (mirrors.oai_settings.preset_settings_openai) {
                        await ensureOpenAIPresetHydrated(mirrors.oai_settings.preset_settings_openai);
                    }
                    break;
                case 'kobold':
                    if (mirrors.kai_settings.preset_settings && mirrors.kai_settings.preset_settings !== 'gui') {
                        await ensureKoboldPresetHydrated(mirrors.kai_settings.preset_settings);
                    }
                    break;
                case 'novel':
                    if (mirrors.nai_settings.preset_settings_novel) {
                        await ensureNovelPresetHydrated(mirrors.nai_settings.preset_settings_novel);
                    }
                    break;
                case 'textgenerationwebui':
                    if (mirrors.textgenerationwebui_settings.preset) {
                        await ensureTextGenPresetHydrated(mirrors.textgenerationwebui_settings.preset);
                    }
                    break;
                default:
                    break;
            }
        } catch (error) {
            console.error(`[script] Failed to hydrate active preset for "${apiId}":`, error);
        }
    }

    async function warmPreloadFullSettings({
        apiIds = presetApiIds,
        templateApis = [],
        concurrency = BACKGROUND_PRELOAD_CONCURRENCY,
    } = {}) {
        const requestedApis = Array.from(new Set(
            (Array.isArray(apiIds) ? apiIds : presetApiIds)
                .filter(apiId => presetApiIds.includes(apiId)),
        ));
        const requestedTemplates = Array.from(new Set(
            (Array.isArray(templateApis) ? templateApis : [])
                .filter(apiId => TEMPLATE_API_IDS.includes(apiId)),
        ));
        if (requestedApis.length === 0 && requestedTemplates.length === 0) {
            return true;
        }

        const templatePromises = requestedTemplates.map((apiId) => hydrateTemplateApi(apiId, { concurrency }));

        const inFlightPromises = new Set();
        const apisToLoad = [];
        for (const apiId of requestedApis) {
            if (loadedPresetApis.has(apiId)) {
                continue;
            }
            const existingPromise = presetApiPreloadPromises.get(apiId);
            if (existingPromise) {
                inFlightPromises.add(existingPromise);
                continue;
            }
            apisToLoad.push(apiId);
        }

        if (apisToLoad.length === 0) {
            if (inFlightPromises.size === 0 && templatePromises.length === 0) {
                return true;
            }
            const settled = await Promise.all([...inFlightPromises, ...templatePromises]);
            return settled.every(Boolean);
        }

        const batchPromise = (async () => {
            try {
                const skipNames = collectHydratedPresetNamesByApi();
                const data = await loadPresetResources({
                    apiIds: apisToLoad,
                    complete: true,
                    skipNames,
                    concurrency,
                });
                hydrateFullSettingsPresetData(data, { preserveExisting: true });
                return true;
            } catch (error) {
                console.warn('Deferred settings preload failed', error);
                return false;
            } finally {
                for (const apiId of apisToLoad) {
                    if (presetApiPreloadPromises.get(apiId) === batchPromise) {
                        presetApiPreloadPromises.delete(apiId);
                    }
                }
            }
        })();

        for (const apiId of apisToLoad) {
            presetApiPreloadPromises.set(apiId, batchPromise);
        }

        const settled = await Promise.all([...inFlightPromises, batchPromise, ...templatePromises]);
        return settled.every(Boolean);
    }

    async function ensureFullSettingsLoaded() {
        return warmPreloadFullSettings({
            apiIds: presetApiIds,
            templateApis: TEMPLATE_API_IDS,
            concurrency: BULK_RESOURCE_READ_CONCURRENCY,
        });
    }

    function primeCharactersSnapshot(snapshot) {
        primedCharacters = Array.isArray(snapshot)
            ? structuredClone(snapshot)
            : null;
    }

    function consumePrimedCharactersSnapshot() {
        const snapshot = primedCharacters;
        primedCharacters = null;
        return snapshot;
    }

    function rememberSettingsSnapshot(nextSettings = null, { serialized = null, syncWorker = true, takeOwnership = false } = {}) {
        settingsSnapshotStore.remember(nextSettings, {
            serialized,
            syncWorker,
            takeOwnership,
            worker: getActiveObjectPatchWorker(),
        });
    }

    function getSettingsSnapshot() {
        // rememberSettingsSnapshot owns a detached copy of a stored source.
        // It never aliases exported settings or a consumer's payload. Callers
        // (only saveSettingsInternal) treat the result as read-only, so returning
        // the cached reference directly is safe and avoids one full deep clone of
        // the entire settings tree on every save.
        return settingsSnapshotStore.get();
    }

    function consumeNormalizedSettingsSaveOptions(options = null) {
        const forceAsyncDiff = forceAsyncDiffForNextSettingsSave;
        const normalized = normalizeSettingsSaveOptions(options, { forceAsyncDiff });

        if (forceAsyncDiff) {
            forceAsyncDiffForNextSettingsSave = false;
            if (forceAsyncDiffForNextSettingsSaveTimer) {
                clearTimeout(forceAsyncDiffForNextSettingsSaveTimer);
                forceAsyncDiffForNextSettingsSaveTimer = null;
            }
        }

        return normalized;
    }

    function requestAsyncDiffForNextSettingsSave() {
        forceAsyncDiffForNextSettingsSave = true;
        if (forceAsyncDiffForNextSettingsSaveTimer) {
            clearTimeout(forceAsyncDiffForNextSettingsSaveTimer);
        }
        forceAsyncDiffForNextSettingsSaveTimer = setTimeout(() => {
            forceAsyncDiffForNextSettingsSave = false;
            forceAsyncDiffForNextSettingsSaveTimer = null;
        }, 5000);
    }

    const getPersistedSettings = () => settings;
    const setPersistedSettings = setSettingsValue;
    const isSettingsReady = () => settingsReady;
    const captureFirstRunAtBoot = (value) => {
        if (!firstRunAtBootCaptured) {
            setFirstRunAtBoot(value);
            setFirstRunAtBootCaptured(true);
        }
    };
    const getScalars = () => ({
        active_character: { get: () => active_character, set: setActiveCharacterValue },
        active_group: { get: () => active_group, set: setActiveGroupValue },
        username: { get: () => name1, set: setName1 },
        main_api: { get: () => main_api, set: setMainApi },
        amount_gen: { get: () => amount_gen, set: setAmountGen },
        max_context: { get: () => max_context, set: setMaxContext },
        swipes: { get: () => swipes, set: setSwipesEnabled },
        firstRun: { get: () => firstRun, set: setFirstRun },
    });

    function buildRawSettingsObject() {
        const mirrors = getMirrors();
        const scalars = getScalars();
        const extras = getExtraRawSettingsFields();
        return {
            firstRun: scalars.firstRun.get(),
            accountStorage: extras.accountStorage,
            currentVersion: extras.currentVersion,
            username: scalars.username.get(),
            active_character: scalars.active_character.get(),
            active_group: scalars.active_group.get(),
            user_avatar: extras.user_avatar,
            amount_gen: scalars.amount_gen.get(),
            max_context: scalars.max_context.get(),
            main_api: scalars.main_api.get(),
            world_info_settings: extras.world_info_settings,
            textgenerationwebui_settings: mirrors.textgenerationwebui_settings,
            swipes: scalars.swipes.get(),
            horde_settings: mirrors.horde_settings,
            power_user: mirrors.power_user,
            extension_settings: mirrors.extension_settings,
            tags: mirrors.tags,
            tag_map: mirrors.tag_map,
            nai_settings: mirrors.nai_settings,
            kai_settings: mirrors.kai_settings,
            oai_settings: mirrors.oai_settings,
            background: mirrors.background,
            proxies: mirrors.proxies,
            selected_proxy: mirrors.selected_proxy,
        };
    }

    const settingsSaveCoordinator = createSettingsSaveCoordinator({
        isBlockedForImport: () => settingsSaveBlockedForImport,
        isSettingsReady,
        scheduleDebouncedSave: (loopCounter, options) => saveSettingsDebounced(loopCounter, options),
        flushDebouncedSave: () => saveSettingsDebounced.flush(),
        isDebouncedSavePending: () => saveSettingsDebounced.pending(),
        isTempResponseLengthCustomized,
        restoreTempResponseLength,
        normalizeOptions: consumeNormalizedSettingsSaveOptions,
        buildSettingsPayload: buildRawSettingsObject,
        captureCharacterBoundSettingsSave,
        getSettingsSnapshot,
        rememberSettingsSnapshot,
        onSettingsPersisted: (nextSnapshot) => {
            setPersistedSettings(nextSnapshot);
            persistedSettingsSynced = true;
        },
        applyPersistedSettingsPatch: (operations, serialized) => {
            const currentSettings = getPersistedSettings();
            if (persistedSettingsSynced && isPlainObject(currentSettings)) {
                setPersistedSettings(applyCommittedSnapshotOperations(currentSettings, operations));
            } else {
                setPersistedSettings(JSON.parse(serialized));
                persistedSettingsSynced = true;
            }
        },
        diffSerializedSettingsWithWorker: (previousSnapshot, nextSerialized, options = {}) =>
            diffSerializedSettingsWithWorker(previousSnapshot, nextSerialized, { ...options, snapshotStore: settingsSnapshotStore }),
        buildObjectPatchOperations,
        applyCommittedSnapshotOperations,
        shouldUseSettingsPatch,
        getRequestHeaders,
        compressRequest,
        incrementReadPublication: () => { settingsReadPublication += 1; },
        emitSettingsUpdated: (payload) => eventSource.emit(event_types.SETTINGS_UPDATED, payload),
        notifySaveError: () => {
            toastr.error(t`Check the server connection and reload the page to prevent data loss.`, t`Settings could not be saved`);
        },
    });

    async function saveSettings(loopCounter = 0, options = null) {
        return settingsSaveCoordinator.saveSettings(loopCounter, options);
    }

    async function flushPendingSettingsSave() {
        return settingsSaveCoordinator.flushPendingSettingsSave();
    }

    const liveSettingsDelta = createLiveSettingsDeltaController({
        coordinator: settingsSaveCoordinator,
        getMirrors,
        getPrefixMirrors,
        getScalars,
        getSelectedWorldInfo,
        getWorldInfo,
        getPersistedSettings,
        setPersistedSettings,
        isPersistedSettingsSynced: () => persistedSettingsSynced,
        applyCommittedSnapshotOperations,
    });

    function applyServerSettingsDeltaToMemory(operations) {
        return liveSettingsDelta.applyToMemory(operations);
    }

    function reconcileServerSettingsDelta(operations) {
        liveSettingsDelta.reconcile(operations);
    }

    async function getSettings(options = {}) {
        let onboardingTask = null;
        const useBootstrap = options?.bootstrap === true;
        const suppliedPayload = options?.payload;
        const establishSnapshotBaseline = suppliedPayload == null || options?.snapshotBaseline === true;
        const publication = settingsReadPublication;
        const pendingSaveAtStart = settingsSaveCoordinator.getInFlightPromise();
        const isOverlapped = () => suppliedPayload == null && (publication !== settingsReadPublication || pendingSaveAtStart || settingsSaveCoordinator.getInFlightPromise());
        let data = suppliedPayload;
        if (data == null) {
            try {
                data = await loadSettingsEnvelopeOnFreshSnapshot({ bootstrap: useBootstrap, isOverlapped });
            } catch (error) {
                if (isOverlapped() && error?.code === 'read_conflict') {
                    return;
                }
                reloadLoop(error);
                throw error;
            }
        }
        // Reject overlap before publishing authority or mutating live settings.
        if (isOverlapped()) {
            return;
        }
        rememberSettingsSnapshot(null);
        persistedSettingsSynced = false;

        if (useBootstrap) {
            loadedPresetApis.clear();
        } else {
            hydrateFullSettingsPresetData(data);
        }

        if (data.result != 'file not find' && data.settings) {
            const $ = globalThis.$ ?? globalThis.jQuery;
            const scalars = getScalars();
            const parsedSettings = JSON.parse(data.settings);
            setPersistedSettings(parsedSettings);
            // `loadSettingsEnvelope({ bootstrap: true })` loads the complete
            // `settings.json` document (only external presets/themes/quick-replies
            // are deferred). Capture the server baseline before loaders and
            // subscribers normalize or edit live settings.
            if (establishSnapshotBaseline && !pendingSaveAtStart && !settingsSaveCoordinator.getInFlightPromise()) {
                rememberSettingsSnapshot(parsedSettings, { serialized: data.settings });
            }
            const currentSettings = getPersistedSettings();
            if (currentSettings.username !== undefined && currentSettings.username !== '') {
                scalars.username.set(currentSettings.username);
                $('#your_name').text(scalars.username.get());
            }

            setFrontendConsoleDebugLoggingEnabled(Boolean(currentSettings?.power_user?.frontend_debug_logging), { announce: false });
            host.accountStorage.init(currentSettings?.accountStorage);
            await setUserControls(data.enable_accounts);
            setUserControlsReady(true);
            syncUpdateCenterControls();
            setRequestCompressionConfig(data.request_compression);

            // Allow subscribers to mutate settings
            await eventSource.emit(event_types.SETTINGS_LOADED_BEFORE, currentSettings);

            // Load AI model config settings
            scalars.amount_gen.set(currentSettings.amount_gen);
            if (currentSettings.max_context !== undefined) {
                scalars.max_context.set(parseInt(currentSettings.max_context));
            }

            const nextSwipes = currentSettings.swipes !== undefined ? !!currentSettings.swipes : true;
            scalars.swipes.set(nextSwipes);
            $('#swipes-checkbox').prop('checked', nextSwipes);
            refreshSwipeButtons();

            // Kobold
            loadKoboldSettings(data, currentSettings.kai_settings ?? currentSettings, currentSettings);

            // Novel
            loadNovelSettings(data, currentSettings.nai_settings ?? currentSettings);

            // TextGen
            await loadTextGenSettings(data, currentSettings);

            // OpenAI
            loadOpenAISettings(data, currentSettings.oai_settings ?? currentSettings);

            // Horde
            loadHordeSettings(currentSettings);

            // Load power user settings
            await loadPowerUserSettings(currentSettings, data);

            // Apply theme toggles from power user settings
            applyPowerUserSettings();

            // Load character tags
            loadTagsSettings(currentSettings);

            // Load background
            loadBackgroundSettings(currentSettings);

            // Load proxy presets
            loadProxyPresets(currentSettings);

            // Allow subscribers to mutate settings
            await eventSource.emit(event_types.SETTINGS_LOADED_AFTER, currentSettings);

            // Set context size after loading power user (may override the max value)
            const liveMaxContext = scalars.max_context.get();
            $('#max_context').val(liveMaxContext);
            $('#max_context_counter').val(liveMaxContext);

            const liveAmountGen = scalars.amount_gen.get();
            $('#amount_gen').val(liveAmountGen);
            $('#amount_gen_counter').val(liveAmountGen);

            // Load which API we are using
            if (currentSettings.main_api == undefined) {
                currentSettings.main_api = 'openai';
            }

            if (currentSettings.main_api == 'poe') {
                currentSettings.main_api = 'openai';
            }

            scalars.main_api.set(currentSettings.main_api);
            $('#main_api').val(currentSettings.main_api);
            $(`#main_api option[value=${currentSettings.main_api}]`).attr('selected', 'true');
            syncLukerSelect(/** @type {HTMLSelectElement | null} */ (document.getElementById('main_api')));
            changeMainAPI();

            // Load User's Name and Avatar
            initUserAvatar(currentSettings.user_avatar);
            setPersonaDescription();

            // Load the active character and group
            scalars.active_character.set(currentSettings.active_character);
            scalars.active_group.set(currentSettings.active_group);

            setWorldInfoSettings(currentSettings.world_info_settings ?? currentSettings, data);

            setSelectedButton(currentSettings.selected_button);

            initMacros();
            initVariableOpLog();
            initVarOpsPanelHandler();

            if (data.enable_extensions) {
                const enableAutoUpdate = Boolean(data.enable_extensions_auto_update);
                const isVersionChanged = currentSettings.currentVersion !== getExtraRawSettingsFields().currentVersion;
                primeExtensionSettings(currentSettings, isVersionChanged, enableAutoUpdate);
                if (!useBootstrap) {
                    await eventSource.emit(event_types.EXTENSION_SETTINGS_LOADED);
                }
            } else {
                Object.assign(getMirrors().extension_settings, (currentSettings.extension_settings ?? {}));
                $('#third_party_extension_button').addClass('disabled');
                $('#extensions_details').addClass('disabled');
                $('#extensions_connect').addClass('disabled');
                $('#extensions_notify_updates').attr('disabled', 'disabled');
                $('#extensions_autoconnect').attr('disabled', 'disabled');
                $('#extensions_url').attr('disabled', 'disabled');
                $('#extensions_api_key').attr('disabled', 'disabled');
            }

            const firstRunValue = !!currentSettings.firstRun;
            scalars.firstRun.set(firstRunValue);
            captureFirstRunAtBoot(firstRunValue);

            if (firstRunValue) {
                // Show onboarding non-blocking: it requires user input (typing
                // their name) which would otherwise stall the entire boot
                // sequence — including character/group hydration — behind a
                // modal. We fire-and-forget the popup; once the user dismisses
                // it we flip `firstRun` and persist the change. While this is
                // pending the rest of the app remains usable.
                if (isLoaderVisible()) {
                    await hideLoader();
                }
                onboardingTask = doOnboarding(getExtraRawSettingsFields().user_avatar)
                    .then(async (completed) => {
                        if (!completed) {
                            return;
                        }
                        await persistFirstRunCompletion({
                            setFirstRun: (value) => { scalars.firstRun.set(value); },
                            saveSettings,
                        });
                    })
                    .catch((error) => {
                        console.error('Onboarding failed', error);
                    });
                setFirstRunOnboardingPromise(onboardingTask);
            } else {
                setFirstRunOnboardingPromise(Promise.resolve());
            }
        }
        await validateDisabledSamplers();
        setSettingsReady(true);
        await eventSource.emit(event_types.SETTINGS_LOADED);

        // onboardingTask (if any) intentionally not awaited — it owns its own
        // persistence of `firstRun = false`. Keeping a reference prevents the
        // unhandled-rejection warning if doOnboarding throws.
        void onboardingTask;
    }

    return {
        installSettingsGetRequestInterceptor,
        loadSettingsEnvelopeOnFreshSnapshot,
        fetchBootstrapSnapshot,
        ensureActivePresetHydratedForApi,
        ensureFullSettingsLoaded,
        getSettings,
        primeCharactersSnapshot,
        consumePrimedCharactersSnapshot,
        rememberSettingsSnapshot,
        getSettingsSnapshot,
        requestAsyncDiffForNextSettingsSave,
        saveSettings,
        flushPendingSettingsSave,
        applyServerSettingsDeltaToMemory,
        reconcileServerSettingsDelta,
        getSettingsReadPublication: () => settingsReadPublication,
        setSettingsSaveBlockedForImport: (blocked) => { settingsSaveBlockedForImport = Boolean(blocked); },
        markInitialStartupReady: () => { initialStartupReady = true; },
        settingsSaveCoordinator,
        settingsSnapshotStore,
    };
}
