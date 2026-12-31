// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import storage from 'node-persist';

import { getAdminSettings, getEffectiveUserQuotaBytes, getUserTotalStorageBytes } from '../admin-settings.js';
import { getRegisteredDefaultAiService } from '../ai/default-service-registry.js';
import { registerStorageQuotaHooks } from '../storage/quota-hook.js';
import { matchGatedRoute } from '../sync/in-progress-gate.js';
import { Cache, formatBytes, getConfigValue } from '../util.js';
import { KEY_PREFIX } from './config.js';
import { getUserDirectories } from './directories.js';

const STORAGE_USAGE_CACHE = new Cache(5000);
/** @type {Map<string, number>} */
const IN_FLIGHT_RESERVED_BYTES = new Map();

// downstream-limit(protocol): minimum JSON/form control payload allowance on overwrite/clear routes so over-quota users can submit empty-avatar or shrink payloads
const MIN_OVERWRITE_TRANSPORT_BYTES = 64 * 1024;

const NON_GROWING_MUTATION_TAIL_RE = /\/(?:delete(?:-[a-z0-9]+)*|purge(?:-all)?|cleanup|unassign|rename(?:-[a-z0-9]+)*|move(?:-scope)?|switch|reset-settings)$/;

const OVERWRITE_GATED_ROUTE_RE = /^\/api\/(?:(?:settings|presets|themes|quick-replies|moving-ui)\/save|users\/me\/settings\/save|chats\/(?:group\/)?(?:save|meta)|groups\/edit|worldinfo\/edit|characters\/(?:edit|state\/set)|state\/set|secrets\/write|sd\/comfy\/save-workflow|skills\/.+\/file\/write)$/;

const OVERWRITE_UNGATED_ROUTE_RE = /^\/api\/(?:users\/(?:change-avatar|import\/data-zip|restore-backup|lan-migration\/import)|users\/restore-backup\/uploads(?:\/[0-9a-f]{32}\/(?:chunks\/\d+|finalize))?|(?:sysprompt|instruct|context|reasoning)\/save|ai\/vfs\/(?:raw|edit|mv|mkdir))$/;

const ADDITIVE_UNGATED_ROUTE_RE = /^\/api\/(?:extensions\/(?:install|update)|assets\/download|content\/import(?:url|uuid)|presets\/import-url|skills\/(?:import-from-url|extract-embed\/execute)|novelai\/import-vibe|ai\/turns\/checkpoint)$/;

export class QuotaExceededError extends Error {
    /**
     * @param {number} usedBytes
     * @param {number} quotaBytes
     * @param {string} [message]
     */
    constructor(usedBytes, quotaBytes, message) {
        const resolvedMessage = message
            || `Storage quota exceeded. Used ${formatBytes(usedBytes)} of ${formatBytes(quotaBytes)}.`;
        super(resolvedMessage);
        this.name = 'QuotaExceededError';
        this.code = 'QUOTA_EXCEEDED';
        this.status = 413;
        this.statusCode = 413;
        this.usedBytes = usedBytes;
        this.quotaBytes = quotaBytes;
    }

    toResponseBody() {
        return {
            error: this.message,
            usedBytes: this.usedBytes,
            quotaBytes: this.quotaBytes,
        };
    }
}

/**
 * Invalidates cached storage usage bytes for a handle after writes, bulk deletions, resets, or account removal.
 * @param {string} handle
 */
export function evictStorageUsageCache(handle) {
    if (typeof handle === 'string' && handle.length > 0) {
        STORAGE_USAGE_CACHE.remove(handle);
    }
}

/**
 * Classifies an incoming HTTP request into `'additive'` (pure storage growth),
 * `'overwrite'` (in-place replacement, clear, or overwrite-capable backup upload
 * where net storage delta is evaluated at write time), or `null` (read, inference
 * proxy, delete/cleanup/rename, account management, or server plugin route).
 *
 * Derives mutating sync routes directly from `GATED_ROUTES` (`src/sync/in-progress-gate.js`)
 * instead of maintaining a manual URL exemption list.
 *
 * @param {import('express').Request | { method?: string, path?: string }} request
 * @returns {'additive' | 'overwrite' | null}
 */
