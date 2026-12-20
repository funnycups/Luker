// SPDX-License-Identifier: AGPL-3.0-or-later

import { applyCommittedSnapshotOperations as defaultApplyCommittedSnapshotOperations } from '../util/fast-json-patch.js';

/**
 * Pure serialized settings persistence coordinator, delta reconciliation,
 * live mirror patcher, and first-run completion rollback helper extracted
 * from `public/script.js`.
 */

const UNSAFE_PATCH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_PATCH_OPS = new Set(['add', 'replace', 'remove', 'test']);

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null || Object.getPrototypeOf(prototype) === null;
}

function isObjectLike(value) {
    return value !== null && typeof value === 'object';
}

function assertSafeValueTree(value, seen = new Set()) {
    if (!isObjectLike(value)) {
        return;
    }
    if (seen.has(value)) {
        return;
    }
    seen.add(value);
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            assertSafeValueTree(value[i], seen);
        }
        return;
    }
    for (const key of Object.keys(value)) {
        if (key === '__proto__') {
            throw new Error(`Unsafe JSON Patch value key: ${key}`);
        }
        assertSafeValueTree(value[key], seen);
    }
}

function isEmptyPlainObject(value) {
    return isPlainObject(value) && Object.keys(value).length === 0;
}

function shallowCloneContainer(value) {
    if (Array.isArray(value)) {
        return [...value];
    }
    if (isPlainObject(value)) {
        return Object.getPrototypeOf(value) === null
            ? Object.assign(Object.create(null), value)
            : { ...value };
    }
    return cloneDeltaValue(value);
}

function cloneDeltaValue(value) {
    assertSafeValueTree(value);
    if (!isObjectLike(value)) {
        return value;
    }
    if (typeof structuredClone === 'function') {
        try {
            return structuredClone(value);
        } catch {
            // Fall through to JSON normalization for non-cloneable shapes.
        }
    }
    const serialized = JSON.stringify(value);
    return serialized === undefined ? undefined : JSON.parse(serialized);
}

function parseSafeJsonPointer(pointer) {
    if (pointer === '') {
        return [];
    }
    if (typeof pointer !== 'string' || !pointer.startsWith('/')) {
        throw new Error(`Invalid JSON Patch path: ${String(pointer)}`);
    }
    return pointer.slice(1).split('/').map((rawSegment) => {
        if (/~(?![01])/.test(rawSegment)) {
            throw new Error(`Invalid JSON Pointer escape in path: ${pointer}`);
        }
        const segment = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~');
        if (UNSAFE_PATCH_SEGMENTS.has(segment)) {
            throw new Error(`Unsafe JSON Patch path segment: ${segment}`);
        }
        return segment;
    });
}

function normalizeArrayIndex(indexToken, length, { allowEnd = false } = {}) {
    if (indexToken === '-' && allowEnd) {
        return length;
    }
    if (!/^(0|[1-9]\d*)$/.test(String(indexToken))) {
        throw new Error(`Invalid array index in JSON Patch path: ${String(indexToken)}`);
    }
    const index = Number(indexToken);
    if (!Number.isInteger(index)) {
        throw new Error(`Invalid array index in JSON Patch path: ${String(indexToken)}`);
    }
    if (allowEnd) {
        if (index < 0 || index > length) {
            throw new Error(`Array index out of bounds: ${index}`);
        }
    } else if (index < 0 || index >= length) {
        throw new Error(`Array index out of bounds: ${index}`);
    }
    return index;
}

function validateSettingsDeltaOperations(operations) {
    if (!Array.isArray(operations)) {
        throw new TypeError('Settings delta operations must be an array.');
    }

    return operations.map((rawOperation) => {
        if (!rawOperation || typeof rawOperation !== 'object' || Array.isArray(rawOperation)) {
            throw new Error('JSON Patch operation must be an object.');
        }
        const op = String(rawOperation.op || '').trim().toLowerCase();
        if (!VALID_PATCH_OPS.has(op)) {
            throw new Error(`Unsupported JSON Patch operation: ${op}`);
        }
        const segments = parseSafeJsonPointer(rawOperation.path);
        if (op === 'add' || op === 'replace') {
            if (!Object.hasOwn(rawOperation, 'value') || rawOperation.value === undefined) {
                throw new Error(`JSON Patch ${op} operation requires value.`);
            }
            assertSafeValueTree(rawOperation.value);
        }
        return { op, segments, operation: rawOperation };
    });
}

