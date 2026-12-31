import { Buffer } from 'node:buffer';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import crypto from 'node:crypto';
import net from 'node:net';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import storage from 'node-persist';
import express from 'express';
import fetch from '../net/fetch.js';
import { destroyResponseBody } from '../net/read-response-body.js';
import ipaddr from 'ipaddr.js';
import yauzl from 'yauzl';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';

import {
    QuotaExceededError,
    assertNetStorageGrowthWithinQuota,
    getUserQuotaStatus,
    getUserAvatar,
    toKey,
    getPasswordHash,
    getPasswordSalt,
    createBackupArchive,
    ensurePublicDirectoriesExist,
    toAvatarKey,
    getAccountVersion,
    endAllUserSessions,
    evictStorageUsageCache,
    getUserDirectories,
    getUserBackupTargets,
    normalizeUserBackupSelection,
    createApiToken,
    listApiTokens,
    revokeApiToken,
    revokeAllApiTokensForHandle,
    defaultDeviceAuthManager,
} from '../users.js';
import { uploadAvatarMiddleware } from '../middleware/multerMonkeyPatch.js';
import { PUBLIC_DIRECTORIES, UPLOADS_DIRECTORY } from '../constants.js';
import { checkForNewContent } from './content-manager.js';
import { diskCache, invalidateAllCharacterCaches } from '../characters/cache.js';
import { deleteRecentChatIndexForHandle, invalidateRecentChatIndex } from '../chats/recent-index.js';
import { invalidateLegacyThemeMigration } from '../themes/theme-migration.js';
import { evictUserSkillResources, invalidateSkillMemoryIndex } from '../skills/index-invalidation.js';
import { buildLanUrlCandidateDetails, color, Cache, generateTimestamp, getConfigValue, ensureDirectory, hasGitMetadataSegment, isMainServerLoopbackOnly, isValidUrl, normalizeZipEntryPath, trimTrailingSlash } from '../util.js';
import { createDownloadTicketStore } from '../download-tickets.js';
import {
    GIT_METADATA_TEXT_MAX_BYTES,
    classifyExtensionGitPath,
    hasNonCanonicalGitSegment,
    readStreamUtf8,
    sanitizeGitEntryContent,
} from '../git/safe-git-archive.js';
import { getIpAddress, getRequestBaseUrl, retryAfter } from '../express-common.js';
import { createFetchAbortError } from '../net/abort.js';
import { createLanMigrationOffer, LAN_MIGRATION_OFFER_TTL_MS, LAN_MIGRATION_PATH_PREFIX } from '../lan-migration.js';
import { managedLanListener } from '../lan-listener.js';
import { isPrivateSyncPermitted } from '../sync/net-guard.js';
import { describeFetchFailure } from '../sync/backends/lan/fetch-error.js';
import { listForUser, mergeReadIds } from '../announcements.js';
import { evaluateWhatsNew, getRuntimeIdentity, shouldApplyAck } from '../whats-new.js';
import { getStorageEngine } from '../storage/index.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { isForwardedStorageError } from '../middleware/storage-errors.js';
import { InvalidArgumentError, RestoreDumpInvalidError, StorageReadOnlyError } from '../storage/errors.js';
import { ENGINE_META_ENTRY, ENGINE_DUMP_ENTRY } from '../storage/engine-backup-entries.js';
import {
    selectionToEngineCategories,
    normalizeEngineCategories,
    intersectEngineCategories,
    hasAnyEngineCategory,
} from '../storage/migration/selection-mapping.js';
import { evictStatsForHandle, replaceStatsFromStorage } from '../stats/service.js';
import { cancelSettingsBackups, resetSettings } from '../settings/service.js';
import {
    CrossModeScratchCredsRequiredError,
    CrossModeScratchConnectionError,
    CrossModeConversionFailedError,
} from '../storage/migration/cross-mode-errors.js';
import {
    snapshotDirectoryForOverwrite,
    discardRestoreSnapshots,
    rollbackRestoreSnapshots,
} from '../storage/restore-snapshots.js';
import { resolvePath, StorageInspectorError } from '../storage/inspector.js';
import {
    RESTORE_UPLOAD_ID_PATTERN,
    RESTORE_UPLOAD_TTL_MS,
    acquireRestoreUploadLease,
    createRestoreUploadSession,
    getPendingRestoreUploadsForHandle,
    readRestoreUploadMeta,
    writeRestoreUploadChunk,
    finalizeRestoreUpload,
    deleteRestoreUploadSession,
    sweepStaleRestoreUploadSessions,
    getRestoreUploadArchivePath,
} from '../restore-upload-sessions.js';
import { getAdminSettings, getDirectorySizeBytes } from '../admin-settings.js';
import { STAGING_PREFIX, isStagingEntryName } from '../sync/staging.js';
import { runWholesaleWrite } from '../sync/in-progress-gate.js';
import { clearIdempotencyStoreForHandle } from '../middleware/idempotency.js';
import { evictDefaultAiUser } from '../ai/lazy-default-service.js';
import { purgeUserTrash } from '../trash/service.js';

// Two sentinel filenames the backup ZIP carries when the storage engine isn't
// fs (spec §5.1/§5.2). The meta entry is captured during the analyze pass for
// engine-kind validation; the dump entry is consumed by `engine.restoreUser`
// instead of being written to disk. Defined in
// src/storage/engine-backup-entries.js so the writer side
// (createBackupArchive, snapshotUser) and the reader side here cannot drift.

// downstream-limit(storage): _engine_meta.json is a small backup sentinel JSON parsed in memory during probe and analyze
const ENGINE_META_MAX_BYTES = 1 * 1024 * 1024;
// downstream-limit(storage): user avatar data URL is embedded verbatim in unauthenticated /api/users/list responses
const MAX_USER_AVATAR_BYTES = 512 * 1024;
// downstream-limit(ui-layout): user display name renders in account switcher and header badges
const MAX_USER_DISPLAY_NAME_LENGTH = 128;

function computeReplacedEngineCategoryBytes(dbUsage, categories) {
    if (!dbUsage || typeof dbUsage !== 'object' || !categories || typeof categories !== 'object') {
        return 0;
    }
    let total = 0;
    if (categories.chats) total += Number(dbUsage.chats?.totalBytes) || 0;
    if (categories.worlds) total += Number(dbUsage.worlds?.sizeBytes) || 0;
    if (categories.presets) {
        total += (Number(dbUsage.presets?.apiPresets?.sizeBytes) || 0)
            + (Number(dbUsage.presets?.instructTemplates?.sizeBytes) || 0);
    }
    if (categories.namedDocs) total += Number(dbUsage.presets?.uiElements?.sizeBytes) || 0;
    if (categories.settings) total += Number(dbUsage.presets?.mainSettings?.sizeBytes) || 0;
    if (categories.groups) total += Number(dbUsage.other?.groups?.sizeBytes) || 0;
    if (categories.globalStates) total += Number(dbUsage.other?.globalStates?.sizeBytes) || 0;
    if (categories.stats) total += Number(dbUsage.other?.stats?.sizeBytes) || 0;
    return total;
}

function extractQuotaExceededError(error) {
    if (error instanceof QuotaExceededError) {
        return error;
    }
    if (error?.cause instanceof QuotaExceededError) {
        return error.cause;
    }
    return null;
}

function createEngineMetaTooLargeError() {
    return Object.assign(
        new Error(`${ENGINE_META_ENTRY} exceeds maximum size of ${ENGINE_META_MAX_BYTES} bytes`),
        { code: 'ENGINE_META_TOO_LARGE', status: 413, statusCode: 413 },
    );
}

/**
 * True when the restore failed on an engine dump the engine rejected. The
 * overwrite path wraps the engine error after rolling back its snapshots,
 * so the original travels as `cause`.
 * @param {unknown} error
 */
function isRestoreDumpInvalid(error) {
    return error instanceof RestoreDumpInvalidError || error?.cause instanceof RestoreDumpInvalidError;
}

function listCharacterPngAvatarsSync(charactersDir) {
    if (typeof charactersDir !== 'string' || !charactersDir || !fs.existsSync(charactersDir)) {
        return [];
    }
    try {
        return fs.readdirSync(charactersDir, { withFileTypes: true })
            .filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.png')
            .map(entry => entry.name);
    } catch {
        return [];
    }
}

async function finalizeUserRestoreInvalidations(handle, directories, mode, preRestoreAvatars = [], selection = FULL_IMPORT_SELECTION) {
    const postRestoreAvatars = listCharacterPngAvatarsSync(directories?.characters);
    const avatars = [...new Set([...preRestoreAvatars, ...postRestoreAvatars])];
    const filePaths = typeof directories?.characters === 'string' && directories.characters
        ? avatars.map(name => path.join(directories.characters, name))
        : [];
    invalidateAllCharacterCaches(handle, { avatars, filePaths });
    diskCache.syncQueue.add(handle);
    await invalidateRecentChatIndex({ handle, directories });
    invalidateLegacyThemeMigration(handle);
    invalidateSkillMemoryIndex(handle);
    evictStorageUsageCache(handle);
    if (mode === 'overwrite') {
        const allUserCategoriesSelected = BACKUP_CATEGORY_ORDER
            .filter((key) => key !== 'globalExtensions')
            .every((key) => Boolean(selection?.[key]));
        if (allUserCategoriesSelected || selection?.skills) {
            evictUserSkillResources(handle);
        }
        if (allUserCategoriesSelected) {
            evictDefaultAiUser(handle);
            await purgeUserTrash({ handle, directories }, handle);
        }
    }
    clearIdempotencyStoreForHandle(handle);
}

const RESET_POINTS = getConfigValue('rateLimiting.accountsResetMaxAttempts', 5, 'number');
const PREFER_REAL_IP_HEADER = getConfigValue('rateLimiting.preferRealIpHeader', false, 'boolean');
const RESET_CACHE = new Cache(5 * 60 * 1000);

/**
 * Drops any pending account reset code cached for `handle`.
 * @param {string} handle
 */
export function evictResetCacheForHandle(handle) {
    if (typeof handle === 'string' && handle.length > 0) {
        RESET_CACHE.remove(handle);
    }
}
const FULL_IMPORT_SELECTION = Object.freeze({
    ...Object.fromEntries(Object.keys(normalizeUserBackupSelection({})).map((key) => [key, true])),
    globalExtensions: false,
});
const BACKUP_CATEGORY_ORDER = Object.freeze(Object.keys(FULL_IMPORT_SELECTION));
const LAN_MIGRATION_LINK_PATH_PATTERN = /^\/api\/users\/transfer\/backup\/[a-f0-9]{64}$/i;

function sanitizeBackupSelectionForUser(selection, isAdminUser) {
    const normalized = normalizeUserBackupSelection(selection);
    if (!isAdminUser) {
        normalized.globalExtensions = false;
    }
    return normalized;
}

function parseBackupSelectionPayload(payload) {
    if (typeof payload === 'string') {
        try {
            return JSON.parse(payload);
        } catch {
            return {};
        }
    }
    return payload;
}

/**
 * Pull scratch DB connection fields out of a multipart restore request body.
 * Returns null when neither mysqlUrl nor postgresUrl is present, so the
 * cross-mode orchestrator's "creds required" check fires for db-source ZIPs.
 */
function parseScratchCreds(body) {
    if (!body || typeof body !== 'object') return null;
    const mysqlUrl = typeof body.scratchMysqlUrl === 'string' ? body.scratchMysqlUrl.trim() : '';
    const postgresUrl = typeof body.scratchPostgresUrl === 'string' ? body.scratchPostgresUrl.trim() : '';
    const mysqlPoolSize = body.scratchMysqlPoolSize != null && Number.isFinite(Number(body.scratchMysqlPoolSize))
        ? Number(body.scratchMysqlPoolSize) : undefined;
    const postgresPoolSize = body.scratchPostgresPoolSize != null && Number.isFinite(Number(body.scratchPostgresPoolSize))
        ? Number(body.scratchPostgresPoolSize) : undefined;
    if (!mysqlUrl && !postgresUrl) return null;
    const out = {};
    if (mysqlUrl) { out.mysqlUrl = mysqlUrl; if (mysqlPoolSize !== undefined) out.mysqlPoolSize = mysqlPoolSize; }
    if (postgresUrl) { out.postgresUrl = postgresUrl; if (postgresPoolSize !== undefined) out.postgresPoolSize = postgresPoolSize; }
    return out;
}

const SCRATCH_CREDS_ADMIN_ONLY_ERROR = 'Cross-mode scratch database credentials require administrator privileges.';

function hasScratchCreds(scratchCreds) {
    return Boolean(scratchCreds?.mysqlUrl || scratchCreds?.postgresUrl);
}

function isLanMigrationAddress(address) {
    try {
        let parsed = ipaddr.parse(String(address || '').trim());
        if (parsed.kind() === 'ipv6' && parsed instanceof ipaddr.IPv6 && parsed.isIPv4MappedAddress()) {
            parsed = parsed.toIPv4Address();
        }

        const range = parsed.range();
        if (parsed.kind() === 'ipv4') {
            return ['private', 'loopback', 'carrierGradeNat'].includes(range);
        }

        return ['uniqueLocal', 'loopback'].includes(range);
    } catch {
        return false;
    }
}

async function resolveLanMigrationAddresses(hostname) {
    const value = String(hostname || '').trim();
    const candidate = value.replace(/^\[/, '').replace(/\]$/, '');
    if (!value) {
        return [];
    }

    if (candidate === 'localhost') {
        return ['127.0.0.1', '::1'];
    }

    if (net.isIP(candidate)) {
        return [candidate];
    }

    try {
        const results = await dns.lookup(candidate, { all: true, verbatim: true });
        return [...new Set(results.map(entry => String(entry?.address || '')).filter(Boolean))];
    } catch {
        return [];
    }
}

async function resolveLanMigrationSourceUrl(input) {
    if (!isValidUrl(input)) {
        throw new Error('Migration link is not a valid URL.');
    }

    const url = new URL(String(input).trim());
    if (!['http:', 'https:'].includes(url.protocol)) {
        throw new Error('Migration link must use http or https.');
    }

    if (url.username || url.password) {
        throw new Error('Migration link cannot include credentials.');
    }

    if (url.search || url.hash) {
        throw new Error('Migration link format is invalid.');
    }

    const normalizedPath = trimTrailingSlash(url.pathname);
    if (!LAN_MIGRATION_LINK_PATH_PATTERN.test(normalizedPath)) {
        throw new Error('Migration link must be a one-time Luker migration link.');
    }

    const addresses = await resolveLanMigrationAddresses(url.hostname);
    if (addresses.length === 0 || !addresses.every(isLanMigrationAddress)) {
        throw new Error('Migration link host must resolve to a LAN or localhost address.');
    }

    url.pathname = normalizedPath;
    return { url, addresses };
}

