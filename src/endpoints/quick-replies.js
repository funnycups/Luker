import express from 'express';
import { InvalidArgumentError } from '../storage/errors.js';
import { getNamedDocRepo, getSettingsRepo, getStorageEngine } from '../storage/index.js';
import { cloneJsonRecord, encodeJsonPointerSegment, isPlainRecord } from '../storage/json-utils.js';
import { assertSafeRepoName } from '../storage/name-validation.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { withCompositeWorldMutation } from '../storage/world-reference-coordination.js';
import { isGatedPath } from '../sync/in-progress-gate.js';
import { isForwardedStorageError } from '../middleware/storage-errors.js';
import { rollbackStagedTrashEntry, stageTrashEntry, withOptionalSyncGate } from '../trash/service.js';
import { registerNamedDocReadRoutes } from './named-doc-routes.js';

export const router = express.Router();
registerNamedDocReadRoutes(router, 'quickReplies');

function ownerFromRequest(request) {
    return {
        handle: request.user.profile.handle,
        directories: request.user.directories,
    };
}

function shouldGateRequest(request) {
    const reqPath = request.originalUrl
        ? String(request.originalUrl).split('?')[0]
        : `${request.baseUrl || ''}${request.path || ''}`;
    return !isGatedPath(reqPath);
}

function assertSafeLookupName(rawName, field = 'name') {
    if (typeof rawName !== 'string') {
        throw new InvalidArgumentError(`Expected a non-empty string for ${field}.`);
    }
    const trimmed = rawName.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\\x00]/.test(trimmed)) {
        throw new InvalidArgumentError(`Invalid ${field}.`);
    }
    return trimmed;
}

function collectSetListRenameOps(ops, basePath, setList, oldName, newName) {
    if (!Array.isArray(setList)) {
        return;
    }
    for (let i = 0; i < setList.length; i++) {
        const entry = setList[i];
        if (typeof entry === 'string') {
            if (entry === oldName) {
                ops.push({ op: 'replace', path: `${basePath}/${i}`, value: newName });
            }
            continue;
        }
        if (!isPlainRecord(entry)) {
            continue;
        }
        if (entry.set === oldName) {
            ops.push({ op: 'replace', path: `${basePath}/${i}/set`, value: newName });
        }
        if (entry.name === oldName) {
            ops.push({ op: 'replace', path: `${basePath}/${i}/name`, value: newName });
        }
    }
}

function collectConfigMapRenameOps(ops, mapPath, mapObj, oldName, newName) {
    if (!isPlainRecord(mapObj)) {
        return;
    }
    if (Array.isArray(mapObj.setList)) {
        collectSetListRenameOps(ops, `${mapPath}/setList`, mapObj.setList, oldName, newName);
    }
    for (const [key, entry] of Object.entries(mapObj)) {
        if (key === 'setList') {
            continue;
        }
        const entryPath = `${mapPath}/${encodeJsonPointerSegment(key)}`;
        if (typeof entry === 'string') {
            if (entry === oldName) {
                ops.push({ op: 'replace', path: entryPath, value: newName });
            }
            continue;
        }
        if (!isPlainRecord(entry)) {
            continue;
        }
        if (entry.set === oldName) {
            ops.push({ op: 'replace', path: `${entryPath}/set`, value: newName });
        }
        if (entry.name === oldName) {
            ops.push({ op: 'replace', path: `${entryPath}/name`, value: newName });
        }
        if (Array.isArray(entry.setList)) {
            collectSetListRenameOps(ops, `${entryPath}/setList`, entry.setList, oldName, newName);
        }
    }
}

function buildQuickReplyRenameSettingsOps(liveSettings, oldName, newName) {
    if (!isPlainRecord(liveSettings) || !isPlainRecord(liveSettings.extension_settings)) {
        return [];
    }
    const ops = [];
    for (const extKey of ['quickReplyV2', 'quickReply']) {
        const qrSettings = liveSettings.extension_settings[extKey];
        if (!isPlainRecord(qrSettings)) {
            continue;
        }
        const rootPath = `/extension_settings/${extKey}`;
        if (qrSettings.selectedPreset === oldName) {
            ops.push({ op: 'replace', path: `${rootPath}/selectedPreset`, value: newName });
        }
        if (qrSettings.name === oldName) {
            ops.push({ op: 'replace', path: `${rootPath}/name`, value: newName });
        }
        if (isPlainRecord(qrSettings.config) && Array.isArray(qrSettings.config.setList)) {
            collectSetListRenameOps(ops, `${rootPath}/config/setList`, qrSettings.config.setList, oldName, newName);
        }
        if (isPlainRecord(qrSettings.chatConfig) && Array.isArray(qrSettings.chatConfig.setList)) {
            collectSetListRenameOps(ops, `${rootPath}/chatConfig/setList`, qrSettings.chatConfig.setList, oldName, newName);
        }
        collectConfigMapRenameOps(ops, `${rootPath}/characterConfigs`, qrSettings.characterConfigs, oldName, newName);
        collectConfigMapRenameOps(ops, `${rootPath}/charConfig`, qrSettings.charConfig, oldName, newName);
    }
    return ops;
}

