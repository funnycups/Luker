import express from 'express';
import _ from 'lodash';

import {
    SETTINGS_GROUP_IDS,
    buildGroupedSettingsStructure,
    buildSettingsFieldStructure,
    decodeResourcePointer,
    extractSettingsGroupPayload,
} from '../../public/scripts/util/resource-fields.js';
import {
    createPrivateRepresentation,
    resolveJsonResourceValidator,
    sendJsonResource,
    sendPrivateRepresentation,
    sendResourceReadError,
} from '../http-resource-cache.js';
import { getFileNameValidationFunction } from '../middleware/validateFileName.js';
import { SettingsNotFoundError, SettingsValidationError } from '../settings/errors.js';
import { QuotaExceededError } from '../users/quota-middleware.js';
import {
    buildSettingsResponse as buildSettingsResponseForOwner,
    flushSettingsBackups,
    getRequestCompressionConfig,
    getSettingsBackupFilePrefix,
    initSettingsBackups,
    listSettingsSnapshots,
    loadOrInitializeSettingsReadEntry,
    loadSettingsSnapshot,
    makeSettingsSnapshot,
    patchSettings,
    restoreSettingsSnapshot,
    saveSettings,
} from '../settings/service.js';
import {
    ConflictError,
    PatchMissingParentError,
    PatchTestFailedError,
    StorageReadOnlyError,
    UnsupportedPatchOpError,
} from '../storage/errors.js';
import { getSettingsRepo } from '../storage/index.js';

export {
    flushSettingsBackups,
    getRequestCompressionConfig,
    getSettingsBackupFilePrefix,
};

export const router = express.Router();

function ownerFromRequest(request) {
    return {
        handle: request.user.profile.handle,
        directories: request.user.directories,
    };
}

/**
 * Backward-compatible Express-request wrapper around `src/settings/service.js:buildSettingsResponse`.
 * @param {import('express').Request | { user: { profile: { handle: string }, directories: object } }} request
 * @param {{ includePresetContents?: boolean, includeQuickReplyPresets?: boolean, includeThemeContents?: boolean }} [options]
 */
export async function buildSettingsResponse(request, options = {}) {
    return buildSettingsResponseForOwner(ownerFromRequest(request), options);
}

function buildSettingsDirectoryRepresentation({ account, document, cacheEntry, grouped = false }) {
    const derivedKey = grouped ? `settings-fields-grouped-dir:${account}` : `settings-fields-dir:${account}`;
    if (cacheEntry?.derived instanceof Map) {
        const cached = cacheEntry.derived.get(derivedKey);
        if (cached) {
            return cached;
        }
    }
    let directoryRepresentation;
    if (grouped) {
        const { containers, groups, fields: fieldValues } = buildGroupedSettingsStructure(document);
        const groupEntries = SETTINGS_GROUP_IDS
            .filter(id => groups.has(id))
            .map((id) => ({
                id,
                etag: resolveJsonResourceValidator({
                    account,
                    resource: `settings:group:${id}`,
                    value: { group: id, fields: groups.get(id) },
                    cacheEntry,
                }),
            }));
        const fields = [...fieldValues.keys()]
            .sort((a, b) => a.localeCompare(b))
            .map((fieldPath) => ({
                path: fieldPath,
                etag: resolveJsonResourceValidator({
                    account,
                    resource: `settings:field:${fieldPath}`,
                    value: fieldValues.get(fieldPath),
                    cacheEntry,
                }),
            }));
        directoryRepresentation = createPrivateRepresentation({
            account,
            resource: 'settings:fields:grouped',
            text: JSON.stringify({ containers, groups: groupEntries, fields }),
            contentType: 'application/json; charset=utf-8',
        });
    } else {
        const { containers, values } = buildSettingsFieldStructure(document);
        const fields = [...values.keys()]
            .sort((a, b) => a.localeCompare(b))
            .map((fieldPath) => ({
                path: fieldPath,
                etag: resolveJsonResourceValidator({
                    account,
                    resource: `settings:field:${fieldPath}`,
                    value: values.get(fieldPath),
                    cacheEntry,
                }),
            }));
        directoryRepresentation = createPrivateRepresentation({
            account,
            resource: 'settings:fields',
            text: JSON.stringify({ containers, fields }),
            contentType: 'application/json; charset=utf-8',
        });
    }
    if (cacheEntry?.derived instanceof Map) {
        cacheEntry.derived.set(derivedKey, directoryRepresentation);
    }
    return directoryRepresentation;
}