function createPinnedMigrationAgent(protocol, pinnedAddresses) {
    const normalizedPinned = (Array.isArray(pinnedAddresses) ? pinnedAddresses : [])
        .map((address) => {
            const clean = String(address || '').trim().replace(/^\[|\]$/g, '');
            const family = net.isIP(clean);
            return family ? { address: clean, family } : null;
        })
        .filter(Boolean);

    const AgentClass = protocol === 'https:' ? https.Agent : http.Agent;
    return new AgentClass({
        keepAlive: false,
        lookup: (_host, opts, cb) => {
            const callback = typeof opts === 'function' ? opts : cb;
            const options = typeof opts === 'object' && opts !== null ? opts : {};
            const requestedFamily = options.family === 4 || options.family === 6 ? options.family : 0;
            const matching = requestedFamily
                ? normalizedPinned.filter(entry => entry.family === requestedFamily)
                : normalizedPinned;
            if (matching.length === 0) {
                const err = Object.assign(new Error('No pinned LAN migration address available.'), { code: 'ENOTFOUND' });
                return callback(err);
            }
            if (options.all) {
                return callback(null, matching.map(entry => ({ address: entry.address, family: entry.family })));
            }
            return callback(null, matching[0].address, matching[0].family);
        },
    });
}

async function downloadLanMigrationArchive(sourceUrl, destinationPath, pinnedAddresses = [], { signal, quotaStatus = null, mode = 'merge' } = {}) {
    if (signal?.aborted) {
        throw createFetchAbortError(signal.reason);
    }

    const parsedUrl = sourceUrl instanceof URL ? sourceUrl : new URL(String(sourceUrl));
    const agent = createPinnedMigrationAgent(parsedUrl.protocol, pinnedAddresses);
    let succeeded = false;

    try {
        let response;
        try {
            response = await fetch(parsedUrl.toString(), {
                method: 'GET',
                redirect: 'error',
                agent,
                ...(signal ? { signal } : {}),
                headers: {
                    'Accept': 'application/zip, application/octet-stream;q=0.9',
                    'Cache-Control': 'no-store',
                },
            });
        } catch (error) {
            if (signal?.aborted || error?.name === 'AbortError') {
                throw error;
            }
            throw new Error(`Failed to download migration archive: ${describeFetchFailure(error)}`, { cause: error });
        }

        if (response.status === 404 || response.status === 410) {
            destroyResponseBody(response);
            throw new Error('Migration link expired or already used.');
        }

        if (!response.ok || !response.body) {
            destroyResponseBody(response);
            throw new Error(`Failed to download migration archive (${response.status}).`);
        }

        const enforceQuota = Boolean(quotaStatus?.enforced);
        const downloadBudget = enforceQuota
            ? (mode === 'overwrite' ? quotaStatus.quotaBytes : quotaStatus.remainingBytes)
            : Infinity;
        const budgetBaseUsed = enforceQuota && mode !== 'overwrite'
            ? quotaStatus.usedBytes
            : 0;
        if (enforceQuota) {
            const declaredHeader = Number(response.headers?.get?.('content-length') || '');
            if (Number.isFinite(declaredHeader) && declaredHeader > downloadBudget) {
                destroyResponseBody(response);
                throw new QuotaExceededError(quotaStatus.usedBytes, quotaStatus.quotaBytes);
            }
        }

        let downloadedBytes = 0;
        const sourceStream = response.body instanceof Readable
            ? response.body
            : Readable.fromWeb(/** @type {import('node:stream/web').ReadableStream} */ (response.body));
        const streams = [sourceStream];
        if (enforceQuota) {
            streams.push(new Transform({
                transform(chunk, _encoding, callback) {
                    downloadedBytes += chunk.length;
                    if (downloadedBytes > downloadBudget) {
                        callback(new QuotaExceededError(budgetBaseUsed + downloadedBytes, quotaStatus.quotaBytes));
                        return;
                    }
                    callback(null, chunk);
                },
            }));
        }
        streams.push(fs.createWriteStream(destinationPath, { mode: 0o600 }));

        await pipeline(
            ...streams,
            ...(signal ? [{ signal }] : []),
        );
        succeeded = true;
    } finally {
        agent.destroy();
        if (!succeeded) {
            await fsPromises.rm(destinationPath, { force: true }).catch(() => {});
        }
    }
}

function normalizeRestoreArchiveEntryPath(entryName) {
    const normalized = normalizeZipEntryPath(entryName);
    if (normalized) {
        return normalized;
    }

    if (typeof entryName !== 'string') {
        return null;
    }

    const raw = entryName.replace(/\\/g, '/').trim();
    if (!raw) {
        return null;
    }

    const posixNormalized = path.posix.normalize(raw).replace(/^\/+/, '');
    const looksLikeLegacyGlobalExtensionsPath =
        posixNormalized.includes('public/scripts/extensions/third-party/') ||
        posixNormalized.includes('scripts/extensions/third-party/') ||
        posixNormalized.includes('extensions/third-party/') ||
        posixNormalized.includes('third-party/');

    if (!looksLikeLegacyGlobalExtensionsPath) {
        return null;
    }

    const stripped = posixNormalized.replace(/^(\.\.\/)+/, '');
    return normalizeZipEntryPath(stripped);
}

function toPosixRelativePath(basePath, targetPath) {
    const relative = path.relative(path.resolve(basePath), path.resolve(targetPath));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        return '';
    }
    return path.posix.normalize(relative.split(path.sep).join('/'));
}

function buildRestoreDirectoryAliases(rootPath, allowedDirectories, filteredDirectories = []) {
    const aliases = [];
    const globalExtensionsPath = path.resolve(PUBLIC_DIRECTORIES.globalExtensions);

    const addDirectoryAliases = (directory, match = null) => {
        const resolvedDirectory = path.resolve(directory);
        const fromRoot = toPosixRelativePath(rootPath, resolvedDirectory);
        if (fromRoot) {
            aliases.push({ prefix: fromRoot, directory: resolvedDirectory, match });
        }

        const fromCwd = toPosixRelativePath(process.cwd(), resolvedDirectory);
        if (fromCwd) {
            aliases.push({ prefix: fromCwd, directory: resolvedDirectory, match });
        }

        if (!match && resolvedDirectory === globalExtensionsPath) {
            aliases.push({ prefix: 'public/scripts/extensions/third-party', directory: resolvedDirectory, match: null });
            aliases.push({ prefix: 'scripts/extensions/third-party', directory: resolvedDirectory, match: null });
            aliases.push({ prefix: 'extensions/third-party', directory: resolvedDirectory, match: null });
            aliases.push({ prefix: 'third-party', directory: resolvedDirectory, match: null });
        }
    };

    for (const directory of allowedDirectories) {
        addDirectoryAliases(directory, null);
    }

    for (const { directory, match } of filteredDirectories) {
        addDirectoryAliases(directory, match);
    }

    const deduplicated = new Map();
    for (const alias of aliases) {
        if (!alias.prefix) {
            continue;
        }

        const key = `${alias.directory}::${alias.prefix}`;
        if (!deduplicated.has(key)) {
            deduplicated.set(key, alias);
        }
    }

    return [...deduplicated.values()];
}

function resolveAllowedRestorePath(normalizedEntryPath, rootPath, allowedFiles, allowedDirectories, directoryAliases = [], filteredDirectories = []) {
    const parts = normalizedEntryPath.split('/').filter(Boolean);
    const candidates = [];

    for (let index = 0; index < parts.length; index++) {
        const candidate = parts.slice(index).join('/');
        if (candidate) {
            candidates.push({ candidate, removed: parts.slice(0, index) });
        }
    }

    for (const { candidate, removed } of candidates) {
        if (!candidate || candidate === 'manifest.json') {
            continue;
        }

        // Never reinterpret a source-tree path as a user-data path. Cutting a
        // `scripts/` segment out of `public/scripts/extensions/<name>/...` would
        // otherwise land the built-in extension inside the user's extensions
        // directory, where discover() reports it as a local third-party
        // extension whose relative imports 404.
        if (removed.includes('scripts')) {
            continue;
        }

        const resolved = path.resolve(path.join(rootPath, candidate));

        if (allowedFiles.has(resolved)) {
            return resolved;
        }

        for (const directory of allowedDirectories) {
            if (resolved.startsWith(directory + path.sep)) {
                return resolved;
            }
        }

        for (const { directory, match } of filteredDirectories) {
            if (resolved.startsWith(directory + path.sep)) {
                const relPosix = toPosixRelativePath(directory, resolved);
                if (relPosix && match(relPosix)) {
                    return resolved;
                }
            }
        }

        for (const alias of directoryAliases) {
            if (!candidate.startsWith(`${alias.prefix}/`)) {
                continue;
            }

            const suffix = candidate.slice(alias.prefix.length + 1);
            if (!suffix) {
                continue;
            }

            if (typeof alias.match === 'function' && !alias.match(suffix)) {
                continue;
            }

            const mappedPath = path.resolve(path.join(alias.directory, suffix));
            if (mappedPath.startsWith(alias.directory + path.sep)) {
                return mappedPath;
            }
        }
    }

    return '';
}

function addRestoreReportSample(report, entry, reason) {
    if (!entry || !reason) {
        return;
    }

    if (!Array.isArray(report.sampleSkippedEntries)) {
        report.sampleSkippedEntries = [];
    }

    report.sampleSkippedEntries.push({ entry, reason });
}

function buildRestoreCategoryTargets(directories, selection, options = {}) {
    const categories = [];
    for (const category of BACKUP_CATEGORY_ORDER) {
        if (!selection[category]) {
            continue;
        }

        const categorySelection = Object.fromEntries(BACKUP_CATEGORY_ORDER.map((key) => [key, key === category]));
        const categoryTargets = getUserBackupTargets(directories, categorySelection, options);
        categories.push({
            name: category,
            files: new Set(categoryTargets.files.map(file => path.resolve(file))),
            directories: categoryTargets.directories.map(directory => path.resolve(directory)),
            filteredDirectories: (categoryTargets.filteredDirectories || []).map(({ directory, match }) => ({
                directory: path.resolve(directory),
                match,
            })),
        });
    }
    return categories;
}

function resolveRestoreCategoryByTargetPath(targetPath, categoryTargets) {
    for (const category of categoryTargets) {
        if (category.files.has(targetPath)) {
            return category.name;
        }

        for (const directory of category.directories) {
            if (targetPath.startsWith(directory + path.sep)) {
                return category.name;
            }
        }

        for (const { directory, match } of (category.filteredDirectories || [])) {
            if (targetPath.startsWith(directory + path.sep)) {
                const relPosix = toPosixRelativePath(directory, targetPath);
                if (relPosix && match(relPosix)) {
                    return category.name;
                }
            }
        }
    }

    return '';
}

async function collectFilteredFilesForSnapshot(rootDirectory, match) {
    /** @type {string[]} */
    const matchedFiles = [];
    const walk = async (currentDir, relPrefix) => {
        const entries = await fsPromises.readdir(currentDir, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isSymbolicLink() || isStagingEntryName(entry.name)) {
                continue;
            }
            const fullPath = path.join(currentDir, entry.name);
            const relPosixPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                await walk(fullPath, relPosixPath);
            } else if (entry.isFile() && match(relPosixPath)) {
                matchedFiles.push(fullPath);
            }
        }
    };
    await walk(rootDirectory, '');
    return matchedFiles;
}

