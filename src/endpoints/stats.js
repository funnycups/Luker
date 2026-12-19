import express from 'express';

import { StorageReadOnlyError } from '../storage/errors.js';
import {
    init,
    onExit,
    recreateStats,
    getStatsForHandle,
    updateCharStatsForHandle,
    reloadStatsForHandle,
    evictStatsForHandle,
    replaceStatsFromStorage,
    flushStatsForHandle,
    flushAllStats,
    replaceAllStatsFromStorage,
    registerStatsSyncHooks,
} from '../stats/service.js';

export {
    init,
    onExit,
    recreateStats,
    getStatsForHandle,
    updateCharStatsForHandle,
    reloadStatsForHandle,
    evictStatsForHandle,
    replaceStatsFromStorage,
    flushStatsForHandle,
    flushAllStats,
    replaceAllStatsFromStorage,
    registerStatsSyncHooks,
};

export const router = express.Router();

/**
 * Handle a POST request to get the stats object
 */
router.post('/get', function (request, response) {
    response.send(getStatsForHandle(request.user.profile.handle));
});

/**
 * Triggers the recreation of statistics from chat files.
 */
router.post('/recreate', async function (request, response) {
    try {
        await recreateStats(request.user.profile.handle, request.user.directories.chats, request.user.directories.characters);
        return response.sendStatus(200);
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

/**
 * Handle a POST request to update the stats object
 */
router.post('/update', function (request, response) {
    if (!request.body) return response.sendStatus(400);
    try {
        updateCharStatsForHandle(request.user.profile.handle, request.body);
        return response.sendStatus(200);
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        throw error;
    }
});
