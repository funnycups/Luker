import express from 'express';
import { getNamedDocRepo, getPresetRepo } from '../storage/index.js';
import { sendJsonResource, sendResourceReadError } from '../http-resource-cache.js';
import { ensureLegacyThemesMigrated } from '../themes/theme-migration.js';
import { getThemeDirectory } from './themes.js';
import { getWorldInfoListWithMetadata } from './worldinfo.js';

export const router = express.Router();

const CATALOG_PRESET_API_IDS = Object.freeze([
    'novel',
    'openai',
    'textgenerationwebui',
    'kobold',
    'instruct',
    'context',
    'sysprompt',
    'reasoning',
]);

function extractSortedNames(entries) {
    return entries
        .map(entry => entry?.key?.name)
        .filter(name => typeof name === 'string' && name.length > 0)
        .sort((a, b) => a.localeCompare(b));
}

async function listPresetNames(handle, apiId) {
    const entries = await getPresetRepo().list(handle, apiId);
    return extractSortedNames(entries);
}

async function listNamedDocNames(handle, bucket) {
    const entries = await getNamedDocRepo().list(handle, bucket);
    return extractSortedNames(entries);
}

router.get('/catalog', async (request, response) => {
    const handle = String(request.user?.profile?.handle || '');
    const requestedAccount = String(request.query?.account || '');
    if (!handle || requestedAccount !== handle) {
        return sendResourceReadError(response, {
            code: 'forbidden',
            resource: 'resources:catalog',
            detail: 'Resource account does not match the authenticated account.',
            status: 403,
        });
    }

    try {
        await ensureLegacyThemesMigrated(handle);

        const [
            presetEntries,
            worldInfo,
            themes,
            movingUI,
            quickReplies,
        ] = await Promise.all([
            Promise.all(CATALOG_PRESET_API_IDS.map(async (apiId) => [apiId, await listPresetNames(handle, apiId)])),
            getWorldInfoListWithMetadata(handle),
            getThemeDirectory(handle),
            listNamedDocNames(handle, 'movingUI'),
            listNamedDocNames(handle, 'quickReplies'),
        ]);

        return sendJsonResource(request, response, {
            resource: 'resources:catalog',
            value: {
                presets: Object.fromEntries(presetEntries),
                worldInfo,
                themes,
                movingUI,
                quickReplies,
            },
        });
    } catch (error) {
        console.error('Error reading startup resource catalog:', error);
        return sendResourceReadError(response, {
            code: 'read_failed',
            resource: 'resources:catalog',
            detail: 'Failed to read the startup resource catalog.',
            status: 500,
        });
    }
});
