import path from 'node:path';
import { color, getConfigValue, safeReadFileSync } from '../util.js';
import { isHostHeaderAllowed } from '../express-common.js';
import { isPrivateLanSyncProtocolRequest } from './lanSyncWhitelistBypass.js';

let loggedScanGuidance = false;

const hostWhitelistEnabled = getConfigValue('hostWhitelist.enabled', false, 'boolean');
const configuredHosts = getConfigValue('hostWhitelist.hosts', []);
const hostWhitelist = Array.isArray(configuredHosts) ? [...configuredHosts] : [];
const hostWhitelistScan = !!getConfigValue('hostWhitelist.scan', true, 'boolean');

/**
 * Middleware to validate remote hosts.
 * Useful to protect against DNS rebinding attacks.
 * @param {import('express').Request} req Request
 * @param {import('express').Response} res Response
 * @param {import('express').NextFunction} next Next middleware
 */
export default function hostWhitelistMiddleware(req, res, next) {
    if (isPrivateLanSyncProtocolRequest(req)) {
        return next();
    }
    const hostValue = req.headers.host;
    const allowed = isHostHeaderAllowed(hostValue, hostWhitelist);
    if (hostWhitelistScan && !allowed) {
        const sanitizedHost = String(hostValue ?? '').replace(/[\r\n\x00-\x1F\x7F]/g, '');
        console.warn(color.red('Request from untrusted host:'), sanitizedHost);
        if (!loggedScanGuidance) {
            loggedScanGuidance = true;
            console.warn(`If you trust this host, you can add it to ${color.yellow('hostWhitelist.hosts')} in config.yaml`);
            if (!hostWhitelistEnabled) {
                console.warn(`To protect against host spoofing, consider setting ${color.yellow('hostWhitelist.enabled')} to true`);
            }
            console.warn(`To disable this warning, set ${color.yellow('hostWhitelist.scan')} to false`);
        }
    }

    if (!hostWhitelistEnabled) {
        return next();
    }

    if (!allowed) {
        const errorMessage = safeReadFileSync(path.join(globalThis.DATA_ROOT, '_errors', 'host-not-allowed.html'))?.toString() ?? '';
        res.writeHead(403, { 'Content-Type': 'text/html' });
        res.end(errorMessage);
        return;
    }

    return next();
}