function mutatePlainObjectInPlace(target, nextValue) {
    if (!isObjectLike(nextValue) || Array.isArray(nextValue)) {
        throw new Error('Expected plain object when updating settings mirror root.');
    }
    for (const existingKey of Object.keys(target)) {
        if (!Object.hasOwn(nextValue, existingKey)) {
            delete target[existingKey];
        }
    }
    for (const key of Object.keys(nextValue)) {
        if (key === '__proto__') {
            throw new Error(`Unsafe JSON Patch value key: ${key}`);
        }
        target[key] = cloneDeltaValue(nextValue[key]);
    }
}

function clearPlainObjectInPlace(target) {
    for (const existingKey of Object.keys(target)) {
        delete target[existingKey];
    }
}

function mutateArrayInPlace(target, nextValue) {
    if (!Array.isArray(nextValue)) {
        throw new Error('Expected array when updating array settings mirror root.');
    }
    target.splice(0, target.length, ...nextValue.map((item) => cloneDeltaValue(item)));
}

function getTargetContainerAndKey(root, relativeSegments, clonedContainers) {
    let cursor = root;
    for (let i = 0; i < relativeSegments.length - 1; i++) {
        const segment = relativeSegments[i];
        if (Array.isArray(cursor)) {
            const index = normalizeArrayIndex(segment, cursor.length);
            const nextChild = cursor[index];
            if ((Array.isArray(nextChild) || isPlainObject(nextChild)) && !clonedContainers.has(nextChild)) {
                const clonedChild = shallowCloneContainer(nextChild);
                clonedContainers.add(clonedChild);
                cursor[index] = clonedChild;
            }
            cursor = cursor[index];
            continue;
        }
        if (!isObjectLike(cursor)) {
            throw new Error('Invalid JSON Patch path: encountered non-container object.');
        }
        const nextChild = cursor[segment];
        if ((Array.isArray(nextChild) || isPlainObject(nextChild)) && !clonedContainers.has(nextChild)) {
            const clonedChild = shallowCloneContainer(nextChild);
            clonedContainers.add(clonedChild);
            cursor[segment] = clonedChild;
        }
        cursor = cursor[segment];
    }
    return {
        container: cursor,
        key: relativeSegments[relativeSegments.length - 1],
    };
}

function applyMirrorMutation(mirrorRoot, relativeSegments, op, value, clonedContainers) {
    if (relativeSegments.length === 0) {
        if (Array.isArray(mirrorRoot)) {
            if (op === 'remove') {
                mirrorRoot.splice(0, mirrorRoot.length);
                return;
            }
            mutateArrayInPlace(mirrorRoot, value);
            return;
        }
        if (!isObjectLike(mirrorRoot)) {
            throw new Error('Settings mirror root must be an object or array.');
        }
        if (op === 'remove') {
            clearPlainObjectInPlace(mirrorRoot);
            return;
        }
        if (op === 'add' && isEmptyPlainObject(value) && isPlainObject(mirrorRoot)) {
            return;
        }
        mutatePlainObjectInPlace(mirrorRoot, value);
        return;
    }

    const { container, key } = getTargetContainerAndKey(mirrorRoot, relativeSegments, clonedContainers);
    if (Array.isArray(container)) {
        if (op === 'add') {
            const index = normalizeArrayIndex(key, container.length, { allowEnd: true });
            container.splice(index, 0, cloneDeltaValue(value));
            return;
        }
        if (op === 'replace') {
            const index = normalizeArrayIndex(key, container.length);
            container[index] = cloneDeltaValue(value);
            return;
        }
        if (op === 'remove') {
            const index = normalizeArrayIndex(key, container.length);
            container.splice(index, 1);
            return;
        }
    }

    if (!isObjectLike(container)) {
        throw new Error(`Invalid JSON Patch ${op} path: parent is not a container.`);
    }
    if (op === 'remove') {
        delete container[key];
        return;
    }
    if (op === 'add' && isEmptyPlainObject(value) && isPlainObject(container[key])) {
        return;
    }
    const nextLeaf = cloneDeltaValue(value);
    if (Array.isArray(nextLeaf) || isPlainObject(nextLeaf)) {
        clonedContainers.add(nextLeaf);
    }
    container[key] = nextLeaf;
}

function syncValueInPlace(existing, nextValue) {
    if (existing === nextValue) {
        return existing;
    }
    if (Array.isArray(existing) && Array.isArray(nextValue)) {
        existing.splice(0, existing.length, ...nextValue);
        return existing;
    }
    if (isPlainObject(existing) && isPlainObject(nextValue)) {
        syncPlainObjectKeysInPlace(existing, nextValue);
        return existing;
    }
    return nextValue;
}

