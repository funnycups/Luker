import express from 'express';
import sanitize from 'sanitize-filename';

import { NotFoundError, ConflictError, PatchTestFailedError, PatchMissingParentError, UnsupportedPatchOpError, InvalidArgumentError, StorageReadOnlyError } from '../storage/errors.js';
import { applyJsonPatch } from '../storage/repositories/json-patch.js';
import { getPresetRepo, getSettingsRepo } from '../storage/index.js';
import { PRESET_FOLDER_BY_API_ID } from '../storage/repositories/preset-repo.js';
import { assertSafeRepoName } from '../storage/name-validation.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { invalidateSkillMemoryIndex } from '../skills/index-invalidation.js';
import { inspectUserSkillScope } from '../skills/repository.js';
import { rollbackStagedTrashEntry, stageTrashEntry } from '../trash/service.js';
import { TrashConflictError, TrashValidationError } from '../trash/errors.js';

import { getDefaultPresetFile, getDefaultPresets } from './content-manager.js';
import { resolveJsonResourceValidator, sendJsonResource, sendResourceReadError } from '../http-resource-cache.js';
import { isForwardedStorageError } from '../middleware/storage-errors.js';
import { createImportUrlHandler } from './preset-url-import.js';

export const router = express.Router();

function isValidApiId(apiId) {
    return Object.prototype.hasOwnProperty.call(PRESET_FOLDER_BY_API_ID, apiId);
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

function normalizePresetStateNamespace(namespace) {
    const raw = String(namespace || '').trim().toLowerCase();
    if (!raw) {
        return '';
    }
    return raw.replace(/[^a-z0-9._-]/g, '_').slice(0, 96);
}

function presetFolderForApiId(apiId, directories) {
    const dirKey = PRESET_FOLDER_BY_API_ID[apiId];
    if (!dirKey) return null;
    return directories[dirKey] ?? null;
}

function mapPatchError(error, response) {
    if (error instanceof PatchTestFailedError || error instanceof PatchMissingParentError) {
        return response.status(409).send({
            error: 'Preset patch test conflict.',
            code: 'patch_test_failed',
            details: String(error?.message || ''),
        });
    }
    if (error instanceof UnsupportedPatchOpError) {
        return response.status(400).send({
            error: 'Invalid preset patch payload.',
            code: 'patch_payload_invalid',
            details: String(error?.message || ''),
        });
    }
    return null;
}

function mapStatePatchError(error, response) {
    if (error instanceof PatchTestFailedError || error instanceof PatchMissingParentError) {
        return response.status(409).send({ error: 'Preset state patch conflict.' });
    }
    if (error instanceof UnsupportedPatchOpError) {
        return response.status(400).send({ error: 'Invalid preset state patch payload.' });
    }
    return null;
}

router.get('/list', async function (request, response) {
    const apiId = String(request.query?.apiId || '');
    if (!isValidApiId(apiId)) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource: `preset-list:${apiId}`,
            detail: 'Unknown preset API id.',
            status: 400,
        });
    }
    try {
        const entries = await getPresetRepo().list(request.user.profile.handle, apiId);
        const names = entries
            .map(entry => entry?.key?.name)
            .filter(name => typeof name === 'string' && name.length > 0)
            .sort((a, b) => a.localeCompare(b));
        return sendJsonResource(request, response, {
            resource: `preset-list:${apiId}`,
            value: { names },
        });
    } catch (error) {
        console.error('Error reading preset directory:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: `preset-list:${apiId}`,
            detail: 'Failed to read the preset directory.',
            status: 500,
        });
    }
});

