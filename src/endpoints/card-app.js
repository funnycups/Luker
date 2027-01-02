import { Buffer } from 'node:buffer';
import path from 'node:path';
import fs from 'node:fs';

import mime from 'mime-types';
import express from 'express';
import sanitize from 'sanitize-filename';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import { createGitClient, isValidGitCommitHash, resolveGitBackend } from '../git/client.js';

import {
    deleteCardAppFiles,
    extractCardAppFiles,
    packCardAppFiles,
    resolveSafeCardAppPath,
} from '../characters/card-app-files.js';
import {
    PRIVATE_REVALIDATE_CACHE_CONTROL,
    buildPrivateFileEtag,
    getRequestAccountScope,
} from '../http-resource-cache.js';
import { StorageReadOnlyError } from '../storage/errors.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { QuotaExceededError, assertNetStorageGrowthWithinQuota, evictStorageUsageCache } from '../users/quota-middleware.js';
import {
    getConfigValue,
    isGitMetadataSegment,
} from '../util.js';

export { deleteCardAppFiles, extractCardAppFiles, packCardAppFiles };

export const router = express.Router();

// CardApp files are user-editable hot content. Keep the existing URLs stable,
// but make every GET revalidate so an edit is visible without clearing the
// whole origin cache. The entry module still carries its activation URL.
router.use((request, response, next) => {
    if (request.method === 'GET') {
        response.setHeader('Cache-Control', PRIVATE_REVALIDATE_CACHE_CONTROL);
    }
    next();
});

// ==================== Git Version Control ====================

/** @type {Map<string, import('../git/client.js').GitClient>} */
const gitClientsByBackend = new Map();

/**
 * Resolves the active CardApp GitClient from `git.backend` configuration.
 * @returns {import('../git/client.js').GitClient}
 */
function getGitClient() {
    const preferred = getConfigValue('git.backend', 'auto');
    const resolvedBackend = resolveGitBackend(preferred);
    let client = gitClientsByBackend.get(resolvedBackend);
    if (!client) {
        client = createGitClient({ backend: resolvedBackend });
        gitClientsByBackend.set(resolvedBackend, client);
        console.info(`[card-app] Git backend: ${client.backend}`);
    }
    return client;
}

/**
 * Decodes a wildcard route path parameter safely.
 * @param {string} rawPath
 * @returns {string | null}
 */
function decodeCardAppPath(rawPath) {
    try {
        return decodeURIComponent(String(rawPath ?? ''));
    } catch {
        return null;
    }
}

function assertCardAppWritable() {
    assertWritable();
}

function sendCardAppError(response, err, message) {
    if (err instanceof QuotaExceededError) {
        return response.status(413).json(err.toResponseBody());
    }
    if (err instanceof StorageReadOnlyError) {
        return response.status(503).json({ error: 'storage_read_only', message: err.message });
    }
    console.error(`[card-app] ${message}:`, err);
    return response.sendStatus(500);
}

/** @type {Map<string, Promise<void>>} The last queued git call of each CardApp directory */
const gitQueues = new Map();

/** @type {Set<string>} CardApp directories with a commit that is queued but not started */
const waitingCommits = new Set();

/**
 * Runs the git calls that change a CardApp repository one after another.
 * Overlapping calls fail because git locks the repository.
 * @template T
 * @param {string} charDir - The character's card-app directory
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function queueGitCall(charDir, task) {
    const result = (gitQueues.get(charDir) ?? Promise.resolve()).then(task);
    const tail = result.then(() => undefined, () => undefined).then(() => {
        if (gitQueues.get(charDir) === tail) {
            gitQueues.delete(charDir);
        }
    });
    gitQueues.set(charDir, tail);
    return result;
}

/**
 * Ensure a CardApp directory has a git repo initialized.
 * @param {string} charDir - The character's card-app directory
 */
async function ensureGitRepo(charDir) {
    const gitDir = path.join(charDir, '.git');
    if (!fs.existsSync(gitDir)) {
        assertCardAppWritable();
    }
    if (!fs.existsSync(charDir)) {
        fs.mkdirSync(charDir, { recursive: true });
    }
    if (!fs.existsSync(gitDir)) {
        const gitClient = getGitClient();
        await gitClient.init(charDir);
        await gitClient.setConfig(charDir, 'user.name', 'CardApp Studio');
        await gitClient.setConfig(charDir, 'user.email', 'studio@luker.local');
        // Initial commit if files exist
        const files = fs.readdirSync(charDir).filter(f => !isGitMetadataSegment(f));
        if (files.length > 0) {
            await gitClient.commitIfChanged(charDir, 'Initial commit');
        }
    }
}

/**
 * Auto-commit changes in a CardApp directory.
 * @param {string} charDir - The character's card-app directory
 * @param {string} message - Commit message
 */
