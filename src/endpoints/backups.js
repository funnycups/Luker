import express from 'express';
import fs, { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import sanitize from 'sanitize-filename';
import { pruneChatBackupsDirectory } from '../backup-prune.js';
import { CHAT_BACKUPS_PREFIX } from '../chats/backups.js';
import { getChatInfo } from '../chats/transforms.js';
import { isForwardedStorageError } from '../middleware/storage-errors.js';
import { assertWritable } from '../storage/read-only-mode.js';

export const router = express.Router();

router.post('/chat/get', async (request, response) => {
    try {
        const backupModels = [];
        let dirEntries;
        try {
            dirEntries = await fsPromises.readdir(request.user.directories.backups, { withFileTypes: true });
        } catch (error) {
            if (error?.code === 'ENOENT') {
                return response.json([]);
            }
            throw error;
        }

        const backupFiles = dirEntries
            .filter(d => d.isFile() && path.extname(d.name) === '.jsonl' && d.name.startsWith(CHAT_BACKUPS_PREFIX))
            .map(d => d.name);

        for (const name of backupFiles) {
            const filePath = path.join(request.user.directories.backups, name);
            try {
                const info = await getChatInfo(filePath);
                if (!info || !info.file_name) {
                    continue;
                }
                backupModels.push(info);
            } catch (error) {
                console.error(`Failed to read chat backup "${name}":`, error);
            }
        }

        return response.json(backupModels);
    } catch (error) {
        console.error(error);
        return response.status(500).json({ error: error?.message || 'Failed to read chat backups' });
    }
});

router.post('/chat/delete', async (request, response, next) => {
    try {
        assertWritable();
        const name = request.body?.name;
        if (typeof name !== 'string' || !name.trim()) {
            return response.sendStatus(400);
        }
        const filePath = path.join(request.user.directories.backups, sanitize(name));

        // Only ever delete a file that is unambiguously a chat backup:
        // `chat_` prefix AND `.jsonl` extension. This makes it impossible to remove
        // settings snapshots or unrelated files that merely start with the prefix.
        const baseName = path.basename(filePath);
        if (!baseName.startsWith(CHAT_BACKUPS_PREFIX) || path.extname(baseName) !== '.jsonl') {
            console.warn('Attempt to delete non-chat backup file:', name);
            return response.sendStatus(400);
        }

        if (!fs.existsSync(filePath)) {
            return response.sendStatus(404);
        }

        await fsPromises.unlink(filePath);
        return response.sendStatus(200);
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/chat/download', async (request, response) => {
    try {
        const name = request.body?.name;
        if (typeof name !== 'string' || !name.trim()) {
            return response.sendStatus(400);
        }
        const filePath = path.join(request.user.directories.backups, sanitize(name));

        const baseName = path.basename(filePath);
        if (!baseName.startsWith(CHAT_BACKUPS_PREFIX) || path.extname(baseName) !== '.jsonl') {
            console.warn('Attempt to download non-chat backup file:', name);
            return response.sendStatus(400);
        }

        if (!fs.existsSync(filePath)) {
            return response.sendStatus(404);
        }

        return response.download(filePath);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/chat/prune', async (request, response, next) => {
    try {
        assertWritable();
        const rawDryRun = request.body?.dryRun;
        if (rawDryRun !== undefined && typeof rawDryRun !== 'boolean') {
            return response.status(400).json({ error: 'Field "dryRun" must be a boolean.' });
        }
        const dryRun = Boolean(rawDryRun);
        const result = await pruneChatBackupsDirectory(request.user.directories.backups, {
            keepPerGroup: 1,
            dryRun,
        });
        return response.json({
            ok: true,
            ...result,
        });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Failed to prune chat backups:', error);
        return response.status(500).json({ error: error?.message || 'Failed to prune chat backups' });
    }
});