router.get('/get', async function (request, response) {
    const apiId = String(request.query?.apiId || '');
    const name = String(request.query?.name || '');
    if (!isValidApiId(apiId) || !name) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource: `preset:${apiId}:${name}`,
            detail: 'Expected an API id and preset name.',
            status: 400,
        });
    }
    try {
        const handle = request.user.profile.handle;
        const result = await getPresetRepo().read(handle, apiId, name);
        if (!result.exists) {
            return sendResourceReadError(response, {
                code: 'not_found',
                resource: `preset:${apiId}:${name}`,
                detail: 'Preset does not exist.',
                status: 404,
            });
        }
        if (!result.valid) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource: `preset:${apiId}:${name}`,
                detail: result.detail || 'Preset document is not valid JSON.',
                status: 422,
            });
        }
        return sendJsonResource(request, response, {
            resource: `preset:${apiId}:${name}`,
            value: result.value,
            cacheEntry: result.cacheEntry,
        });
    } catch (error) {
        console.error('Error reading preset:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: `preset:${apiId}:${name}`,
            detail: 'Failed to read the preset.',
            status: 500,
        });
    }
});

async function readPresetForSplitRoute(request, response, { apiId, name, resource }) {
    const authenticated = String(request.user?.profile?.handle || '');
    const requested = String(request.query?.account || '');
    if (!authenticated || requested !== authenticated) {
        sendResourceReadError(response, {
            code: 'forbidden',
            resource,
            detail: 'Resource account does not match the authenticated account.',
            status: 403,
        });
        return null;
    }
    try {
        const result = await getPresetRepo().read(authenticated, apiId, name);
        if (!result.exists) {
            sendResourceReadError(response, {
                code: 'not_found',
                resource,
                detail: 'Preset does not exist.',
                status: 404,
            });
            return null;
        }
        if (!result.valid) {
            sendResourceReadError(response, {
                code: 'invalid_resource',
                resource,
                detail: result.detail || 'Preset document is not valid JSON.',
                status: 422,
            });
            return null;
        }
        return result;
    } catch (error) {
        console.error('Error reading preset:', error);
        sendResourceReadError(response, {
            code: 'read_failed',
            resource,
            detail: 'Failed to read the preset.',
            status: 500,
        });
        return null;
    }
}

router.get('/envelope', async function (request, response) {
    const apiId = String(request.query?.apiId || '');
    const name = String(request.query?.name || '');
    const resource = `preset-envelope:${apiId}:${name}`;
    if (!isValidApiId(apiId) || !name) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource,
            detail: 'Expected an API id and preset name.',
            status: 400,
        });
    }
    const read = await readPresetForSplitRoute(request, response, { apiId, name, resource });
    if (!read) {
        return;
    }
    const { value, cacheEntry } = read;
    const handle = request.user.profile.handle;
    const hasSplitExtensions = isPlainRecord(value)
        && isPlainRecord(value.extensions)
        && Object.keys(value.extensions).length > 0;
    if (!hasSplitExtensions) {
        return sendJsonResource(request, response, {
            resource,
            value: {
                core: value,
                extensionKeys: [],
                hasExtensions: false,
            },
            cacheEntry,
            retainText: false,
        });
    }
    const { extensions, ...core } = value;
    const extensionKeys = Object.keys(extensions).map((key) => ({
        key,
        etag: resolveJsonResourceValidator({
            account: handle,
            resource: `preset-ext:${apiId}:${name}:${key}`,
            value: extensions[key],
            cacheEntry,
        }),
    }));
    return sendJsonResource(request, response, {
        resource,
        value: {
            core,
            extensionKeys,
            hasExtensions: true,
        },
        cacheEntry,
        retainText: false,
    });
});

router.get('/extension', async function (request, response) {
    const apiId = String(request.query?.apiId || '');
    const name = String(request.query?.name || '');
    const hasKey = typeof request.query?.key === 'string';
    const key = hasKey ? request.query.key : '';
    const resource = `preset-ext:${apiId}:${name}:${key}`;
    if (!isValidApiId(apiId) || !name || !hasKey) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource,
            detail: 'Expected an API id, preset name, and extension key.',
            status: 400,
        });
    }
    const read = await readPresetForSplitRoute(request, response, { apiId, name, resource });
    if (!read) {
        return;
    }
    const { value, cacheEntry } = read;
    if (!isPlainRecord(value)
        || !isPlainRecord(value.extensions)
        || !Object.prototype.hasOwnProperty.call(value.extensions, key)) {
        return sendResourceReadError(response, {
            code: 'not_found',
            resource,
            detail: 'Preset extension does not exist.',
            status: 404,
        });
    }
    return sendJsonResource(request, response, {
        resource,
        value: value.extensions[key],
        cacheEntry,
        retainText: false,
    });
});

