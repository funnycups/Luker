import { resolveJsonResourceValidator } from '../http-resource-cache.js';
import { getDefaultPresetFile, getDefaultPresets } from '../content-seeding/index.js';
import { invalidateSkillMemoryIndex } from '../skills/index-invalidation.js';
import { inspectUserSkillScope } from '../skills/repository.js';
import {
    ConflictError,
    InvalidArgumentError,
    NotFoundError,
    PatchMissingParentError,
    PatchTestFailedError,
    UnreadableResourceError,
    UnsafePatchPathError,
    UnsupportedPatchOpError,
} from '../storage/errors.js';
import { getPresetRepo, getSettingsRepo, getStorageEngine } from '../storage/index.js';
import { cloneJsonRecord, encodeJsonPointerSegment, isPlainRecord } from '../storage/json-utils.js';
import { assertSafeRepoName } from '../storage/name-validation.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { PRESET_FOLDER_BY_API_ID } from '../storage/repositories/preset-repo.js';
import { withCompositeWorldMutation } from '../storage/world-reference-coordination.js';
import { rollbackStagedTrashEntry, stageTrashEntry, withOptionalSyncGate } from '../trash/service.js';
import sanitize from 'sanitize-filename';
import {
    PresetConflictError,
    PresetNotFoundError,
    PresetValidationError,
} from './errors.js';

const ADVANCED_FORMATTING_SELECTION_KEY = Object.freeze({
    context: 'preset',
    instruct: 'preset',
    sysprompt: 'name',
    reasoning: 'name',
});

function resolveOwner(owner) {
    const handle = String(owner?.handle || '').trim();
    if (!handle) {
        throw new PresetValidationError('Invalid preset owner: missing handle.');
    }
    return {
        handle,
        directories: owner?.directories ?? null,
    };
}

function assertValidApiId(apiId) {
    const normalized = String(apiId || '').trim();
    if (!Object.prototype.hasOwnProperty.call(PRESET_FOLDER_BY_API_ID, normalized)) {
        throw new PresetValidationError('Unknown preset API id.');
    }
    return normalized;
}

function sanitizePresetName(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed || /^\.+$/.test(trimmed)) {
        return '';
    }
    const sanitized = sanitize(`${trimmed}.json`);
    return sanitized.toLowerCase().endsWith('.json') && sanitized.length > '.json'.length
        ? sanitized.slice(0, -'.json'.length)
        : '';
}

function assertSanitizedPresetName(raw, message = 'Expected a valid preset name.') {
    const name = sanitizePresetName(raw);
    if (!name) {
        throw new PresetValidationError(message);
    }
    return name;
}

// downstream-limit(storage): SQL `preset_states.namespace` VARCHAR(128) column and POSIX 255-byte `<preset>.state.<namespace>.json` filename budget
const PRESET_STATE_NAMESPACE_CHAR_BUDGET = 96;

function normalizePresetStateNamespace(namespace) {
    const raw = String(namespace || '').trim().toLowerCase();
    if (!raw) {
        return '';
    }
    const normalized = raw.replace(/[^a-z0-9._-]/g, '_');
    if (normalized.length > PRESET_STATE_NAMESPACE_CHAR_BUDGET) {
        throw new PresetValidationError(
            `Preset state namespace exceeds maximum length of ${PRESET_STATE_NAMESPACE_CHAR_BUDGET} characters.`,
        );
    }
    return normalized;
}

function assertPresetStateNamespace(namespace) {
    const normalized = normalizePresetStateNamespace(namespace);
    if (!normalized) {
        throw new PresetValidationError('Expected a state namespace string.');
    }
    return normalized;
}

function assertSafeLookupSegment(raw, fieldName) {
    if (typeof raw !== 'string') {
        throw new PresetValidationError(`${fieldName} must be a non-empty string.`);
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\\x00]/.test(trimmed)) {
        throw new PresetValidationError(`Invalid ${fieldName}.`);
    }
    return trimmed;
}

function assertSafePresetRepoName(rawName, options) {
    try {
        return assertSafeRepoName(rawName, options);
    } catch (err) {
        if (err instanceof InvalidArgumentError) {
            throw new PresetValidationError(err.message);
        }
        throw err;
    }
}

function presetFolderForApiId(apiId, directories) {
    const dirKey = PRESET_FOLDER_BY_API_ID[apiId];
    if (!dirKey || !directories) return null;
    return directories[dirKey] ?? null;
}

function getDistinctOtherDirKeyRepresentativeApiIds(targetApiId) {
    const targetDirKey = PRESET_FOLDER_BY_API_ID[targetApiId];
    const seenDirKeys = new Set([targetDirKey]);
    const reps = [];
    for (const [apiId, dirKey] of Object.entries(PRESET_FOLDER_BY_API_ID)) {
        if (seenDirKeys.has(dirKey)) {
            continue;
        }
        seenDirKeys.add(dirKey);
        reps.push(apiId);
    }
    return reps;
}

async function isPresetNameSharedInOtherDirKeys(presetRepo, handle, targetApiId, presetName) {
    for (const otherApiId of getDistinctOtherDirKeyRepresentativeApiIds(targetApiId)) {
        if (await presetRepo.exists(handle, otherApiId, presetName)) {
            return true;
        }
    }
    return false;
}

function getPresetGroupApiKeys(apiId) {
    return (apiId === 'kobold' || apiId === 'koboldhorde')
        ? ['kobold', 'koboldhorde']
        : [apiId];
}