function syncPlainObjectKeysInPlace(target, source) {
    for (const existingKey of Object.keys(target)) {
        if (!Object.hasOwn(source, existingKey)) {
            delete target[existingKey];
        }
    }
    for (const key of Object.keys(source)) {
        if (key === '__proto__') {
            throw new Error(`Unsafe JSON Patch value key: ${key}`);
        }
        if (Object.hasOwn(target, key)) {
            if (target[key] === source[key]) {
                continue;
            }
            const nextValue = syncValueInPlace(target[key], source[key]);
            if (target[key] !== nextValue) {
                target[key] = nextValue;
            }
        } else {
            target[key] = source[key];
        }
    }
}

function isWorldInfoGlobalSelectSegment(segments) {
    if (segments[0] === 'world_info') {
        return segments.length === 1 || segments[1] === 'globalSelect';
    }
    if (segments[0] === 'world_info_settings') {
        return segments.length === 1
            || (segments[1] === 'world_info' && (segments.length === 2 || segments[2] === 'globalSelect'));
    }
    return false;
}

/**
 * Stages RFC 6902 server settings delta operations against shadow copies of
 * live frontend mirrors and scalar setter queues before committing any mutation,
 * ensuring a mid-batch validation/path failure leaves live state untouched.
 *
 * @param {Array<object> | null | undefined} operations
 * @param {{
 *   mirrors?: Record<string, object | Array<any>>,
 *   prefixMirrors?: Array<[string | Array<string>, object | Array<any>]>,
 *   scalars?: Record<string, { set: (value: any) => void }>,
 *   onMutation?: (info: { op: string, segments: Array<string>, path: string }) => void,
 * }} [targets]
 * @returns {{ hasMutations: boolean, commit: () => boolean }}
 */
export function prepareSettingsDeltaToLiveMirrors(operations, {
    mirrors = {},
    prefixMirrors = [],
    scalars = {},
    onMutation = null,
} = {}) {
    if (operations == null) {
        return { hasMutations: false, commit: () => false };
    }
    const parsedOps = validateSettingsDeltaOperations(operations);
    if (parsedOps.length === 0) {
        return { hasMutations: false, commit: () => false };
    }

    const normalizedPrefixes = prefixMirrors
        .map(([rawPrefix, target]) => ({
            prefixSegments: Array.isArray(rawPrefix) ? rawPrefix : parseSafeJsonPointer(rawPrefix),
            target,
        }))
        .sort((a, b) => b.prefixSegments.length - a.prefixSegments.length);

    /** @type {Map<object, object>} */
    const workingByTarget = new Map();
    const clonedContainers = new WeakSet();
    /** @type {Map<string, { set: (value: any) => void, value: any }>} */
    const pendingScalars = new Map();
    /** @type {Array<{ op: string, segments: Array<string>, path: string }>} */
    const mutationEvents = [];
    // When a batch touches a higher-precedence prefixMirror (e.g. /world_info_settings/world_info),
    // skip lower-precedence root mirror alias ops targeting the exact same live object
    // (e.g. dual-container /world_info/* emissions from legacy settings.json).
    /** @type {Set<object>} */
    const prefixMatchedTargets = new Set();
    for (const { op, segments, operation } of parsedOps) {
        if (op === 'test') {
            continue;
        }
        let matchedPrefix = false;
        for (const { prefixSegments, target } of normalizedPrefixes) {
            if (segments.length >= prefixSegments.length
                && prefixSegments.every((seg, idx) => segments[idx] === seg)) {
                prefixMatchedTargets.add(target);
                matchedPrefix = true;
                break;
            }
        }
        if (!matchedPrefix
            && segments.length === 1
            && segments[0] === 'world_info_settings'
            && mirrors.world_info
            && (op === 'remove' || (isPlainObject(operation.value) && Object.hasOwn(operation.value, 'world_info') && isPlainObject(operation.value.world_info)))) {
            prefixMatchedTargets.add(mirrors.world_info);
        }
    }

    function getWorkingTarget(targetRef) {
        if (workingByTarget.has(targetRef)) {
            return workingByTarget.get(targetRef);
        }
        if (!isObjectLike(targetRef)) {
            throw new Error('Settings mirror root must be an object or array.');
        }
        const shadow = shallowCloneContainer(targetRef);
        clonedContainers.add(shadow);
        workingByTarget.set(targetRef, shadow);
        return shadow;
    }

    function applySingleEntry(op, segments, value, rawPath) {
        if (segments.length === 0) {
            if (op === 'add' || op === 'replace') {
                if (!isPlainObject(value)) {
                    throw new Error('Root settings delta replace/add requires a plain object.');
                }
                for (const key of Object.keys(value)) {
                    if (key === '__proto__') {
                        throw new Error(`Unsafe JSON Patch value key: ${key}`);
                    }
                    applySingleEntry('replace', [key], value[key], `/${key}`);
                }
            }
            return;
        }

        for (const { prefixSegments, target } of normalizedPrefixes) {
            if (segments.length >= prefixSegments.length
                && prefixSegments.every((seg, idx) => segments[idx] === seg)) {
                const shadow = getWorkingTarget(target);
                applyMirrorMutation(shadow, segments.slice(prefixSegments.length), op, value, clonedContainers);
                mutationEvents.push({ op, segments, path: rawPath });
                return;
            }
        }

        const rootKey = segments[0];
        if (rootKey === 'world_info_settings' && segments.length === 1 && mirrors.world_info) {
            const shadow = getWorkingTarget(mirrors.world_info);
            if (op === 'remove') {
                clearPlainObjectInPlace(shadow);
                mutationEvents.push({ op, segments, path: rawPath });
            } else if (isPlainObject(value) && Object.hasOwn(value, 'world_info') && isPlainObject(value.world_info)) {
                if (!(op === 'add' && isEmptyPlainObject(value.world_info))) {
                    mutatePlainObjectInPlace(shadow, value.world_info);
                }
                mutationEvents.push({ op, segments, path: rawPath });
            }
            return;
        }

        if (Object.hasOwn(mirrors, rootKey) && mirrors[rootKey] != null) {
            const mirrorTarget = mirrors[rootKey];
            if (prefixMatchedTargets.has(mirrorTarget)) {
                return;
            }
            const shadow = getWorkingTarget(mirrorTarget);
            applyMirrorMutation(shadow, segments.slice(1), op, value, clonedContainers);
            mutationEvents.push({ op, segments, path: rawPath });
            return;
        }

        if (Object.hasOwn(scalars, rootKey) && scalars[rootKey] && typeof scalars[rootKey].set === 'function') {
            if (segments.length > 1) {
                throw new Error(`Cannot traverse scalar settings path: ${rawPath}`);
            }
            pendingScalars.set(rootKey, {
                set: scalars[rootKey].set,
                value: op === 'remove' ? undefined : cloneDeltaValue(value),
            });
            mutationEvents.push({ op, segments, path: rawPath });
        }
    }

    let hasMutations = false;
    for (const { op, segments, operation } of parsedOps) {
        if (op === 'test') {
            continue;
        }
        hasMutations = true;
        applySingleEntry(op, segments, operation.value, operation.path);
    }

    return {
        hasMutations,
        commit() {
            if (!hasMutations) {
                return false;
            }
            for (const [targetRef, shadow] of workingByTarget.entries()) {
                if (Array.isArray(targetRef)) {
                    targetRef.splice(0, targetRef.length, ...shadow);
                } else {
                    syncPlainObjectKeysInPlace(targetRef, shadow);
                }
            }
            for (const entry of pendingScalars.values()) {
                entry.set(entry.value);
            }
            if (typeof onMutation === 'function') {
                for (const event of mutationEvents) {
                    onMutation(event);
                }
            }
            return true;
        },
    };
}