router.post('/save', async function (request, response, next) {
    const apiId = request.body?.apiId;
    if (!request.body?.preset) {
        return response.sendStatus(400);
    }
    if (!isValidApiId(apiId)) {
        return response.sendStatus(400);
    }
    let name;
    try {
        name = assertSafeRepoName(request.body?.name);
    } catch (err) {
        if (err instanceof InvalidArgumentError) {
            return response.status(400).send({ error: err.message });
        }
        throw err;
    }

    try {
        const handle = request.user.profile.handle;
        await getPresetRepo().save(handle, apiId, name, request.body.preset);
        return response.send({ name });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error saving preset:', error);
        return response.sendStatus(500);
    }
});

router.get('/state/get', async function (request, response) {
    const apiId = String(request.query?.apiId || '');
    const name = sanitizePresetName(request.query?.name);
    const namespace = normalizePresetStateNamespace(request.query?.namespace);
    const resource = `preset-state:${apiId}:${name}:${namespace}`;
    if (!isValidApiId(apiId) || !name) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource,
            detail: 'Expected an API id and preset name.',
            status: 400,
        });
    }
    if (!namespace) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource,
            detail: 'Expected a state namespace.',
            status: 400,
        });
    }
    try {
        const data = await getPresetRepo().getState(request.user.profile.handle, apiId, name, namespace);
        return sendJsonResource(request, response, {
            resource,
            value: { ok: true, data },
        });
    } catch (error) {
        console.error('Error reading preset state sidecar:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource,
            detail: 'Failed to read preset state.',
            status: 500,
        });
    }
});