async function isSettingsLeafPath(handle, segments) {
    if (segments.length === 0 || segments.length > 3) {
        return false;
    }
    if (segments[0] === 'extension_settings') {
        if (segments.length === 1) {
            const field = await getSettingsRepo().getFieldType(handle, '/extension_settings');
            return !field.exists || field.type !== 'object';
        }
        return segments.length === 2;
    }
    if (segments[0] === 'oai_settings') {
        if (segments.length === 1) {
            return true;
        }
        if (segments.length === 3 && segments[1] === 'extensions') {
            const field = await getSettingsRepo().getFieldType(handle, '/oai_settings/extensions');
            return field.exists && field.type === 'object';
        }
        return false;
    }
    return segments.length === 1;
}

router.get('/fields', async function (request, response) {
    try {
        const account = request.user.profile.handle;
        const grouped = String(request.query?.mode ?? '') === 'grouped';
        const { document, cacheEntry } = await loadOrInitializeSettingsReadEntry(ownerFromRequest(request));
        const representation = buildSettingsDirectoryRepresentation({ account, document, cacheEntry, grouped });
        return sendPrivateRepresentation(request, response, representation);
    } catch (error) {
        if (error instanceof SyntaxError) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource: 'settings',
                detail: 'Settings document is not valid JSON.',
                status: 422,
            });
        }
        console.error('Error reading settings field directory:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: 'settings',
            detail: 'Failed to read the settings field directory.',
            status: 500,
        });
    }
});

router.get('/group', async function (request, response) {
    const groupId = String(request.query?.group ?? '');
    if (!SETTINGS_GROUP_IDS.includes(groupId)) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource: 'settings:group',
            detail: `Invalid settings group: ${groupId}`,
            status: 400,
        });
    }
    const authenticated = String(request.user?.profile?.handle || '');
    const requested = String(request.query?.account || '');
    if (!authenticated || requested !== authenticated) {
        return sendResourceReadError(response, {
            code: 'forbidden',
            resource: `settings:group:${groupId}`,
            detail: 'Resource account does not match the authenticated account.',
            status: 403,
        });
    }
    try {
        const { document, cacheEntry } = await loadOrInitializeSettingsReadEntry(ownerFromRequest(request));
        const extracted = extractSettingsGroupPayload(document, groupId);
        if (!extracted.exists) {
            return sendResourceReadError(response, {
                code: 'not_found',
                resource: `settings:group:${groupId}`,
                detail: 'Settings group does not exist.',
                status: 404,
            });
        }
        return sendJsonResource(request, response, {
            resource: `settings:group:${groupId}`,
            value: extracted.payload,
            cacheEntry,
            retainText: false,
        });
    } catch (error) {
        if (error instanceof SyntaxError) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource: `settings:group:${groupId}`,
                detail: 'Settings document is not valid JSON.',
                status: 422,
            });
        }
        console.error('Error reading settings group:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: `settings:group:${groupId}`,
            detail: 'Failed to read the settings group.',
            status: 500,
        });
    }
});

router.get('/field', async function (request, response) {
    const pointer = String(request.query?.path ?? '');
    let segments;
    try {
        segments = decodeResourcePointer(pointer);
    } catch (error) {
        return sendResourceReadError(response, {
            code: 'invalid_args',
            resource: 'settings:field',
            detail: error.message,
            status: 400,
        });
    }
    const handle = request.user.profile.handle;
    try {
        if (!await isSettingsLeafPath(handle, segments)) {
            return sendResourceReadError(response, {
                code: 'invalid_args',
                resource: `settings:field:${pointer}`,
                detail: 'Path is not a readable settings field.',
                status: 400,
            });
        }
        const field = await getSettingsRepo().getField(handle, pointer);
        if (!field.exists) {
            return sendResourceReadError(response, {
                code: 'not_found',
                resource: `settings:field:${pointer}`,
                detail: 'Settings field does not exist.',
                status: 404,
            });
        }
        return sendJsonResource(request, response, {
            resource: `settings:field:${pointer}`,
            value: field.value,
            cacheEntry: field.cacheEntry ?? null,
            retainText: false,
        });
    } catch (error) {
        if (error instanceof SyntaxError) {
            return sendResourceReadError(response, {
                code: 'invalid_resource',
                resource: `settings:field:${pointer}`,
                detail: 'Settings document is not valid JSON.',
                status: 422,
            });
        }
        console.error('Error reading settings field:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: `settings:field:${pointer}`,
            detail: 'Failed to read the settings field.',
            status: 500,
        });
    }
});