async function autoCommit(charDir, message) {
    // A commit stages the whole directory, so one that has not started yet includes this change.
    if (waitingCommits.has(charDir)) return;
    waitingCommits.add(charDir);
    try {
        await queueGitCall(charDir, async () => {
            waitingCommits.delete(charDir);
            const gitDir = path.join(charDir, '.git');
            if (!fs.existsSync(gitDir)) return;
            await getGitClient().commitIfChanged(charDir, message);
        });
    } catch (err) {
        console.warn('[card-app] Auto-commit failed:', err.message);
    }
}

/**
 * List all files in a CardApp directory (recursive).
 * GET /api/card-app/:charId/files
 */
router.get('/:charId/files', (request, response) => {
    try {
        const charId = sanitize(String(request.params.charId));
        if (!charId) {
            return response.sendStatus(400);
        }

        const charDir = path.join(request.user.directories.cardApps, charId);
        if (!fs.existsSync(charDir)) {
            return response.json({ files: [] });
        }

        const files = [];
        function walk(dir, prefix = '') {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
                if (isGitMetadataSegment(entry.name)) continue;
                const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
                const fullPath = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    files.push({ path: relativePath, type: 'directory' });
                    walk(fullPath, relativePath);
                } else if (entry.isFile()) {
                    const stat = fs.statSync(fullPath);
                    files.push({ path: relativePath, type: 'file', size: stat.size });
                }
            }
        }
        walk(charDir);
        return response.json({ files });
    } catch (err) {
        console.error('[card-app] Error listing files:', err);
        return response.sendStatus(500);
    }
});

/**
 * Write (create or overwrite) a CardApp file.
 * PUT /api/card-app/:charId/*
 */
router.put('/:charId/*', express.json({ limit: '5mb' }), async (request, response) => {
    try {
        assertCardAppWritable();
        const charId = sanitize(String(request.params.charId));
        const filePath = decodeCardAppPath(request.params[0]);

        if (!charId || !filePath) {
            return response.status(400).json({ error: 'Invalid file path' });
        }

        const charDir = path.join(request.user.directories.cardApps, charId);
        const fullPath = resolveSafeCardAppPath(charDir, filePath);

        if (!fullPath) {
            return response.status(400).json({ error: 'Invalid file path' });
        }

        const content = request.body?.content;
        if (typeof content !== 'string') {
            return response.status(400).json({ error: 'Missing content field' });
        }

        const oldBytes = fs.existsSync(fullPath) ? fs.statSync(fullPath).size : 0;
        const newBytes = Buffer.byteLength(content, 'utf8');
        await assertNetStorageGrowthWithinQuota(request.user, oldBytes, newBytes);

        const dir = path.dirname(fullPath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        writeFileAtomicSync(fullPath, content, 'utf8');
        evictStorageUsageCache(request.user?.profile?.handle);
        // Auto-commit after write
        autoCommit(charDir, `[Studio] write ${filePath}`).catch(() => {});
        return response.json({ ok: true });
    } catch (err) {
        return sendCardAppError(response, err, 'Error writing file');
    }
});

/**
 * Delete a CardApp file.
 * DELETE /api/card-app/:charId/*
 */
router.delete('/:charId/*', (request, response) => {
    try {
        assertCardAppWritable();
        const charId = sanitize(String(request.params.charId));
        const filePath = decodeCardAppPath(request.params[0]);

        if (!charId || !filePath) {
            return response.status(400).json({ error: 'Invalid file path' });
        }

        const charDir = path.join(request.user.directories.cardApps, charId);
        const fullPath = resolveSafeCardAppPath(charDir, filePath);

        if (!fullPath) {
            return response.status(400).json({ error: 'Invalid file path' });
        }

        if (!fs.existsSync(fullPath)) {
            return response.sendStatus(404);
        }

        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
            fs.rmSync(fullPath, { recursive: true, force: true });
        } else {
            fs.unlinkSync(fullPath);
        }
        // Auto-commit after delete
        autoCommit(charDir, `[Studio] delete ${filePath}`).catch(() => {});
        return response.json({ ok: true });
    } catch (err) {
        return sendCardAppError(response, err, 'Error deleting file');
    }
});

/**
 * Rename/move a CardApp file.
 * POST /api/card-app/:charId/rename
 */
router.post('/:charId/rename', express.json(), (request, response) => {
    try {
        assertCardAppWritable();
        const charId = sanitize(String(request.params.charId));
        const fromPath = String(request.body?.from || '').trim();
        const toPath = String(request.body?.to || '').trim();

        if (!charId || !fromPath || !toPath) {
            return response.status(400).json({ error: 'Missing charId, from, or to' });
        }

        const charDir = path.join(request.user.directories.cardApps, charId);
        const fullFrom = resolveSafeCardAppPath(charDir, fromPath);
        const fullTo = resolveSafeCardAppPath(charDir, toPath);

        if (!fullFrom || !fullTo) {
            return response.status(400).json({ error: 'Invalid file path' });
        }

        if (!fs.existsSync(fullFrom)) {
            return response.sendStatus(404);
        }

        const toDir = path.dirname(fullTo);
        if (!fs.existsSync(toDir)) {
            fs.mkdirSync(toDir, { recursive: true });
        }

        fs.renameSync(fullFrom, fullTo);
        // Auto-commit after rename
        autoCommit(charDir, `[Studio] rename ${fromPath} → ${toPath}`).catch(() => {});
        return response.json({ ok: true });
    } catch (err) {
        return sendCardAppError(response, err, 'Error renaming file');
    }
});