/**
 * Applies RFC 6902 server settings delta operations to live frontend mirrors
 * atomically in-place so ESM imports (`extension_settings`, `power_user`,
 * `world_info`, `tag_map`, `oai_settings`, etc.) keep their object identities
 * while scalar bindings (such as `active_character`) update via setter callbacks.
 *
 * @param {Array<object> | null | undefined} operations
 * @param {{
 *   mirrors?: Record<string, object | Array<any>>,
 *   prefixMirrors?: Array<[string | Array<string>, object | Array<any>]>,
 *   scalars?: Record<string, { set: (value: any) => void }>,
 *   onMutation?: (info: { op: string, segments: Array<string>, path: string }) => void,
 * }} [targets]
 * @returns {boolean} True when at least one mutation operation ran
 */
export function applySettingsDeltaToLiveMirrors(operations, targets = {}) {
    return prepareSettingsDeltaToLiveMirrors(operations, targets).commit();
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
    flushDebouncedSave = null,
    isDebouncedSavePending = null,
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
    applyCommittedSnapshotOperations = defaultApplyCommittedSnapshotOperations,
    shouldUseSettingsPatch = () => false,
    getRequestHeaders = () => ({ 'Content-Type': 'application/json' }),
    compressRequest = null,
    incrementReadPublication = () => {},
    emitSettingsUpdated = async () => {},
    notifySaveError = () => {},
}) {
    let settingsSaveInFlight = null;
    const activeSaves = new Set();
    const activeEmitLifecycles = new Set();
    let syncEmitDepth = 0;
    let deferSequence = 0;
    let snapshotEpoch = 0;
    /** @type {Array<{ epoch: number, operations: Array<object> }>} */
    const inFlightReconcileLog = [];

    function pruneInFlightReconcileLogIfIdle() {
        if (!settingsSaveInFlight && activeSaves.size === 0 && inFlightReconcileLog.length > 0) {
            inFlightReconcileLog.length = 0;
        }
    }

    function collectReconcileOperationsSince(sinceEpoch, upToEpoch = snapshotEpoch) {
        if (upToEpoch <= sinceEpoch || inFlightReconcileLog.length === 0) {
            return [];
        }
        const merged = [];
        for (const entry of inFlightReconcileLog) {
            if (entry.epoch > sinceEpoch && entry.epoch <= upToEpoch) {
                merged.push(...entry.operations);
            }
        }
        return merged;
    }

    async function saveSettingsInternal(payloadOrSerialized, options = {}, capturedEpoch = snapshotEpoch) {
        async function parseConflictPayload(response) {
            if (typeof response?.json !== 'function') {
                return null;
            }
            try {
                const parsed = await response.json();
                return isPlainObject(parsed) ? parsed : null;
            } catch {
                return null;
            }
        }

        function throwIfDeletedWorldReference(refusal) {
            if (refusal?.code === 'world_deleted' || refusal?.code === 'world_deletion_unknown') {
                const reason = refusal.code === 'world_deleted' ? 'deleted' : 'whose deletion outcome is unconfirmed';
                throw Object.assign(new Error(`Settings reference a world book ${reason} during this write: ${refusal.details?.name ?? 'unknown'}. Reload the world book list before retrying.`), refusal);
            }
        }

        async function rejectDeletedWorldReference(response) {
            const refusal = await parseConflictPayload(response);
            throwIfDeletedWorldReference(refusal);
            return refusal;
        }

        async function rejectSettingsPatchConflict(response) {
            const refusal = await rejectDeletedWorldReference(response);
            const code = typeof refusal?.code === 'string' && refusal.code.trim()
                ? refusal.code.trim()
                : 'patch_conflict';
            const detailText = typeof refusal?.details === 'string' && refusal.details.trim()
                ? refusal.details.trim()
                : (typeof refusal?.error === 'string' && refusal.error.trim() ? refusal.error.trim() : '');
            const suffix = detailText ? `: ${detailText}` : '';
            throw Object.assign(
                new Error(`Settings save conflict (HTTP 409 ${code})${suffix}. Reload the page before retrying.`),
                refusal ?? {},
                { status: 409, code },
            );
        }

        let workerDiff = null;
        try {
            let effectiveSerializedPayload = typeof payloadOrSerialized === 'string'
                ? payloadOrSerialized
                : JSON.stringify(payloadOrSerialized);
            if (!options.directSave && snapshotEpoch > capturedEpoch) {
                const queuedReconcileOps = collectReconcileOperationsSince(capturedEpoch, snapshotEpoch);
                if (queuedReconcileOps.length > 0) {
                    const rebasedPayload = applyCommittedSnapshotOperations(
                        parseNormalizedSettingsObject(effectiveSerializedPayload),
                        queuedReconcileOps,
                    );
                    effectiveSerializedPayload = JSON.stringify(rebasedPayload);
                }
            }

            const epochBeforeWrite = snapshotEpoch;
            let nextSnapshot = null;
            let committedPatchOperations = null;
            let saved = false;
            let reconciledInFlight = false;
            const previousSnapshot = getSettingsSnapshot();

            if (!options.directSave && isPlainObject(previousSnapshot)) {
                if (options.asyncDiff && typeof diffSerializedSettingsWithWorker === 'function') {
                    try {
                        workerDiff = await diffSerializedSettingsWithWorker(previousSnapshot, effectiveSerializedPayload, { maxOperations: 4000 });
                    } catch (error) {
                        console.warn('Falling back to synchronous object patch diff', error);
                        workerDiff = null;
                    }
                }

                let operations;
                if (workerDiff) {
                    operations = workerDiff.operations;
                } else {
                    nextSnapshot = parseNormalizedSettingsObject(effectiveSerializedPayload);
                    operations = buildObjectPatchOperations(previousSnapshot, nextSnapshot, { maxOperations: 4000 });
                }

                if (operations.length === 0) {
                    workerDiff?.discard();
                    workerDiff = null;
                    return buildSavedOutcome(effectiveSerializedPayload);
                } else if (shouldUseSettingsPatch(operations)) {
                    incrementReadPublication();
                    const patchResult = await fetch('/api/settings/patch', {
                        method: 'POST',
                        headers: getRequestHeaders(),
                        body: JSON.stringify({ operations }),
                        cache: 'no-cache',
                    });
                    if (patchResult.status === 409) {
                        await rejectSettingsPatchConflict(patchResult);
                    }
                    saved = patchResult.ok;
                    if (saved) {
                        committedPatchOperations = operations;
                        reconciledInFlight = snapshotEpoch !== epochBeforeWrite;
                        if (reconciledInFlight) {
                            workerDiff?.discard();
                            workerDiff = null;
                            const latestSnapshot = getSettingsSnapshot();
                            const baseSnapshot = isPlainObject(latestSnapshot)
                                ? structuredClone(latestSnapshot)
                                : structuredClone(previousSnapshot);
                            nextSnapshot = applyCommittedSnapshotOperations(baseSnapshot, operations);
                        } else {
                            const workerCommitted = workerDiff ? workerDiff.commit() !== false : false;
                            if (!workerCommitted) {
                                workerDiff = null;
                            }
                            nextSnapshot = nextSnapshot ?? applyCommittedSnapshotOperations(previousSnapshot, operations);
                        }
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
                    body: effectiveSerializedPayload,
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
                reconciledInFlight = snapshotEpoch !== epochBeforeWrite;
                if (reconciledInFlight) {
                    workerDiff?.discard();
                    workerDiff = null;
                    const concurrentOps = collectReconcileOperationsSince(epochBeforeWrite, snapshotEpoch);
                    const savedBase = parseNormalizedSettingsObject(effectiveSerializedPayload);
                    nextSnapshot = concurrentOps.length > 0
                        ? applyCommittedSnapshotOperations(savedBase, concurrentOps)
                        : savedBase;
                } else {
                    const workerCommitted = workerDiff ? workerDiff.commit() !== false : false;
                    if (!workerCommitted) {
                        workerDiff = null;
                    }
                    nextSnapshot = nextSnapshot ?? parseNormalizedSettingsObject(effectiveSerializedPayload);
                }
            }

            const finalSerialized = reconciledInFlight
                ? JSON.stringify(nextSnapshot)
                : effectiveSerializedPayload;

            if (committedPatchOperations && typeof applyPersistedSettingsPatch === 'function') {
                applyPersistedSettingsPatch(committedPatchOperations, finalSerialized);
            } else {
                onSettingsPersisted(parseNormalizedSettingsObject(finalSerialized));
            }
            rememberSettingsSnapshot(nextSnapshot, {
                serialized: finalSerialized,
                syncWorker: reconciledInFlight || !workerDiff,
                takeOwnership: true,
            });
            return buildSavedOutcome(finalSerialized);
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
            deferSequence += 1;
            return { ok: false, status: 'deferred', reason: 'data_import' };
        }
        const normalizedOptions = normalizeOptions(options);
        if (!isSettingsReady()) {
            console.warn('Settings not ready, scheduling another save');
            scheduleDebouncedSave(loopCounter, normalizedOptions);
            deferSequence += 1;
            return { ok: false, status: 'deferred', reason: 'not_ready' };
        }

        // downstream-limit(protocol): bounds deferred save retries under temporary response-length override so a stuck override cannot block settings persistence indefinitely
        const MAX_RETRIES = 3;
        if (isTempResponseLengthCustomized()) {
            if (loopCounter < MAX_RETRIES) {
                console.warn('Response length is currently being overridden, scheduling another save');
                scheduleDebouncedSave(++loopCounter, normalizedOptions);
                deferSequence += 1;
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

        const capturedEpoch = snapshotEpoch;
        const previous = settingsSaveInFlight;
        const attempt = (async () => {
            if (previous) await previous;
            return saveSettingsInternal(serializedPayload, normalizedOptions, capturedEpoch);
        })();
        settingsSaveInFlight = attempt;

        const lifecycle = (async () => {
            const outcome = await attempt;
            if (settingsSaveInFlight === attempt) settingsSaveInFlight = null;
            if (outcome.ok) {
                normalizedOptions.onSaved?.();
                activeEmitLifecycles.add(lifecycle);
                let emitPromise;
                syncEmitDepth += 1;
                try {
                    emitPromise = Promise.resolve(emitSettingsUpdated({ cardPresetSave }));
                } finally {
                    syncEmitDepth -= 1;
                }
                try {
                    await emitPromise;
                } finally {
                    activeEmitLifecycles.delete(lifecycle);
                }
            }
            return outcome;
        })();

        activeSaves.add(lifecycle);
        try {
            return await lifecycle;
        } finally {
            activeSaves.delete(lifecycle);
            pruneInFlightReconcileLogIfIdle();
        }
    }

    function getTrackedSavesToAwait({ includeEmitLifecycles }) {
        if (includeEmitLifecycles) {
            return [...activeSaves];
        }
        return [...activeSaves].filter((promise) => !activeEmitLifecycles.has(promise));
    }

    function hasPendingOrActiveSaves({ includeEmitLifecycles }) {
        if (settingsSaveInFlight) {
            return true;
        }
        if (includeEmitLifecycles) {
            return activeSaves.size > 0;
        }
        for (const promise of activeSaves) {
            if (!activeEmitLifecycles.has(promise)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Flushes any pending debounced save and awaits every in-flight or chained
     * save attempt before resolving so subsequent atomic server mutations do not
     * race with stale browser writes. External callers wait for independent
     * `SETTINGS_UPDATED` listeners to settle while re-entrant calls from inside
     * a listener avoid self-deadlock.
     *
     * @returns {Promise<void>}
     */
    async function flushPendingSettingsSave() {
        const isReentrantFromEmit = syncEmitDepth > 0;
        const includeEmitLifecycles = !isReentrantFromEmit;
        while (true) {
            const beforeDeferSeq = deferSequence;
            const hadActiveBefore = hasPendingOrActiveSaves({ includeEmitLifecycles });
            const flushed = typeof flushDebouncedSave === 'function' ? flushDebouncedSave() : undefined;
            const flushedOutcome = flushed && typeof flushed.then === 'function' ? await flushed : flushed;
            const hadActiveAfterFlush = hasPendingOrActiveSaves({ includeEmitLifecycles });

            if (settingsSaveInFlight) {
                await settingsSaveInFlight;
            }
            const trackedSaves = getTrackedSavesToAwait({ includeEmitLifecycles });
            if (trackedSaves.length > 0) {
                await Promise.allSettled(trackedSaves);
            }

            if (flushedOutcome?.status === 'deferred' || deferSequence !== beforeDeferSeq) {
                break;
            }

            const hasPending = typeof isDebouncedSavePending === 'function'
                ? Boolean(isDebouncedSavePending())
                : (hadActiveBefore || hadActiveAfterFlush);

            if (!hasPending && !hasPendingOrActiveSaves({ includeEmitLifecycles })) {
                break;
            }
        }
    }

    /**
     * Validates server delta operations and stages the reconciled snapshot
     * update without mutating `previousSnapshot` or syncing the diff worker
     * until the returned commit callback is invoked.
     *
     * @param {Array<object> | null | undefined} operations
     * @returns {() => void}
     */
    function prepareServerSettingsDelta(operations) {
        if (operations == null) {
            return () => {};
        }
        const parsed = validateSettingsDeltaOperations(operations);
        if (parsed.length === 0) {
            return () => {};
        }
        const clonedOperations = cloneDeltaValue(operations);
        const previousSnapshot = getSettingsSnapshot();
        if (!isPlainObject(previousSnapshot)) {
            return () => {
                snapshotEpoch += 1;
                if (settingsSaveInFlight || activeSaves.size > 0) {
                    inFlightReconcileLog.push({ epoch: snapshotEpoch, operations: clonedOperations });
                }
            };
        }
        const nextSnapshot = applyCommittedSnapshotOperations(structuredClone(previousSnapshot), clonedOperations);
        return () => {
            snapshotEpoch += 1;
            if (settingsSaveInFlight || activeSaves.size > 0) {
                inFlightReconcileLog.push({ epoch: snapshotEpoch, operations: clonedOperations });
            }
            rememberSettingsSnapshot(nextSnapshot, { syncWorker: true, takeOwnership: true });
        };
    }

    /**
     * Applies server-returned RFC 6902 settings delta operations to the stored
     * baseline snapshot and re-seeds the diff worker without triggering a save.
     *
     * @param {Array<object> | null | undefined} operations
     * @returns {void}
     */
    function reconcileServerSettingsDelta(operations) {
        prepareServerSettingsDelta(operations)();
    }

    return {
        saveSettings,
        saveSettingsInternal,
        getInFlightPromise: () => settingsSaveInFlight,
        getSnapshotEpoch: () => snapshotEpoch,
        flushPendingSettingsSave,
        prepareServerSettingsDelta,
        reconcileServerSettingsDelta,
    };
}

/**
 * Creates a debounced save runner exposing `.pending()`, `.cancel()`, and `.flush()`.
 *
 * @template {(...args: any[]) => any} T
 * @param {T} fn
 * @param {number} delayMs
 * @returns {T & { pending: () => boolean, cancel: () => void, flush: () => ReturnType<T> | undefined }}
 */
export function createFlushableDebouncedSave(fn, delayMs) {
    if (typeof fn !== 'function') {
        throw new TypeError('Debounced save target must be a function.');
    }
    let timer = null;
    let pendingArgs = null;

    return Object.assign(
        function debouncedSave(...args) {
            clearTimeout(timer);
            pendingArgs = args;
            timer = setTimeout(() => {
                const invokeArgs = pendingArgs || [];
                timer = null;
                pendingArgs = null;
                fn(...invokeArgs);
            }, delayMs);
        },
        {
            pending() {
                return timer !== null;
            },
            cancel() {
                if (timer !== null) {
                    clearTimeout(timer);
                    timer = null;
                }
                pendingArgs = null;
            },
            flush() {
                if (timer === null) {
                    return undefined;
                }
                const invokeArgs = pendingArgs || [];
                clearTimeout(timer);
                timer = null;
                pendingArgs = null;
                return fn(...invokeArgs);
            },
        },
    );
}

/**
 * Composes atomic server delta reconciliation across the coordinator snapshot,
 * diff worker, live in-memory mirrors, `selected_world_info`, and persisted
 * `settings` object so any mid-batch validation or path failure leaves all
 * stores unchanged.
 *
 * @param {{
 *   coordinator: ReturnType<typeof createSettingsSaveCoordinator>,
 *   getMirrors: () => Record<string, object | Array<any>>,
 *   getPrefixMirrors?: () => Array<[string | Array<string>, object | Array<any>]>,
 *   getScalars?: () => Record<string, { set: (value: any) => void }>,
 *   getSelectedWorldInfo?: () => Array<any> | null,
 *   getWorldInfo?: () => Record<string, any> | null,
 *   getPersistedSettings?: () => any,
 *   setPersistedSettings?: (next: any) => void,
 *   isPersistedSettingsSynced?: () => boolean,
 *   applyCommittedSnapshotOperations?: (baseState: any, operations: Array<object>) => any,
 * }} deps
 */
export function createLiveSettingsDeltaController({
    coordinator,
    getMirrors,
    getPrefixMirrors = () => [],
    getScalars = () => ({}),
    getSelectedWorldInfo = () => null,
    getWorldInfo = () => null,
    getPersistedSettings = () => null,
    setPersistedSettings = () => {},
    isPersistedSettingsSynced = () => false,
    applyCommittedSnapshotOperations = defaultApplyCommittedSnapshotOperations,
}) {
    function buildLiveTargetsAndSelectionSync() {
        let touchedWorldInfoGlobalSelect = false;
        return {
            mirrors: getMirrors(),
            prefixMirrors: getPrefixMirrors(),
            scalars: getScalars(),
            onMutation: ({ segments }) => {
                if (isWorldInfoGlobalSelectSegment(segments)) {
                    touchedWorldInfoGlobalSelect = true;
                }
            },
            syncSelection: () => {
                if (!touchedWorldInfoGlobalSelect) {
                    return;
                }
                const selectedWorldInfo = getSelectedWorldInfo();
                const worldInfo = getWorldInfo();
                if (Array.isArray(selectedWorldInfo) && worldInfo?.globalSelect !== selectedWorldInfo) {
                    const nextGlobalSelect = Array.isArray(worldInfo?.globalSelect) ? worldInfo.globalSelect : [];
                    selectedWorldInfo.splice(0, selectedWorldInfo.length, ...nextGlobalSelect);
                }
            },
        };
    }

    function applyToMemory(operations) {
        const { mirrors, prefixMirrors, scalars, onMutation, syncSelection } = buildLiveTargetsAndSelectionSync();
        const prepared = prepareSettingsDeltaToLiveMirrors(operations, {
            mirrors,
            prefixMirrors,
            scalars,
            onMutation,
        });
        const mutated = prepared.commit();
        if (mutated) {
            syncSelection();
        }
        return mutated;
    }

    function reconcile(operations) {
        if (operations == null) {
            return;
        }
        if (!Array.isArray(operations)) {
            throw new TypeError('Settings delta operations must be an array.');
        }
        if (operations.length === 0) {
            return;
        }

        const commitSnapshot = coordinator.prepareServerSettingsDelta(operations);
        const { mirrors, prefixMirrors, scalars, onMutation, syncSelection } = buildLiveTargetsAndSelectionSync();
        const preparedMirrors = prepareSettingsDeltaToLiveMirrors(operations, {
            mirrors,
            prefixMirrors,
            scalars,
            onMutation,
        });

        let shouldUpdatePersisted = false;
        let nextPersistedSettings;
        const currentPersisted = getPersistedSettings();
        if (isPersistedSettingsSynced() && isPlainObject(currentPersisted)) {
            nextPersistedSettings = applyCommittedSnapshotOperations(structuredClone(currentPersisted), operations);
            shouldUpdatePersisted = true;
        }

        commitSnapshot();
        const mutated = preparedMirrors.commit();
        if (mutated) {
            syncSelection();
        }
        if (shouldUpdatePersisted) {
            setPersistedSettings(nextPersistedSettings);
        }
    }

    return {
        applyToMemory,
        reconcile,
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
    let epoch = 0;

    function remember(nextSettings = null, { serialized = null, syncWorker = true, takeOwnership = false, worker = null } = {}) {
        epoch += 1;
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
        getEpoch: () => epoch,
        getWorkerSeedPayload,
        markWorkerSeeded,
        markWorkerReset,
    };
}