async function analyzeRestoreArchive(uploadPath, targetRoot, targetFiles, targetDirectories, targetFilteredDirectories, categoryTargets, onProgress = null) {
    /** @type {Map<string, { targetPath: string, category: string }>} */
    const targetByNormalizedEntry = new Map();
    const categoryStats = Object.fromEntries(
        categoryTargets.map((category) => [
            category.name,
            { targetableEntries: 0, restoredEntries: 0, failedEntries: 0 },
        ]),
    );
    const report = {
        totalEntries: 0,
        fileEntries: 0,
        directoryEntries: 0,
        targetableEntries: 0,
        skippedEntries: 0,
        rejectedEntries: 0,
        engineDumpEntries: 0, // _engine_dump.bin entries — consumed by engine.restoreUser, not written to disk.
        categoryStats,
        sampleSkippedEntries: [],
    };
    /** @type {object|null} Parsed contents of `_engine_meta.json`, or null if the archive has no engine dump. */
    let engineMeta = null;
    const directoryAliases = buildRestoreDirectoryAliases(targetRoot, targetDirectories, targetFilteredDirectories);
    const extensionRoots = categoryTargets
        .filter(c => c.name === 'extensions' || c.name === 'globalExtensions')
        .flatMap(c => c.directories);
    const reportAnalyzeProgress = typeof onProgress === 'function'
        ? (entryCount) => {
            try { onProgress({ phase: 'analyze', current: report.totalEntries, total: entryCount }); } catch { /* sink errors ignored */ }
        }
        : () => {};

    await new Promise((resolve, reject) => {
        yauzl.open(uploadPath, { lazyEntries: true, decodeStrings: true }, (openError, zipfile) => {
            if (openError) {
                reject(openError);
                return;
            }

            const entryCount = typeof zipfile.entryCount === 'number' ? zipfile.entryCount : 0;
            reportAnalyzeProgress(entryCount);

            let finished = false;
            const finish = (error) => {
                if (finished) {
                    return;
                }
                finished = true;
                if (error) {
                    try { zipfile.close(); } catch { /* already closed */ }
                    reject(error);
                } else {
                    resolve();
                }
            };

            zipfile.readEntry();

            let lastProgressAt = 0;
            zipfile.on('entry', (entry) => {
                try {
                    report.totalEntries += 1;

                    // Engine sentinel entries (spec §5.1) — case-sensitive
                    // match on the raw name. They live at the archive root,
                    // bypass the per-category target classifier, and are
                    // accounted for as their own bookkeeping kind so the
                    // operator-facing "X targetable / Y skipped" totals stay
                    // honest. _engine_meta.json is read into a buffer now so
                    // the engine-kind check can happen before any snapshot
                    // is taken; _engine_dump.bin is left for the extract
                    // pass to pipe into engine.restoreUser.
                    if (entry.fileName === ENGINE_META_ENTRY) {
                        if (Number.isFinite(entry.uncompressedSize) && entry.uncompressedSize > ENGINE_META_MAX_BYTES) {
                            finish(createEngineMetaTooLargeError());
                            return;
                        }
                        zipfile.openReadStream(entry, async (streamErr, readStream) => {
                            if (streamErr) {
                                finish(streamErr);
                                return;
                            }
                            try {
                                const rawText = await readStreamUtf8(readStream, { maxBytes: ENGINE_META_MAX_BYTES });
                                let parsed;
                                try {
                                    parsed = JSON.parse(rawText);
                                } catch (parseErr) {
                                    finish(new Error(`Invalid ${ENGINE_META_ENTRY} in backup: ${parseErr.message}`));
                                    return;
                                }
                                engineMeta = parsed;
                                zipfile.readEntry();
                            } catch (readErr) {
                                if (readErr?.code === 'STREAM_SIZE_LIMIT_EXCEEDED') {
                                    finish(createEngineMetaTooLargeError());
                                    return;
                                }
                                finish(readErr);
                            }
                        });
                        return;
                    }
                    if (entry.fileName === ENGINE_DUMP_ENTRY) {
                        report.engineDumpEntries += 1;
                        zipfile.readEntry();
                        return;
                    }

                    // Backup manifest sentinel — metadata the archive writer
                    // adds itself and the restore path never writes to disk
                    // (resolveAllowedRestorePath refuses it). Skip it without
                    // counting it as skipped, otherwise every same-mode restore
                    // reports a spurious warning for it.
                    if (entry.fileName === 'manifest.json') {
                        zipfile.readEntry();
                        return;
                    }

                    const normalized = normalizeRestoreArchiveEntryPath(entry.fileName);
                    if (!normalized) {
                        report.rejectedEntries += 1;
                        addRestoreReportSample(report, String(entry.fileName || ''), 'invalid_path');
                        zipfile.readEntry();
                        return;
                    }

                    if (entry.fileName.endsWith('/')) {
                        report.directoryEntries += 1;
                        zipfile.readEntry();
                        return;
                    }

                    const unixFileType = (entry.externalFileAttributes >> 16) & 0o170000;
                    if (unixFileType === 0o120000) {
                        report.rejectedEntries += 1;
                        addRestoreReportSample(report, normalized, 'symlink_rejected');
                        zipfile.readEntry();
                        return;
                    }

                    const commitTargetableEntry = (targetPath, category, extra = {}) => {
                        report.fileEntries += 1;
                        targetByNormalizedEntry.set(normalized, { targetPath, category, ...extra });
                        report.targetableEntries += 1;
                        if (category && report.categoryStats[category]) {
                            report.categoryStats[category].targetableEntries += 1;
                        }
                        const now = Date.now();
                        if (now - lastProgressAt >= 200) {
                            lastProgressAt = now;
                            reportAnalyzeProgress(entryCount);
                        }
                        zipfile.readEntry();
                    };

                    if (hasGitMetadataSegment(entry.fileName) || hasGitMetadataSegment(normalized)) {
                        if (hasNonCanonicalGitSegment(entry.fileName) || hasNonCanonicalGitSegment(normalized)) {
                            report.rejectedEntries += 1;
                            addRestoreReportSample(report, normalized, 'git_metadata_rejected');
                            zipfile.readEntry();
                            return;
                        }

                        const targetPath = resolveAllowedRestorePath(normalized, targetRoot, targetFiles, targetDirectories, directoryAliases, targetFilteredDirectories);
                        const category = targetPath ? resolveRestoreCategoryByTargetPath(targetPath, categoryTargets) : '';
                        const extRoot = targetPath && (category === 'extensions' || category === 'globalExtensions')
                            ? extensionRoots.find(root => targetPath.startsWith(root + path.sep))
                            : null;
                        const relWithinExtRoot = extRoot ? toPosixRelativePath(extRoot, targetPath) : '';
                        const gitMeta = relWithinExtRoot ? classifyExtensionGitPath(relWithinExtRoot) : { kind: 'reject' };

                        if (!targetPath || !extRoot || gitMeta.kind === 'reject' || gitMeta.kind === 'normal') {
                            report.rejectedEntries += 1;
                            addRestoreReportSample(report, normalized, 'git_metadata_rejected');
                            zipfile.readEntry();
                            return;
                        }

                        if (gitMeta.kind === 'binary') {
                            commitTargetableEntry(targetPath, category, { gitMeta });
                            return;
                        }

                        if (Number.isFinite(entry.uncompressedSize) && entry.uncompressedSize > GIT_METADATA_TEXT_MAX_BYTES) {
                            finish(Object.assign(
                                new Error(`Git metadata entry "${normalized}" exceeds maximum size of ${GIT_METADATA_TEXT_MAX_BYTES} bytes`),
                                { code: 'STREAM_SIZE_LIMIT_EXCEEDED', status: 413, statusCode: 413 },
                            ));
                            return;
                        }

                        zipfile.openReadStream(entry, async (streamErr, readStream) => {
                            if (streamErr) {
                                finish(streamErr);
                                return;
                            }
                            try {
                                const rawText = await readStreamUtf8(readStream, { maxBytes: GIT_METADATA_TEXT_MAX_BYTES });
                                const sanitizedContent = sanitizeGitEntryContent(gitMeta.kind, rawText, gitMeta.gitRelPath);
                                if (sanitizedContent === null) {
                                    report.rejectedEntries += 1;
                                    addRestoreReportSample(report, normalized, 'git_metadata_rejected');
                                    zipfile.readEntry();
                                    return;
                                }
                                commitTargetableEntry(targetPath, category, { gitMeta, sanitizedContent });
                            } catch (sanitizeErr) {
                                finish(sanitizeErr);
                            }
                        });
                        return;
                    }

                    const targetPath = resolveAllowedRestorePath(normalized, targetRoot, targetFiles, targetDirectories, directoryAliases, targetFilteredDirectories);
                    if (!targetPath) {
                        report.fileEntries += 1;
                        report.skippedEntries += 1;
                        addRestoreReportSample(report, normalized, 'path_not_in_selected_categories');
                        zipfile.readEntry();
                        return;
                    }

                    const category = resolveRestoreCategoryByTargetPath(targetPath, categoryTargets);
                    commitTargetableEntry(targetPath, category);
                } catch (error) {
                    finish(error);
                }
            });

            zipfile.on('end', () => {
                reportAnalyzeProgress(entryCount);
                finish();
            });
            zipfile.on('close', () => finish());
            zipfile.on('error', finish);
        });
    });

    return { targetByNormalizedEntry, report, engineMeta };
}

async function restoreEngineDumpEntry(uploadPath, engine, handle, { categories = null, mode = 'overwrite', onChunkBytes = null } = {}) {
    await new Promise((resolve, reject) => {
        yauzl.open(uploadPath, { lazyEntries: true, decodeStrings: true }, (openError, zipfile) => {
            if (openError) {
                reject(openError);
                return;
            }
            let settled = false;
            const finish = (error) => {
                if (settled) return;
                settled = true;
                try { zipfile.close(); } catch { /* already closed */ }
                if (error) reject(error);
                else resolve();
            };
            zipfile.readEntry();
            zipfile.on('entry', (entry) => {
                if (entry.fileName !== ENGINE_DUMP_ENTRY) {
                    zipfile.readEntry();
                    return;
                }
                zipfile.openReadStream(entry, async (streamError, readStream) => {
                    if (streamError) {
                        finish(streamError);
                        return;
                    }
                    if (settled) {
                        if (!readStream.destroyed) {
                            readStream.on('error', () => {});
                            readStream.destroy();
                        }
                        return;
                    }
                    let dumpStream = readStream;
                    if (typeof onChunkBytes === 'function') {
                        const quotaTransform = new Transform({
                            transform(chunk, _encoding, callback) {
                                try {
                                    onChunkBytes(chunk.length);
                                    callback(null, chunk);
                                } catch (quotaErr) {
                                    callback(quotaErr);
                                }
                            },
                        });
                        readStream.on('error', err => quotaTransform.destroy(err));
                        readStream.pipe(quotaTransform);
                        dumpStream = quotaTransform;
                    }
                    try {
                        await engine.restoreUser(handle, dumpStream, { categories, mode });
                        if (!readStream.destroyed && !readStream.readableEnded) {
                            readStream.on('error', () => {});
                            readStream.destroy();
                        }
                        finish();
                    } catch (error) {
                        if (!readStream.destroyed) {
                            readStream.on('error', () => {});
                            readStream.destroy();
                        }
                        finish(error);
                    }
                });
            });
            zipfile.on('end', () => finish(new RestoreDumpInvalidError(`backup archive is missing ${ENGINE_DUMP_ENTRY}`)));
            zipfile.on('error', finish);
        });
    });
}

