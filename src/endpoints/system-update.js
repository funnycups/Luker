// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import express from 'express';
import { checkForUpdates } from '../updater.js';
import { DEFAULT_ONBOARDING_RING, getUpdateRing, normalizeUpdateRing } from '../update-settings.js';
import { getVersion, isUpdateCheckDisabled } from '../util.js';

/**
 * Creates the Express router serving `/version` and `/api/system/update-check`.
 * @returns {import('express').Router}
 */
export function createSystemUpdateRouter() {
    const router = express.Router();

    router.get('/version', async (_request, response) => {
        try {
            const [data, updateRing] = await Promise.all([
                getVersion(),
                getUpdateRing(),
            ]);
            return response.send({
                ...data,
                updateCheckDisabled: isUpdateCheckDisabled(),
                updateRing,
            });
        } catch (error) {
            console.error('Version lookup failed:', error);
            return response.sendStatus(500);
        }
    });

    router.post('/api/system/update-check', async (request, response) => {
        try {
            const rawRing = request.body?.ring;
            let ring;
            if (rawRing !== undefined && rawRing !== null) {
                ring = normalizeUpdateRing(rawRing);
                if (!ring) {
                    return response.status(400).json({ error: 'Invalid update ring. Expected release, prerelease, or dev.' });
                }
            }

            const savedRing = await getUpdateRing();
            const data = await checkForUpdates({
                ring,
                client: request.body?.client,
                manual: request.body?.manual === true,
                savedRing,
            });
            return response.send(data);
        } catch (error) {
            console.error('Update check failed:', error);
            return response.sendStatus(500);
        }
    });

    return router;
}

/**
 * Runs the non-blocking CLI startup update check for manageable git checkouts.
 * @param {Awaited<ReturnType<typeof getVersion>>} version Resolved local version metadata
 * @returns {Promise<Awaited<ReturnType<typeof checkForUpdates>> | null>}
 */
export async function runStartupUpdateCheck(version) {
    if (!version?.gitManageable) {
        return null;
    }

    const savedRing = await getUpdateRing();
    const result = await checkForUpdates({
        ring: savedRing ?? DEFAULT_ONBOARDING_RING,
        savedRing,
        versionInfo: version,
        manual: false,
    });

    if (result?.status === 'update_available') {
        const targetLabel = result.target?.tagName || result.target?.version || result.target?.revision || '';
        const suffix = targetLabel ? ` (${targetLabel})` : '';
        console.log(`INFO: A newer Luker update is available on the '${result.ring}' ring${suffix}.`);
        console.log('      Run UpdateAndStart or update via Settings -> Update Center.');
    }

    return result;
}
