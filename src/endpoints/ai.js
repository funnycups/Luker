// SPDX-License-Identifier: AGPL-3.0-or-later

import express from 'express';

import { defaultAiService } from '../ai/service.js';
import { normalizeVfsPath } from '../ai/vfs/path-utils.js';
import {
    ConflictError,
    InvalidArgumentError,
    NotFoundError,
    StorageReadOnlyError,
} from '../storage/errors.js';
import { assertWritable } from '../storage/read-only-mode.js';

function ownerFromRequest(req) {
    const profile = req?.user?.profile;
    const directories = req?.user?.directories;
    return {
        handle: profile?.handle || '',
        directories,
        isAdmin: Boolean(profile?.admin),
    };
}

function isScratchPath(rawPath) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
    try {
        const normalized = normalizeVfsPath(rawPath.trim());
        return normalized === '/scratch'
            || normalized.startsWith('/scratch/')
            || normalized === '/tmp'
            || normalized.startsWith('/tmp/');
    } catch {
        return false;
    }
}

function isStorageReadOnlyError(err) {
    return err instanceof StorageReadOnlyError
        || err?.code === 'storage_read_only'
        || err?.code === 'STORAGE_READ_ONLY';
}

function attachRequestAbortSignal(res) {
    const ac = new AbortController();
    const onClose = () => {
        if (!res.writableEnded) {
            ac.abort();
        }
    };
    res.on('close', onClose);
    return {
        signal: ac.signal,
        cleanup: () => res.off('close', onClose),
    };
}

function hasPosixCode(err, code) {
    if (err?.code === code) return true;
    const msg = String(err?.message || '');
    return msg.startsWith(`${code}:`) || msg.startsWith(`${code} `);
}

function sendAiError(err, res) {
    if (res.headersSent) return;
    if (isStorageReadOnlyError(err)) {
        res.status(503).json({ error: 'storage_read_only', message: err.message });
        return;
    }
    if (err instanceof NotFoundError || hasPosixCode(err, 'ENOENT')) {
        res.status(404).json({ error: 'not_found', message: err.message });
        return;
    }
    if (hasPosixCode(err, 'EACCES') || hasPosixCode(err, 'EROFS')) {
        const code = hasPosixCode(err, 'EACCES') ? 'eacces' : 'erofs';
        res.status(403).json({ error: code, message: err.message });
        return;
    }
    if (err instanceof InvalidArgumentError || err instanceof TypeError || hasPosixCode(err, 'EINVAL')) {
        res.status(400).json({ error: 'invalid_argument', message: err.message });
        return;
    }
    if (err instanceof ConflictError) {
        res.status(409).json({ error: err.code || 'conflict', details: err.details, message: err.message });
        return;
    }
    res.status(500).json({ error: 'ai_error', message: err?.message || String(err) });
}

/**
 * Create the Express router mounted at `/api/ai`.
 *
 * @param {ReturnType<import('../ai/service.js').createAiService>} [aiService]
 */
export function createAiRouter(aiService = defaultAiService) {
    const router = express.Router();

    router.post('/turns/begin', (req, res) => {
        try {
            const owner = ownerFromRequest(req);
            const { sessionId, turnId, tabId, attachments } = req.body || {};
            const result = aiService.beginTurn(owner, { sessionId, turnId, tabId, attachments });
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        }
    });

    router.post('/turns/checkpoint', async (req, res) => {
        try {
            const owner = ownerFromRequest(req);
            const { sessionId, turnId } = req.body || {};
            const result = await aiService.checkpointTurn(owner, { sessionId, turnId });
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        }
    });

    router.get('/turns/:turnId', async (req, res) => {
        try {
            const owner = ownerFromRequest(req);
            const result = await aiService.getTurnSummary(owner, { turnId: req.params.turnId });
            if (!result) {
                res.status(404).json({ error: 'not_found', message: `Turn "${req.params.turnId}" not found` });
                return;
            }
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        }
    });

    router.post('/turns/finalize', async (req, res) => {
        try {
            const owner = ownerFromRequest(req);
            const { sessionId, turnId } = req.body || {};
            const result = await aiService.finalizeTurn(owner, { sessionId, turnId });
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        }
    });

    router.post('/turns/revert', async (req, res) => {
        try {
            assertWritable();
            const owner = ownerFromRequest(req);
            const { turnId, resourceIds, tabId } = req.body || {};
            const result = await aiService.revertTurn(owner, { turnId, resourceIds, tabId });
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        }
    });

    router.post('/vfs/bash', async (req, res) => {
        const { signal, cleanup } = attachRequestAbortSignal(res);
        try {
            const owner = ownerFromRequest(req);
            const { sessionId, turnId, tabId, attachments, callId, command, cwd } = req.body || {};
            const result = await aiService.execBash(owner, {
                sessionId,
                turnId,
                tabId,
                attachments,
                callId,
                command,
                cwd,
                signal,
            });
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        } finally {
            cleanup();
        }
    });

    router.post('/vfs/read', async (req, res) => {
        const { signal, cleanup } = attachRequestAbortSignal(res);
        try {
            const owner = ownerFromRequest(req);
            const { sessionId, turnId, tabId, attachments, path, offset, limit } = req.body || {};
            const result = await aiService.readFile(owner, {
                sessionId,
                turnId,
                tabId,
                attachments,
                path,
                offset,
                limit,
                signal,
            });
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        } finally {
            cleanup();
        }
    });

    router.post('/vfs/edit', async (req, res) => {
        const { signal, cleanup } = attachRequestAbortSignal(res);
        try {
            const owner = ownerFromRequest(req);
            const { sessionId, turnId, tabId, attachments, path, old_string, new_string, replace_all, edits } = req.body || {};
            if (!isScratchPath(path)) {
                assertWritable();
            }
            const result = await aiService.editFile(owner, {
                sessionId,
                turnId,
                tabId,
                attachments,
                path,
                old_string,
                new_string,
                replace_all,
                edits,
                signal,
            });
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        } finally {
            cleanup();
        }
    });

    router.post('/vfs/write', async (req, res) => {
        const { signal, cleanup } = attachRequestAbortSignal(res);
        try {
            const owner = ownerFromRequest(req);
            const { sessionId, turnId, tabId, attachments, path, content, delete: isDelete } = req.body || {};
            if (!isScratchPath(path)) {
                assertWritable();
            }
            const result = await aiService.writeFile(owner, {
                sessionId,
                turnId,
                tabId,
                attachments,
                path,
                content,
                delete: isDelete,
                signal,
            });
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        } finally {
            cleanup();
        }
    });

    router.post('/page/action', async (req, res) => {
        const { signal, cleanup } = attachRequestAbortSignal(res);
        try {
            const owner = ownerFromRequest(req);
            const { sessionId, tabId, action, params } = req.body || {};
            const result = await aiService.requestPageAction(owner, {
                sessionId,
                tabId,
                action,
                params,
                signal,
            });
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        } finally {
            cleanup();
        }
    });

    router.delete('/sessions/:sessionId', (req, res) => {
        try {
            const owner = ownerFromRequest(req);
            const result = aiService.deleteSession(owner, { sessionId: req.params.sessionId });
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        }
    });

    return router;
}

export const router = createAiRouter();
