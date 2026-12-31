import express from 'express';

import {
    EXPORTABLE_KEYS,
    HOST_SECRET_PREFIX,
    SECRET_KEYS,
    SECRETS_FILE,
    SecretManager,
    SecretResolutionError,
    allowKeysExposure,
    deleteSecret,
    deleteSecrets,
    getAllSecrets,
    getHostSecretKey,
    isKeysExposureAllowed,
    migrateFlatSecrets,
    parseRequestedSecretId,
    parseStrictSecretId,
    readSecret,
    readSecretState,
    requireRequestSecret,
    resolveRequestSecret,
    resolveSecretValue,
    writeSecret,
} from '../secrets/manager.js';
import { StorageReadOnlyError } from '../storage/errors.js';

export {
    EXPORTABLE_KEYS,
    HOST_SECRET_PREFIX,
    SECRET_KEYS,
    SECRETS_FILE,
    SecretManager,
    SecretResolutionError,
    allowKeysExposure,
    deleteSecret,
    deleteSecrets,
    getAllSecrets,
    getHostSecretKey,
    isKeysExposureAllowed,
    migrateFlatSecrets,
    parseRequestedSecretId,
    parseStrictSecretId,
    readSecret,
    readSecretState,
    requireRequestSecret,
    resolveRequestSecret,
    resolveSecretValue,
    writeSecret,
};

export const router = express.Router();

router.post('/write', (request, response) => {
    try {
        const { key, value, label, activate = true } = request.body || {};

        if (typeof key !== 'string' || !key || typeof value !== 'string' || typeof activate !== 'boolean'
            || (label !== undefined && typeof label !== 'string')) {
            return response.status(400).send('Invalid key or value');
        }

        const manager = new SecretManager(request.user.directories);
        const id = manager.writeSecret(key, value, label, { activate });

        return response.send({ id });
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        console.error('Error writing secret:', error);
        return response.sendStatus(500);
    }
});

router.post('/read', (request, response) => {
    try {
        const manager = new SecretManager(request.user.directories);
        const state = manager.getSecretState();
        return response.send(state);
    } catch (error) {
        console.error('Error reading secret state:', error);
        return response.status(500).send({ error: error?.message || 'Failed to read secret state.' });
    }
});

router.post('/view', (request, response) => {
    try {
        if (!isKeysExposureAllowed()) {
            console.error('secrets.json could not be viewed unless allowKeysExposure in config.yaml is set to true');
            return response.sendStatus(403);
        }

        const secrets = getAllSecrets(request.user.directories);

        if (!secrets) {
            return response.sendStatus(404);
        }

        return response.send(secrets);
    } catch (error) {
        console.error('Error viewing secrets:', error);
        return response.sendStatus(500);
    }
});

router.post('/find', (request, response) => {
    try {
        const { key, id } = request.body || {};

        if (typeof key !== 'string' || !key || (id !== undefined && id !== null && typeof id !== 'string')) {
            return response.status(400).send('Key is required');
        }

        if (!isKeysExposureAllowed() && !EXPORTABLE_KEYS.includes(key)) {
            console.error('Cannot fetch secrets unless allowKeysExposure in config.yaml is set to true');
            return response.sendStatus(403);
        }

        const manager = new SecretManager(request.user.directories);
        const state = manager.getSecretState();

        if (!Object.hasOwn(state, key) || !state[key]) {
            return response.sendStatus(404);
        }

        const secretValue = manager.readSecret(key, id);
        return response.send({ value: secretValue });
    } catch (error) {
        console.error('Error finding secret:', error);
        return response.sendStatus(500);
    }
});

router.post('/delete', (request, response) => {
    try {
        const { key, id } = request.body || {};

        if (typeof key !== 'string' || !key || (id !== undefined && id !== null && typeof id !== 'string')) {
            return response.status(400).send('Key and ID are required');
        }

        const manager = new SecretManager(request.user.directories);
        manager.deleteSecret(key, id);

        return response.sendStatus(204);
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        console.error('Error deleting secret:', error);
        return response.sendStatus(500);
    }
});

router.post('/delete-batch', (request, response) => {
    try {
        const { items } = request.body || {};
        if (!Array.isArray(items)) {
            return response.status(400).send({ error: 'items must be an array of { key, id } objects.' });
        }

        const normalized = [];
        for (const item of items) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
                return response.status(400).send({ error: 'Each item must be an object with non-empty key and id.' });
            }
            const key = typeof item.key === 'string' ? item.key.trim() : '';
            const id = typeof item.id === 'string' ? item.id.trim() : '';
            if (!key || key === SECRET_KEYS._MIGRATED || !id) {
                return response.status(400).send({ error: 'Each item requires a valid non-empty key and id.' });
            }
            normalized.push({ key, id });
        }

        const manager = new SecretManager(request.user.directories);
        const outcome = manager.deleteSecrets(normalized);
        return response.send(outcome);
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        console.error('Error batch-deleting secrets:', error);
        return response.sendStatus(500);
    }
});

router.post('/rotate', (request, response) => {
    try {
        const { key, id } = request.body || {};

        if (typeof key !== 'string' || !key || typeof id !== 'string' || !id.trim()) {
            return response.status(400).send('Key and ID are required');
        }

        const manager = new SecretManager(request.user.directories);
        manager.rotateSecret(key, id);

        return response.sendStatus(204);
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        console.error('Error rotating secret:', error);
        return response.sendStatus(500);
    }
});

router.post('/rename', (request, response) => {
    try {
        const { key, id, label } = request.body || {};

        if (typeof key !== 'string' || !key || typeof id !== 'string' || !id.trim() || typeof label !== 'string' || !label.trim()) {
            return response.status(400).send('Key, ID, and label are required');
        }

        const manager = new SecretManager(request.user.directories);
        manager.renameSecret(key, id, label);

        return response.sendStatus(204);
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).send({ error: 'storage_read_only', message: error.message });
        }
        console.error('Error renaming secret:', error);
        return response.sendStatus(500);
    }
});

router.post('/settings', async (_request, response) => {
    return response.send({ allowKeysExposure: isKeysExposureAllowed() });
});
