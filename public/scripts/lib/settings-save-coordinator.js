// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure serialized settings persistence coordinator and first-run completion
 * rollback helper extracted from `public/script.js`.
 */

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null || Object.getPrototypeOf(prototype) === null;
}

function parseNormalizedSettingsObject(serialized) {
    if (typeof serialized !== 'string' || !serialized) {
        return {};
    }
    const parsed = JSON.parse(serialized);
    return isPlainObject(parsed) ? parsed : {};
}

function buildSavedOutcome(serialized) {
    let cachedPayload;
    let hasCachedPayload = false;
    return {
        ok: true,
        status: 'saved',
        get payload() {
            if (!hasCachedPayload) {
                cachedPayload = parseNormalizedSettingsObject(serialized);
                hasCachedPayload = true;
            }
            return cachedPayload;
        },
    };
}

/**
 * Persist completion of first-run onboarding while ensuring `firstRun` is
 * rolled back to `true` ONLY when persistence actually fails before the server
 * acknowledges the write — never when deferred (`status === 'deferred'`) or
 * when a post-save `SETTINGS_UPDATED` listener throws after `onSaved` ran.
 *
 * @param {{ setFirstRun: (value: boolean) => void, saveSettings: (loopCounter: number, options: object) => Promise<any> }} deps
 */
export async function persistFirstRunCompletion({ setFirstRun, saveSettings }) {
    setFirstRun(false);
    let persisted = false;
    try {
        const outcome = await saveSettings(0, {
            directSave: true,
            onSaved: () => {
                persisted = true;
            },
        });
        if (!outcome?.ok && outcome?.status !== 'deferred') {
            setFirstRun(true);
            console.error('Failed to persist firstRun completion', outcome);
        }
        return outcome;
    } catch (error) {
        if (!persisted) {
            setFirstRun(true);
        }
        console.error('Failed to persist firstRun completion', error);
        return null;
    }
}

/**
 * Create a serialized settings save coordinator managing patch-vs-full-save
 * transport, snapshot authority invalidation, `onSaved` acknowledgement order,
 * and post-save `SETTINGS_UPDATED` emission after releasing the in-flight lock.
 *
 * @param {object} deps
 */