router.post('/save', async (request, response, next) => {
    try {
        assertWritable();
        if (!isPlainRecord(request.body) || !request.body.name) return response.sendStatus(400);
        let safeName;
        try {
            safeName = assertSafeRepoName(request.body.name);
        } catch (err) {
            if (err instanceof InvalidArgumentError) {
                return response.status(400).send({ error: err.message });
            }
            throw err;
        }
        const owner = ownerFromRequest(request);
        const doc = { ...cloneJsonRecord(request.body), name: safeName };
        await withOptionalSyncGate(owner, shouldGateRequest(request), () =>
            withCompositeWorldMutation(getStorageEngine(), owner.handle, [], () =>
                getNamedDocRepo().save(owner.handle, 'quickReplies', safeName, doc)));
        return response.sendStatus(200);
    } catch (err) {
        if (isForwardedStorageError(err)) {
            return next(err);
        }
        console.error('Error saving quick-reply preset:', err);
        return response.sendStatus(500);
    }
});

router.post('/rename', async (request, response, next) => {
    try {
        assertWritable();
        const rawOldName = request.body?.oldName;
        const rawNewName = request.body?.newName;
        let safeOldName;
        let safeNewName;
        try {
            safeOldName = assertSafeLookupName(rawOldName, 'oldName');
            safeNewName = assertSafeRepoName(rawNewName, { field: 'newName' });
        } catch (err) {
            if (err instanceof InvalidArgumentError) {
                return response.status(400).json({ error: err.message });
            }
            throw err;
        }
        if (safeOldName === safeNewName) {
            return response.status(400).json({ error: 'New name must be different from old name.' });
        }

        const owner = ownerFromRequest(request);
        const { handle } = owner;
        const namedDocRepo = getNamedDocRepo();
        const settingsRepo = getSettingsRepo();

        const outcome = await withOptionalSyncGate(owner, shouldGateRequest(request), () =>
            withCompositeWorldMutation(getStorageEngine(), handle, [], async () => {
                const existing = await namedDocRepo.read(handle, 'quickReplies', safeOldName);
                if (!existing.exists) {
                    return {
                        status: 404,
                        payload: { code: 'not_found', error: `Quick Reply set '${safeOldName}' not found.` },
                    };
                }
                if (!existing.valid || !isPlainRecord(existing.value)) {
                    return {
                        status: 422,
                        payload: {
                            code: 'invalid_resource',
                            error: existing.detail || 'Quick Reply set is not a valid JSON object.',
                        },
                    };
                }

                const canonicalOldName = existing.canonical || safeOldName;
                if (canonicalOldName === safeNewName) {
                    return {
                        status: 400,
                        payload: { error: 'New name must be different from old name.' },
                    };
                }

                const targetCheck = await namedDocRepo.read(handle, 'quickReplies', safeNewName);
                if (targetCheck.exists) {
                    return {
                        status: 409,
                        payload: {
                            code: 'rename_target_exists',
                            error: `Target Quick Reply set '${safeNewName}' already exists.`,
                        },
                    };
                }

                const settingsRead = await settingsRepo.read(handle);
                if (settingsRead.exists && (!settingsRead.valid || !isPlainRecord(settingsRead.value))) {
                    return {
                        status: 422,
                        payload: { code: 'invalid_resource', error: settingsRead.detail || 'Settings document is invalid.' },
                    };
                }
                const liveSettings = settingsRead.exists ? settingsRead.value : null;

                const nextDoc = cloneJsonRecord(existing.value);
                nextDoc.name = safeNewName;
                if (Array.isArray(nextDoc.qrList)) {
                    for (const item of nextDoc.qrList) {
                        if (isPlainRecord(item) && Array.isArray(item.contextList)) {
                            for (const ctx of item.contextList) {
                                if (isPlainRecord(ctx) && ctx.set === canonicalOldName) {
                                    ctx.set = safeNewName;
                                }
                            }
                        }
                    }
                }

                const rollbacks = [];
                let settingsOps = [];
                try {
                    await namedDocRepo.save(handle, 'quickReplies', safeNewName, nextDoc);
                    rollbacks.push(() => namedDocRepo.delete(handle, 'quickReplies', safeNewName));

                    settingsOps = buildQuickReplyRenameSettingsOps(liveSettings, canonicalOldName, safeNewName);
                    if (settingsOps.length > 0) {
                        const prevSettings = cloneJsonRecord(liveSettings);
                        await settingsRepo.patch(handle, settingsOps);
                        rollbacks.push(() => settingsRepo.save(handle, prevSettings));
                    }

                    await namedDocRepo.delete(handle, 'quickReplies', canonicalOldName, { strict: true });
                } catch (err) {
                    for (let i = rollbacks.length - 1; i >= 0; i--) {
                        try {
                            await rollbacks[i]();
                        } catch (rollbackErr) {
                            console.error('[quick-replies] failed to roll back rename step:', rollbackErr);
                        }
                    }
                    throw err;
                }

                return {
                    status: 200,
                    payload: {
                        ok: true,
                        oldName: canonicalOldName,
                        newName: safeNewName,
                        settingsDelta: { operations: settingsOps },
                    },
                };
            }));

        return response.status(outcome.status).json(outcome.payload);
    } catch (err) {
        if (isForwardedStorageError(err)) {
            return next(err);
        }
        console.error('Error renaming quick-reply preset:', err);
        return response.sendStatus(500);
    }
});

