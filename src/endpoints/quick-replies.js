import express from 'express';
import { InvalidArgumentError } from '../storage/errors.js';
import { getNamedDocRepo } from '../storage/index.js';
import { assertSafeRepoName } from '../storage/name-validation.js';
import { isForwardedStorageError } from '../middleware/storage-errors.js';
import { registerNamedDocReadRoutes } from './named-doc-routes.js';

export const router = express.Router();
registerNamedDocReadRoutes(router, 'quickReplies');

router.post('/save', async (request, response, next) => {
    if (!request.body || !request.body.name) return response.sendStatus(400);
    let safeName;
    try {
        safeName = assertSafeRepoName(request.body.name);
    } catch (err) {
        if (err instanceof InvalidArgumentError) {
            return response.status(400).send({ error: err.message });
        }
        throw err;
    }
    try {
        await getNamedDocRepo().save(request.user.profile.handle, 'quickReplies', safeName, request.body);
        return response.sendStatus(200);
    } catch (err) {
        if (isForwardedStorageError(err)) {
            return next(err);
        }
        console.error('Error saving quick-reply preset:', err);
        return response.sendStatus(500);
    }
});

router.post('/delete', async (request, response, next) => {
    if (!request.body || !request.body.name) return response.sendStatus(400);
    try {
        await getNamedDocRepo().delete(request.user.profile.handle, 'quickReplies', request.body.name);
        return response.sendStatus(200);
    } catch (err) {
        if (isForwardedStorageError(err)) {
            return next(err);
        }
        console.error('Error deleting quick-reply preset:', err);
        return response.sendStatus(500);
    }
});