function getSelectedPresetSettingEntries(apiId, liveSettings) {
    const entries = [];
    if (!isPlainRecord(liveSettings)) {
        return entries;
    }
    if (apiId === 'openai') {
        if (isPlainRecord(liveSettings.oai_settings)) {
            if (typeof liveSettings.oai_settings.preset_settings_openai === 'string') {
                entries.push({ path: '/oai_settings/preset_settings_openai', value: liveSettings.oai_settings.preset_settings_openai, emptyValue: '' });
            }
            if (typeof liveSettings.oai_settings.global_preset_settings_openai === 'string') {
                entries.push({ path: '/oai_settings/global_preset_settings_openai', value: liveSettings.oai_settings.global_preset_settings_openai, emptyValue: '' });
            }
        }
        if (typeof liveSettings.preset_settings_openai === 'string') {
            entries.push({ path: '/preset_settings_openai', value: liveSettings.preset_settings_openai, emptyValue: '' });
        }
        if (typeof liveSettings.global_preset_settings_openai === 'string') {
            entries.push({ path: '/global_preset_settings_openai', value: liveSettings.global_preset_settings_openai, emptyValue: '' });
        }
    } else if (apiId === 'novel') {
        if (isPlainRecord(liveSettings.nai_settings) && typeof liveSettings.nai_settings.preset_settings_novel === 'string') {
            entries.push({ path: '/nai_settings/preset_settings_novel', value: liveSettings.nai_settings.preset_settings_novel, emptyValue: '' });
        }
        if (typeof liveSettings.preset_settings_novel === 'string') {
            entries.push({ path: '/preset_settings_novel', value: liveSettings.preset_settings_novel, emptyValue: '' });
        }
    } else if (apiId === 'kobold' || apiId === 'koboldhorde') {
        if (isPlainRecord(liveSettings.kai_settings) && typeof liveSettings.kai_settings.preset_settings === 'string') {
            entries.push({ path: '/kai_settings/preset_settings', value: liveSettings.kai_settings.preset_settings, emptyValue: 'gui' });
        }
        if (typeof liveSettings.preset_settings === 'string') {
            entries.push({ path: '/preset_settings', value: liveSettings.preset_settings, emptyValue: 'gui' });
        }
    } else if (apiId === 'textgenerationwebui') {
        if (isPlainRecord(liveSettings.textgenerationwebui_settings) && typeof liveSettings.textgenerationwebui_settings.preset === 'string') {
            entries.push({ path: '/textgenerationwebui_settings/preset', value: liveSettings.textgenerationwebui_settings.preset, emptyValue: '' });
        }
    } else if (Object.hasOwn(ADVANCED_FORMATTING_SELECTION_KEY, apiId)) {
        const selectionKey = ADVANCED_FORMATTING_SELECTION_KEY[apiId];
        if (isPlainRecord(liveSettings.power_user?.[apiId]) && typeof liveSettings.power_user[apiId][selectionKey] === 'string') {
            entries.push({ path: `/power_user/${apiId}/${selectionKey}`, value: liveSettings.power_user[apiId][selectionKey], emptyValue: '' });
        }
    }
    return entries;
}

function buildPresetRenameSettingsOps(liveSettings, apiId, oldName, newName) {
    if (!isPlainRecord(liveSettings)) {
        return [];
    }
    const operations = [];

    for (const entry of getSelectedPresetSettingEntries(apiId, liveSettings)) {
        if (entry.value === oldName) {
            operations.push({ op: 'replace', path: entry.path, value: newName });
        }
    }

    const presetGroups = liveSettings.power_user?.preset_groups;
    if (isPlainRecord(presetGroups)) {
        for (const groupApiId of getPresetGroupApiKeys(apiId)) {
            const list = presetGroups[groupApiId];
            if (!Array.isArray(list)) {
                continue;
            }
            for (let gIdx = 0; gIdx < list.length; gIdx++) {
                const group = list[gIdx];
                if (!isPlainRecord(group) || !Array.isArray(group.presets)) {
                    continue;
                }
                let changed = false;
                const nextPresets = [];
                const seen = new Set();
                for (const item of group.presets) {
                    const nextItem = item === oldName ? (changed = true, newName) : item;
                    if (typeof nextItem === 'string') {
                        if (!seen.has(nextItem)) {
                            seen.add(nextItem);
                            nextPresets.push(nextItem);
                        }
                    } else {
                        nextPresets.push(nextItem);
                    }
                }
                if (changed) {
                    operations.push({
                        op: 'replace',
                        path: `/power_user/preset_groups/${encodeJsonPointerSegment(groupApiId)}/${gIdx}/presets`,
                        value: nextPresets,
                    });
                }
            }
        }
    }

    return operations;
}