async function restoreUserBackupArchive(uploadPath, directories, selection, mode, options = {}) {
    assertWritable();
    if (mode === 'overwrite' && selection?.settings && directories?.root) {
        await cancelSettingsBackups(directories.root);
    }
    const restoreStart = Date.now();
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    const reportProgress = (event) => {
        if (!onProgress) {
            return;
        }
        try {
            onProgress(event);
        } catch { /* progress sink errors must not break restore */ }
    };

    let uploadSize = 0;
    try {
        uploadSize = (await fsPromises.stat(uploadPath)).size;
    } catch { /* stat is informational; ignore */ }
    // Derive the engine handle from directories.root once — engine.restoreUser
    // needs it to pick the right per-user DB / schema when consuming the
    // _engine_dump.bin entry. Matches the path the route handler uses to
    // resolve the same directories (see /restore-backup at the bottom of
    // this file).
    const handle = path.basename(directories.root);
    console.info(`[user-backup] Restore start: handle=${handle} mode=${mode} uploadSize=${uploadSize}B`);

    const backupTargets = getUserBackupTargets(directories, selection, options);
    const targetRoot = path.resolve(directories.root);
    const targetDirectories = backupTargets.directories.map(dir => path.resolve(dir));
    const targetFiles = new Set(backupTargets.files.map(file => path.resolve(file)));
    const targetFilteredDirectories = (backupTargets.filteredDirectories || []).map(({ directory, match, allMatched }) => ({
        directory: path.resolve(directory),
        match,
        allMatched: Boolean(allMatched),
    }));

    if (targetDirectories.length === 0 && targetFiles.size === 0 && targetFilteredDirectories.length === 0) {
        throw new Error('At least one restore category must be selected.');
    }

    const categoryTargets = buildRestoreCategoryTargets(directories, selection, options);
    const tAnalyze = Date.now();
    const analysis = await analyzeRestoreArchive(uploadPath, targetRoot, targetFiles, targetDirectories, targetFilteredDirectories, categoryTargets, reportProgress);
    const analyzeMs = Date.now() - tAnalyze;

    // When the archive carries an engine dump, validate that the
    // recorded engineKind matches the server's current engine. If kinds
    // differ AND the operator supplied enough context, delegate to the
    // cross-mode-restore orchestrator instead of refusing.
    //
    // For a ZIP that lacks `_engine_meta.json` (legacy fs-only backup), the
    // contents are an on-disk fs tree. On an fs server those unpack cleanly
    // via the directory tree (original same-mode path). On a db server we
    // delegate to crossModeRestore as well — synthesizing an
    // `engineMeta = { engineKind: 'fs' }` — so the orchestrator can build a
    // transient FsEngine from the ZIP and run MigrationRunner into the live
    // db engine. This subsumes the legacy 400 "run storage-migrate" error.
    const currentEngine = getStorageEngine();
    const hasEngineDump = Boolean(analysis.engineMeta);
    const requestedCategories = selectionToEngineCategories(selection);
    const crossModeMod = (hasEngineDump || currentEngine.kind !== 'fs')
        ? await import('../storage/migration/cross-mode-restore.js')
        : null;
    const exportedCategories = hasEngineDump
        ? crossModeMod.resolveExportedEngineCategories(analysis.engineMeta)
        : null;
    const effectiveCategories = hasEngineDump
        ? intersectEngineCategories(requestedCategories, exportedCategories)
        : null;
    const hasEffectiveEngineCategories = hasEngineDump && hasAnyEngineCategory(effectiveCategories);

    if (mode === 'overwrite' && analysis.report.targetableEntries === 0 && !hasEffectiveEngineCategories) {
        throw new Error('Archive does not match selected restore categories. Overwrite was cancelled to protect existing data.');
    }

    const effectiveMeta = analysis.engineMeta || (currentEngine.kind !== 'fs' ? { engineKind: 'fs' } : null);
    if (effectiveMeta && effectiveMeta.engineKind !== currentEngine.kind) {
        // Cross-mode restore delegation. Returns a normalized
        // `{ restoredCount, failedCount, crossMode: {...} }` shape that the
        // caller can echo straight back.
        const crossModeDirectories = (selection.globalExtensions && options.includeGlobalExtensions)
            ? { ...directories, globalExtensions: PUBLIC_DIRECTORIES.globalExtensions }
            : directories;
        const crossResult = await crossModeMod.crossModeRestore(
            uploadPath,
            effectiveMeta,
            crossModeDirectories,
            selection,
            mode,
            {
                dataRoot: globalThis.DATA_ROOT,
                currentEngine,
                onProgress: reportProgress,
                scratchCreds: options.scratchCreds || null,
                includeGlobalExtensions: !!options.includeGlobalExtensions,
                quotaUser: options.quotaUser || null,
            },
        );
        const shouldRefreshStats = hasEngineDump
            ? Boolean(effectiveCategories.stats)
            : Boolean(selection.chats && (mode === 'overwrite'
                || (crossResult.crossMode?.converted && (crossResult.crossMode.converted.chats > 0 || crossResult.crossMode.converted.stats > 0))));
        if (shouldRefreshStats) {
            await replaceStatsFromStorage(handle);
        }
        const totalMs = Date.now() - restoreStart;
        console.info(`[user-backup] Cross-mode restore done: source=${effectiveMeta.engineKind} dest=${currentEngine.kind} entries=${crossResult.restoredCount} failed=${crossResult.failedCount} total=${totalMs}ms`);
        return {
            ...crossResult,
            preflight: analysis.report,
        };
    }
    const willRestoreEngineDump = Boolean(hasEngineDump && currentEngine.kind !== 'fs' && hasEffectiveEngineCategories);

    if (willRestoreEngineDump) {
        if (analysis.report.engineDumpEntries > 1) {
            throw new RestoreDumpInvalidError(`backup archive contains multiple ${ENGINE_DUMP_ENTRY} entries`);
        }
        if (analysis.report.engineDumpEntries === 0) {
            throw new RestoreDumpInvalidError(`backup archive is missing ${ENGINE_DUMP_ENTRY}`);
        }
    }

    /** @type {{type: 'file'|'directory'|'directory-contents'|'created', original: string, snapshot?: string|null, snapshotName?: string|null, complete?: boolean}[]} */
    const snapshots = [];
    const snapshotId = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const snapshotSuffix = `.restore-snapshot-${snapshotId}`;
    const inPlaceSnapshotName = `${STAGING_PREFIX}replaced-restore-snapshot-${snapshotId}`;
    let snapshotMs = 0;

    const snapshottedFilteredFiles = new Set();
    const partialFilteredDirectories = targetFilteredDirectories.filter((entry) => !entry.allMatched);

    if (mode === 'overwrite') {
        const tSnap = Date.now();
        const globalExtensionsDir = path.resolve(PUBLIC_DIRECTORIES.globalExtensions);
        const hasGlobalExtEntries = (analysis.report.categoryStats.globalExtensions?.targetableEntries ?? 0) > 0;
        const overwriteDirectories = hasGlobalExtEntries
            ? targetDirectories
            : targetDirectories.filter((directory) => directory !== globalExtensionsDir);
        const snapshotTotal = targetFiles.size + overwriteDirectories.length + targetFilteredDirectories.length;
        let snapshotCurrent = 0;
        reportProgress({ phase: 'snapshot', current: 0, total: snapshotTotal });

        try {
            for (const filePath of targetFiles) {
                snapshotCurrent += 1;
                if (!fs.existsSync(filePath)) {
                    snapshots.push({ type: 'created', original: filePath, snapshot: null });
                    reportProgress({ phase: 'snapshot', current: snapshotCurrent, total: snapshotTotal });
                    continue;
                }
                const snapshot = filePath + snapshotSuffix;
                await fsPromises.rename(filePath, snapshot);
                snapshots.push({ type: 'file', original: filePath, snapshot });
                reportProgress({ phase: 'snapshot', current: snapshotCurrent, total: snapshotTotal });
            }

            for (const { directory: directoryPath, match, allMatched } of [
                ...overwriteDirectories.map((directory) => ({ directory, match: null, allMatched: true })),
                ...targetFilteredDirectories,
            ]) {
                snapshotCurrent += 1;
                if (allMatched) {
                    await snapshotDirectoryForOverwrite(directoryPath, snapshotSuffix, inPlaceSnapshotName, snapshots);
                } else if (fs.existsSync(directoryPath)) {
                    const matchedFiles = await collectFilteredFilesForSnapshot(directoryPath, match);
                    for (const filePath of matchedFiles) {
                        const snapshot = filePath + snapshotSuffix;
                        await fsPromises.rename(filePath, snapshot);
                        snapshots.push({ type: 'file', original: filePath, snapshot });
                        snapshottedFilteredFiles.add(filePath);
                    }
                } else {
                    snapshots.push({ type: 'created', original: directoryPath, snapshot: null });
                    ensureDirectory(directoryPath);
                }
                reportProgress({ phase: 'snapshot', current: snapshotCurrent, total: snapshotTotal });
            }
        } catch (snapshotError) {
            const orphaned = await rollbackRestoreSnapshots(snapshots);
            const baseMessage = snapshotError instanceof Error ? snapshotError.message : String(snapshotError);
            if (orphaned.length > 0) {
                const paths = orphaned.map(snap => snap.snapshot ?? snap.original).join(', ');
                throw new Error(`Failed to snapshot existing data before overwrite: ${baseMessage}. Manual recovery required for: ${paths}`);
            }
            throw new Error(`Failed to snapshot existing data before overwrite: ${baseMessage}`);
        }
        snapshotMs = Date.now() - tSnap;
    }

    const result = {
        restoredCount: 0,
        failedCount: 0,
        skippedCount: analysis.report.skippedEntries,
        rejectedCount: analysis.report.rejectedEntries,
        preflight: analysis.report,
    };

    const quotaStatus = options.quotaUser ? await getUserQuotaStatus(options.quotaUser) : null;
    let extractBaseBytes = quotaStatus?.enforced ? quotaStatus.usedBytes : 0;
    if (quotaStatus?.enforced && mode === 'overwrite') {
        let replacedBytes = 0;
        for (const snap of snapshots) {
            if (!snap.snapshot) {
                continue;
            }
            if (snap.type === 'file') {
                const stat = await fsPromises.stat(snap.snapshot).catch(() => null);
                if (stat?.isFile()) {
                    replacedBytes += stat.size;
                }
            } else if (snap.type === 'directory' || snap.type === 'directory-contents') {
                replacedBytes += await getDirectorySizeBytes(snap.snapshot);
            }
        }
        if (willRestoreEngineDump) {
            const preDbUsage = await currentEngine.getUserStorageUsage(handle);
            replacedBytes += computeReplacedEngineCategoryBytes(preDbUsage, effectiveCategories);
        }
        extractBaseBytes = Math.max(0, quotaStatus.usedBytes - replacedBytes);
    }
    let extractedBytes = 0;

    const tExtract = Date.now();
    let extractMs = 0;
    let discardMs = 0;
    const extractTotal = analysis.report.targetableEntries;
    reportProgress({ phase: 'extract', current: 0, total: extractTotal });
    let lastExtractProgressAt = 0;
    const reportExtractProgress = (force) => {
        const now = Date.now();
        if (!force && now - lastExtractProgressAt < 200) {
            return;
        }
        lastExtractProgressAt = now;
        reportProgress({ phase: 'extract', current: result.restoredCount + result.failedCount, total: extractTotal });
    };
    const touchedMergeTargets = new Set();
    try {
        await new Promise((resolve, reject) => {
            yauzl.open(uploadPath, { lazyEntries: true, decodeStrings: true }, (openError, zipfile) => {
                if (openError) {
                    reject(openError);
                    return;
                }

                let finished = false;
                const finish = (error) => {
                    if (finished) {
                        return;
                    }
                    finished = true;
                    if (error) {
                        try { zipfile.close(); } catch { /* already closed */ }
                        reject(error);
                    } else {
                        resolve();
                    }
                };

                zipfile.readEntry();

                zipfile.on('entry', (entry) => {
                    (async () => {
                        // Engine sentinel entries never land on disk.
                        // _engine_meta.json was consumed during analyze;
                        // _engine_dump.bin is ingested atomically after FS
                        // extraction succeeds so an FS failure never leaves
                        // the DB overwritten.
                        if (entry.fileName === ENGINE_META_ENTRY || entry.fileName === ENGINE_DUMP_ENTRY) {
                            zipfile.readEntry();
                            return;
                        }

                        const normalized = normalizeRestoreArchiveEntryPath(entry.fileName);
                        if (!normalized) {
                            zipfile.readEntry();
                            return;
                        }

                        if (entry.fileName.endsWith('/')) {
                            zipfile.readEntry();
                            return;
                        }

                        const unixFileType = (entry.externalFileAttributes >> 16) & 0o170000;
                        if (unixFileType === 0o120000) {
                            zipfile.readEntry();
                            return;
                        }

                        const targetMapping = analysis.targetByNormalizedEntry.get(normalized);
                        if (!targetMapping) {
                            zipfile.readEntry();
                            return;
                        }

                        if ((hasGitMetadataSegment(entry.fileName) || hasGitMetadataSegment(normalized)) && !targetMapping.gitMeta) {
                            zipfile.readEntry();
                            return;
                        }

                        const targetPath = targetMapping.targetPath;
                        ensureDirectory(path.dirname(targetPath));

                        if (mode === 'overwrite'
                            && partialFilteredDirectories.length > 0
                            && !snapshottedFilteredFiles.has(targetPath)
                            && !touchedMergeTargets.has(targetPath)
                            && partialFilteredDirectories.some(({ directory }) => targetPath.startsWith(directory + path.sep))) {
                            touchedMergeTargets.add(targetPath);
                            snapshots.push({ type: 'created', original: targetPath });
                        }

                        // In merge mode when a DB restore follows, record an undo
                        // snapshot for each touched FS file so an invalid DB dump
                        // or mid-extract failure rolls back FS mutations cleanly.
                        if (mode !== 'overwrite' && willRestoreEngineDump && !touchedMergeTargets.has(targetPath)) {
                            touchedMergeTargets.add(targetPath);
                            let stat = null;
                            try {
                                stat = await fsPromises.lstat(targetPath);
                            } catch (statErr) {
                                if (statErr?.code !== 'ENOENT') throw statErr;
                            }
                            if (!stat) {
                                snapshots.push({ type: 'created', original: targetPath });
                            } else if (stat.isFile() || stat.isSymbolicLink()) {
                                const snapshot = targetPath + snapshotSuffix;
                                await fsPromises.rename(targetPath, snapshot);
                                snapshots.push({ type: 'file', original: targetPath, snapshot });
                            }
                        }

                        const finalizeWrittenEntry = async () => {
                            const zipLastModified = typeof entry.getLastModDate === 'function'
                                ? entry.getLastModDate()
                                : null;
                            if (zipLastModified instanceof Date && !Number.isNaN(zipLastModified.getTime())) {
                                try {
                                    await fsPromises.utimes(targetPath, zipLastModified, zipLastModified);
                                } catch {
                                    // Non-fatal: keep restored content even if timestamp restore fails.
                                }
                            }
                            result.restoredCount += 1;
                            if (targetMapping.category && result.preflight.categoryStats[targetMapping.category]) {
                                result.preflight.categoryStats[targetMapping.category].restoredEntries += 1;
                            }
                            reportExtractProgress(false);
                            zipfile.readEntry();
                        };

                        if (typeof targetMapping.sanitizedContent === 'string') {
                            try {
                                if (quotaStatus?.enforced) {
                                    extractedBytes += Buffer.byteLength(targetMapping.sanitizedContent, 'utf8');
                                    if (extractBaseBytes + extractedBytes > quotaStatus.quotaBytes) {
                                        throw new QuotaExceededError(extractBaseBytes + extractedBytes, quotaStatus.quotaBytes);
                                    }
                                }
                                await fsPromises.chmod(targetPath, 0o644).catch(() => {});
                                await fsPromises.writeFile(targetPath, targetMapping.sanitizedContent, { encoding: 'utf8', mode: 0o644 });
                                await finalizeWrittenEntry();
                            } catch (error) {
                                result.failedCount += 1;
                                if (targetMapping.category && result.preflight.categoryStats[targetMapping.category]) {
                                    result.preflight.categoryStats[targetMapping.category].failedEntries += 1;
                                }
                                addRestoreReportSample(result.preflight, normalized, `write_failed:${error instanceof Error ? error.message : String(error)}`);
                                reportExtractProgress(true);
                                finish(error);
                            }
                            return;
                        }

                        zipfile.openReadStream(entry, async (streamError, readStream) => {
                            if (streamError) {
                                finish(streamError);
                                return;
                            }

                            try {
                                const existedBeforeExtract = quotaStatus?.enforced && mode !== 'overwrite'
                                    ? fs.existsSync(targetPath)
                                    : true;
                                await fsPromises.chmod(targetPath, 0o644).catch(() => {});
                                const extractStreams = [readStream];
                                if (quotaStatus?.enforced) {
                                    extractStreams.push(new Transform({
                                        transform(chunk, _encoding, callback) {
                                            extractedBytes += chunk.length;
                                            if (extractBaseBytes + extractedBytes > quotaStatus.quotaBytes) {
                                                callback(new QuotaExceededError(extractBaseBytes + extractedBytes, quotaStatus.quotaBytes));
                                                return;
                                            }
                                            callback(null, chunk);
                                        },
                                    }));
                                }
                                extractStreams.push(fs.createWriteStream(targetPath, { mode: 0o644 }));
                                try {
                                    await pipeline(...extractStreams);
                                } catch (pipeErr) {
                                    if (pipeErr instanceof QuotaExceededError && !existedBeforeExtract) {
                                        await fsPromises.rm(targetPath, { force: true }).catch(() => {});
                                    }
                                    throw pipeErr;
                                }
                                await finalizeWrittenEntry();
                            } catch (error) {
                                if (!readStream.destroyed) {
                                    readStream.on('error', () => {});
                                    readStream.destroy();
                                }
                                result.failedCount += 1;
                                if (targetMapping.category && result.preflight.categoryStats[targetMapping.category]) {
                                    result.preflight.categoryStats[targetMapping.category].failedEntries += 1;
                                }
                                addRestoreReportSample(result.preflight, normalized, `write_failed:${error instanceof Error ? error.message : String(error)}`);
                                reportExtractProgress(true);
                                finish(error);
                            }
                        });
                    })().catch(finish);
                });

                zipfile.on('end', () => finish());
                zipfile.on('close', () => finish());
                zipfile.on('error', finish);
            });
        });
        extractMs = Date.now() - tExtract;
        reportExtractProgress(true);

        // Commit the DB dump only after FS snapshot and extraction succeeded.
        // Engine-side restoreUser is atomic; any failure rolls back FS
        // snapshots/undo entries in the catch block below.
        if (willRestoreEngineDump) {
            await restoreEngineDumpEntry(uploadPath, currentEngine, handle, {
                categories: effectiveCategories,
                mode,
                onChunkBytes: quotaStatus?.enforced
                    ? (chunkLen) => {
                        extractedBytes += chunkLen;
                        if (extractBaseBytes + extractedBytes > quotaStatus.quotaBytes) {
                            throw new QuotaExceededError(extractBaseBytes + extractedBytes, quotaStatus.quotaBytes);
                        }
                    }
                    : null,
            });
        }

        if (snapshots.length > 0) {
            const tDiscard = Date.now();
            if (mode === 'overwrite') {
                reportProgress({ phase: 'finalize' });
            }
            await discardRestoreSnapshots(snapshots);
            discardMs = Date.now() - tDiscard;
        }
        const shouldRefreshStats = hasEngineDump
            ? Boolean(effectiveCategories.stats)
            : Boolean(selection.chats && (mode === 'overwrite'
                || (result.preflight.categoryStats?.chats?.restoredEntries || 0) > 0));
        if (shouldRefreshStats) {
            await replaceStatsFromStorage(handle);
        }
    } catch (extractError) {
        extractMs = Date.now() - tExtract;
        const totalMs = Date.now() - restoreStart;
        console.warn(`[user-backup] Restore failed after ${totalMs}ms (analyze=${analyzeMs}ms snapshot=${snapshotMs}ms extract=${extractMs}ms): ${extractError?.message || extractError}`);
        if (snapshots.length > 0) {
            const orphaned = await rollbackRestoreSnapshots(snapshots);
            const baseMessage = extractError instanceof Error ? extractError.message : String(extractError);
            if (orphaned.length > 0) {
                const paths = orphaned.map(snap => snap.snapshot ?? snap.original).join(', ');
                throw new Error(`Restore failed; previous data partially rolled back from snapshot. Manual recovery required for: ${paths}. Original error: ${baseMessage}`, { cause: extractError });
            }
            if (mode === 'overwrite') {
                throw new Error(`Restore failed; previous data restored from snapshot. Original error: ${baseMessage}`, { cause: extractError });
            }
        }
        throw extractError;
    }

    if (result.preflight.targetableEntries === 0 && mode !== 'overwrite') {
        addRestoreReportSample(result.preflight, '(archive)', 'no_restorable_entries_detected');
    }

    const totalMs = Date.now() - restoreStart;
    console.info(`[user-backup] Restore done: mode=${mode} entries=${result.restoredCount}/${analysis.report.totalEntries} failed=${result.failedCount} analyze=${analyzeMs}ms snapshot=${snapshotMs}ms extract=${extractMs}ms discard=${discardMs}ms total=${totalMs}ms`);
    return result;
}

const RESTORE_STREAM_MIME = 'application/x-ndjson';

function wantsRestoreProgressStream(request) {
    const accept = String(request.headers.accept || '');
    return accept.includes(RESTORE_STREAM_MIME);
}

function beginRestoreProgressStream(response) {
    response.status(200);
    response.setHeader('Content-Type', `${RESTORE_STREAM_MIME}; charset=utf-8`);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Accel-Buffering', 'no');
    if (typeof response.flushHeaders === 'function') {
        response.flushHeaders();
    }
    const writeLine = (payload) => {
        try {
            response.write(JSON.stringify(payload) + '\n');
        } catch { /* downstream disconnect — restore continues, frontend will see broken stream */ }
    };
    return {
        onProgress(event) { writeLine({ type: 'progress', ...event }); },
        sendResult(payload) { writeLine({ type: 'result', ...payload }); response.end(); },
        sendError(message) { writeLine({ type: 'error', error: String(message || 'Restore failed') }); response.end(); },
    };
}

const generateResetCode = () => Array.from({ length: 6 }, () => crypto.randomInt(0, 10)).join('');