export function classifyQuotaRequest(request) {
    const method = typeof request?.method === 'string' ? request.method.toUpperCase() : '';
    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') {
        return null;
    }

    const rawPath = typeof request?.path === 'string' ? request.path : '';
    if (!rawPath) {
        return null;
    }

    const normalizedPath = rawPath.toLowerCase().replace(/\/+/g, '/').replace(/\/+$/, '') || '/';

    if (normalizedPath === '/api/plugins' || normalizedPath.startsWith('/api/plugins/')) {
        return null;
    }

    if (OVERWRITE_UNGATED_ROUTE_RE.test(normalizedPath)) {
        return 'overwrite';
    }
    if (ADDITIVE_UNGATED_ROUTE_RE.test(normalizedPath)) {
        return 'additive';
    }

    const gated = matchGatedRoute(normalizedPath);
    if (!gated || !gated.dirty) {
        return null;
    }

    if (normalizedPath === '/api/trash/restore' || NON_GROWING_MUTATION_TAIL_RE.test(normalizedPath)) {
        return null;
    }

    if (
        OVERWRITE_GATED_ROUTE_RE.test(normalizedPath)
        || (method === 'PUT' && /^\/api\/card-app\/[^/]+\/.+$/.test(normalizedPath))
    ) {
        return 'overwrite';
    }

    return 'additive';
}

/**
 * Checks whether a request targets a quota-guarded persistent storage write route.
 * @param {import('express').Request | { method?: string, path?: string }} request Request object
 * @returns {boolean}
 */
export function isQuotaEnforcedRequest(request) {
    return classifyQuotaRequest(request) !== null;
}

/**
 * Measures combined persistent + AI scratch storage usage for a user handle.
 * @param {string} handle
 * @param {string} userRoot
 * @param {{ useCache?: boolean }} [options]
 * @returns {Promise<number>}
 */
async function readUserStorageUsageBytes(handle, userRoot, { useCache = false } = {}) {
    if (useCache) {
        const cached = STORAGE_USAGE_CACHE.get(handle);
        if (Number.isFinite(cached)) {
            return cached;
        }
    }

    const [persistentBytes, scratchBytes] = await Promise.all([
        getUserTotalStorageBytes(handle, userRoot),
        getRegisteredDefaultAiService()?.getUserScratchBytes?.(handle) ?? Promise.resolve(0),
    ]);
    const usageBytes = persistentBytes + (Number.isFinite(scratchBytes) ? scratchBytes : 0);
    if (useCache) {
        STORAGE_USAGE_CACHE.set(handle, usageBytes);
    }
    return usageBytes;
}

/**
 * Normalizes a handle string, a request user (`{ profile, directories }`), or a
 * service owner (`{ handle, directories, profile?, isAdmin?, storageQuotaBytes? }`).
 * @param {any} userOrHandle
 */
async function resolveQuotaSubject(userOrHandle) {
    if (typeof userOrHandle === 'string') {
        const handle = userOrHandle.trim();
        if (!handle) {
            return null;
        }
        const directories = getUserDirectories(handle);
        const userRoot = String(directories?.root ?? '').trim();
        if (!userRoot) {
            return null;
        }
        const profile = typeof storage.getItem === 'function'
            ? await storage.getItem(`${KEY_PREFIX}${handle}`)
            : null;
        return {
            handle,
            userRoot,
            profile: profile || { handle, admin: false },
        };
    }

    if (!userOrHandle || typeof userOrHandle !== 'object') {
        return null;
    }
    const handle = String(userOrHandle?.profile?.handle ?? userOrHandle?.handle ?? '').trim();
    let userRoot = String(userOrHandle?.directories?.root ?? '').trim();
    if (!userRoot && handle) {
        userRoot = String(getUserDirectories(handle)?.root ?? '').trim();
    }
    if (!handle || !userRoot) {
        return null;
    }

    let profile = userOrHandle.profile && typeof userOrHandle.profile === 'object' ? userOrHandle.profile : null;
    if (!profile) {
        if (userOrHandle.isAdmin === true) {
            return { handle, userRoot, profile: { handle, admin: true } };
        }
        if (userOrHandle.storageQuotaBytes !== undefined) {
            profile = { handle, admin: Boolean(userOrHandle.isAdmin), storageQuotaBytes: userOrHandle.storageQuotaBytes };
        } else if (typeof storage.getItem === 'function') {
            profile = await storage.getItem(`${KEY_PREFIX}${handle}`);
        }
    }

    return {
        handle,
        userRoot,
        profile: profile || { handle, admin: false },
    };
}

/**
 * Computes current storage quota status for a user/owner/handle.
 * Returns `{ enforced: false, usedBytes: 0, quotaBytes: -1, remainingBytes: Infinity }`
 * with zero disk I/O when accounts are disabled, the user is an admin, or quota is unlimited.
 * @param {any} userOrHandle
 * @param {{ enableAccounts?: boolean, useCache?: boolean }} [options]
 * @returns {Promise<{ enforced: boolean, usedBytes: number, quotaBytes: number, remainingBytes: number }>}
 */