function buildPresetDeleteSettingsPlan(liveSettings, apiId, deletedNameSet) {
    if (!isPlainRecord(liveSettings) || deletedNameSet.size === 0) {
        return { operations: [], rollbackRules: [] };
    }
    const operations = [];
    const rollbackRules = [];

    for (const entry of getSelectedPresetSettingEntries(apiId, liveSettings)) {
        if (deletedNameSet.has(entry.value)) {
            operations.push({ op: 'replace', path: entry.path, value: entry.emptyValue });
            rollbackRules.push({
                type: 'conditional_scalar',
                path: entry.path,
                value: entry.value,
                whenAbsentOrEmpty: true,
                ...(entry.emptyValue ? { whenEquals: entry.emptyValue } : {}),
                onlyIfParentExists: true,
            });
        }
    }

    const presetGroups = liveSettings.power_user?.preset_groups;
    if (isPlainRecord(presetGroups)) {
        for (const groupApiId of getPresetGroupApiKeys(apiId)) {
            const list = presetGroups[groupApiId];
            if (!Array.isArray(list)) {
                continue;
            }
            const arrayPath = `/power_user/preset_groups/${encodeJsonPointerSegment(groupApiId)}`;
            for (let gIdx = 0; gIdx < list.length; gIdx++) {
                const group = list[gIdx];
                if (!isPlainRecord(group) || !Array.isArray(group.presets)) {
                    continue;
                }
                const kept = [];
                const removed = [];
                for (const item of group.presets) {
                    if (deletedNameSet.has(item)) {
                        removed.push(item);
                    } else {
                        kept.push(item);
                    }
                }
                if (removed.length > 0) {
                    operations.push({
                        op: 'replace',
                        path: `${arrayPath}/${gIdx}/presets`,
                        value: kept,
                    });
                    if (typeof group.id === 'string' && group.id) {
                        rollbackRules.push({
                            type: 'array_item',
                            path: arrayPath,
                            matchBy: 'id',
                            mergeArrayField: 'presets',
                            mergeValue: cloneJsonRecord(removed),
                            value: cloneJsonRecord(group),
                            createIfMissing: false,
                        });
                    }
                }
            }
        }
    }

    return { operations, rollbackRules };
}

function mapPatchError(error, { state = false } = {}) {
    if (error instanceof PatchTestFailedError || error instanceof PatchMissingParentError) {
        return new PresetConflictError(
            state ? 'Preset state patch conflict.' : 'Preset patch test conflict.',
            { code: 'patch_test_failed', details: String(error?.message || '') },
        );
    }
    if (error instanceof UnsupportedPatchOpError || error instanceof UnsafePatchPathError) {
        return new PresetValidationError(
            state ? 'Invalid preset state patch payload.' : 'Invalid preset patch payload.',
            { code: 'patch_payload_invalid', details: String(error?.message || '') },
        );
    }
    return null;
}

/**
 * Lists preset names for the given API category, sorted ascending.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} apiId
 * @returns {Promise<{ names: string[] }>}
 */
export async function listPresets(owner, apiId) {
    const { handle } = resolveOwner(owner);
    const validApiId = assertValidApiId(apiId);
    const entries = await getPresetRepo().list(handle, validApiId);
    const names = entries
        .map(entry => entry?.key?.name)
        .filter(name => typeof name === 'string' && name.length > 0)
        .sort((a, b) => a.localeCompare(b));
    return { names };
}

/**
 * Reads a preset document by API category and name.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} apiId
 * @param {string} name
 * @param {{ includeEnvelope?: boolean }} [options]
 * @returns {Promise<any>}
 */
export async function getPreset(owner, apiId, name, { includeEnvelope = false } = {}) {
    const { handle } = resolveOwner(owner);
    const validApiId = assertValidApiId(apiId);
    const presetName = String(name || '');
    if (!presetName) {
        throw new PresetValidationError('Expected an API id and preset name.');
    }
    const resource = `preset:${validApiId}:${presetName}`;
    const result = await getPresetRepo().read(handle, validApiId, presetName);
    if (!result.exists) {
        if (includeEnvelope) {
            return { exists: false, valid: false, resource, value: null, cacheEntry: null };
        }
        throw new PresetNotFoundError('Preset does not exist.', { details: { resource } });
    }
    if (!result.valid) {
        const detail = result.detail || 'Preset document is not valid JSON.';
        if (includeEnvelope) {
            return { exists: true, valid: false, resource, value: null, cacheEntry: null, detail };
        }
        throw new PresetValidationError(detail, { code: 'invalid_resource', status: 422 });
    }
    return includeEnvelope
        ? { exists: true, valid: true, resource, value: result.value, cacheEntry: result.cacheEntry }
        : result.value;
}

/**
 * Reads a preset split into its core fields and per-extension ETag descriptors.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} apiId
 * @param {string} name
 * @param {{ includeEnvelope?: boolean }} [options]
 */
export async function getPresetEnvelope(owner, apiId, name, { includeEnvelope = false } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const validApiId = assertValidApiId(apiId);
    const presetName = String(name || '');
    if (!presetName) {
        throw new PresetValidationError('Expected an API id and preset name.');
    }
    const resource = `preset-envelope:${validApiId}:${presetName}`;
    const read = await getPreset(resolvedOwner, validApiId, presetName, { includeEnvelope: true });
    if (!read.exists || !read.valid) {
        if (includeEnvelope) {
            return { ...read, resource };
        }
        if (!read.exists) {
            throw new PresetNotFoundError('Preset does not exist.', { details: { resource } });
        }
        throw new PresetValidationError(read.detail || 'Preset document is not valid JSON.', {
            code: 'invalid_resource',
            status: 422,
        });
    }
    const { value, cacheEntry } = read;
    const hasSplitExtensions = isPlainRecord(value)
        && isPlainRecord(value.extensions)
        && Object.keys(value.extensions).length > 0;
    const envelopeValue = hasSplitExtensions
        ? (() => {
            const { extensions, ...core } = value;
            const extensionKeys = Object.keys(extensions).map((key) => ({
                key,
                etag: resolveJsonResourceValidator({
                    account: resolvedOwner.handle,
                    resource: `preset-ext:${validApiId}:${presetName}:${key}`,
                    value: extensions[key],
                    cacheEntry,
                }),
            }));
            return { core, extensionKeys, hasExtensions: true };
        })()
        : { core: value, extensionKeys: [], hasExtensions: false };

    return includeEnvelope
        ? { exists: true, valid: true, resource, value: envelopeValue, cacheEntry }
        : envelopeValue;
}