export const router = express.Router();
const resetLimiter = new RateLimiterMemory({
    points: RESET_POINTS > 0 ? RESET_POINTS : Number.MAX_SAFE_INTEGER,
    duration: 300,
});

router.post('/logout', async (request, response) => {
    try {
        if (!request.session) {
            console.error('Session not available');
            return response.sendStatus(500);
        }

        // Logging out ends the user's sessions on all devices.
        /** @type {import('../users.js').User} */
        const user = await storage.getItem(toKey(request.user.profile.handle));
        if (user) {
            endAllUserSessions(user);
            evictDefaultAiUser(user.handle);
            await storage.setItem(toKey(user.handle), user);
        }

        request.session.handle = null;
        request.session.csrfToken = null;
        request.session.version = null;
        request.session = null;
        return response.sendStatus(204);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.get('/me', async (request, response) => {
    try {
        if (!request.user) {
            return response.sendStatus(403);
        }

        const user = request.user.profile;
        const viewModel = {
            handle: user.handle,
            name: user.name,
            avatar: await getUserAvatar(user.handle),
            admin: user.admin,
            password: !!user.password,
            created: user.created,
        };

        return response.json(viewModel);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/change-avatar', async (request, response) => {
    try {
        if (!request.body.handle) {
            console.warn('Change avatar failed: Missing required fields');
            return response.status(400).json({ error: 'Missing required fields' });
        }

        if (request.body.handle !== request.user.profile.handle && !request.user.profile.admin) {
            console.error('Change avatar failed: Unauthorized');
            return response.status(403).json({ error: 'Unauthorized' });
        }

        if (typeof request.body.avatar !== 'string') {
            console.warn('Change avatar failed: Invalid data URL');
            return response.status(400).json({ error: 'Invalid data URL' });
        }

        // Avatar is not a data URL or not an empty string
        if (!request.body.avatar.startsWith('data:image/') && request.body.avatar !== '') {
            console.warn('Change avatar failed: Invalid data URL');
            return response.status(400).json({ error: 'Invalid data URL' });
        }

        if (Buffer.byteLength(request.body.avatar, 'utf8') > MAX_USER_AVATAR_BYTES) {
            console.warn('Change avatar failed: Avatar exceeds size limit');
            return response.status(413).json({ error: 'Avatar exceeds maximum size of 512 KiB' });
        }

        /** @type {import('../users.js').User} */
        const user = await storage.getItem(toKey(request.body.handle));

        if (!user) {
            console.error('Change avatar failed: User not found');
            return response.status(404).json({ error: 'User not found' });
        }

        const existingAvatar = await storage.getItem(toAvatarKey(request.body.handle));
        const oldBytes = typeof existingAvatar === 'string' ? Buffer.byteLength(existingAvatar, 'utf8') : 0;
        const newBytes = Buffer.byteLength(request.body.avatar, 'utf8');
        await assertNetStorageGrowthWithinQuota(
            {
                handle: request.body.handle,
                profile: user,
                directories: getUserDirectories(request.body.handle),
            },
            oldBytes,
            newBytes,
        );

        await storage.setItem(toAvatarKey(request.body.handle), request.body.avatar);
        evictStorageUsageCache(request.body.handle);

        return response.sendStatus(204);
    } catch (error) {
        if (error instanceof QuotaExceededError) {
            return response.status(413).json(error.toResponseBody());
        }
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/change-password', async (request, response) => {
    try {
        if (!request.body.handle) {
            console.warn('Change password failed: Missing required fields');
            return response.status(400).json({ error: 'Missing required fields' });
        }

        if (request.body.handle !== request.user.profile.handle && !request.user.profile.admin) {
            console.error('Change password failed: Unauthorized');
            return response.status(403).json({ error: 'Unauthorized' });
        }

        /** @type {import('../users.js').User} */
        const user = await storage.getItem(toKey(request.body.handle));

        if (!user) {
            console.error('Change password failed: User not found');
            return response.status(404).json({ error: 'User not found' });
        }

        if (!user.enabled) {
            console.error('Change password failed: User is disabled');
            return response.status(403).json({ error: 'User is disabled' });
        }

        if (!request.user.profile.admin && user.password && user.password !== getPasswordHash(request.body.oldPassword, user.salt)) {
            console.error('Change password failed: Incorrect password');
            return response.status(403).json({ error: 'Incorrect password' });
        }

        if (request.body.newPassword) {
            const salt = getPasswordSalt();
            user.password = getPasswordHash(request.body.newPassword, salt);
            user.salt = salt;
        } else {
            user.password = '';
            user.salt = '';
        }

        endAllUserSessions(user);
        evictDefaultAiUser(user.handle);
        await storage.setItem(toKey(request.body.handle), user);

        // Update session version to keep the current session valid after password change
        if (request.session && request.session.handle === user.handle) {
            request.session.version = getAccountVersion(user);
        }

        return response.sendStatus(204);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

const backupDownloadTickets = createDownloadTicketStore();

function destroyResponseSafely(response, error) {
    if (response.destroyed || response.writableEnded) {
        return;
    }
    if (typeof response.listenerCount === 'function' && response.listenerCount('error') === 0) {
        response.once?.('error', () => {});
    }
    response.destroy(error instanceof Error ? error : new Error(String(error)));
}

/**
 * Validates and authorizes a user backup request shared by direct streaming
 * (`POST /backup`) and one-shot ticket issuance (`POST /backup/ticket`).
 * Sends the HTTP error response and returns `null` when validation fails.
 * @param {import('express').Request} request
 * @param {import('express').Response} response
 * @returns {Promise<{ handle: string, selection: Record<string, boolean>, isAdminUser: boolean } | null>}
 */
async function resolveAuthorizedBackupRequest(request, response) {
    const allowFullDataBackup = !!getConfigValue('backups.allowFullDataBackup', true, 'boolean');

    if (!allowFullDataBackup) {
        console.warn('Backup failed: Full data backup is disabled in configuration');
        response.status(403).json({ error: 'Full data backup is disabled' });
        return null;
    }

    const rawHandle = request.body?.handle;
    const handle = typeof rawHandle === 'string' ? rawHandle.trim() : '';

    if (!handle) {
        console.warn('Backup failed: Missing required fields');
        response.status(400).json({ error: 'Missing required fields' });
        return null;
    }

    if (handle !== request.user.profile.handle && !request.user.profile.admin) {
        console.error('Backup failed: Unauthorized');
        response.status(403).json({ error: 'Unauthorized' });
        return null;
    }

    if (handle !== request.user.profile.handle && !(await storage.getItem(toKey(handle)))) {
        console.warn('Backup failed: User not found');
        response.status(404).json({ error: 'User not found' });
        return null;
    }

    const isAdminUser = Boolean(request.user?.profile?.admin);
    const parsedSelection = parseBackupSelectionPayload(request.body.selection);
    const selection = sanitizeBackupSelectionForUser(parsedSelection, isAdminUser);
    if (!Object.values(selection).some(Boolean)) {
        response.status(400).json({ error: 'At least one backup category must be selected.' });
        return null;
    }

    return { handle, selection, isAdminUser };
}

router.post('/backup', async (request, response) => {
    try {
        const resolved = await resolveAuthorizedBackupRequest(request, response);
        if (!resolved) {
            return;
        }

        await createBackupArchive(resolved.handle, response, resolved.selection, {
            includeGlobalExtensions: resolved.isAdminUser,
        });
    } catch (error) {
        console.error('Backup failed', error);
        if (!response.headersSent) {
            response.removeHeader?.('Content-Disposition');
            response.removeHeader?.('Content-Type');
            return response.sendStatus(500);
        }
        destroyResponseSafely(response, error);
    }
});

router.post('/backup/ticket', async (request, response) => {
    try {
        const resolved = await resolveAuthorizedBackupRequest(request, response);
        if (!resolved) {
            return;
        }

        const fileName = `${resolved.handle}-${generateTimestamp()}.zip`;
        const { ticket } = backupDownloadTickets.create({
            ownerHandle: request.user.profile.handle,
            fileName,
            payload: {
                handle: resolved.handle,
                selection: resolved.selection,
                includeGlobalExtensions: resolved.isAdminUser,
            },
        });

        response.setHeader('Cache-Control', 'no-store');
        return response.json({
            ticket,
            downloadUrl: `/api/users/backup/download/${ticket}`,
            statusUrl: `/api/users/backup/ticket/${ticket}`,
            cancelUrl: `/api/users/backup/ticket/${ticket}/cancel`,
            fileName,
        });
    } catch (error) {
        console.error('Backup ticket creation failed', error);
        return response.sendStatus(500);
    }
});

router.get('/backup/ticket/:ticket', (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    const lookup = backupDownloadTickets.getStatus(request.params.ticket, request.user.profile.handle);
    if (!lookup.ok) {
        return response.status(lookup.status).json({ error: lookup.error });
    }
    return response.json(lookup.status);
});

router.post('/backup/ticket/:ticket/cancel', (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    const result = backupDownloadTickets.cancel(request.params.ticket, request.user.profile.handle);
    if (!result.ok) {
        return response.status(result.status).json({ error: result.error });
    }
    return response.json(result.status);
});

async function validateBackupTicketRedemption(request, entry) {
    const allowFullDataBackup = !!getConfigValue('backups.allowFullDataBackup', true, 'boolean');
    if (!allowFullDataBackup) {
        return { ok: false, status: 403, error: 'Full data backup is disabled' };
    }

    const isAdminUser = request.user?.profile?.admin === true;
    const targetHandle = entry.payload.handle;
    if (targetHandle !== request.user.profile.handle && !isAdminUser) {
        return { ok: false, status: 403, error: 'Unauthorized' };
    }

    if (targetHandle !== request.user.profile.handle && !(await storage.getItem(toKey(targetHandle)))) {
        return { ok: false, status: 404, error: 'User not found' };
    }

    const selection = sanitizeBackupSelectionForUser(entry.payload.selection, isAdminUser);
    if (!Object.values(selection).some(Boolean)) {
        return { ok: false, status: 403, error: 'Unauthorized' };
    }

    return {
        ok: true,
        handle: targetHandle,
        selection,
        includeGlobalExtensions: Boolean(entry.payload.includeGlobalExtensions && isAdminUser),
    };
}

router.head('/backup/download/:ticket', async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    const peeked = backupDownloadTickets.peek(request.params.ticket, request.user.profile.handle);
    if (!peeked.ok) {
        return response.status(peeked.status).end();
    }

    try {
        const auth = await validateBackupTicketRedemption(request, peeked.entry);
        if (!auth.ok) {
            return response.status(auth.status).end();
        }
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.attachment(peeked.entry.fileName);
        return response.status(200).end();
    } catch (error) {
        console.error('Backup download HEAD probe failed', error);
        return response.sendStatus(500);
    }
});

router.get('/backup/download/:ticket', async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    const claimed = backupDownloadTickets.claim(request.params.ticket, request.user.profile.handle);
    if (!claimed.ok) {
        return response.status(claimed.status).json({ error: claimed.error });
    }

    const { entry } = claimed;
    if (response.destroyed || response.closed || response.writableEnded) {
        backupDownloadTickets.markAborted(entry.ticket, 0);
        return;
    }
    const abortController = new AbortController();
    const registered = backupDownloadTickets.setAbortHandler(entry.ticket, () => {
        abortController.abort();
        destroyResponseSafely(response, new Error('Backup download cancelled by client.'));
    });
    if (!registered || abortController.signal.aborted) {
        return;
    }
    try {
        const auth = await validateBackupTicketRedemption(request, entry);
        if (abortController.signal.aborted || response.destroyed || response.closed || response.writableEnded) {
            backupDownloadTickets.markAborted(entry.ticket, 0);
            return;
        }
        if (!auth.ok) {
            backupDownloadTickets.markError(entry.ticket, auth.error);
            return response.status(auth.status).json({ error: auth.error });
        }

        response.setHeader('X-Content-Type-Options', 'nosniff');
        await createBackupArchive(auth.handle, response, auth.selection, {
            includeGlobalExtensions: auth.includeGlobalExtensions,
            fileName: entry.fileName,
            signal: abortController.signal,
            onProgress: (bytesWritten) => backupDownloadTickets.updateProgress(entry.ticket, bytesWritten),
            onComplete: (bytesWritten) => backupDownloadTickets.markDone(entry.ticket, bytesWritten),
            onError: (err) => backupDownloadTickets.markError(entry.ticket, err?.message || 'Backup failed'),
            onAbort: (bytesWritten) => backupDownloadTickets.markAborted(entry.ticket, bytesWritten),
        });
    } catch (error) {
        console.error('Backup download failed', error);
        backupDownloadTickets.markError(entry.ticket, error?.message || 'Backup failed');
        if (!response.headersSent) {
            response.removeHeader?.('Content-Disposition');
            response.removeHeader?.('Content-Type');
            return response.sendStatus(500);
        }
        destroyResponseSafely(response, error);
    }
});

function buildCallerOwner(request) {
    return {
        getCurrentProfile: async () => (await storage.getItem(toKey(request.user.profile.handle))) ?? request.user.profile,
    };
}

router.post('/lan-migration/offer', async (request, response) => {
    try {
        const rawHandle = request.body?.handle;
        const handle = typeof rawHandle === 'string' ? rawHandle.trim() : '';
        if (!handle) {
            return response.status(400).json({ error: 'Missing required fields' });
        }

        if (handle !== request.user.profile.handle && !request.user.profile.admin) {
            return response.status(403).json({ error: 'Unauthorized' });
        }

        if (handle !== request.user.profile.handle && !(await storage.getItem(toKey(handle)))) {
            return response.status(404).json({ error: 'User not found' });
        }

        const isAdminUser = Boolean(request.user?.profile?.admin);
        const parsedSelection = parseBackupSelectionPayload(request.body.selection);
        const selection = sanitizeBackupSelectionForUser(parsedSelection, isAdminUser);
        if (!Object.values(selection).some(Boolean)) {
            return response.status(400).json({ error: 'At least one backup category must be selected.' });
        }

        const { token, expiresAt } = createLanMigrationOffer({
            handle,
            selection,
            includeGlobalExtensions: isAdminUser,
        });
        const baseUrl = trimTrailingSlash(getRequestBaseUrl(request));
        const url = `${baseUrl}${LAN_MIGRATION_PATH_PREFIX}${token}`;

        const callerOwner = buildCallerOwner(request);
        const permitted = await isPrivateSyncPermitted(callerOwner);
        const cliArgs = globalThis.COMMAND_LINE_ARGS;
        const loopbackOnly = isMainServerLoopbackOnly(cliArgs);
        const candidateDetails = buildLanUrlCandidateDetails(baseUrl, cliArgs, undefined, {
            managed: loopbackOnly && permitted,
        });
        const candidateBaseUrls = candidateDetails.map(detail => detail.url);

        if (loopbackOnly && permitted) {
            const topAuto = candidateDetails.find(detail => detail.autoSelect);
            await managedLanListener.registerMigrationHold({
                token,
                callerHandle: request.user.profile.handle,
                targetHandle: handle,
                address: topAuto?.address ?? null,
                ttlMs: LAN_MIGRATION_OFFER_TTL_MS,
            });
        }

        const lanListener = await managedLanListener.getStatusForOwner(callerOwner);
        return response.json({
            url,
            token,
            expiresAt,
            candidateBaseUrls,
            candidateDetails,
            lanListener,
        });
    } catch (error) {
        console.error('LAN migration offer failed', error);
        return response.sendStatus(500);
    }
});

router.post('/lan-migration/address', async (request, response) => {
    try {
        if (!request.user?.profile?.handle) {
            return response.status(401).json({ error: 'Auth required' });
        }

        const rawToken = request.body?.token;
        const token = typeof rawToken === 'string' ? rawToken.trim().toLowerCase() : '';
        if (!token) {
            return response.status(400).json({ error: 'Migration token is required', code: 'INVALID_TOKEN' });
        }

        const rawAddress = request.body?.address;
        if (rawAddress !== null && typeof rawAddress !== 'string') {
            return response.status(400).json({ error: 'Address must be a string or null', code: 'INVALID_LAN_ADDRESS' });
        }

        const callerOwner = buildCallerOwner(request);
        if (!(await isPrivateSyncPermitted(callerOwner))) {
            return response.status(403).json({
                error: 'Outbound sync to private addresses is disabled for this account',
                code: 'SYNC_PRIVATE_ADDRESS',
            });
        }

        const callerProfile = await callerOwner.getCurrentProfile();
        const isAdminUser = Boolean(callerProfile?.admin);
        const result = await managedLanListener.selectMigrationHoldAddress({
            token,
            callerHandle: request.user.profile.handle,
            isAdmin: isAdminUser,
            address: rawAddress,
        });
        if (!result?.ok) {
            const status = Number.isInteger(result?.status) ? result.status : 400;
            return response.status(status).json({
                code: result?.code || 'INVALID_LAN_ADDRESS',
                error: result?.error || 'Could not select migration listener address',
            });
        }

        return response.json({ lanListener: result.status });
    } catch (error) {
        console.error('LAN migration address selection failed', error);
        return response.sendStatus(500);
    }
});

/**
 * Resolve an upload session from the current request and enforce ownership.
 * Writes the error response itself and returns null on failure so routes can
 * bail out with `if (!session) return;`.
 */
async function loadRestoreUploadSession(request, response, { requireArchive = false } = {}) {
    const uploadId = String(request.params?.uploadId || request.body?.uploadId || '');
    if (!RESTORE_UPLOAD_ID_PATTERN.test(uploadId)) {
        response.status(400).json({ error: 'Invalid upload id' });
        return null;
    }
    const meta = await readRestoreUploadMeta(globalThis.DATA_ROOT, uploadId);
    if (!meta) {
        response.status(404).json({ error: 'Upload session not found' });
        return null;
    }
    const isAdminUser = Boolean(request.user?.profile?.admin);
    if (meta.handle !== request.user.profile.handle && !isAdminUser) {
        response.status(403).json({ error: 'Unauthorized' });
        return null;
    }
    if (requireArchive) {
        const archivePath = getRestoreUploadArchivePath(globalThis.DATA_ROOT, uploadId);
        const ready = await fsPromises.stat(archivePath).then((stat) => stat.isFile()).catch(() => false);
        if (!ready) {
            response.status(400).json({ error: 'Upload not finalized' });
            return null;
        }
    }
    return { uploadId, meta };
}

router.post('/restore-backup/uploads', async (request, response) => {
    try {
        const rawHandle = request.body?.handle;
        const handle = typeof rawHandle === 'string' ? rawHandle.trim() : '';
        if (!handle) {
            return response.status(400).json({ error: 'Missing required fields' });
        }
        if (handle !== request.user.profile.handle && !request.user.profile.admin) {
            return response.status(403).json({ error: 'Unauthorized' });
        }
        if (handle !== request.user.profile.handle && !(await storage.getItem(toKey(handle)))) {
            return response.status(404).json({ error: 'User not found' });
        }
        const fileName = String(request.body?.fileName || '');
        if (!fileName.toLowerCase().endsWith('.zip')) {
            return response.status(400).json({ error: 'Backup file must be a .zip archive' });
        }
        const size = Number(request.body?.size);
        if (!Number.isSafeInteger(size) || size <= 0) {
            return response.status(400).json({ error: 'Invalid backup size' });
        }

        const targetQuotaSubject = handle === request.user.profile.handle
            ? request.user
            : { handle, directories: getUserDirectories(handle) };
        const quotaStatus = await getUserQuotaStatus(targetQuotaSubject);
        if (quotaStatus.enforced) {
            if (size > quotaStatus.quotaBytes) {
                return response.status(413).json(new QuotaExceededError(quotaStatus.usedBytes, quotaStatus.quotaBytes).toResponseBody());
            }

            const pending = await getPendingRestoreUploadsForHandle({
                dataRoot: globalThis.DATA_ROOT,
                handle,
            });
            let remainingPendingDeclared = pending.totalDeclaredBytes;
            let activeStoredBytes = 0;
            for (const existingSession of pending.sessions) {
                if (existingSession.active) {
                    activeStoredBytes += existingSession.storedBytes;
                    continue;
                }
                if (quotaStatus.usedBytes + remainingPendingDeclared + size <= quotaStatus.quotaBytes) {
                    break;
                }
                await deleteRestoreUploadSession({ dataRoot: globalThis.DATA_ROOT, uploadId: existingSession.uploadId });
                remainingPendingDeclared = Math.max(0, remainingPendingDeclared - existingSession.size);
            }
            if (activeStoredBytes + size > quotaStatus.quotaBytes) {
                return response.status(413).json(new QuotaExceededError(quotaStatus.usedBytes, quotaStatus.quotaBytes).toResponseBody());
            }
        }

        // Lazy sweep: boot already wipes _uploads; this covers long-running
        // servers with abandoned sessions.
        sweepStaleRestoreUploadSessions({ dataRoot: globalThis.DATA_ROOT, maxAgeMs: RESTORE_UPLOAD_TTL_MS })
            .catch((err) => console.warn('[restore-uploads] sweep failed (non-fatal):', err?.message || err));
        const { uploadId } = await createRestoreUploadSession({ dataRoot: globalThis.DATA_ROOT, handle, fileName, size });
        return response.json({ uploadId });
    } catch (error) {
        console.error('Restore upload init failed', error);
        return response.status(500).json({ error: 'Failed to init upload' });
    }
});

router.put('/restore-backup/uploads/:uploadId/chunks/:offset', async (request, response) => {
    try {
        if (!String(request.headers['content-type'] || '').startsWith('application/octet-stream')) {
            return response.status(400).json({ error: 'Chunks must be application/octet-stream' });
        }
        const session = await loadRestoreUploadSession(request, response);
        if (!session) return;
        const offset = Number(request.params.offset);
        if (!Number.isSafeInteger(offset) || offset < 0 || offset >= session.meta.size) {
            return response.status(400).json({ error: 'Invalid chunk offset' });
        }

        const targetQuotaSubject = session.meta.handle === request.user.profile.handle
            ? request.user
            : { handle: session.meta.handle, directories: getUserDirectories(session.meta.handle) };
        const quotaStatus = await getUserQuotaStatus(targetQuotaSubject);
        let maxQuotaBytes = Infinity;
        let quotaUsedBytes = 0;
        let quotaLimitBytes = -1;
        if (quotaStatus.enforced) {
            const pending = await getPendingRestoreUploadsForHandle({
                dataRoot: globalThis.DATA_ROOT,
                handle: session.meta.handle,
                currentUploadId: session.uploadId,
                excludeChunkOffset: offset,
            });
            quotaUsedBytes = quotaStatus.usedBytes;
            quotaLimitBytes = quotaStatus.quotaBytes;
            maxQuotaBytes = quotaLimitBytes - pending.totalStoredBytes;
            if (maxQuotaBytes <= 0) {
                return response.status(413).json(new QuotaExceededError(quotaUsedBytes, quotaLimitBytes).toResponseBody());
            }
        }

        try {
            const { bytes } = await writeRestoreUploadChunk({
                dataRoot: globalThis.DATA_ROOT,
                uploadId: session.uploadId,
                offset,
                stream: request,
                declaredSize: session.meta.size,
                maxQuotaBytes,
                quotaUsedBytes,
                quotaLimitBytes,
            });
            return response.json({ ok: true, offset, bytes });
        } catch (err) {
            if (err instanceof QuotaExceededError) {
                return response.status(413).json(err.toResponseBody());
            }
            if (err instanceof RangeError && err.message === 'chunk_exceeds_declared_size') {
                return response.status(400).json({ error: 'Chunk exceeds declared upload size' });
            }
            if (request.destroyed) {
                return; // socket gone; .part already cleaned up, client will retry
            }
            throw err;
        }
    } catch (error) {
        console.error('Restore upload chunk failed', error);
        return response.status(500).json({ error: 'Failed to store chunk' });
    }
});

router.post('/restore-backup/uploads/:uploadId/finalize', async (request, response) => {
    const streaming = wantsRestoreProgressStream(request);
    let stream = null;
    try {
        const session = await loadRestoreUploadSession(request, response);
        if (!session) return;
        if (streaming) {
            stream = beginRestoreProgressStream(response);
        }
        const result = await finalizeRestoreUpload({
            dataRoot: globalThis.DATA_ROOT,
            uploadId: session.uploadId,
            meta: session.meta,
            onProgress: stream ? (event) => stream.onProgress({ phase: 'assemble', ...event }) : null,
        });
        if (stream) {
            stream.sendResult({ size: result.size });
            return;
        }
        return response.json({ size: result.size });
    } catch (error) {
        if (stream) {
            stream.sendError(error?.message || 'Failed to assemble upload');
            return;
        }
        if (error?.code === 'UPLOAD_INCOMPLETE') {
            return response.status(400).json({ error: error.message, missingOffset: error.missingOffset });
        }
        console.error('Restore upload finalize failed', error);
        return response.status(500).json({ error: 'Failed to assemble upload' });
    }
});

router.delete('/restore-backup/uploads/:uploadId', async (request, response) => {
    try {
        const session = await loadRestoreUploadSession(request, response);
        if (!session) return;
        await deleteRestoreUploadSession({ dataRoot: globalThis.DATA_ROOT, uploadId: session.uploadId });
        return response.sendStatus(204);
    } catch (error) {
        console.error('Restore upload delete failed', error);
        return response.status(500).json({ error: 'Failed to delete upload' });
    }
});

/**
 * Pull out only the `_engine_meta.json` payload from a backup ZIP. Returns
 * null when the ZIP has no engine meta (legacy fs-only backup). Used by the
 * `/restore-backup/probe` endpoint to tell the client whether a cross-mode
 * restore is needed and whether scratch DB credentials are required, all
 * without committing to the full restore pipeline.
 */
function readEngineMetaFromZip(zipPath) {
    return new Promise((resolve, reject) => {
        yauzl.open(zipPath, { lazyEntries: true, autoClose: false, decodeStrings: true }, (openErr, zipfile) => {
            if (openErr) return reject(openErr);
            let settled = false;
            const closeZip = () => {
                try { zipfile.close(); } catch { /* already closed */ }
            };
            const finishResolve = (value) => {
                if (settled) return;
                settled = true;
                closeZip();
                resolve(value);
            };
            const finishReject = (err) => {
                if (settled) return;
                settled = true;
                closeZip();
                reject(err);
            };

            zipfile.readEntry();
            zipfile.on('entry', (entry) => {
                if (settled) return;
                if (entry.fileName !== ENGINE_META_ENTRY) {
                    zipfile.readEntry();
                    return;
                }
                if (Number.isFinite(entry.uncompressedSize) && entry.uncompressedSize > ENGINE_META_MAX_BYTES) {
                    finishReject(createEngineMetaTooLargeError());
                    return;
                }
                zipfile.openReadStream(entry, async (streamErr, readStream) => {
                    if (settled) {
                        if (readStream && !readStream.destroyed) readStream.destroy();
                        return;
                    }
                    if (streamErr) {
                        finishReject(streamErr);
                        return;
                    }
                    try {
                        const rawText = await readStreamUtf8(readStream, { maxBytes: ENGINE_META_MAX_BYTES });
                        finishResolve(JSON.parse(rawText));
                    } catch (err) {
                        if (err?.code === 'STREAM_SIZE_LIMIT_EXCEEDED') {
                            finishReject(createEngineMetaTooLargeError());
                            return;
                        }
                        finishReject(err);
                    }
                });
            });
            zipfile.on('end', () => {
                finishResolve(null);
            });
            zipfile.on('error', (err) => {
                finishReject(err);
            });
        });
    });
}

router.post('/restore-backup/probe', async (request, response) => {
    try {
        const session = await loadRestoreUploadSession(request, response, { requireArchive: true });
        if (!session) return;
        const archivePath = getRestoreUploadArchivePath(globalThis.DATA_ROOT, session.uploadId);
        const meta = await readEngineMetaFromZip(archivePath);
        const currentEngine = getStorageEngine();
        if (!meta) {
            // Legacy fs-only ZIP — only restorable on fs servers.
            return response.json({
                engineKind: 'fs',
                schemaVersion: null,
                crossModeRequired: currentEngine.kind !== 'fs',
                scratchCredsNeeded: null,
            });
        }
        const crossModeRequired = meta.engineKind !== currentEngine.kind;
        const scratchCredsNeeded = crossModeRequired
            && (meta.engineKind === 'mysql' || meta.engineKind === 'postgres')
            ? meta.engineKind
            : null;
        const responseBody = {
            engineKind: meta.engineKind,
            schemaVersion: meta.schemaVersion || 1,
            sourceHandle: meta.handle || null,
            crossModeRequired,
            scratchCredsNeeded,
        };
        if (meta.categories !== undefined && meta.categories !== null) {
            if (typeof meta.categories !== 'object' || Array.isArray(meta.categories)) {
                return response.status(400).json({ error: `Invalid ${ENGINE_META_ENTRY} categories: expected an object` });
            }
            responseBody.categories = normalizeEngineCategories(meta.categories);
        }
        return response.json(responseBody);
    } catch (err) {
        console.error('Restore backup probe failed:', err);
        const status = err?.statusCode === 413 ? 413 : 500;
        return response.status(status).json({ error: err?.message || 'Probe failed' });
    }
});

router.post('/restore-backup', async (request, response, next) => {
    const streaming = wantsRestoreProgressStream(request);
    let stream = null;
    let session = null;

    try {
        assertWritable();
        const handle = request.body.handle;
        if (!handle || typeof handle !== 'string') {
            console.warn('Restore failed: Missing required fields');
            return response.status(400).json({ error: 'Missing required fields' });
        }

        if (handle !== request.user.profile.handle && !request.user.profile.admin) {
            console.error('Restore failed: Unauthorized');
            return response.status(403).json({ error: 'Unauthorized' });
        }

        if (handle !== request.user.profile.handle && !(await storage.getItem(toKey(handle)))) {
            console.warn('Restore failed: User not found');
            return response.status(404).json({ error: 'User not found' });
        }

        const isAdminUser = Boolean(request.user?.profile?.admin);
        const scratchCreds = parseScratchCreds(request.body);
        if (hasScratchCreds(scratchCreds) && !isAdminUser) {
            return response.status(403).json({ error: SCRATCH_CREDS_ADMIN_ONLY_ERROR });
        }

        session = await loadRestoreUploadSession(request, response, { requireArchive: true });
        if (!session) return;
        const uploadPath = getRestoreUploadArchivePath(globalThis.DATA_ROOT, session.uploadId);

        const mode = String(request.body.mode || 'merge').toLowerCase() === 'overwrite' ? 'overwrite' : 'merge';
        const parsedSelection = parseBackupSelectionPayload(request.body.selection);
        const selection = sanitizeBackupSelectionForUser(parsedSelection, isAdminUser);
        if (!Object.values(selection).some(Boolean)) {
            return response.status(400).json({ error: 'At least one restore category must be selected.' });
        }

        const directories = handle === request.user.profile.handle ? request.user.directories : getUserDirectories(handle);
        const targetQuotaSubject = handle === request.user.profile.handle
            ? request.user
            : { handle, directories };

        if (streaming) {
            stream = beginRestoreProgressStream(response);
        }

        const releaseRestoreLease = acquireRestoreUploadLease(session.uploadId);
        let restoreResult;
        try {
            restoreResult = await runWholesaleWrite({ handle, userRoot: directories.root }, async () => {
                const preAvatars = listCharacterPngAvatarsSync(directories.characters);
                const restored = await restoreUserBackupArchive(
                    uploadPath,
                    directories,
                    selection,
                    mode,
                    {
                        includeGlobalExtensions: isAdminUser,
                        onProgress: stream?.onProgress,
                        scratchCreds,
                        quotaUser: targetQuotaSubject,
                    },
                );
                await finalizeUserRestoreInvalidations(handle, directories, mode, preAvatars, selection);
                return restored;
            });
        } finally {
            releaseRestoreLease();
        }

        const payload = { mode, ...restoreResult };
        if (stream) {
            stream.sendResult(payload);
            return;
        }
        return response.json(payload);
    } catch (error) {
        if (!stream && isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Restore failed', error);
        const message = error?.message || 'Restore failed';
        if (stream) {
            stream.sendError(message);
            return;
        }
        const quotaError = extractQuotaExceededError(error);
        if (quotaError) {
            return response.status(413).json(quotaError.toResponseBody());
        }
        // Engine-kind mismatch and legacy-fs-on-db (both spec §5.2) plus
        // the legacy "Archive does not match selected restore categories"
        // preflight all surface as 400 — operator-correctable mistakes, not
        // server faults. Everything else is a 500.
        if (error instanceof CrossModeScratchCredsRequiredError) {
            return response.status(400).json({
                error: error.message,
                crossModeScratchRequired: { kind: error.kind },
            });
        }
        if (error instanceof CrossModeScratchConnectionError) {
            return response.status(400).json({
                error: error.message,
                crossModeScratchConnection: { kind: error.kind },
            });
        }
        if (error?.code === 'MIGRATION_LOCKED') {
            return response.status(409).json({ error: message });
        }
        if (error instanceof CrossModeConversionFailedError) {
            return response.status(500).json({
                error: error.message,
                crossModeFailure: {
                    rollback: error.rollback,
                    snapshotPath: error.snapshotPath,
                },
            });
        }
        const isValidationError = isRestoreDumpInvalid(error)
            || message.includes('Archive does not match selected restore categories');
        const statusCode = isValidationError ? 400 : 500;
        return response.status(statusCode).json({ error: message });
    } finally {
        if (session) {
            await deleteRestoreUploadSession({ dataRoot: globalThis.DATA_ROOT, uploadId: session.uploadId }).catch(() => {});
        }
    }
});

router.post('/lan-migration/import', async (request, response, next) => {
    let downloadPath = '';
    const streaming = wantsRestoreProgressStream(request);
    let stream = null;
    const controller = new AbortController();
    const onResponseClose = () => {
        if (!response.writableEnded) {
            controller.abort();
        }
    };
    if (response.destroyed) {
        controller.abort();
    } else {
        response.once('close', onResponseClose);
    }

    try {
        assertWritable();
        const callerOwner = buildCallerOwner(request);
        if (!(await isPrivateSyncPermitted(callerOwner))) {
            return response.status(403).json({
                error: 'Outbound sync to private addresses is disabled for this account',
                code: 'SYNC_PRIVATE_ADDRESS',
            });
        }

        const rawHandle = request.body?.handle;
        const handle = typeof rawHandle === 'string' ? rawHandle.trim() : '';
        if (!handle) {
            return response.status(400).json({ error: 'Missing required fields' });
        }

        if (handle !== request.user.profile.handle && !request.user.profile.admin) {
            return response.status(403).json({ error: 'Unauthorized' });
        }

        if (handle !== request.user.profile.handle && !(await storage.getItem(toKey(handle)))) {
            return response.status(404).json({ error: 'User not found' });
        }

        const isAdminUser = Boolean(request.user?.profile?.admin);
        const scratchCreds = parseScratchCreds(request.body);
        if (hasScratchCreds(scratchCreds) && !isAdminUser) {
            return response.status(403).json({ error: SCRATCH_CREDS_ADMIN_ONLY_ERROR });
        }

        const rawUrl = String(request.body?.url || '').trim();
        if (!rawUrl) {
            return response.status(400).json({ error: 'No migration link provided' });
        }

        const selection = sanitizeBackupSelectionForUser(parseBackupSelectionPayload(request.body.selection), isAdminUser);
        if (!Object.values(selection).some(Boolean)) {
            return response.status(400).json({ error: 'At least one restore category must be selected.' });
        }

        const mode = String(request.body.mode || 'merge').toLowerCase() === 'overwrite' ? 'overwrite' : 'merge';
        const directories = handle === request.user.profile.handle ? request.user.directories : getUserDirectories(handle);
        const targetQuotaSubject = handle === request.user.profile.handle
            ? request.user
            : { handle, directories };
        const quotaStatus = await getUserQuotaStatus(targetQuotaSubject);
        if (quotaStatus.enforced && mode !== 'overwrite' && quotaStatus.remainingBytes <= 0) {
            return response.status(413).json(new QuotaExceededError(quotaStatus.usedBytes, quotaStatus.quotaBytes).toResponseBody());
        }

        const { url: sourceUrl, addresses: pinnedAddresses } = await resolveLanMigrationSourceUrl(rawUrl);
        const uploadsPath = path.join(globalThis.DATA_ROOT, UPLOADS_DIRECTORY);
        ensureDirectory(uploadsPath);
        downloadPath = path.join(uploadsPath, `lan-migration-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.zip`);

        if (streaming) {
            stream = beginRestoreProgressStream(response);
            stream.onProgress({ phase: 'download' });
        }

        await downloadLanMigrationArchive(sourceUrl.toString(), downloadPath, pinnedAddresses, {
            signal: controller.signal,
            quotaStatus,
            mode,
        });

        const restoreResult = await runWholesaleWrite({ handle, userRoot: directories.root }, async () => {
            const preAvatars = listCharacterPngAvatarsSync(directories.characters);
            const restored = await restoreUserBackupArchive(
                downloadPath,
                directories,
                selection,
                mode,
                {
                    includeGlobalExtensions: isAdminUser,
                    onProgress: stream?.onProgress,
                    scratchCreds,
                    quotaUser: targetQuotaSubject,
                },
            );
            await finalizeUserRestoreInvalidations(handle, directories, mode, preAvatars, selection);
            return restored;
        });

        const payload = {
            mode,
            source: { origin: sourceUrl.origin, host: sourceUrl.host },
            ...restoreResult,
        };
        if (stream) {
            stream.sendResult(payload);
            return;
        }
        return response.json(payload);
    } catch (error) {
        if (controller.signal.aborted) {
            return;
        }
        if (!stream && isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('LAN migration import failed', error);
        const message = error?.message || 'LAN migration import failed';
        if (stream) {
            stream.sendError(message);
            return;
        }
        const quotaError = extractQuotaExceededError(error);
        if (quotaError) {
            return response.status(413).json(quotaError.toResponseBody());
        }
        if (error instanceof CrossModeScratchCredsRequiredError) {
            return response.status(400).json({
                error: error.message,
                crossModeScratchRequired: { kind: error.kind },
            });
        }
        if (error instanceof CrossModeScratchConnectionError) {
            return response.status(400).json({
                error: error.message,
                crossModeScratchConnection: { kind: error.kind },
            });
        }
        if (error?.code === 'MIGRATION_LOCKED') {
            return response.status(409).json({ error: message });
        }
        if (error instanceof CrossModeConversionFailedError) {
            return response.status(500).json({
                error: error.message,
                crossModeFailure: { rollback: error.rollback, snapshotPath: error.snapshotPath },
            });
        }
        const isValidationError = isRestoreDumpInvalid(error)
            || message.includes('Migration link')
            || message.includes('No migration link provided')
            || message.includes('At least one restore category')
            || message.includes('Archive does not match selected restore categories')
            || message.includes('Failed to download migration archive');
        const statusCode = isValidationError ? 400 : 500;
        return response.status(statusCode).json({ error: message });
    } finally {
        response.off('close', onResponseClose);
        if (downloadPath) {
            await fsPromises.rm(downloadPath, { force: true });
        }
    }
});

router.post('/import/data-zip', uploadAvatarMiddleware, async (request, response, next) => {
    let uploadPath = '';

    try {
        uploadPath = request.file?.path || '';
        assertWritable();
        const scratchCreds = parseScratchCreds(request.body);
        if (hasScratchCreds(scratchCreds) && !request.user?.profile?.admin) {
            return response.status(403).json({ error: SCRATCH_CREDS_ADMIN_ONLY_ERROR });
        }
        if (!request.file) {
            return response.status(400).json({ error: 'No backup file uploaded' });
        }

        const originalName = String(request.file.originalname || '');
        if (!originalName.toLowerCase().endsWith('.zip')) {
            return response.status(400).json({ error: 'Backup file must be a .zip archive' });
        }

        const mode = String(request.body.mode || 'merge').toLowerCase() === 'overwrite' ? 'overwrite' : 'merge';
        const handle = request.user.profile.handle;
        const directories = request.user.directories;
        const restoreResult = await runWholesaleWrite({ handle, userRoot: directories.root }, async () => {
            const preAvatars = listCharacterPngAvatarsSync(directories.characters);
            const restored = await restoreUserBackupArchive(
                uploadPath, directories, FULL_IMPORT_SELECTION, mode,
                { includeGlobalExtensions: false, scratchCreds, quotaUser: request.user },
            );
            await finalizeUserRestoreInvalidations(handle, directories, mode, preAvatars, FULL_IMPORT_SELECTION);
            return restored;
        });

        return response.json({
            mode,
            ...restoreResult,
        });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Data ZIP import failed', error);
        const quotaError = extractQuotaExceededError(error);
        if (quotaError) {
            return response.status(413).json(quotaError.toResponseBody());
        }
        const message = error?.message || 'Data ZIP import failed';
        if (error instanceof CrossModeScratchCredsRequiredError) {
            return response.status(400).json({ error: message, crossModeScratchRequired: { kind: error.kind } });
        }
        if (error instanceof CrossModeScratchConnectionError) {
            return response.status(400).json({ error: message, crossModeScratchConnection: { kind: error.kind } });
        }
        if (error?.code === 'MIGRATION_LOCKED') {
            return response.status(409).json({ error: message });
        }
        if (error instanceof CrossModeConversionFailedError) {
            return response.status(500).json({
                error: message,
                crossModeFailure: { rollback: error.rollback, snapshotPath: error.snapshotPath },
            });
        }
        // Mirror /restore-backup and /lan-migration/import: invalid engine dump
        // and preflight category mismatch surface as 400 — operator-correctable.
        const isValidationError = isRestoreDumpInvalid(error)
            || message.includes('Archive does not match selected restore categories');
        const statusCode = isValidationError ? 400 : 500;
        return response.status(statusCode).json({ error: message });
    } finally {
        if (uploadPath) {
            try {
                fs.rmSync(uploadPath, { force: true });
            } catch (cleanupErr) {
                console.warn('Failed to clean up uploaded data ZIP:', uploadPath, cleanupErr);
            }
        }
    }
});

router.post('/reset-settings', async (request, response) => {
    try {
        const password = request.body.password;

        if (request.user.profile.password && request.user.profile.password !== getPasswordHash(password, request.user.profile.salt)) {
            console.warn('Reset settings failed: Incorrect password');
            return response.status(403).json({ error: 'Incorrect password' });
        }

        await resetSettings({
            handle: request.user.profile.handle,
            directories: request.user.directories,
        }, { syncGate: false });

        return response.sendStatus(204);
    } catch (error) {
        if (error instanceof StorageReadOnlyError) {
            return response.status(503).json({ error: 'storage_read_only', message: error.message });
        }
        console.error('Reset settings failed', error);
        return response.sendStatus(500);
    }
});

router.post('/change-name', async (request, response) => {
    try {
        if (!request.body.name || !request.body.handle) {
            console.warn('Change name failed: Missing required fields');
            return response.status(400).json({ error: 'Missing required fields' });
        }

        if (typeof request.body.name !== 'string') {
            console.warn('Change name failed: Invalid display name');
            return response.status(400).json({ error: 'Invalid display name' });
        }

        if (request.body.name.length > MAX_USER_DISPLAY_NAME_LENGTH) {
            console.warn('Change name failed: Display name exceeds length limit');
            return response.status(400).json({ error: `Display name must be at most ${MAX_USER_DISPLAY_NAME_LENGTH} characters` });
        }

        if (request.body.handle !== request.user.profile.handle && !request.user.profile.admin) {
            console.error('Change name failed: Unauthorized');
            return response.status(403).json({ error: 'Unauthorized' });
        }

        /** @type {import('../users.js').User} */
        const user = await storage.getItem(toKey(request.body.handle));

        if (!user) {
            console.warn('Change name failed: User not found');
            return response.status(404).json({ error: 'User not found' });
        }

        user.name = request.body.name;
        await storage.setItem(toKey(request.body.handle), user);

        return response.sendStatus(204);
    } catch (error) {
        console.error('Change name failed', error);
        return response.sendStatus(500);
    }
});

router.post('/reset-step1', async (request, response) => {
    try {
        const ip = getIpAddress(request, PREFER_REAL_IP_HEADER);
        const rateLimit = await resetLimiter.get(ip);

        // Check for existing rate limits, but allow requesting a new code unless locked out
        if (rateLimit !== null && rateLimit.consumedPoints > resetLimiter.points) {
            throw rateLimit;
        }

        const resetCode = generateResetCode();
        console.log();
        console.log(color.magenta(`${request.user.profile.name}, your account reset code is: `) + color.red(resetCode));
        console.log();
        RESET_CACHE.set(request.user.profile.handle, {
            code: resetCode,
            userCreated: request.user.profile.created,
        });
        return response.sendStatus(204);
    } catch (error) {
        if (error instanceof RateLimiterRes) {
            console.error('Reset step 1 failed: Rate limited from', getIpAddress(request, PREFER_REAL_IP_HEADER));
            return retryAfter(response, error).status(429).send({ error: 'Too many attempts. Try again later or contact your admin.' });
        }

        console.error('Reset step 1 failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/reset-step2', async (request, response, next) => {
    try {
        assertWritable();
        if (!request.body.code) {
            console.warn('Reset step 2 failed: Missing required fields');
            return response.status(400).json({ error: 'Missing required fields' });
        }

        if (request.user.profile.password && request.user.profile.password !== getPasswordHash(request.body.password, request.user.profile.salt)) {
            console.warn('Reset step 2 failed: Incorrect password');
            return response.status(400).json({ error: 'Incorrect password' });
        }

        const ip = getIpAddress(request, PREFER_REAL_IP_HEADER);
        const rateLimit = await resetLimiter.get(ip);

        if (rateLimit !== null && rateLimit.consumedPoints > resetLimiter.points) {
            throw rateLimit;
        }

        /** @type {{code: string, userCreated?: number}|undefined} */
        const cachedReset = RESET_CACHE.get(request.user.profile.handle);

        if (cachedReset && cachedReset.userCreated !== request.user.profile.created) {
            RESET_CACHE.remove(request.user.profile.handle);
            console.warn('Reset step 2 failed: Stale reset code for recreated handle', request.user.profile.handle);
            return response.status(400).json({ error: 'Incorrect code' });
        }

        if (!cachedReset || cachedReset.code !== request.body.code) {
            await resetLimiter.consume(ip);
            console.warn('Reset step 2 failed: Incorrect code');
            return response.status(400).json({ error: 'Incorrect code' });
        }

        assertWritable();
        const handle = request.user.profile.handle;
        console.info('Resetting account data:', handle);
        const [{ syncService }, { DataMaidService }] = await Promise.all([
            import('../sync/sync-service.js'),
            import('../data-maid/service.js'),
        ]);
        await syncService.unregisterOwner(request.user.directories.root, { handle });
        await runWholesaleWrite({ handle, userRoot: request.user.directories.root }, async () => {
            assertWritable();
            await cancelSettingsBackups(request.user.directories.root);
            const preAvatars = listCharacterPngAvatarsSync(request.user.directories.characters);
            const prePaths = preAvatars.map(name => path.join(request.user.directories.characters, name));
            evictStatsForHandle(handle);
            await getStorageEngine().deleteUser(handle);
            await fsPromises.rm(request.user.directories.root, { recursive: true, force: true });
            invalidateAllCharacterCaches(handle, { avatars: preAvatars, filePaths: prePaths });
            diskCache.syncQueue.add(handle);
            deleteRecentChatIndexForHandle(handle);
            invalidateLegacyThemeMigration(handle);
            invalidateSkillMemoryIndex(handle);
            evictUserSkillResources(handle);
            evictStorageUsageCache(handle);
            evictDefaultAiUser(handle);
            await purgeUserTrash(request.user, handle);
            clearIdempotencyStoreForHandle(handle);
            DataMaidService.clearTokensForHandle(handle);
            await revokeAllApiTokensForHandle(handle);

            await ensurePublicDirectoriesExist();
            await checkForNewContent([request.user.directories]);
            invalidateLegacyThemeMigration(handle);
        });

        await resetLimiter.delete(ip);
        RESET_CACHE.remove(request.user.profile.handle);
        return response.sendStatus(204);
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        if (error instanceof RateLimiterRes) {
            console.error('Reset step 2 failed: Rate limited from', getIpAddress(request, PREFER_REAL_IP_HEADER));
            return retryAfter(response, error).status(429).send({ error: 'Too many attempts. Try again later or contact your admin.' });
        }

        console.error('Reset step 2 failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/announcements/me/list', async (request, response) => {
    try {
        if (!request.user) {
            return response.sendStatus(403);
        }
        const multiUser = getConfigValue('enableUserAccounts', false, 'boolean');
        const handle = request.user.profile.handle;
        const userRecord = await storage.getItem(toKey(handle));
        const readIds = Array.isArray(userRecord?.readAnnouncementIds)
            ? userRecord.readAnnouncementIds
            : [];
        const result = await listForUser({ readIds });
        return response.json({ ...result, multiUser });
    } catch (error) {
        console.error('Announcements me/list failed:', error);
        return response.sendStatus(500);
    }
});

/** @type {Map<string, Promise<any>>} */
const USER_RECORD_WRITE_QUEUES = new Map();

/**
 * Serializes read-modify-write mutations on a user's `node-persist` record so
 * concurrent endpoints (e.g. whats-new ack + announcements mark-read) do not
 * clobber each other's sibling fields.
 * @template T
 * @param {string} handle
 * @param {(userRecord: Record<string, any> | undefined) => Promise<T> | T} mutator
 * @returns {Promise<T>}
 */
function enqueueUserRecordWrite(handle, mutator) {
    const prev = USER_RECORD_WRITE_QUEUES.get(handle) || Promise.resolve();
    const run = prev.catch(() => undefined).then(async () => {
        const userRecord = await storage.getItem(toKey(handle));
        return await mutator(userRecord);
    });
    const tracked = run.catch(() => undefined).finally(() => {
        if (USER_RECORD_WRITE_QUEUES.get(handle) === tracked) {
            USER_RECORD_WRITE_QUEUES.delete(handle);
        }
    });
    USER_RECORD_WRITE_QUEUES.set(handle, tracked);
    return run;
}

router.post('/announcements/me/mark-read', async (request, response) => {
    try {
        if (!request.user) {
            return response.sendStatus(403);
        }
        const ids = Array.isArray(request.body?.ids) ? request.body.ids : [];
        const handle = request.user.profile.handle;
        const found = await enqueueUserRecordWrite(handle, async (userRecord) => {
            if (!userRecord) {
                return false;
            }
            const next = mergeReadIds({
                existing: userRecord.readAnnouncementIds,
                ids,
            });
            userRecord.readAnnouncementIds = next;
            await storage.setItem(toKey(handle), userRecord);
            return true;
        });
        if (!found) {
            return response.sendStatus(404);
        }
        return response.sendStatus(204);
    } catch (error) {
        console.error('Announcements me/mark-read failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/whats-new', async (request, response) => {
    try {
        if (!request.user) {
            return response.sendStatus(403);
        }
        const handle = request.user.profile.handle;
        const locale = typeof request.body?.locale === 'string' ? request.body.locale : '';
        const current = await getRuntimeIdentity();
        const userRecord = await storage.getItem(toKey(handle));
        if (!userRecord) {
            return response.json({ show: false });
        }
        const { payload, silentSync } = evaluateWhatsNew({ userRecord, current, locale });
        if (silentSync) {
            await enqueueUserRecordWrite(handle, async (latest) => {
                if (!latest) return;
                latest.lastSeenVersion = silentSync.lastSeenVersion;
                latest.lastSeenRevision = silentSync.lastSeenRevision;
                await storage.setItem(toKey(handle), latest);
            });
        }
        return response.json(payload);
    } catch (error) {
        console.error('Whats-new evaluation failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/whats-new/ack', async (request, response) => {
    try {
        if (!request.user) {
            return response.sendStatus(403);
        }
        const ackVersion = typeof request.body?.version === 'string' ? request.body.version.trim() : '';
        if (!ackVersion) {
            return response.status(400).json({ error: 'version is required' });
        }
        const ackRevision = typeof request.body?.revision === 'string' ? request.body.revision.trim() : null;
        const current = await getRuntimeIdentity();
        if (!shouldApplyAck({ ackVersion, ackRevision, current })) {
            return response.sendStatus(204);
        }
        const handle = request.user.profile.handle;
        await enqueueUserRecordWrite(handle, async (userRecord) => {
            if (!userRecord) return;
            userRecord.lastSeenVersion = current.version;
            userRecord.lastSeenRevision = current.revision ?? null;
            await storage.setItem(toKey(handle), userRecord);
        });
        return response.sendStatus(204);
    } catch (error) {
        console.error('Whats-new ack failed:', error);
        return response.sendStatus(500);
    }
});

/**
 * POST /storage/inspect — Storage Inspector 自看 endpoint。
 * 永远看当前登录用户 · 无 admin 权限判断。
 *
 * Body: { path?: string[] } — 默认 [] · path 前端从上一层 response 里的 entry.key 拿。
 * Response 200: InspectorResponse(见 src/storage/inspector.js)· target 强制 { type:'self', handle:<current> }
 * Response 400: { error: { code, message } } · code ∈ E_INVALID_PATH / E_NOT_INSPECTABLE
 * Response 401: 未登录
 * Response 500: { error: { code: 'E_INTERNAL', message } }
 */
router.post('/storage/inspect', async (request, response) => {
    const abortController = new AbortController();
    response.once('close', () => {
        if (!response.writableEnded) {
            abortController.abort();
        }
    });
    try {
        const user = request.user?.profile;
        if (!user) {
            return response.status(401).json({ error: { code: 'E_UNAUTHORIZED', message: 'not logged in' } });
        }
        const pathArr = Array.isArray(request.body?.path) ? request.body.path : [];
        const dirs = request.user?.directories ?? getUserDirectories(user.handle);
        const adminSettings = await getAdminSettings();

        const result = await resolvePath(dirs.root, pathArr, {
            target: { type: 'self', handle: user.handle },
            user,
            adminSettings,
            signal: abortController.signal,
        });
        // pure lib 默认 target.handle:null · 这里补齐当前用户 handle
        result.target = { type: 'self', handle: user.handle };
        return response.json(result);
    } catch (err) {
        if (err?.name === 'AbortError' && (response.destroyed || response.writableEnded)) {
            return;
        }
        if (err instanceof StorageInspectorError) {
            return response.status(400).json({ error: { code: err.code, message: err.message } });
        }
        console.error('storage-inspector /inspect error:', err);
        return response.status(500).json({ error: { code: 'E_INTERNAL', message: String(err?.message ?? err) } });
    }
});

router.get('/tokens', async (request, response) => {
    try {
        if (!request.user?.profile?.handle) {
            return response.sendStatus(403);
        }
        const tokens = await listApiTokens(request.user.profile.handle);
        return response.json({ tokens });
    } catch (error) {
        console.error('List API tokens failed:', error);
        return response.status(500).json({ error: error?.message || 'Failed to list API tokens' });
    }
});

router.post('/tokens', async (request, response) => {
    try {
        assertWritable();
        if (!request.user?.profile?.handle) {
            return response.sendStatus(403);
        }
        const label = typeof request.body?.label === 'string' ? request.body.label : '';
        const expiresInDays = request.body?.expiresInDays ?? null;
        const created = await createApiToken(request.user.profile.handle, { label, expiresInDays });
        return response.status(201).json(created);
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return response.status(503).json({ error: 'storage_read_only', message: error.message });
        }
        if (error instanceof InvalidArgumentError) {
            return response.status(400).json({ error: error.message });
        }
        console.error('Create API token failed:', error);
        return response.status(500).json({ error: error?.message || 'Failed to create API token' });
    }
});

router.delete('/tokens/:id', async (request, response) => {
    try {
        assertWritable();
        if (!request.user?.profile?.handle) {
            return response.sendStatus(403);
        }
        const revoked = await revokeApiToken(request.user.profile.handle, request.params.id);
        if (!revoked) {
            return response.status(404).json({ error: 'API token not found' });
        }
        return response.sendStatus(204);
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return response.status(503).json({ error: 'storage_read_only', message: error.message });
        }
        console.error('Revoke API token failed:', error);
        return response.status(500).json({ error: error?.message || 'Failed to revoke API token' });
    }
});

router.get('/device-auth/pending', (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    if (!request.user?.profile?.handle) {
        return response.sendStatus(403);
    }
    const rawCode = typeof request.query?.user_code === 'string'
        ? request.query.user_code
        : (typeof request.query?.code === 'string' ? request.query.code : '');
    const pending = defaultDeviceAuthManager.getPendingByUserCode(rawCode);
    if (!pending) {
        return response.status(404).json({ error: 'Device authorization request not found or expired' });
    }
    return response.json({
        request: pending,
        account: {
            handle: request.user.profile.handle,
            name: request.user.profile.name || request.user.profile.handle,
            isAdmin: Boolean(request.user.profile.admin),
        },
    });
});

router.post('/device-auth/approve', async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    try {
        assertWritable();
        if (!request.user?.profile?.handle) {
            return response.sendStatus(403);
        }
        const rawCode = typeof request.body?.user_code === 'string'
            ? request.body.user_code
            : (typeof request.body?.code === 'string' ? request.body.code : '');
        const pending = defaultDeviceAuthManager.getPendingByUserCode(rawCode);
        if (!pending) {
            return response.status(404).json({ error: 'Device authorization request not found or expired' });
        }
        if (pending.status !== 'pending') {
            return response.status(409).json({ error: `Device authorization request is already ${pending.status}` });
        }

        const customLabel = typeof request.body?.label === 'string' ? request.body.label.trim() : '';
        const effectiveLabel = customLabel || pending.label || pending.client_name || pending.client_id;
        const effectiveDays = request.body?.expires_in_days !== undefined
            ? request.body.expires_in_days
            : (request.body?.expiresInDays !== undefined ? request.body.expiresInDays : pending.expires_in_days);

        const created = await createApiToken(request.user.profile.handle, {
            label: effectiveLabel,
            expiresInDays: effectiveDays,
        });

        const approved = defaultDeviceAuthManager.approveByUserCode(rawCode, {
            token: created.token,
            id: created.id,
            handle: request.user.profile.handle,
            isAdmin: Boolean(request.user.profile.admin),
            expiresAt: created.expiresAt,
        });
        if (!approved.ok) {
            await revokeApiToken(request.user.profile.handle, created.id).catch(() => {});
            const status = approved.reason === 'already_resolved' ? 409 : 404;
            return response.status(status).json({ error: `Unable to approve device authorization (${approved.reason})` });
        }

        return response.json({
            ok: true,
            tokenId: created.id,
            label: created.label,
            expiresAt: created.expiresAt,
            clientName: approved.client_name,
        });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return response.status(503).json({ error: 'storage_read_only', message: error.message });
        }
        if (error instanceof InvalidArgumentError) {
            return response.status(400).json({ error: error.message });
        }
        console.error('Approve device authorization failed:', error);
        return response.status(500).json({ error: error?.message || 'Failed to approve device authorization' });
    }
});

router.post('/device-auth/deny', (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    if (!request.user?.profile?.handle) {
        return response.sendStatus(403);
    }
    const rawCode = typeof request.body?.user_code === 'string'
        ? request.body.user_code
        : (typeof request.body?.code === 'string' ? request.body.code : '');
    const denied = defaultDeviceAuthManager.denyByUserCode(rawCode);
    if (!denied.ok) {
        const status = denied.reason === 'already_resolved' ? 409 : 404;
        return response.status(status).json({ error: `Unable to deny device authorization (${denied.reason})` });
    }
    return response.json({ ok: true });
});