router.post('/patch', async function (request, response) {
    try {
        const operations = Array.isArray(request.body?.operations)
            ? request.body.operations
            : (_.isObjectLike(request.body?.operations)
                ? [request.body.operations]
                : (request.body?.operation ? [request.body.operation] : []));
        const result = await patchSettings(ownerFromRequest(request), operations, { syncGate: false });
        return response.send(result);
    } catch (error) {
        if (error instanceof SettingsValidationError) {
            return response.status(400).send({ error: error.message });
        }
        if (error instanceof QuotaExceededError) {
            return response.status(413).json(error.toResponseBody());
        }
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        if (error instanceof ConflictError) {
            return response.status(409).send({ code: error.code, details: error.details, error: error.message });
        }
        if (error instanceof PatchTestFailedError || error instanceof PatchMissingParentError) {
            return response.status(409).send({
                error: 'Settings patch test conflict.',
                code: 'patch_test_failed',
                details: String(error?.message || ''),
            });
        }
        if (error instanceof UnsupportedPatchOpError) {
            return response.status(400).send({
                error: 'Invalid settings patch payload.',
                code: 'patch_payload_invalid',
                details: String(error?.message || ''),
            });
        }
        console.error('Error patching settings:', error);
        return response.status(500).send({ error: 'Failed to patch settings.' });
    }
});

router.post('/save', async function (request, response) {
    try {
        const result = await saveSettings(ownerFromRequest(request), request.body, { syncGate: false });
        response.send(result);
    } catch (err) {
        if (err instanceof QuotaExceededError) {
            return response.status(413).json(err.toResponseBody());
        }
        if (err instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: err.message });
        }
        if (err instanceof ConflictError) {
            return response.status(409).send({ code: err.code, details: err.details, error: err.message });
        }
        console.error(err);
        response.status(500).send({
            error: 'Failed to save settings.',
            details: String(err?.message || err),
        });
    }
});

router.post('/get', async (request, response) => {
    try {
        return response.send(await buildSettingsResponse(request));
    } catch (e) {
        if (e instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: e.message });
        }
        console.error('Failed to get settings:', e);
        return response.sendStatus(500);
    }
});

router.post('/bootstrap', async (request, response) => {
    try {
        return response.send(await buildSettingsResponse(request, {
            includePresetContents: false,
            includeQuickReplyPresets: false,
            includeThemeContents: false,
        }));
    } catch (e) {
        if (e instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: e.message });
        }
        console.error('Failed to bootstrap settings:', e);
        return response.sendStatus(500);
    }
});

router.post('/get-snapshots', async (request, response) => {
    try {
        const result = await listSettingsSnapshots(ownerFromRequest(request));
        response.json(result);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/load-snapshot', getFileNameValidationFunction('name'), async (request, response) => {
    try {
        const content = await loadSettingsSnapshot(ownerFromRequest(request), request.body?.name);
        response.send(content);
    } catch (error) {
        if (error instanceof SettingsValidationError) {
            return response.status(400).send({ error: error.message });
        }
        if (error instanceof SettingsNotFoundError) {
            return response.sendStatus(404);
        }
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/make-snapshot', async (request, response) => {
    try {
        await makeSettingsSnapshot(ownerFromRequest(request), { syncGate: false });
        response.sendStatus(204);
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/restore-snapshot', getFileNameValidationFunction('name'), async (request, response) => {
    try {
        await restoreSettingsSnapshot(ownerFromRequest(request), request.body?.name, { syncGate: false });
        response.sendStatus(204);
    } catch (error) {
        if (error instanceof SettingsValidationError) {
            return response.status(400).send({ error: error.message });
        }
        if (error instanceof SettingsNotFoundError) {
            return response.sendStatus(404);
        }
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        if (error instanceof ConflictError) {
            return response.status(409).send({ code: error.code, details: error.details, error: error.message });
        }
        console.error(error);
        response.sendStatus(500);
    }
});

/**
 * Initializes the settings endpoint.
 */
export async function init() {
    await initSettingsBackups();
}