/**
 * Reads a single top-level extension entry from a preset document.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} apiId
 * @param {string} name
 * @param {string} key
 * @param {{ includeEnvelope?: boolean }} [options]
 */
export async function getPresetExtension(owner, apiId, name, key, { includeEnvelope = false } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const validApiId = assertValidApiId(apiId);
    const presetName = String(name || '');
    if (!presetName || typeof key !== 'string') {
        throw new PresetValidationError('Expected an API id, preset name, and extension key.');
    }
    const resource = `preset-ext:${validApiId}:${presetName}:${key}`;
    const read = await getPreset(resolvedOwner, validApiId, presetName, { includeEnvelope: true });
    if (!read.exists || !read.valid) {
        if (includeEnvelope) {
            return { ...read, resource };
        }
        if (!read.exists) {
            throw new PresetNotFoundError('Preset does not exist.', { details: { resource } });
        }
        throw new PresetValidationError(read.detail || 'Preset document is not valid JSON.', {
            code: 'invalid_resource',
            status: 422,
        });
    }
    const { value, cacheEntry } = read;
    if (!isPlainRecord(value)
        || !isPlainRecord(value.extensions)
        || !Object.prototype.hasOwnProperty.call(value.extensions, key)) {
        if (includeEnvelope) {
            return {
                exists: false,
                valid: false,
                resource,
                detail: 'Preset extension does not exist.',
                value: null,
                cacheEntry: null,
            };
        }
        throw new PresetNotFoundError('Preset extension does not exist.', { details: { resource } });
    }
    return includeEnvelope
        ? { exists: true, valid: true, resource, value: value.extensions[key], cacheEntry }
        : value.extensions[key];
}

/**
 * Saves a preset document under the validated repository name.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} apiId
 * @param {string} name
 * @param {any} preset
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ name: string }>}
 */
export async function savePreset(owner, apiId, name, preset, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    if (!preset) {
        throw new PresetValidationError('Preset payload is required.');
    }
    const validApiId = assertValidApiId(apiId);
    const safeName = assertSafePresetRepoName(name);
    assertWritable();
    await withOptionalSyncGate(resolvedOwner, syncGate, () =>
        getPresetRepo().save(resolvedOwner.handle, validApiId, safeName, preset));
    return { name: safeName };
}

/**
 * Applies RFC 6902 patch operations to an existing preset document.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} apiId
 * @param {string} name
 * @param {object[] | object} operations
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ result: 'ok', applied: number, name: string }>}
 */
export async function patchPreset(owner, apiId, name, operations, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const safeName = assertSanitizedPresetName(name, 'Preset name is required.');
    const normalizedOps = Array.isArray(operations)
        ? operations
        : (operations && typeof operations === 'object' ? [operations] : []);
    if (normalizedOps.length === 0) {
        throw new PresetValidationError('No preset patch operations found. Expected body.operations or body.operation.');
    }
    const validApiId = assertValidApiId(apiId);
    assertWritable();
    try {
        await withOptionalSyncGate(resolvedOwner, syncGate, () =>
            getPresetRepo().patch(resolvedOwner.handle, validApiId, safeName, normalizedOps));
    } catch (error) {
        if (error instanceof NotFoundError) {
            throw new PresetNotFoundError('Preset file not found.');
        }
        const mapped = mapPatchError(error, { state: false });
        if (mapped) {
            throw mapped;
        }
        throw error;
    }
    return { result: 'ok', applied: normalizedOps.length, name: safeName };
}

/**
 * Atomically renames a preset, its state sidecars, its exclusive skill scope,
 * and referencing settings entries, rolling back completed steps on fault.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ apiId: string, oldName: string, newName: string, syncGate?: boolean }} params
 */