export async function getUserQuotaStatus(userOrHandle, options = {}) {
    const enableAccounts = options.enableAccounts ?? getConfigValue('enableUserAccounts', false, 'boolean');
    if (!enableAccounts) {
        return { enforced: false, usedBytes: 0, quotaBytes: -1, remainingBytes: Infinity };
    }

    const subject = await resolveQuotaSubject(userOrHandle);
    if (!subject || subject.profile?.admin) {
        return { enforced: false, usedBytes: 0, quotaBytes: -1, remainingBytes: Infinity };
    }

    const settings = await getAdminSettings();
    const quotaBytes = getEffectiveUserQuotaBytes(subject.profile, settings);
    if (!Number.isFinite(quotaBytes) || quotaBytes < 0) {
        return { enforced: false, usedBytes: 0, quotaBytes: -1, remainingBytes: Infinity };
    }

    const usedBytes = await readUserStorageUsageBytes(subject.handle, subject.userRoot, {
        useCache: options.useCache === true,
    });
    const remainingBytes = Math.max(0, quotaBytes - usedBytes);
    return {
        enforced: true,
        usedBytes,
        quotaBytes,
        remainingBytes,
    };
}

/**
 * Asserts that adding `additionalBytes` will not exceed a user's configured storage quota.
 * Throws `QuotaExceededError` (HTTP 413) when exceeded; no-ops when quota is not enforced.
 * @param {any} userOrHandle
 * @param {number} [additionalBytes=0]
 * @param {{ enableAccounts?: boolean }} [options]
 * @returns {Promise<{ enforced: boolean, usedBytes: number, quotaBytes: number, remainingBytes: number }>}
 */
export async function assertWithinUserQuota(userOrHandle, additionalBytes = 0, options = {}) {
    const status = await getUserQuotaStatus(userOrHandle, { ...options, useCache: false });
    if (!status.enforced) {
        return status;
    }

    const delta = Number.isFinite(additionalBytes) && additionalBytes > 0 ? additionalBytes : 0;
    if (status.usedBytes + delta > status.quotaBytes) {
        throw new QuotaExceededError(status.usedBytes, status.quotaBytes);
    }

    return status;
}

/**
 * Enforces quota on an overwrite/replacement write based on net byte growth
 * (`newBytes - oldBytes`). Writes that shrink or keep storage size unchanged
 * (`newBytes <= oldBytes`) always succeed even when the user is currently over quota.
 *
 * Fast-exits without async I/O when `newBytes <= oldBytes` or `enableUserAccounts` is false.
 *
 * @param {any} userOrHandle
 * @param {number} oldBytes
 * @param {number} newBytes
 * @param {{ enableAccounts?: boolean }} [options]
 * @returns {Promise<void>}
 */
export async function assertNetStorageGrowthWithinQuota(userOrHandle, oldBytes, newBytes, options = {}) {
    const prev = Number.isFinite(oldBytes) && oldBytes > 0 ? oldBytes : 0;
    const next = Number.isFinite(newBytes) && newBytes > 0 ? newBytes : 0;
    const netDelta = next - prev;
    if (netDelta <= 0) {
        return;
    }
    const enableAccounts = options.enableAccounts ?? getConfigValue('enableUserAccounts', false, 'boolean');
    if (!enableAccounts) {
        return;
    }
    await assertWithinUserQuota(userOrHandle, netDelta, options);
}

/**
 * Express error-handling middleware translating `QuotaExceededError` (and
 * quota-capped body-parser `entity.too.large` rejections) to 413 JSON.
 * @param {any} err
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export function quotaErrorHandler(err, req, res, next) {
    if (res.headersSent) {
        return next(err);
    }
    if (err instanceof QuotaExceededError) {
        return res.status(413).json(err.toResponseBody());
    }
    if (err?.type === 'entity.too.large' && req?._lukerQuotaCappedBodyLimit && req?._lukerQuotaContext) {
        const { usedBytes, quotaBytes } = req._lukerQuotaContext;
        return res.status(413).json(new QuotaExceededError(usedBytes, quotaBytes).toResponseBody());
    }
    return next(err);
}

/**
 * Post-body-parser transport check catching chunked or compressed bodies whose
 * decompressed payload size exceeded the route's transport quota budget.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export function enforcePostParseUserQuotaMiddleware(req, res, next) {
    const quota = req?._lukerQuotaContext;
    if (!quota) {
        return next();
    }

    let bodyBytes = 0;
    if (Number.isFinite(req._lukerRawBodyBytes)) {
        bodyBytes = req._lukerRawBodyBytes;
    } else if (Buffer.isBuffer(req.body)) {
        bodyBytes = req.body.byteLength;
    } else if (typeof req.body === 'string') {
        bodyBytes = Buffer.byteLength(req.body, 'utf8');
    } else if (req.body !== undefined && req.body !== null && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
        bodyBytes = Buffer.byteLength(JSON.stringify(req.body), 'utf8');
    }

    if (bodyBytes > quota.transportLimitBytes) {
        return res.status(413).json(new QuotaExceededError(quota.usedBytes, quota.quotaBytes).toResponseBody());
    }

    return next();
}

/**
 * Binds storage quota middleware to a module-evaluation config snapshot.
 * @param {{ enableAccounts: boolean }} userConfig Config snapshot
 */