router.post('/state/get', async function (request, response) {
    try {
        const apiId = request.body?.apiId;
        const name = sanitizePresetName(request.body?.name);
        const namespace = normalizePresetStateNamespace(request.body?.namespace);
        if (!isValidApiId(apiId) || !name) {
            return response.status(400).send({ error: 'Invalid preset target payload.' });
        }
        if (!namespace) {
            return response.status(400).send({ error: 'Expected body.namespace string.' });
        }

        const handle = request.user.profile.handle;
        const data = await getPresetRepo().getState(handle, apiId, name, namespace);
        return response.send({ ok: true, data });
    } catch (error) {
        console.error('Error reading preset state sidecar:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/get-batch', async function (request, response) {
    try {
        const apiId = request.body?.apiId;
        const name = sanitizePresetName(request.body?.name);
        if (!isValidApiId(apiId) || !name) {
            return response.status(400).send({ error: 'Invalid preset target payload.' });
        }

        const namespaces = [...new Set((Array.isArray(request.body?.namespaces) ? request.body.namespaces : [])
            .map((ns) => normalizePresetStateNamespace(ns))
            .filter(Boolean))];
        if (!namespaces.length) {
            return response.status(400).send({ error: 'Expected body.namespaces array.' });
        }

        const handle = request.user.profile.handle;
        const repo = getPresetRepo();
        const data = {};
        for (const ns of namespaces) {
            data[ns] = await repo.getState(handle, apiId, name, ns);
        }

        return response.send({ ok: true, data });
    } catch (error) {
        console.error('Error reading preset state sidecars:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/patch', async function (request, response, next) {
    try {
        const apiId = request.body?.apiId;
        const name = sanitizePresetName(request.body?.name);
        const namespace = normalizePresetStateNamespace(request.body?.namespace);
        if (!isValidApiId(apiId) || !name) {
            return response.status(400).send({ error: 'Invalid preset target payload.' });
        }
        if (!namespace) {
            return response.status(400).send({ error: 'Expected body.namespace string.' });
        }

        const operations = Array.isArray(request.body?.operations)
            ? request.body.operations
            : (request.body?.operation && typeof request.body.operation === 'object' ? [request.body.operation] : []);
        if (operations.length === 0) {
            return response.status(400).send({ error: 'No preset state patch operations found. Expected body.operations or body.operation.' });
        }

        const handle = request.user.profile.handle;
        const repo = getPresetRepo();
        const existing = await repo.getState(handle, apiId, name, namespace);
        const seed = existing ?? {};

        let patchedState;
        try {
            patchedState = applyJsonPatch(seed, operations);
        } catch (error) {
            const mapped = mapStatePatchError(error, response);
            if (mapped) {
                return mapped;
            }
            throw error;
        }

        await repo.setState(handle, apiId, name, namespace, patchedState);
        return response.send({
            ok: true,
            applied: operations.length,
            created: existing == null,
        });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error patching preset state sidecar:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/delete', async function (request, response, next) {
    try {
        const apiId = request.body?.apiId;
        const name = sanitizePresetName(request.body?.name);
        const namespace = normalizePresetStateNamespace(request.body?.namespace);
        if (!isValidApiId(apiId) || !name) {
            return response.status(400).send({ error: 'Invalid preset target payload.' });
        }
        if (!namespace) {
            return response.status(400).send({ error: 'Expected body.namespace string.' });
        }

        const handle = request.user.profile.handle;
        const deleted = await getPresetRepo().deleteState(handle, apiId, name, namespace);
        return response.send({ ok: true, deleted });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error deleting preset state sidecar:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/delete-all', async function (request, response, next) {
    try {
        const apiId = request.body?.apiId;
        const name = sanitizePresetName(request.body?.name);
        if (!isValidApiId(apiId) || !name) {
            return response.status(400).send({ error: 'Invalid preset target payload.' });
        }

        const handle = request.user.profile.handle;
        const deleted = await getPresetRepo().deleteAllStates(handle, apiId, name);
        return response.send({ ok: true, deleted });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error deleting preset state sidecars:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/state/rename', async function (request, response, next) {
    try {
        const apiId = request.body?.apiId;
        const oldName = sanitizePresetName(request.body?.oldName);
        if (!isValidApiId(apiId) || !oldName) {
            return response.status(400).send({ error: 'Invalid preset state rename payload.' });
        }
        let newName;
        try {
            newName = assertSafeRepoName(request.body?.newName, { field: 'newName' });
        } catch (err) {
            if (err instanceof InvalidArgumentError) {
                return response.status(400).send({ error: err.message });
            }
            throw err;
        }
        if (oldName === newName) {
            return response.send({ ok: true, renamed: 0 });
        }

        const handle = request.user.profile.handle;
        const renamed = await getPresetRepo().renameStates(handle, apiId, oldName, newName);
        return response.send({ ok: true, renamed });
    } catch (error) {
        if (error instanceof ConflictError && error.code === 'preset_state_rename_collision') {
            return response.status(409).send({ error: 'Preset state rename collision.' });
        }
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error renaming preset state sidecars:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/patch', async function (request, response, next) {
    try {
        const apiId = request.body?.apiId;
        const name = sanitizePresetName(request.body?.name);
        const operations = Array.isArray(request.body?.operations)
            ? request.body.operations
            : (request.body?.operation ? [request.body.operation] : []);

        if (!name) {
            return response.status(400).send({ error: 'Preset name is required.' });
        }
        if (!Array.isArray(operations) || operations.length === 0) {
            return response.status(400).send({ error: 'No preset patch operations found. Expected body.operations or body.operation.' });
        }
        if (!isValidApiId(apiId)) {
            return response.sendStatus(400);
        }

        const handle = request.user.profile.handle;
        try {
            await getPresetRepo().patch(handle, apiId, name, operations);
        } catch (error) {
            if (error instanceof NotFoundError) {
                return response.status(404).send({ error: 'Preset file not found.' });
            }
            const mapped = mapPatchError(error, response);
            if (mapped) {
                return mapped;
            }
            throw error;
        }

        return response.send({ result: 'ok', applied: operations.length, name });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error patching preset:', error);
        return response.status(500).send({ error: 'Failed to patch preset.' });
    }
});

router.post('/delete', async function (request, response, next) {
    const apiId = request.body?.apiId;
    const name = sanitizePresetName(request.body?.name);
    if (!name) {
        return response.sendStatus(400);
    }
    if (!isValidApiId(apiId)) {
        return response.sendStatus(400);
    }

    try {
        const handle = request.user.profile.handle;
        const repo = getPresetRepo();
        if (!(await repo.exists(handle, apiId, name))) {
            return response.sendStatus(404);
        }
        await repo.delete(handle, apiId, name);
        const skillScope = await inspectUserSkillScope(request.user?.directories?.root, { kind: 'preset', name });
        if (skillScope.exists) {
            const shared = await isPresetNameSharedInOtherDirKeys(repo, handle, apiId, name);
            if (!shared) {
                await skillScope.skillsRepo.deleteScope({ kind: 'preset', name });
                invalidateSkillMemoryIndex(handle);
            }
        }
        return response.sendStatus(200);
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Error deleting preset:', error);
        return response.sendStatus(500);
    }
});

const ADVANCED_FORMATTING_SELECTION_KEY = Object.freeze({
    context: 'preset',
    instruct: 'preset',
    sysprompt: 'name',
    reasoning: 'name',
});

function isPlainRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJsonRecord(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function encodeJsonPointerSegment(segment) {
    return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
}

function ownerFromRequest(request) {
    return {
        handle: request.user.profile.handle,
        directories: request.user.directories,
    };
}

function assertSafeLookupSegment(raw, fieldName) {
    if (typeof raw !== 'string') {
        throw new InvalidArgumentError(`${fieldName} must be a non-empty string.`);
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\\x00]/.test(trimmed)) {
        throw new InvalidArgumentError(`Invalid ${fieldName}.`);
    }
    return trimmed;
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

function sendPresetLifecycleError(response, error, logLabel) {
    if (error instanceof StorageReadOnlyError) {
        return response.status(503).send({ error: 'storage_read_only', message: error.message });
    }
    if (error instanceof ConflictError) {
        return response.status(409).send({ code: error.code, details: error.details, error: error.message });
    }
    if (error instanceof TrashConflictError) {
        return response.status(409).send({
            code: error.code || 'restore_collision',
            conflicts: error.details?.conflicts,
            error: error.message,
        });
    }
    if (error instanceof NotFoundError) {
        return response.status(404).send({ code: 'not_found', error: error.message });
    }
    if (error instanceof InvalidArgumentError || error instanceof TrashValidationError) {
        return response.status(400).send({ code: 'invalid_args', error: error.message });
    }
    if (error?.statusCode && error?.code) {
        return response.status(error.statusCode).send({ code: error.code, error: error.message });
    }
    console.error(logLabel, error);
    return response.status(500).send({ error: 'Internal server error.' });
}

router.post('/rename', async function (request, response) {
    try {
        assertWritable();
        const body = request.body;
        if (!isPlainRecord(body)) {
            return response.status(400).send({ error: 'Request body must be a JSON object.' });
        }
        const apiId = String(body.apiId || '').trim();
        if (!isValidApiId(apiId)) {
            return response.status(400).send({ error: 'Unknown preset API id.' });
        }
        const oldName = assertSafeLookupSegment(body.oldName, 'oldName');
        const newName = assertSafeRepoName(body.newName, { field: 'newName' });
        if (oldName === newName) {
            throw new InvalidArgumentError('New name must be different from old name.');
        }

        const owner = ownerFromRequest(request);
        const handle = owner.handle;
        const userRoot = owner.directories?.root;
        const presetRepo = getPresetRepo();
        const settingsRepo = getSettingsRepo();

        const oldRead = await presetRepo.read(handle, apiId, oldName);
        if (!oldRead.exists) {
            throw new NotFoundError('preset', { apiId, name: oldName });
        }
        if (!oldRead.valid || !isPlainRecord(oldRead.value)) {
            throw Object.assign(new Error(oldRead.detail || 'Preset document is not valid JSON.'), {
                statusCode: 422,
                code: 'invalid_resource',
            });
        }

        if (await presetRepo.exists(handle, apiId, newName)) {
            throw new ConflictError('rename_target_exists', { apiId, name: newName });
        }

        const stateNamespaces = await presetRepo.listStateNamespaces(handle, apiId, oldName);
        const capturedStates = {};
        for (const ns of stateNamespaces) {
            if ((await presetRepo.getState(handle, apiId, newName, ns)) != null) {
                throw new ConflictError('preset_state_rename_collision', { newName, namespace: ns });
            }
            const stateDoc = await presetRepo.getState(handle, apiId, oldName, ns);
            if (stateDoc !== null && stateDoc !== undefined) {
                capturedStates[ns] = cloneJsonRecord(stateDoc);
            }
        }

        const oldSkillScope = await inspectUserSkillScope(userRoot, { kind: 'preset', name: oldName });
        const newSkillScope = await inspectUserSkillScope(userRoot, { kind: 'preset', name: newName });
        let shouldMoveSkills = false;
        if (oldSkillScope.exists && newSkillScope.dir) {
            const shared = await isPresetNameSharedInOtherDirKeys(presetRepo, handle, apiId, oldName);
            if (!shared) {
                if (newSkillScope.exists) {
                    throw new ConflictError('rename_target_exists', { target: newSkillScope.dir });
                }
                shouldMoveSkills = true;
            }
        }

        const nextDoc = cloneJsonRecord(oldRead.value);
        if (Object.prototype.hasOwnProperty.call(nextDoc, 'name') || Object.hasOwn(ADVANCED_FORMATTING_SELECTION_KEY, apiId)) {
            nextDoc.name = newName;
        }

        const rollbacks = [];
        let renamedStates = 0;
        let movedSkills = false;
        let settingsOps = [];

        try {
            await presetRepo.save(handle, apiId, newName, nextDoc);
            rollbacks.push(() => presetRepo.delete(handle, apiId, newName));

            if (stateNamespaces.length > 0) {
                renamedStates = await presetRepo.renameStates(handle, apiId, oldName, newName);
                rollbacks.push(async () => {
                    await presetRepo.deleteAllStates(handle, apiId, newName);
                    for (const [ns, stateDoc] of Object.entries(capturedStates)) {
                        await presetRepo.setState(handle, apiId, oldName, ns, stateDoc);
                    }
                });
            }

            if (shouldMoveSkills && oldSkillScope.skillsRepo) {
                await oldSkillScope.skillsRepo.renameScope({ kind: 'preset', name: oldName }, newName);
                movedSkills = true;
                rollbacks.push(async () => {
                    const currentNewScope = await inspectUserSkillScope(userRoot, { kind: 'preset', name: newName });
                    const currentOldScope = await inspectUserSkillScope(userRoot, { kind: 'preset', name: oldName });
                    if (currentNewScope.exists && !currentOldScope.exists && currentNewScope.skillsRepo) {
                        await currentNewScope.skillsRepo.renameScope({ kind: 'preset', name: newName }, oldName);
                    }
                });
            }

            const liveSettings = (await settingsRepo.get(handle)) ?? null;
            settingsOps = buildPresetRenameSettingsOps(liveSettings, apiId, oldName, newName);
            if (settingsOps.length > 0) {
                const prevSettingsSnapshot = cloneJsonRecord(liveSettings);
                await settingsRepo.patch(handle, settingsOps);
                rollbacks.push(() => settingsRepo.save(handle, prevSettingsSnapshot));
            }

            await presetRepo.delete(handle, apiId, oldName);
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

        return response.send({
            ok: true,
            apiId,
            oldName,
            newName,
            renamedStates,
            movedSkills,
            settingsDelta: { operations: settingsOps },
        });
    } catch (error) {
        return sendPresetLifecycleError(response, error, 'POST /api/presets/rename failed:');
    }
});

router.post('/delete-batch', async function (request, response) {
    try {
        assertWritable();
        const body = request.body;
        if (!isPlainRecord(body)) {
            return response.status(400).send({ error: 'Request body must be a JSON object.' });
        }
        const apiId = String(body.apiId || '').trim();
        if (!isValidApiId(apiId)) {
            return response.status(400).send({ error: 'Unknown preset API id.' });
        }
        if (!Array.isArray(body.names)) {
            return response.status(400).send({ error: 'names must be an array.' });
        }
        const undoable = body.undoable === undefined ? true : body.undoable;
        if (typeof undoable !== 'boolean') {
            return response.status(400).send({ error: 'undoable must be a boolean.' });
        }

        const requestedNames = [];
        const seen = new Set();
        for (const raw of body.names) {
            const safe = assertSafeLookupSegment(raw, 'names[]');
            if (!seen.has(safe)) {
                seen.add(safe);
                requestedNames.push(safe);
            }
        }
        if (requestedNames.length === 0) {
            return response.status(400).send({ error: 'names must be a non-empty array.' });
        }

        const owner = ownerFromRequest(request);
        const handle = owner.handle;
        const userRoot = owner.directories?.root;
        const presetRepo = getPresetRepo();
        const settingsRepo = getSettingsRepo();

        const resolvedPresets = [];
        const failed = [];
        const fsMoves = [];
        const skillNamesToDelete = [];

        for (const name of requestedNames) {
            const readRes = await presetRepo.read(handle, apiId, name);
            if (!readRes.exists) {
                if (requestedNames.length === 1) {
                    throw new NotFoundError('preset', { apiId, name });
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

            const namespaces = await presetRepo.listStateNamespaces(handle, apiId, name);
            const states = {};
            for (const ns of namespaces) {
                const stateDoc = await presetRepo.getState(handle, apiId, name, ns);
                if (stateDoc !== null && stateDoc !== undefined) {
                    states[ns] = cloneJsonRecord(stateDoc);
                }
            }

            const skillScope = await inspectUserSkillScope(userRoot, { kind: 'preset', name });
            if (skillScope.exists) {
                const shared = await isPresetNameSharedInOtherDirKeys(presetRepo, handle, apiId, name);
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
            return response.send({
                ok: true,
                apiId,
                undoToken: null,
                expiresAt: null,
                deleted: [],
                failed,
                settingsDelta: { operations: [] },
            });
        }

        const deletedNames = resolvedPresets.map((item) => item.name);
        const deletedNameSet = new Set(deletedNames);
        const liveSettings = (await settingsRepo.get(handle)) ?? null;
        const { operations: settingsOps, rollbackRules: settingsRollback } = buildPresetDeleteSettingsPlan(
            liveSettings,
            apiId,
            deletedNameSet,
        );

        let staged = null;
        if (undoable !== false) {
            staged = await stageTrashEntry(owner, {
                kind: 'preset',
                fsMoves,
                repoRecords: resolvedPresets.map((item) => ({
                    kind: 'preset',
                    apiId,
                    name: item.name,
                    doc: item.doc,
                    states: item.states,
                })),
                settingsRollback,
                summary: { apiId, names: deletedNames },
            });
        }

        const repoRollbacks = [];
        try {
            for (const item of resolvedPresets) {
                await presetRepo.delete(handle, apiId, item.name);
                if (item.doc) {
                    repoRollbacks.push(async () => {
                        await presetRepo.save(handle, apiId, item.name, item.doc);
                        for (const [ns, stateDoc] of Object.entries(item.states || {})) {
                            await presetRepo.setState(handle, apiId, item.name, ns, stateDoc);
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
                await rollbackStagedTrashEntry(owner, staged);
            }
            throw err;
        }

        if (fsMoves.length > 0) {
            invalidateSkillMemoryIndex(handle);
        }

        return response.send({
            ok: true,
            apiId,
            undoToken: staged?.tokenId ?? null,
            expiresAt: staged?.expiresAt ?? null,
            deleted: deletedNames,
            failed,
            settingsDelta: { operations: settingsOps },
        });
    } catch (error) {
        return sendPresetLifecycleError(response, error, 'POST /api/presets/delete-batch failed:');
    }
});

router.post('/restore', function (request, response) {
    try {
        const apiId = request.body.apiId;
        const directories = request.user.directories;
        const name = sanitizePresetName(request.body?.name);
        const defaultPresets = getDefaultPresets(directories);

        const folder = presetFolderForApiId(apiId, directories);
        const defaultPreset = folder
            ? defaultPresets.find(p => p.name === name && p.folder === folder)
            : null;

        const result = { isDefault: false, preset: {} };

        if (defaultPreset) {
            result.isDefault = true;
            result.preset = getDefaultPresetFile(defaultPreset.filename) || {};
        }

        return response.send(result);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/import-url', createImportUrlHandler());