export async function renamePreset(owner, { apiId, oldName, newName, syncGate = true } = {}) {
    assertWritable();
    const resolvedOwner = resolveOwner(owner);
    const validApiId = assertValidApiId(apiId);
    const safeOldName = assertSafeLookupSegment(oldName, 'oldName');
    const safeNewName = assertSafePresetRepoName(newName, { field: 'newName' });
    if (safeOldName === safeNewName) {
        throw new PresetValidationError('New name must be different from old name.');
    }

    const { handle, directories } = resolvedOwner;
    const userRoot = directories?.root;
    const presetRepo = getPresetRepo();
    const settingsRepo = getSettingsRepo();

    return withOptionalSyncGate(resolvedOwner, syncGate, () =>
        withCompositeWorldMutation(getStorageEngine(), handle, [], async () => {
            const oldRead = await presetRepo.read(handle, validApiId, safeOldName);
            if (!oldRead.exists) {
                throw new PresetNotFoundError('Preset not found.', { details: { apiId: validApiId, name: safeOldName } });
            }
            if (!oldRead.valid || !isPlainRecord(oldRead.value)) {
                throw new PresetValidationError(oldRead.detail || 'Preset document is not valid JSON.', {
                    code: 'invalid_resource',
                    status: 422,
                });
            }

            if (await presetRepo.exists(handle, validApiId, safeNewName)) {
                throw new PresetConflictError('Rename target already exists.', {
                    code: 'rename_target_exists',
                    details: { apiId: validApiId, name: safeNewName },
                });
            }

            const stateNamespaces = await presetRepo.listStateNamespaces(handle, validApiId, safeOldName);
            const capturedStates = {};
            if (stateNamespaces.length > 0) {
                const targetStates = await presetRepo.getStatesBatch(handle, validApiId, safeNewName, stateNamespaces);
                for (const ns of stateNamespaces) {
                    if (targetStates[ns] != null) {
                        throw new PresetConflictError('Preset state rename collision.', {
                            code: 'preset_state_rename_collision',
                            details: { newName: safeNewName, namespace: ns },
                        });
                    }
                }
                const sourceStates = await presetRepo.getStatesBatch(handle, validApiId, safeOldName, stateNamespaces);
                for (const ns of stateNamespaces) {
                    const stateDoc = sourceStates[ns];
                    if (stateDoc !== null && stateDoc !== undefined) {
                        capturedStates[ns] = cloneJsonRecord(stateDoc);
                    }
                }
            }

            const oldSkillScope = await inspectUserSkillScope(userRoot, { kind: 'preset', name: safeOldName });
            const newSkillScope = await inspectUserSkillScope(userRoot, { kind: 'preset', name: safeNewName });
            let shouldMoveSkills = false;
            if (oldSkillScope.exists && newSkillScope.dir) {
                const shared = await isPresetNameSharedInOtherDirKeys(presetRepo, handle, validApiId, safeOldName);
                if (!shared) {
                    if (newSkillScope.exists) {
                        throw new PresetConflictError('Rename target already exists.', {
                            code: 'rename_target_exists',
                            details: { target: newSkillScope.dir },
                        });
                    }
                    shouldMoveSkills = true;
                }
            }

            const nextDoc = cloneJsonRecord(oldRead.value);
            if (Object.prototype.hasOwnProperty.call(nextDoc, 'name') || Object.hasOwn(ADVANCED_FORMATTING_SELECTION_KEY, validApiId)) {
                nextDoc.name = safeNewName;
            }

            const rollbacks = [];
            let renamedStates = 0;
            let movedSkills = false;
            let settingsOps = [];

            try {
                await presetRepo.save(handle, validApiId, safeNewName, nextDoc);
                rollbacks.push(() => presetRepo.delete(handle, validApiId, safeNewName));

                if (stateNamespaces.length > 0) {
                    renamedStates = await presetRepo.renameStates(handle, validApiId, safeOldName, safeNewName);
                    rollbacks.push(async () => {
                        await presetRepo.deleteAllStates(handle, validApiId, safeNewName);
                        for (const [ns, stateDoc] of Object.entries(capturedStates)) {
                            await presetRepo.setState(handle, validApiId, safeOldName, ns, stateDoc);
                        }
                    });
                }

                if (shouldMoveSkills && oldSkillScope.skillsRepo) {
                    await oldSkillScope.skillsRepo.renameScope({ kind: 'preset', name: safeOldName }, safeNewName);
                    movedSkills = true;
                    rollbacks.push(async () => {
                        const currentNewScope = await inspectUserSkillScope(userRoot, { kind: 'preset', name: safeNewName });
                        const currentOldScope = await inspectUserSkillScope(userRoot, { kind: 'preset', name: safeOldName });
                        if (currentNewScope.exists && !currentOldScope.exists && currentNewScope.skillsRepo) {
                            await currentNewScope.skillsRepo.renameScope({ kind: 'preset', name: safeNewName }, safeOldName);
                        }
                    });
                }

                const liveSettings = (await settingsRepo.get(handle)) ?? null;
                settingsOps = buildPresetRenameSettingsOps(liveSettings, validApiId, safeOldName, safeNewName);
                if (settingsOps.length > 0) {
                    const prevSettingsSnapshot = cloneJsonRecord(liveSettings);
                    await settingsRepo.patch(handle, settingsOps);
                    rollbacks.push(() => settingsRepo.save(handle, prevSettingsSnapshot));
                }

                await presetRepo.delete(handle, validApiId, safeOldName);
            } catch (err) {
                for (let i = rollbacks.length - 1; i >= 0; i--) {
                    try {
                        await rollbacks[i]();
                    } catch (rollbackErr) {
                        console.error('[presets] failed to roll back atomic rename step:', rollbackErr);
                    }
                }
                throw err;
            }

            if (movedSkills) {
                invalidateSkillMemoryIndex(handle);
            }

            return {
                ok: true,
                apiId: validApiId,
                oldName: safeOldName,
                newName: safeNewName,
                renamedStates,
                movedSkills,
                settingsDelta: { operations: settingsOps },
            };
        }));
}

/**
 * Deletes a single preset and cascades deletion of its exclusive skill scope
 * (invalidating the skill memory index when skills are removed).
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} apiId
 * @param {string} name
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true, apiId: string, name: string, deletedSkills: boolean }>}
 */
