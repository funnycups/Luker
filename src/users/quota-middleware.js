import { getAdminSettings, getEffectiveUserQuotaBytes, getUserTotalStorageBytes } from '../admin-settings.js';
import { getRegisteredDefaultAiService } from '../ai/default-service-registry.js';
import { Cache, formatBytes } from '../util.js';
import { QUOTA_ENFORCED_PATH_PREFIXES } from './config.js';

const STORAGE_USAGE_CACHE = new Cache(5000);

/**
 * Invalidates cached storage usage bytes for a handle after bulk deletions, resets, or account removal.
 * @param {string} handle
 */
export function evictStorageUsageCache(handle) {
    if (typeof handle === 'string' && handle.length > 0) {
        STORAGE_USAGE_CACHE.remove(handle);
    }
}

/**
 * Checks whether a request targets a quota-enforced write endpoint.
 * @param {import('express').Request} request Request object
 * @returns {boolean}
 */
export function isQuotaEnforcedRequest(request) {
    if (!request?.path || (request.method !== 'POST' && request.method !== 'PUT')) {
        return false;
    }

    return QUOTA_ENFORCED_PATH_PREFIXES.some(prefix => request.path.startsWith(prefix));
}

/**
 * Binds storage quota middleware to a module-evaluation config snapshot.
 * @param {{ enableAccounts: boolean }} userConfig Config snapshot
 */
export function createQuotaMiddleware(userConfig) {
    const { enableAccounts } = userConfig;

    /**
     * Enforces per-user storage quota on write-heavy endpoints.
     * @param {import('express').Request} request Request object
     * @param {import('express').Response} response Response object
     * @param {import('express').NextFunction} next Next function
     * @returns {Promise<any>}
     */
    async function enforceUserQuotaMiddleware(request, response, next) {
        if (!enableAccounts || !request.user || request.user.profile.admin) {
            return next();
        }

        if (!isQuotaEnforcedRequest(request)) {
            return next();
        }

        try {
            const settings = await getAdminSettings();
            const quotaBytes = getEffectiveUserQuotaBytes(request.user.profile, settings);

            if (!Number.isFinite(quotaBytes) || quotaBytes < 0) {
                return next();
            }

            const handle = request.user.profile.handle;
            let usageBytes = STORAGE_USAGE_CACHE.get(handle);
            if (!Number.isFinite(usageBytes)) {
                const [persistentBytes, scratchBytes] = await Promise.all([
                    getUserTotalStorageBytes(handle, request.user.directories.root),
                    getRegisteredDefaultAiService()?.getUserScratchBytes?.(handle) ?? Promise.resolve(0),
                ]);
                usageBytes = persistentBytes + (Number.isFinite(scratchBytes) ? scratchBytes : 0);
                STORAGE_USAGE_CACHE.set(handle, usageBytes);
            }

            const requestLength = Number(request.headers['content-length'] || 0);
            const projectedUsage = usageBytes + (Number.isFinite(requestLength) && requestLength > 0 ? requestLength : 0);

            if (projectedUsage > quotaBytes) {
                const message = 'Storage quota exceeded. Used ' + formatBytes(usageBytes) + ' of ' + formatBytes(quotaBytes) + '.';
                return response.status(413).json({ error: message, usedBytes: usageBytes, quotaBytes: quotaBytes });
            }

            return next();
        } catch (error) {
            console.error('Failed to enforce storage quota:', error);
            return response.sendStatus(500);
        }
    }

    return { enforceUserQuotaMiddleware };
}
