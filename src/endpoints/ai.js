// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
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
import { QuotaExceededError } from '../users/quota-middleware.js';
import { packageJson } from '../util/version-detect.js';

function ownerFromRequest(req) {
    const profile = req?.user?.profile;
    const directories = req?.user?.directories;
    return {
        handle: profile?.handle || '',
        directories,
        isAdmin: Boolean(profile?.admin),
        storageQuotaBytes: profile?.storageQuotaBytes,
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

function isAbortError(err) {
    return err?.name === 'AbortError' || err?.code === 'ABORT_ERR';
}

function sendAiError(err, res) {
    if (res.headersSent) return;
    if (isAbortError(err) && (res.destroyed || res.closed || res.writableEnded)) {
        return;
    }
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
    if (err instanceof QuotaExceededError) {
        res.status(413).json(err.toResponseBody());
        return;
    }
    if (hasPosixCode(err, 'ENOSPC')) {
        res.status(413).json({ error: 'quota_exceeded', message: err.message });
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

function sourceFromRequest(req) {
    if (typeof req?.body?.source === 'string' && req.body.source.trim()) {
        return req.body.source.trim();
    }
    if (typeof req?.query?.source === 'string' && req.query.source.trim()) {
        return req.query.source.trim();
    }
    const header = typeof req?.get === 'function' ? req.get('x-luker-source') : '';
    return typeof header === 'string' ? header.trim() : '';
}

const SERVER_PACKAGE_VERSION = typeof packageJson?.version === 'string'
    ? packageJson.version.trim()
    : '';

/**
 * Create the Express router mounted at `/api/ai`.
 *
 * @param {ReturnType<import('../ai/service.js').createAiService>} [aiService]
 */
export function createAiRouter(aiService = defaultAiService) {
    const router = express.Router();

    router.use((_req, res, next) => {
        if (SERVER_PACKAGE_VERSION) {
            res.setHeader('X-Luker-Version', SERVER_PACKAGE_VERSION);
        }
        next();
    });

    router.post('/turns/begin', (req, res) => {
        try {
            const owner = ownerFromRequest(req);
            const { sessionId, turnId, tabId, attachments } = req.body || {};
            const source = sourceFromRequest(req);
            const result = aiService.beginTurn(owner, { sessionId, turnId, tabId, source, attachments });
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

    router.get('/turns', async (req, res) => {
        try {
            const owner = ownerFromRequest(req);
            const result = await aiService.listTurns(owner);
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
            const { sessionId, turnId, tabId, attachments, callId, command, cwd, spill } = req.body || {};
            const source = sourceFromRequest(req);
            const resolvedSpill = typeof spill === 'boolean' ? spill : source !== 'cli';
            const result = await aiService.execBash(owner, {
                sessionId,
                turnId,
                tabId,
                source,
                attachments,
                callId,
                command,
                cwd,
                spill: resolvedSpill,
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
            const source = sourceFromRequest(req);
            if (!isScratchPath(path)) {
                assertWritable();
            }
            const result = await aiService.editFile(owner, {
                sessionId,
                turnId,
                tabId,
                source,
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
            const { sessionId, turnId, tabId, attachments, path, content, delete: isDelete, recursive, force } = req.body || {};
            const source = sourceFromRequest(req);
            if (!isScratchPath(path)) {
                assertWritable();
            }
            const result = await aiService.writeFile(owner, {
                sessionId,
                turnId,
                tabId,
                source,
                attachments,
                path,
                content,
                delete: isDelete,
                recursive,
                force,
                signal,
            });
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        } finally {
            cleanup();
        }
    });

    router.post('/vfs/stat', async (req, res) => {
        const { signal, cleanup } = attachRequestAbortSignal(res);
        try {
            const owner = ownerFromRequest(req);
            const { sessionId, turnId, tabId, attachments, path } = req.body || {};
            const result = await aiService.statFile(owner, {
                sessionId,
                turnId,
                tabId,
                attachments,
                path,
                signal,
            });
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        } finally {
            cleanup();
        }
    });

    router.post('/vfs/list', async (req, res) => {
        const { signal, cleanup } = attachRequestAbortSignal(res);
        try {
            const owner = ownerFromRequest(req);
            const { sessionId, turnId, tabId, attachments, path = '/', recursive = false } = req.body || {};
            const result = await aiService.listDir(owner, {
                sessionId,
                turnId,
                tabId,
                attachments,
                path,
                recursive,
                signal,
            });
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        } finally {
            cleanup();
        }
    });

    router.post('/vfs/mv', async (req, res) => {
        const { signal, cleanup } = attachRequestAbortSignal(res);
        try {
            const owner = ownerFromRequest(req);
            const { sessionId, turnId, tabId, attachments, src, dest } = req.body || {};
            const source = sourceFromRequest(req);
            if (!isScratchPath(src) || !isScratchPath(dest)) {
                assertWritable();
            }
            const result = await aiService.moveFile(owner, {
                sessionId,
                turnId,
                tabId,
                source,
                attachments,
                src,
                dest,
                signal,
            });
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        } finally {
            cleanup();
        }
    });

    router.post('/vfs/mkdir', async (req, res) => {
        const { signal, cleanup } = attachRequestAbortSignal(res);
        try {
            const owner = ownerFromRequest(req);
            const { sessionId, turnId, tabId, attachments, path, recursive = false } = req.body || {};
            const source = sourceFromRequest(req);
            if (!isScratchPath(path)) {
                assertWritable();
            }
            const result = await aiService.mkdir(owner, {
                sessionId,
                turnId,
                tabId,
                source,
                attachments,
                path,
                recursive,
                signal,
            });
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        } finally {
            cleanup();
        }
    });

    router.post('/vfs/rm', async (req, res) => {
        const { signal, cleanup } = attachRequestAbortSignal(res);
        try {
            const owner = ownerFromRequest(req);
            const { sessionId, turnId, tabId, attachments, path, recursive = false, force = false } = req.body || {};
            const source = sourceFromRequest(req);
            if (!isScratchPath(path)) {
                assertWritable();
            }
            const result = await aiService.removeFile(owner, {
                sessionId,
                turnId,
                tabId,
                source,
                attachments,
                path,
                recursive,
                force,
                signal,
            });
            res.json(result);
        } catch (err) {
            sendAiError(err, res);
        } finally {
            cleanup();
        }
    });

    router.get('/vfs/raw', async (req, res) => {
        const { signal, cleanup } = attachRequestAbortSignal(res);
        try {
            const owner = ownerFromRequest(req);
            const rawPath = typeof req.query?.path === 'string' ? req.query.path : '';
            const sessionId = typeof req.query?.sessionId === 'string' ? req.query.sessionId : String(req.get('x-luker-session-id') || '');
            const turnId = typeof req.query?.turnId === 'string' ? req.query.turnId : (req.get('x-luker-turn-id') || null);
            const tabId = typeof req.query?.tabId === 'string' ? req.query.tabId : (req.get('x-luker-tab-id') || null);
            const result = await aiService.readBinary(owner, {
                sessionId,
                turnId,
                tabId,
                path: rawPath,
                signal,
            });
            res.setHeader('Content-Type', result.mime || 'application/octet-stream');
            res.setHeader('Content-Length', String(result.bytes));
            res.setHeader('X-Luker-Vfs-Path', encodeURIComponent(result.path));
            res.send(result.buffer);
        } catch (err) {
            sendAiError(err, res);
        } finally {
            cleanup();
        }
    });

    const defaultRawParser = express.raw({ type: '*/*', limit: '500mb' });
    const parseQuotaAwareRawBody = (req, res, next) => {
        const quota = req?._lukerQuotaContext;
        if (quota && Number.isFinite(quota.transportLimitBytes) && quota.transportLimitBytes < 500 * 1024 * 1024) {
            req._lukerQuotaCappedBodyLimit = true;
            return express.raw({
                type: '*/*',
                limit: quota.transportLimitBytes,
                verify: (r, _s, buf) => {
                    r._lukerRawBodyBytes = buf.length;
                },
            })(req, res, next);
        }
        return defaultRawParser(req, res, next);
    };

    router.put('/vfs/raw', parseQuotaAwareRawBody, async (req, res) => {
        const { signal, cleanup } = attachRequestAbortSignal(res);
        try {
            const owner = ownerFromRequest(req);
            const rawPath = typeof req.query?.path === 'string' ? req.query.path : '';
            const sessionId = typeof req.query?.sessionId === 'string' ? req.query.sessionId : String(req.get('x-luker-session-id') || '');
            const turnId = typeof req.query?.turnId === 'string' ? req.query.turnId : (req.get('x-luker-turn-id') || null);
            const tabId = typeof req.query?.tabId === 'string' ? req.query.tabId : (req.get('x-luker-tab-id') || null);
            const source = sourceFromRequest(req);
            if (!isScratchPath(rawPath)) {
                assertWritable();
            }
            if (!Buffer.isBuffer(req.body)) {
                res.status(415).json({
                    error: 'unsupported_media_type',
                    message: 'PUT /api/ai/vfs/raw requires a raw binary body.',
                });
                return;
            }
            const result = await aiService.writeBinary(owner, {
                sessionId,
                turnId,
                tabId,
                source,
                path: rawPath,
                content: req.body,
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