export async function deletePreset(owner, apiId, name, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const validApiId = assertValidApiId(apiId);
    const safeName = assertSanitizedPresetName(name, 'Expected a valid preset name.');
    assertWritable();

    const { handle, directories } = resolvedOwner;
    const repo = getPresetRepo();
    let deletedSkills = false;

    await withOptionalSyncGate(resolvedOwner, syncGate, async () => {
        if (!(await repo.exists(handle, validApiId, safeName))) {
            throw new PresetNotFoundError('Preset not found.', { details: { apiId: validApiId, name: safeName } });
        }
        await repo.delete(handle, validApiId, safeName);
        const skillScope = await inspectUserSkillScope(directories?.root, { kind: 'preset', name: safeName });
        if (skillScope.exists) {
            const shared = await isPresetNameSharedInOtherDirKeys(repo, handle, validApiId, safeName);
            if (!shared && skillScope.skillsRepo) {
                await skillScope.skillsRepo.deleteScope({ kind: 'preset', name: safeName });
                invalidateSkillMemoryIndex(handle);
                deletedSkills = true;
            }
        }
    });

    return { ok: true, apiId: validApiId, name: safeName, deletedSkills };
}

/**
 * Deletes one or more presets atomically with optional trash staging, settings
 * reference cleanup, skill-scope cascade, and LIFO rollback on fault.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ apiId: string, names: string[], undoable?: boolean, syncGate?: boolean }} params
 */
export async function deletePresetsBatch(owner, { apiId, names, undoable = true, syncGate = true } = {}) {
    assertWritable();
    const resolvedOwner = resolveOwner(owner);
    const validApiId = assertValidApiId(apiId);
    if (!Array.isArray(names)) {
        throw new PresetValidationError('names must be an array.');
    }
    if (typeof undoable !== 'boolean') {
        throw new PresetValidationError('undoable must be a boolean.');
    }

    const requestedNames = [];
    const seen = new Set();
    for (const raw of names) {
        const safe = assertSafeLookupSegment(raw, 'names[]');
        if (!seen.has(safe)) {
            seen.add(safe);
            requestedNames.push(safe);
        }
    }
    if (requestedNames.length === 0) {
        throw new PresetValidationError('names must be a non-empty array.');
    }

    const { handle, directories } = resolvedOwner;
    const userRoot = directories?.root;
    const presetRepo = getPresetRepo();
    const settingsRepo = getSettingsRepo();

    return withOptionalSyncGate(resolvedOwner, syncGate, () =>
        withCompositeWorldMutation(getStorageEngine(), handle, [], async () => {
            const resolvedPresets = [];
            const failed = [];
            const fsMoves = [];
            const skillNamesToDelete = [];

            for (const name of requestedNames) {
                const readRes = await presetRepo.read(handle, validApiId, name);
                if (!readRes.exists) {
                    if (requestedNames.length === 1) {
                        throw new PresetNotFoundError('Preset not found.', { details: { apiId: validApiId, name } });
                    }
                    failed.push({ name, code: 'not_found', error: 'Preset does not exist.' });
                    continue;
                }
                if (!readRes.valid || !isPlainRecord(readRes.value)) {
                    if (undoable !== false) {
                        failed.push({ name, code: 'invalid_resource', error: readRes.detail || 'Preset document is not valid JSON.' });
                        continue;
                    }
                }

                const namespaces = await presetRepo.listStateNamespaces(handle, validApiId, name);
                const states = {};
                let unreadableStateError = null;
                for (const ns of namespaces) {
                    try {
                        const stateDoc = await presetRepo.getState(handle, validApiId, name, ns);
                        if (stateDoc !== null && stateDoc !== undefined) {
                            states[ns] = cloneJsonRecord(stateDoc);
                        }
                    } catch (err) {
                        if (err?.code === 'PRESET_DOCUMENT_INVALID' || err instanceof UnreadableResourceError) {
                            if (undoable !== false) {
                                unreadableStateError = err;
                                break;
                            }
                            console.warn(`[presets] force-deleting unreadable preset state ${validApiId}/${name} [${ns}]:`, err.message);
                            continue;
                        }
                        throw err;
                    }
                }
                if (unreadableStateError) {
                    failed.push({
                        name,
                        code: 'invalid_resource',
                        error: unreadableStateError.message || 'Preset state document is not valid JSON.',
                    });
                    continue;
                }

                const skillScope = await inspectUserSkillScope(userRoot, { kind: 'preset', name });
                if (skillScope.exists) {
                    const shared = await isPresetNameSharedInOtherDirKeys(presetRepo, handle, validApiId, name);
                    if (!shared) {
                        fsMoves.push({ from: skillScope.dir, kind: 'skill_dir', skillScope: true });
                        skillNamesToDelete.push({ name, skillsRepo: skillScope.skillsRepo });
                    }
                }

                resolvedPresets.push({
                    name,
                    doc: readRes.valid && isPlainRecord(readRes.value) ? cloneJsonRecord(readRes.value) : null,
                    states,
                });
            }

            if (resolvedPresets.length === 0) {
                return {
                    ok: true,
                    apiId: validApiId,
                    undoToken: null,
                    expiresAt: null,
                    deleted: [],
                    failed,
                    settingsDelta: { operations: [] },
                };
            }

            const deletedNames = resolvedPresets.map((item) => item.name);
            const deletedNameSet = new Set(deletedNames);
            const liveSettings = (await settingsRepo.get(handle)) ?? null;
            const { operations: settingsOps, rollbackRules: settingsRollback } = buildPresetDeleteSettingsPlan(
                liveSettings,
                validApiId,
                deletedNameSet,
            );

            let staged = null;
            if (undoable !== false) {
                staged = await stageTrashEntry(resolvedOwner, {
                    kind: 'preset',
                    fsMoves,
                    repoRecords: resolvedPresets.map((item) => ({
                        kind: 'preset',
                        apiId: validApiId,
                        name: item.name,
                        doc: item.doc,
                        states: item.states,
                    })),
                    settingsRollback,
                    summary: { apiId: validApiId, names: deletedNames },
                });
            }

            const repoRollbacks = [];
            try {
                for (const item of resolvedPresets) {
                    await presetRepo.delete(handle, validApiId, item.name);
                    if (item.doc) {
                        repoRollbacks.push(async () => {
                            await presetRepo.save(handle, validApiId, item.name, item.doc);
                            for (const [ns, stateDoc] of Object.entries(item.states || {})) {
                                await presetRepo.setState(handle, validApiId, item.name, ns, stateDoc);
                            }
                        });
                    }
                }

                if (settingsOps.length > 0) {
                    const prevSettingsSnapshot = cloneJsonRecord(liveSettings);
                    await settingsRepo.patch(handle, settingsOps);
                    repoRollbacks.push(() => settingsRepo.save(handle, prevSettingsSnapshot));
                }

                if (undoable === false) {
                    for (const target of skillNamesToDelete) {
                        if (target.skillsRepo) {
                            await target.skillsRepo.deleteScope({ kind: 'preset', name: target.name });
                        }
                    }
                }
            } catch (err) {
                for (let i = repoRollbacks.length - 1; i >= 0; i--) {
                    try {
                        await repoRollbacks[i]();
                    } catch (rollbackErr) {
                        console.error('[presets] failed to roll back batch delete step:', rollbackErr);
                    }
                }
                if (staged) {
                    await rollbackStagedTrashEntry(resolvedOwner, staged);
                }
                throw err;
            }

            if (fsMoves.length > 0) {
                invalidateSkillMemoryIndex(handle);
            }

            return {
                ok: true,
                apiId: validApiId,
                undoToken: staged?.tokenId ?? null,
                expiresAt: staged?.expiresAt ?? null,
                deleted: deletedNames,
                failed,
                settingsDelta: { operations: settingsOps },
            };
        }));
}

