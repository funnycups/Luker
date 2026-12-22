import express from 'express';
import { StorageReadOnlyError } from '../storage/errors.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { evictStorageUsageCache } from '../users.js';
import { runWholesaleWrite } from '../sync/in-progress-gate.js';
import { DataMaidService } from '../data-maid/service.js';

export { DataMaidService };

export const router = express.Router();

router.post('/report', async (req, res) => {
    try {
        if (!req.user || !req.user.directories) {
            return res.sendStatus(403);
        }

        const dataMaid = new DataMaidService(req.user.profile.handle, req.user.directories);
        const rawReport = await dataMaid.generateReport();
        const report = await dataMaid.sanitizeReport(rawReport);
        const token = DataMaidService.generateToken(req.user.profile.handle, rawReport);

        return res.json({ report, token });
    } catch (error) {
        console.error('[Data Maid] Error generating data maid report:', error);
        return res.sendStatus(500);
    }
});

router.post('/finalize', async (req, res) => {
    try {
        if (!req.user || !req.user.directories) {
            return res.sendStatus(403);
        }

        if (!req.body.token) {
            return res.sendStatus(400);
        }

        const token = req.body.token.toString();
        const tokenEntry = DataMaidService.TOKENS.get(token);
        if (!tokenEntry || tokenEntry.handle !== req.user.profile.handle) {
            return res.sendStatus(403);
        }

        DataMaidService.TOKENS.delete(token);
        return res.sendStatus(204);
    } catch (error) {
        console.error('[Data Maid] Error finalizing the token:', error);
        return res.sendStatus(500);
    }
});

router.get('/view', async (req, res) => {
    try {
        if (!req.user || !req.user.directories) {
            return res.sendStatus(403);
        }

        if (!req.query.token || !req.query.hash) {
            return res.sendStatus(400);
        }

        const token = req.query.token.toString();
        const hash = req.query.hash.toString();

        const tokenEntry = DataMaidService.TOKENS.get(token);
        if (!tokenEntry || tokenEntry.handle !== req.user.profile.handle) {
            return res.sendStatus(403);
        }

        const entry = tokenEntry.entries.get(hash);
        if (!entry) {
            return res.sendStatus(404);
        }

        const result = await DataMaidService.viewEntry(req.user.profile.handle, req.user.directories, entry);
        if (result.status !== 200) {
            return res.sendStatus(result.status);
        }

        res.setHeader('Content-Type', result.contentType);
        return res.send(result.body);
    } catch (error) {
        console.error('[Data Maid] Error viewing file:', error);
        return res.sendStatus(500);
    }
});

router.post('/delete', async (req, res) => {
    try {
        if (!req.user || !req.user.directories) {
            return res.sendStatus(403);
        }

        assertWritable();

        const { token, hashes } = req.body;
        if (!token || !Array.isArray(hashes) || hashes.length === 0) {
            return res.sendStatus(400);
        }

        const tokenEntry = DataMaidService.TOKENS.get(token);
        if (!tokenEntry || tokenEntry.handle !== req.user.profile.handle) {
            return res.sendStatus(403);
        }

        await runWholesaleWrite(
            { handle: req.user.profile.handle, userRoot: req.user.directories.root },
            async () => {
                assertWritable();
                await DataMaidService.deleteEntries(
                    { handle: req.user.profile.handle, directories: req.user.directories },
                    tokenEntry,
                    hashes,
                );
                evictStorageUsageCache(req.user.profile.handle);
            },
        );

        return res.sendStatus(204);
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return res.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        console.error('[Data Maid] Error deleting files:', error);
        return res.sendStatus(500);
    }
});