export function createSettingsSaveCoordinator({
    isBlockedForImport = () => false,
    isSettingsReady = () => true,
    scheduleDebouncedSave = () => {},
    isTempResponseLengthCustomized = () => false,
    restoreTempResponseLength = () => {},
    normalizeOptions = (options = null) => ({
        onSaved: options?.onSaved,
        asyncDiff: options?.asyncDiff !== false && options?.diffMode !== 'sync',
        directSave: options?.directSave === true,
    }),
    buildSettingsPayload,
    captureCharacterBoundSettingsSave = () => null,
    getSettingsSnapshot = () => null,
    rememberSettingsSnapshot = () => {},
    onSettingsPersisted = () => {},
    applyPersistedSettingsPatch = null,
    diffSerializedSettingsWithWorker = null,
    buildObjectPatchOperations = () => [],
    applyCommittedSnapshotOperations = (previousSnapshot) => previousSnapshot,
    shouldUseSettingsPatch = () => false,
    getRequestHeaders = () => ({ 'Content-Type': 'application/json' }),
    compressRequest = null,
    incrementReadPublication = () => {},
    emitSettingsUpdated = async () => {},
    notifySaveError = () => {},
}) {
    let settingsSaveInFlight = null;

    async function saveSettingsInternal(payloadOrSerialized, options = {}) {
        async function rejectDeletedWorldReference(response) {
            let refusal;
            try {
                refusal = await response.json();
            } catch {
                return;
            }
            if (refusal?.code === 'world_deleted' || refusal?.code === 'world_deletion_unknown') {
                const reason = refusal.code === 'world_deleted' ? 'deleted' : 'whose deletion outcome is unconfirmed';
                throw Object.assign(new Error(`Settings reference a world book ${reason} during this write: ${refusal.details?.name ?? 'unknown'}. Reload the world book list before retrying.`), refusal);
            }
        }

        let workerDiff = null;
        try {
            const serializedPayload = typeof payloadOrSerialized === 'string'
                ? payloadOrSerialized
                : JSON.stringify(payloadOrSerialized);
            let nextSnapshot = null;
            let committedPatchOperations = null;
            let saved = false;
            const previousSnapshot = getSettingsSnapshot();

            if (!options.directSave && isPlainObject(previousSnapshot)) {
                if (options.asyncDiff && typeof diffSerializedSettingsWithWorker === 'function') {
                    try {
                        workerDiff = await diffSerializedSettingsWithWorker(previousSnapshot, serializedPayload, { maxOperations: 4000 });
                    } catch (error) {
                        console.warn('Falling back to synchronous object patch diff', error);
                        workerDiff = null;
                    }
                }

                let operations;
                if (workerDiff) {
                    operations = workerDiff.operations;
                } else {
                    nextSnapshot = parseNormalizedSettingsObject(serializedPayload);
                    operations = buildObjectPatchOperations(previousSnapshot, nextSnapshot, { maxOperations: 4000 });
                }

                if (operations.length === 0) {
                    workerDiff?.discard();
                    workerDiff = null;
                    return buildSavedOutcome(serializedPayload);
                } else if (shouldUseSettingsPatch(operations)) {
                    incrementReadPublication();
                    const patchResult = await fetch('/api/settings/patch', {
                        method: 'POST',
                        headers: getRequestHeaders(),
                        body: JSON.stringify({ operations }),
                        cache: 'no-cache',
                    });
                    saved = patchResult.ok;
                    if (patchResult.status === 409) await rejectDeletedWorldReference(patchResult);
                    if (saved) {
                        workerDiff?.commit();
                        committedPatchOperations = operations;
                        nextSnapshot = nextSnapshot ?? applyCommittedSnapshotOperations(previousSnapshot, operations);
                    } else {
                        workerDiff?.discard();
                        workerDiff = null;
                    }
                }
            }

            if (!saved) {
                incrementReadPublication();
                const plainSaveRequest = {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: serializedPayload,
                    cache: 'no-cache',
                };
                const maybeCompressed = typeof compressRequest === 'function'
                    ? compressRequest(plainSaveRequest)
                    : plainSaveRequest;
                const saveRequest = maybeCompressed && typeof maybeCompressed.then === 'function'
                    ? await maybeCompressed
                    : maybeCompressed;
                const result = await fetch('/api/settings/save', saveRequest);
                if (result.status === 409) await rejectDeletedWorldReference(result);
                if (!result.ok) throw new Error(`Failed to save settings: HTTP ${result.status} ${result.statusText}`);
                workerDiff?.commit();
                nextSnapshot = nextSnapshot ?? parseNormalizedSettingsObject(serializedPayload);
            }

            if (committedPatchOperations && typeof applyPersistedSettingsPatch === 'function') {
                applyPersistedSettingsPatch(committedPatchOperations, serializedPayload);
            } else {
                onSettingsPersisted(parseNormalizedSettingsObject(serializedPayload));
            }
            rememberSettingsSnapshot(nextSnapshot, {
                serialized: serializedPayload,
                syncWorker: !workerDiff,
                takeOwnership: true,
            });
            return buildSavedOutcome(serializedPayload);
        } catch (error) {
            workerDiff?.discard();
            if (error?.code !== 'world_deleted' && error?.code !== 'world_deletion_unknown') {
                rememberSettingsSnapshot(null);
            }
            console.error('Error saving settings:', error);
            notifySaveError(error);
            return { ok: false, status: 'failed', error: String(error?.message || error) };
        }
    }

    async function saveSettings(loopCounter = 0, options = null) {
        if (isBlockedForImport()) {
            return { ok: false, status: 'deferred', reason: 'data_import' };
        }
        const normalizedOptions = normalizeOptions(options);
        if (!isSettingsReady()) {
            console.warn('Settings not ready, scheduling another save');
            scheduleDebouncedSave(loopCounter, normalizedOptions);
            return { ok: false, status: 'deferred', reason: 'not_ready' };
        }

        const MAX_RETRIES = 3; // cap-ok: existing temporary-generation override recovery policy, not a request retry limit.
        if (isTempResponseLengthCustomized()) {
            if (loopCounter < MAX_RETRIES) {
                console.warn('Response length is currently being overridden, scheduling another save');
                scheduleDebouncedSave(++loopCounter, normalizedOptions);
                return { ok: false, status: 'deferred', reason: 'temporary_response_length' };
            }
            console.error('Response length is currently being overridden, but the save loop has reached the maximum number of retries');
            restoreTempResponseLength();
        }

        let serializedPayload;
        let cardPresetSave;
        try {
            const rawPayload = buildSettingsPayload();
            cardPresetSave = captureCharacterBoundSettingsSave(rawPayload?.oai_settings, options?.cardPresetOwner);
            serializedPayload = JSON.stringify(rawPayload);
            if (typeof serializedPayload !== 'string') {
                throw new TypeError('Settings payload is not JSON serializable');
            }
        } catch (error) {
            console.error('Error capturing settings:', error);
            notifySaveError(error);
            return { ok: false, status: 'failed', error: String(error?.message || error) };
        }

        const previous = settingsSaveInFlight;
        const attempt = (async () => {
            if (previous) await previous;
            return saveSettingsInternal(serializedPayload, normalizedOptions);
        })();
        settingsSaveInFlight = attempt;
        const outcome = await attempt;
        if (settingsSaveInFlight === attempt) settingsSaveInFlight = null;
        if (outcome.ok) {
            normalizedOptions.onSaved?.();
            await emitSettingsUpdated({ cardPresetSave });
        }
        return outcome;
    }

    return {
        saveSettings,
        saveSettingsInternal,
        getInFlightPromise: () => settingsSaveInFlight,
    };
}

