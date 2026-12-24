import express from 'express';

import { getConfigValue, getImages } from '../util.js';
import { NANOGPT_HOST } from '../nanogpt-host.js';
import { getCharactersSnapshot } from '../characters/service.js';
import { getGroupsSnapshot } from '../groups/service.js';
import { SecretManager } from './secrets.js';
import { buildSettingsResponse, getRequestCompressionConfig } from '../settings/service.js';

export const router = express.Router();

router.get('/bootstrap/metadata', (request, response) => {
    try {
        response.set('Cache-Control', 'no-store');
        return response.send({
            account: request.user.profile.handle,
            enable_extensions: !!getConfigValue('extensions.enabled', true, 'boolean'),
            enable_extensions_auto_update: !!getConfigValue('extensions.autoUpdate', true, 'boolean'),
            enable_accounts: !!getConfigValue('enableUserAccounts', false, 'boolean'),
            nanogpt_host: NANOGPT_HOST,
            request_compression: getRequestCompressionConfig(),
            secret_state: new SecretManager(request.user.directories).getSecretState(),
        });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/bootstrap', async (request, response) => {
    try {
        const directories = request.user.directories;
        const handle = request.user.profile.handle;
        const includeSettings = request.body?.includeSettings !== false;
        const charactersPromise = getCharactersSnapshot({ handle, directories }, { shallow: true });
        const groupsPromise = getGroupsSnapshot({ handle });
        const settings = includeSettings
            ? await buildSettingsResponse({ handle, directories }, {
                includePresetContents: false,
                includeQuickReplyPresets: false,
                includeThemeContents: false,
            })
            : null;
        const avatars = getImages(directories.avatars);
        // Bootstrap needs the full masked secret metadata so the client can
        // render the key manager without an extra shape conversion step.
        const secret_state = new SecretManager(directories).getSecretState();
        const characters = await charactersPromise;
        const groups = await groupsPromise;

        return response.send({
            ...(settings ? { settings } : {}),
            characters,
            groups,
            avatars,
            secret_state,
        });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});