/**
 * Looks up a bundled default preset template without mutating user storage.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} apiId
 * @param {string} name
 * @returns {Promise<{ isDefault: boolean, preset: Record<string, any> }>}
 */
export async function getDefaultPreset(owner, apiId, name) {
    const { directories } = resolveOwner(owner);
    if (!directories) {
        throw new PresetValidationError('Invalid preset owner: missing directories.');
    }
    const safeName = sanitizePresetName(name);
    const defaultPresets = getDefaultPresets(directories);
    const folder = presetFolderForApiId(apiId, directories);
    const defaultPreset = folder
        ? defaultPresets.find(p => p.name === safeName && p.folder === folder)
        : null;

    if (!defaultPreset) {
        return { isDefault: false, preset: {} };
    }
    return {
        isDefault: true,
        preset: getDefaultPresetFile(defaultPreset.filename) || {},
    };
}

/**
 * Overwrites a default preset document in-place while preserving its state
 * sidecars, preset skill scopes, and `power_user.preset_groups` membership.
 * @param {{ handle: string, directories?: object }} owner
 * @param {{ apiId: string, name: string, syncGate?: boolean }} params
 * @returns {Promise<{ ok: true, apiId: string, name: string, preset: Record<string, any> }>}
 */
export async function restoreDefaultPreset(owner, { apiId, name, syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    if (!resolvedOwner.directories) {
        throw new PresetValidationError('Invalid preset owner: missing directories.');
    }
    const validApiId = assertValidApiId(apiId);
    const safeName = assertSanitizedPresetName(name, 'Expected a valid preset name.');
    assertWritable();

    const { isDefault, preset } = await getDefaultPreset(resolvedOwner, validApiId, safeName);
    if (!isDefault) {
        throw new PresetNotFoundError('Default preset not found.', {
            code: 'default_preset_not_found',
            details: { apiId: validApiId, name: safeName },
        });
    }
    if (!isPlainRecord(preset) || Object.keys(preset).length === 0) {
        throw new PresetValidationError('Default preset cannot be restored.', {
            code: 'empty_default_preset',
            details: { apiId: validApiId, name: safeName },
        });
    }

    const restoredDoc = cloneJsonRecord(preset);
    await withOptionalSyncGate(resolvedOwner, syncGate, () =>
        getPresetRepo().save(resolvedOwner.handle, validApiId, safeName, restoredDoc));

    return {
        ok: true,
        apiId: validApiId,
        name: safeName,
        preset: restoredDoc,
    };
}

/**
 * Reads a namespaced preset state sidecar document.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} apiId
 * @param {string} name
 * @param {string} namespace
 */
export async function getPresetState(owner, apiId, name, namespace) {
    const { handle } = resolveOwner(owner);
    const validApiId = assertValidApiId(apiId);
    const safeName = assertSanitizedPresetName(name, 'Invalid preset target payload.');
    const safeNamespace = assertPresetStateNamespace(namespace);
    return getPresetRepo().getState(handle, validApiId, safeName, safeNamespace);
}

/**
 * Reads multiple namespaced preset state documents in a single repository transaction.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} apiId
 * @param {string} name
 * @param {string[]} namespaces
 * @returns {Promise<Record<string, any>>}
 */
export async function getPresetStatesBatch(owner, apiId, name, namespaces) {
    const rawNamespaces = Array.isArray(namespaces) ? namespaces : [];
    const seen = new Set();
    const normalized = [];
    for (const ns of rawNamespaces) {
        const safeNs = normalizePresetStateNamespace(ns);
        if (!safeNs || seen.has(safeNs)) {
            continue;
        }
        seen.add(safeNs);
        normalized.push(safeNs);
    }
    if (normalized.length === 0) {
        throw new PresetValidationError('Expected body.namespaces array.');
    }
    const { handle } = resolveOwner(owner);
    const validApiId = assertValidApiId(apiId);
    const safeName = assertSanitizedPresetName(name, 'Invalid preset target payload.');
    return getPresetRepo().getStatesBatch(handle, validApiId, safeName, normalized);
}

/**
 * Replaces a namespaced preset state sidecar document.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} apiId
 * @param {string} name
 * @param {string} namespace
 * @param {any} doc
 * @param {{ syncGate?: boolean }} [options]
 */
export async function setPresetState(owner, apiId, name, namespace, doc, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const validApiId = assertValidApiId(apiId);
    const safeName = assertSanitizedPresetName(name, 'Invalid preset target payload.');
    const safeNamespace = assertPresetStateNamespace(namespace);
    assertWritable();
    await withOptionalSyncGate(resolvedOwner, syncGate, () =>
        getPresetRepo().setState(resolvedOwner.handle, validApiId, safeName, safeNamespace, doc));
    return { ok: true };
}

/**
 * Applies RFC 6902 patch operations to a preset state sidecar atomically inside
 * a single repository transaction.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} apiId
 * @param {string} name
 * @param {string} namespace
 * @param {object[] | object} operations
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true, applied: number, created: boolean }>}
 */
export async function patchPresetState(owner, apiId, name, namespace, operations, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const validApiId = assertValidApiId(apiId);
    const safeName = assertSanitizedPresetName(name, 'Invalid preset target payload.');
    const safeNamespace = assertPresetStateNamespace(namespace);
    const normalizedOps = Array.isArray(operations)
        ? operations
        : (operations && typeof operations === 'object' ? [operations] : []);
    if (normalizedOps.length === 0) {
        throw new PresetValidationError('No preset state patch operations found. Expected body.operations or body.operation.');
    }
    assertWritable();
    try {
        const result = await withOptionalSyncGate(resolvedOwner, syncGate, () =>
            getPresetRepo().patchState(resolvedOwner.handle, validApiId, safeName, safeNamespace, normalizedOps));
        return {
            ok: true,
            applied: result.applied,
            created: result.created,
        };
    } catch (error) {
        const mapped = mapPatchError(error, { state: true });
        if (mapped) {
            throw mapped;
        }
        throw error;
    }
}

/**
 * Deletes a single namespaced preset state sidecar.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} apiId
 * @param {string} name
 * @param {string} namespace
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true, deleted: boolean }>}
 */
export async function deletePresetState(owner, apiId, name, namespace, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const validApiId = assertValidApiId(apiId);
    const safeName = assertSanitizedPresetName(name, 'Invalid preset target payload.');
    const safeNamespace = assertPresetStateNamespace(namespace);
    assertWritable();
    const deleted = await withOptionalSyncGate(resolvedOwner, syncGate, () =>
        getPresetRepo().deleteState(resolvedOwner.handle, validApiId, safeName, safeNamespace));
    return { ok: true, deleted };
}

/**
 * Deletes all state sidecars belonging to a preset.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} apiId
 * @param {string} name
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true, deleted: number }>}
 */
export async function deleteAllPresetStates(owner, apiId, name, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const validApiId = assertValidApiId(apiId);
    const safeName = assertSanitizedPresetName(name, 'Invalid preset target payload.');
    assertWritable();
    const deleted = await withOptionalSyncGate(resolvedOwner, syncGate, () =>
        getPresetRepo().deleteAllStates(resolvedOwner.handle, validApiId, safeName));
    return { ok: true, deleted };
}

/**
 * Renames all state sidecars from `oldName` to `newName`.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} apiId
 * @param {string} oldName
 * @param {string} newName
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ ok: true, renamed: number }>}
 */
export async function renamePresetStates(owner, apiId, oldName, newName, { syncGate = true } = {}) {
    const resolvedOwner = resolveOwner(owner);
    const validApiId = assertValidApiId(apiId);
    const safeOldName = assertSanitizedPresetName(oldName, 'Invalid preset state rename payload.');
    const safeNewName = assertSafePresetRepoName(newName, { field: 'newName' });
    if (safeOldName === safeNewName) {
        return { ok: true, renamed: 0 };
    }
    assertWritable();
    try {
        const renamed = await withOptionalSyncGate(resolvedOwner, syncGate, () =>
            getPresetRepo().renameStates(resolvedOwner.handle, validApiId, safeOldName, safeNewName));
        return { ok: true, renamed };
    } catch (error) {
        if (error instanceof ConflictError && error.code === 'preset_state_rename_collision') {
            throw new PresetConflictError('Preset state rename collision.', {
                code: 'preset_state_rename_collision',
                details: error.details,
            });
        }
        throw error;
    }
}

/**
 * Lists all state sidecar namespaces associated with a preset.
 * @param {{ handle: string, directories?: object }} owner
 * @param {string} apiId
 * @param {string} name
 * @returns {Promise<string[]>}
 */
export async function listPresetStateNamespaces(owner, apiId, name) {
    const { handle } = resolveOwner(owner);
    const validApiId = assertValidApiId(apiId);
    const safeName = assertSanitizedPresetName(name, 'Invalid preset target payload.');
    const namespaces = await getPresetRepo().listStateNamespaces(handle, validApiId, safeName);
    return [...namespaces].sort();
}
