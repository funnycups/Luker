import { getConfigValue } from '../util.js';

/**
 * Guards extension static and management endpoints behind the `extensions.enabled` config flag.
 * @type {import('express').RequestHandler}
 */
export const extensionsEnabledFeatureGuard = (_, response, next) => {
    const enabled = !!getConfigValue('extensions.enabled', true, 'boolean');
    if (!enabled) {
        response.sendStatus(404);
        return;
    }
    next();
};