router.post('/delete', async (request, response, next) => {
    try {
        assertWritable();
        if (!request.body || !request.body.name) return response.sendStatus(400);
        let requestedName;
        try {
            requestedName = assertSafeLookupName(request.body.name, 'name');
        } catch (err) {
            if (err instanceof InvalidArgumentError) {
                return response.status(400).json({ error: err.message });
            }
            throw err;
        }

        const undoable = Boolean(request.body.undoable);
        const owner = ownerFromRequest(request);
        const { handle } = owner;
        const namedDocRepo = getNamedDocRepo();

        if (!undoable) {
            await withOptionalSyncGate(owner, shouldGateRequest(request), () =>
                withCompositeWorldMutation(getStorageEngine(), handle, [], () =>
                    namedDocRepo.delete(handle, 'quickReplies', requestedName)));
            return response.sendStatus(200);
        }

        const outcome = await withOptionalSyncGate(owner, shouldGateRequest(request), () =>
            withCompositeWorldMutation(getStorageEngine(), handle, [], async () => {
                const existing = await namedDocRepo.read(handle, 'quickReplies', requestedName);
                if (!existing.exists) {
                    return {
                        status: 404,
                        payload: { code: 'not_found', error: `Quick Reply set '${requestedName}' not found.` },
                    };
                }
                if (!existing.valid || !isPlainRecord(existing.value)) {
                    return {
                        status: 422,
                        payload: {
                            code: 'invalid_resource',
                            error: existing.detail || 'Quick Reply set is not a valid JSON object.',
                        },
                    };
                }

                const canonicalName = existing.canonical || requestedName;
                const staged = await stageTrashEntry(owner, {
                    kind: 'quick_reply',
                    repoRecords: [
                        {
                            kind: 'quick_reply',
                            bucket: 'quickReplies',
                            name: canonicalName,
                            doc: cloneJsonRecord(existing.value),
                        },
                    ],
                });

                try {
                    await namedDocRepo.delete(handle, 'quickReplies', canonicalName);
                } catch (delErr) {
                    await rollbackStagedTrashEntry(owner, staged);
                    throw delErr;
                }

                return {
                    status: 200,
                    payload: {
                        ok: true,
                        trashToken: staged.tokenId,
                        undoToken: staged.tokenId,
                        expiresAt: staged.expiresAt,
                    },
                };
            }));

        return response.status(outcome.status).json(outcome.payload);
    } catch (err) {
        if (isForwardedStorageError(err)) {
            return next(err);
        }
        console.error('Error deleting quick-reply preset:', err);
        return response.sendStatus(500);
    }
});