/**
 * Owns the detached persisted-settings snapshot and its lazy diff-worker seed
 * string so boot and first-full-save baselines hand off directly to the worker
 * without re-running `JSON.stringify` on the main thread.
 */
export function createSettingsSnapshotStore() {
    let snapshot = null;
    let pendingSerialized = null;
    let workerSeeded = false;

    function remember(nextSettings = null, { serialized = null, syncWorker = true, takeOwnership = false, worker = null } = {}) {
        if (!isPlainObject(nextSettings)) {
            snapshot = null;
            pendingSerialized = null;
            workerSeeded = false;
            if (syncWorker && worker) {
                try {
                    worker.postMessage({ action: 'setSnapshot', snapshotKey: 'settings', state: null });
                } catch {
                    workerSeeded = false;
                }
            }
            return;
        }

        snapshot = takeOwnership ? nextSettings : structuredClone(nextSettings);
        if (!syncWorker) {
            pendingSerialized = null;
            return;
        }

        const serializedValue = typeof serialized === 'string' ? serialized : null;
        if (worker) {
            try {
                worker.postMessage({
                    action: 'setSnapshot',
                    snapshotKey: 'settings',
                    serialized: serializedValue ?? JSON.stringify(nextSettings),
                });
                workerSeeded = true;
                pendingSerialized = null;
            } catch {
                workerSeeded = false;
                pendingSerialized = serializedValue;
            }
        } else {
            workerSeeded = false;
            pendingSerialized = serializedValue;
        }
    }

    function get() {
        return isPlainObject(snapshot) ? snapshot : null;
    }

    function getWorkerSeedPayload(previousSnapshot) {
        if (workerSeeded) {
            return {};
        }
        return {
            previousSerialized: pendingSerialized ?? JSON.stringify(previousSnapshot),
        };
    }

    function markWorkerSeeded() {
        workerSeeded = true;
        pendingSerialized = null;
    }

    function markWorkerReset() {
        workerSeeded = false;
    }

    return {
        remember,
        get,
        getWorkerSeedPayload,
        markWorkerSeeded,
        markWorkerReset,
    };
}