/**
 * Create a directory in a CardApp.
 * POST /api/card-app/:charId/mkdir
 */
router.post('/:charId/mkdir', express.json(), (request, response) => {
    try {
        assertCardAppWritable();
        const charId = sanitize(String(request.params.charId));
        const dirPath = String(request.body?.path || '').trim();

        if (!charId || !dirPath) {
            return response.status(400).json({ error: 'Missing charId or path' });
        }

        const charDir = path.join(request.user.directories.cardApps, charId);
        const fullPath = resolveSafeCardAppPath(charDir, dirPath);

        if (!fullPath) {
            return response.status(400).json({ error: 'Invalid directory path' });
        }

        if (!fs.existsSync(fullPath)) {
            fs.mkdirSync(fullPath, { recursive: true });
        }
        return response.json({ ok: true });
    } catch (err) {
        return sendCardAppError(response, err, 'Error creating directory');
    }
});

/**
 * Get git commit history for a CardApp.
 * GET /api/card-app/:charId/history
 */
router.get('/:charId/history', async (request, response) => {
    try {
        const charId = sanitize(String(request.params.charId));
        if (!charId) {
            return response.sendStatus(400);
        }

        const charDir = path.join(request.user.directories.cardApps, charId);
        await queueGitCall(charDir, () => ensureGitRepo(charDir));

        const commits = await getGitClient().log(charDir, 50);
        return response.json({ commits });
    } catch (err) {
        return sendCardAppError(response, err, 'Error getting history');
    }
});

/**
 * Rollback a CardApp to a specific commit.
 * POST /api/card-app/:charId/rollback
 */
router.post('/:charId/rollback', express.json(), async (request, response) => {
    try {
        assertCardAppWritable();
        const charId = sanitize(String(request.params.charId));
        const hash = String(request.body?.hash || '').trim();

        if (!charId || !hash) {
            return response.status(400).json({ error: 'Missing charId or hash' });
        }

        if (!isValidGitCommitHash(hash)) {
            return response.status(400).json({ error: 'Invalid commit hash' });
        }

        const charDir = path.join(request.user.directories.cardApps, charId);
        const gitDir = path.join(charDir, '.git');
        if (!fs.existsSync(gitDir)) {
            return response.status(400).json({ error: 'No git repository found' });
        }

        await queueGitCall(charDir, () => getGitClient().resetHard(charDir, hash));
        return response.json({ ok: true });
    } catch (err) {
        return sendCardAppError(response, err, 'Error rolling back');
    }
});

/**
 * Get diff for a specific commit.
 * GET /api/card-app/:charId/diff/:hash
 */
router.get('/:charId/diff/:hash', async (request, response) => {
    try {
        const charId = sanitize(String(request.params.charId));
        const hash = String(request.params.hash || '').trim();

        if (!charId || !hash) {
            return response.sendStatus(400);
        }

        if (!isValidGitCommitHash(hash)) {
            return response.status(400).json({ error: 'Invalid commit hash' });
        }

        const charDir = path.join(request.user.directories.cardApps, charId);
        const gitDir = path.join(charDir, '.git');
        if (!fs.existsSync(gitDir)) {
            return response.status(400).json({ error: 'No git repository found' });
        }

        const diff = await getGitClient().diff(charDir, hash);
        return response.json({ diff });
    } catch (err) {
        console.error('[card-app] Error getting diff:', err);
        return response.sendStatus(500);
    }
});

/**
 * Serve CardApp files for a character.
 * GET /api/card-app/:charId/*
 */
router.get('/:charId/*', (request, response) => {
    try {
        const charId = sanitize(String(request.params.charId));
        const filePath = decodeCardAppPath(request.params[0]);

        if (!charId || !filePath) {
            return response.status(400).json({ error: 'Invalid file path' });
        }

        const charDir = path.join(request.user.directories.cardApps, charId);
        const fullPath = resolveSafeCardAppPath(charDir, filePath);

        if (!fullPath) {
            return response.status(400).json({ error: 'Invalid file path' });
        }

        let stat;
        try {
            stat = fs.statSync(fullPath);
        } catch {
            return response.sendStatus(404);
        }
        if (!stat.isFile()) {
            return response.sendStatus(404);
        }

        response.setHeader('ETag', buildPrivateFileEtag({
            accountScope: getRequestAccountScope(request),
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            discriminator: 'card-app',
        }));
        const contentType = mime.lookup(fullPath) || 'application/octet-stream';
        response.setHeader('Content-Type', contentType);
        return response.sendFile(fullPath);
    } catch (err) {
        console.error('[card-app] Error serving file:', err);
        return response.sendStatus(500);
    }
});