export function createQuotaMiddleware(userConfig) {
    const { enableAccounts } = userConfig;

    /**
     * Enforces per-user storage quota on persistent write endpoints.
     * @param {import('express').Request} request Request object
     * @param {import('express').Response} response Response object
     * @param {import('express').NextFunction} next Next function
     * @returns {Promise<any>}
     */
    async function enforceUserQuotaMiddleware(request, response, next) {
        if (!enableAccounts || !request.user || request.user.profile.admin) {
            return next();
        }

        const mode = classifyQuotaRequest(request);
        if (!mode) {
            return next();
        }

        try {
            const settings = await getAdminSettings();
            const quotaBytes = getEffectiveUserQuotaBytes(request.user.profile, settings);

            if (!Number.isFinite(quotaBytes) || quotaBytes < 0) {
                return next();
            }

            const handle = request.user.profile.handle;
            const usageBytes = await readUserStorageUsageBytes(handle, request.user.directories.root, { useCache: true });
            const inFlightReserved = IN_FLIGHT_RESERVED_BYTES.get(handle) || 0;
            const effectiveUsage = usageBytes + inFlightReserved;
            const remainingBytes = Math.max(0, quotaBytes - effectiveUsage);
            const transportLimitBytes = mode === 'overwrite'
                ? Math.max(quotaBytes, MIN_OVERWRITE_TRANSPORT_BYTES)
                : remainingBytes;

            const rawContentLength = request.headers?.['content-length'];
            const hasContentLength = rawContentLength !== undefined && rawContentLength !== null && String(rawContentLength).trim() !== '';
            const parsedLength = hasContentLength ? Number(rawContentLength) : NaN;
            const requestLength = Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : 0;

            if (mode === 'additive') {
                if (!hasContentLength) {
                    if (effectiveUsage >= quotaBytes) {
                        return response.status(413).json(new QuotaExceededError(effectiveUsage, quotaBytes).toResponseBody());
                    }
                } else if (effectiveUsage + requestLength > quotaBytes) {
                    return response.status(413).json(new QuotaExceededError(effectiveUsage, quotaBytes).toResponseBody());
                }
            } else if (hasContentLength && requestLength > transportLimitBytes) {
                return response.status(413).json(new QuotaExceededError(effectiveUsage, quotaBytes).toResponseBody());
            }

            request._lukerQuotaContext = {
                handle,
                mode,
                usedBytes: effectiveUsage,
                quotaBytes,
                remainingBytes,
                transportLimitBytes,
            };

            if (typeof response.once === 'function') {
                const reservedForRequest = mode === 'additive' ? requestLength : 0;
                if (reservedForRequest > 0) {
                    IN_FLIGHT_RESERVED_BYTES.set(handle, inFlightReserved + reservedForRequest);
                }

                let settled = false;
                const releaseAndEvict = () => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    if (reservedForRequest > 0) {
                        const current = IN_FLIGHT_RESERVED_BYTES.get(handle) || 0;
                        const nextVal = current - reservedForRequest;
                        if (nextVal > 0) {
                            IN_FLIGHT_RESERVED_BYTES.set(handle, nextVal);
                        } else {
                            IN_FLIGHT_RESERVED_BYTES.delete(handle);
                        }
                    }
                    evictStorageUsageCache(handle);
                };

                response.once('finish', releaseAndEvict);
                response.once('close', releaseAndEvict);
            }

            return next();
        } catch (error) {
            console.error('Failed to enforce storage quota:', error);
            return response.sendStatus(500);
        }
    }

    return { enforceUserQuotaMiddleware };
}

registerStorageQuotaHooks({
    assertNetGrowth: assertNetStorageGrowthWithinQuota,
    evictUsageCache: evictStorageUsageCache,
});
