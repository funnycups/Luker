import fs, { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import storage from 'node-persist';
import express from 'express';
import lodash from 'lodash';
import writeFileAtomic from 'write-file-atomic';
import yaml from 'yaml';
import yauzl from 'yauzl';
import {
    getAdminSettings,
    saveAdminSettings,
    getEffectiveUserQuotaBytes,
    getUserTotalStorageBytes,
} from '../admin-settings.js';
import { checkForNewContent, CONTENT_TYPES } from './content-manager.js';
import { cancelSettingsBackups, flushSettingsBackups } from '../settings/service.js';
import { diskCache, invalidateAllCharacterCaches } from '../characters/cache.js';
import { evictUserSkillResources, invalidateSkillMemoryIndex } from '../skills/index-invalidation.js';
import { evictStatsForHandle, flushAllStats, replaceAllStatsFromStorage } from '../stats/service.js';
import { deleteRecentChatIndexForHandle, invalidateRecentChatIndex } from '../chats/recent-index.js';
import { invalidateLegacyThemeMigration } from '../themes/theme-migration.js';
import { withWriterLock } from '../sync/in-progress-gate.js';
import { syncService } from '../sync/sync-service.js';
import {
    KEY_PREFIX,
    toKey,
    toAvatarKey,
    requireAdminMiddleware,
    getUserAvatar,
    getAllUserHandles,
    getPasswordSalt,
    getPasswordHash,
    getUserDirectories,
    evictUserDirectoriesCache,
    evictStorageUsageCache,
    ensurePublicDirectoriesExist,
    endAllUserSessions,
    revokeAllApiTokensForHandle,
} from '../users.js';
import { evictMfaCacheForHandle } from './users-public.js';
import { evictResetCacheForHandle } from './users-private.js';
import {
    resolvePath,
    enumerateAggregateRoot,
    enumerateAggregateCategory,
    StorageInspectorError,
} from '../storage/inspector.js';
import { DEFAULT_USER, PUBLIC_DIRECTORIES } from '../constants.js';
import { uploadAvatarMiddleware } from '../middleware/multerMonkeyPatch.js';
import { getInitialSeenVersionFields } from '../whats-new.js';
import { clearCapturedLogs, getCapturedLogs } from '../log-capture.js';
import {
    fetchLatestApkReleaseInfo,
    fetchLatestRelease,
    getGitUpdateStatus,
    normalizeGitTagTarget,
    normalizeNpmUpdateTarget,
    selectDesktopAsset,
    startGitUpdate,
} from '../updater.js';
import {
    getUpdateRing,
    normalizeUpdateRing,
    saveUpdateRing,
} from '../update-settings.js';
import {
    createAnnouncement,
    deleteAnnouncement,
    listAnnouncements,
    updateAnnouncement,
    ValidationError as AnnouncementValidationError,
} from '../announcements.js';
import { ensureDirectory, getConfigFilePath, getConfigValue, hasGitMetadataSegment, normalizeZipEntryPath, reloadConfigCache } from '../util.js';
import {
    classifyExtensionGitPath,
    hasNonCanonicalGitSegment,
    readStreamUtf8,
    sanitizeGitEntryContent,
} from '../git/safe-git-archive.js';
import { persistBackupConfig, readBackupConfigState, validateBackupConfigPayload } from '../backup-config.js';
import { validateConfigSafety } from '../config-safety.js';
import { withConfigWriteLock } from '../config-write-queue.js';
import { persistStructuredConfigChanges, readStructuredConfigState } from '../runtime-config-service.js';
import { persistApprovedImportHost } from '../import-whitelist.js';
import { pruneAllUsersBackups } from '../backup-prune.js';
import {
    installServerPlugin,
    listInstalledServerPlugins,
    removeServerPlugin,
    updateServerPlugin,
} from '../plugin-loader.js';
import { getPluginDependencyStatus, installPluginDependencies } from '../plugin-dependencies.js';
import { SERVER_PLUGINS_DIRECTORY } from '../constants.js';
import {
    getStorageEngine,
    initStorage,
    isReadOnly,
    setReadOnly,
} from '../storage/index.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { isForwardedStorageError } from '../middleware/storage-errors.js';
import { FsEngine } from '../storage/engines/fs-engine.js';
import { ChatRepo } from '../storage/repositories/chat-repo.js';
import { SettingsRepo } from '../storage/repositories/settings-repo.js';
import { PresetRepo } from '../storage/repositories/preset-repo.js';
import { WorldInfoRepo } from '../storage/repositories/world-info-repo.js';
import { NamedDocRepo } from '../storage/repositories/named-doc-repo.js';
import { GroupRepo } from '../storage/repositories/group-repo.js';
import { StatsRepo } from '../storage/repositories/stats-repo.js';
import { MigrationRunner } from '../storage/migration/runner.js';
import { formatPreflightOffenders, preflightNameLengths } from '../storage/migration/preflight.js';
import { acquireMigrationLock, releaseMigrationLock, makeHolderId, startHeartbeat, stopHeartbeat } from '../storage/migration/lock.js';
import { persistStorageBackendToConfig, resolveStorageDbConfig } from '../storage/config-persistence.js';
import {
    computeFingerprint,
    createState,
    shouldResume,
    pendingHandles,
    markStart,
    markStage,
    markDone,
    markFailed,
    isAllDone,
    serializeStatus,
} from '../storage/migration/state.js';

import { clearIdempotencyStoreForHandle } from '../middleware/idempotency.js';
import { DataMaidService } from '../data-maid/service.js';
import { evictDefaultAiUser } from '../ai/lazy-default-service.js';
import { purgeUserTrash } from '../trash/service.js';

export const router = express.Router();

function sanitizeDefaultExtensionFolderName(name) {
    const base = String(name || '')
        .trim()
        .replace(/[^a-zA-Z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 96);
    return base || 'imported-extension';
}

function toGlobalExtensionRelativePath(normalizedEntryPath, defaultFolderName = '') {
    const normalized = String(normalizedEntryPath || '').replace(/^\/+/, '');
    if (!normalized) {
        return '';
    }

    const trimmed = normalized.replace(/^data\/[^/]+\/extensions\/third-party\//, '')
        .replace(/^public\/scripts\/extensions\/third-party\//, '')
        .replace(/^scripts\/extensions\/third-party\//, '')
        .replace(/^extensions\/third-party\//, '')
        .replace(/^third-party\//, '');

    const candidate = trimmed || normalized;
    if (!candidate || candidate.startsWith('.') || candidate.startsWith('..')) {
        return '';
    }

    if (!candidate.includes('/')) {
        const safeFolder = sanitizeDefaultExtensionFolderName(defaultFolderName);
        return `${safeFolder}/${candidate}`;
    }

    return candidate;
}

async function importGlobalExtensionsZip(uploadPath, originalName = '') {
    const targetRoot = path.resolve(PUBLIC_DIRECTORIES.globalExtensions);
    ensureDirectory(targetRoot);
    const defaultFolderName = sanitizeDefaultExtensionFolderName(path.parse(String(originalName || '')).name);

    const result = {
        importedCount: 0,
        skippedCount: 0,
        rejectedCount: 0,
    };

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
                    reject(error);
                } else {
                    resolve();
                }
            };

            zipfile.readEntry();

            zipfile.on('entry', (entry) => {
                (async () => {
                    const normalized = normalizeZipEntryPath(entry.fileName);
                    if (!normalized) {
                        result.rejectedCount += 1;
                        zipfile.readEntry();
                        return;
                    }

                    if (entry.fileName.endsWith('/')) {
                        zipfile.readEntry();
                        return;
                    }

                    const unixFileType = (entry.externalFileAttributes >> 16) & 0o170000;
                    if (unixFileType === 0o120000) {
                        result.rejectedCount += 1;
                        zipfile.readEntry();
                        return;
                    }

                    if (hasNonCanonicalGitSegment(entry.fileName) || hasNonCanonicalGitSegment(normalized)) {
                        result.rejectedCount += 1;
                        zipfile.readEntry();
                        return;
                    }

                    const relativeTargetPath = toGlobalExtensionRelativePath(normalized, defaultFolderName);
                    if (!relativeTargetPath) {
                        result.skippedCount += 1;
                        zipfile.readEntry();
                        return;
                    }

                    const hasRawGit = hasGitMetadataSegment(entry.fileName) || hasGitMetadataSegment(normalized);
                    const gitMeta = classifyExtensionGitPath(relativeTargetPath);
                    if (gitMeta.kind === 'reject' || (hasRawGit && gitMeta.kind === 'normal')) {
                        result.rejectedCount += 1;
                        zipfile.readEntry();
                        return;
                    }

                    const targetPath = path.resolve(path.join(targetRoot, relativeTargetPath));
                    if (!(targetPath === targetRoot || targetPath.startsWith(targetRoot + path.sep))) {
                        result.rejectedCount += 1;
                        zipfile.readEntry();
                        return;
                    }

                    const isTextGitMetadata = gitMeta.kind !== 'normal' && gitMeta.kind !== 'binary';
                    if (!isTextGitMetadata) {
                        ensureDirectory(path.dirname(targetPath));
                    }

                    zipfile.openReadStream(entry, async (streamError, readStream) => {
                        if (streamError) {
                            finish(streamError);
                            return;
                        }

                        try {
                            if (isTextGitMetadata) {
                                const rawText = await readStreamUtf8(readStream);
                                const sanitized = sanitizeGitEntryContent(gitMeta.kind, rawText, gitMeta.gitRelPath);
                                if (sanitized === null) {
                                    result.rejectedCount += 1;
                                    zipfile.readEntry();
                                    return;
                                }
                                ensureDirectory(path.dirname(targetPath));
                                await fsPromises.chmod(targetPath, 0o644).catch(() => {});
                                await fsPromises.writeFile(targetPath, sanitized, { encoding: 'utf8', mode: 0o644 });
                            } else {
                                await fsPromises.chmod(targetPath, 0o644).catch(() => {});
                                await pipeline(readStream, fs.createWriteStream(targetPath, { mode: 0o644 }));
                            }
                            result.importedCount += 1;
                            zipfile.readEntry();
                        } catch (error) {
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

    return result;
}

router.post('/logs/get', requireAdminMiddleware, async (request, response) => {
    try {
        const parsedLimit = Number(request.body?.limit);
        const parsedSinceId = Number(request.body?.sinceId);
        const rawStartTime = request.body?.startTime;
        const rawEndTime = request.body?.endTime;
        const searchTerm = String(request.body?.searchTerm || '').trim();
        const parsedStartTime = rawStartTime === null || rawStartTime === undefined || rawStartTime === '' ? NaN : Number(rawStartTime);
        const parsedEndTime = rawEndTime === null || rawEndTime === undefined || rawEndTime === '' ? NaN : Number(rawEndTime);
        const limit = Number.isFinite(parsedLimit) ? Math.min(5000, Math.max(1, Math.floor(parsedLimit))) : 800;
        const sinceId = Number.isFinite(parsedSinceId) ? Math.max(0, Math.floor(parsedSinceId)) : 0;
        const startTime = Number.isFinite(parsedStartTime) ? Math.max(0, Math.floor(parsedStartTime)) : undefined;
        const endTime = Number.isFinite(parsedEndTime) ? Math.max(0, Math.floor(parsedEndTime)) : undefined;
        const levels = Array.isArray(request.body?.levels) ? request.body.levels : undefined;

        const result = getCapturedLogs({ sinceId, limit, levels, startTime, endTime, searchTerm });
        return response.json(result);
    } catch (error) {
        console.error('Admin logs get failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/logs/clear', requireAdminMiddleware, async (_request, response) => {
    try {
        clearCapturedLogs();
        return response.sendStatus(204);
    } catch (error) {
        console.error('Admin logs clear failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/update/status', requireAdminMiddleware, async (request, response) => {
    try {
        const parsedSinceId = Number(request.body?.sinceId);
        const parsedLimit = Number(request.body?.limit);
        const sinceId = Number.isFinite(parsedSinceId) ? Math.max(0, Math.floor(parsedSinceId)) : 0;
        const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.floor(parsedLimit)) : undefined;

        return response.json({
            git: getGitUpdateStatus({ sinceId, limit }),
        });
    } catch (error) {
        console.error('Update status failed:', error);
        return response.sendStatus(500);
    }
});

function resolveIncludePrerelease(body) {
    const rawRing = body?.ring;
    if (rawRing !== undefined && rawRing !== null) {
        const ring = normalizeUpdateRing(rawRing);
        if (!ring) {
            return { error: 'Invalid update ring. Expected release, prerelease, or dev.' };
        }
        return { includePrerelease: ring === 'prerelease' };
    }
    return { includePrerelease: body?.includePrerelease === true };
}

router.post('/update/ring', requireAdminMiddleware, async (request, response) => {
    try {
        const ring = normalizeUpdateRing(request.body?.ring);
        if (!ring) {
            return response.status(400).json({ error: 'Invalid update ring. Expected release, prerelease, or dev.' });
        }
        const saved = await saveUpdateRing(ring);
        return response.json(saved);
    } catch (error) {
        console.error('Save update ring failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/update/start', requireAdminMiddleware, async (request, response) => {
    try {
        const rawTargetVersion = request.body?.targetVersion;
        let targetVersion = null;
        if (rawTargetVersion !== undefined && rawTargetVersion !== null && rawTargetVersion !== '') {
            targetVersion = normalizeNpmUpdateTarget(rawTargetVersion);
            if (!targetVersion) {
                return response.status(400).json({ error: 'Invalid target version' });
            }
        }

        const rawTargetTag = request.body?.targetTag;
        let targetTag = null;
        if (rawTargetTag !== undefined && rawTargetTag !== null && rawTargetTag !== '') {
            targetTag = normalizeGitTagTarget(rawTargetTag);
            if (!targetTag) {
                return response.status(400).json({ error: 'Invalid target tag' });
            }
        }

        let ring = null;
        if (request.body?.ring !== undefined && request.body?.ring !== null && request.body?.ring !== '') {
            ring = normalizeUpdateRing(request.body.ring);
            if (!ring) {
                return response.status(400).json({ error: 'Invalid update ring. Expected release, prerelease, or dev.' });
            }
        } else {
            ring = await getUpdateRing();
            if (!ring) {
                return response.status(400).json({ error: 'Update ring is not configured' });
            }
        }

        const result = startGitUpdate({ ring, targetTag, targetVersion });
        if (!result.started) {
            return response.status(409).json({ error: String(result.reason || 'already_running'), ...result });
        }
        return response.status(202).json(result);
    } catch (error) {
        console.error('Start update failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/update/apk-latest', requireAdminMiddleware, async (request, response) => {
    try {
        const { includePrerelease, error: ringError } = resolveIncludePrerelease(request.body);
        if (ringError) {
            return response.status(400).json({ error: ringError });
        }
        const abis = Array.isArray(request.body?.abis)
            ? request.body.abis.map(abi => String(abi || '').trim()).filter(Boolean)
            : [];
        const rawFlavor = request.body?.flavor;
        let flavor = 'full';
        if (rawFlavor !== undefined && rawFlavor !== null && String(rawFlavor).trim() !== '') {
            const normalizedFlavor = String(rawFlavor).trim().toLowerCase();
            if (normalizedFlavor !== 'full' && normalizedFlavor !== 'lite') {
                return response.status(400).json({ error: 'Invalid APK flavor. Expected full or lite.' });
            }
            flavor = normalizedFlavor;
        }
        const release = await fetchLatestApkReleaseInfo({
            includePrerelease,
            abis,
            flavor,
        });
        return response.json(release);
    } catch (error) {
        console.error('APK latest release fetch failed:', error);
        return response.status(400).json({ error: String(error?.message || error) });
    }
});

router.post('/update/desktop-latest', requireAdminMiddleware, async (request, response) => {
    try {
        const { includePrerelease, error: ringError } = resolveIncludePrerelease(request.body);
        if (ringError) {
            return response.status(400).json({ error: ringError });
        }
        const platform = String(request.body?.platform || '');
        const arch = String(request.body?.arch || '');
        const flavour = String(request.body?.flavour || '');

        const release = await fetchLatestRelease({
            includePrerelease,
        });
        if (!release) {
            return response.status(400).json({ error: 'The repository has no published release.' });
        }

        const asset = selectDesktopAsset(release.assets, platform, arch, flavour);

        return response.json({
            tagName: release.tagName,
            htmlName: release.name,
            htmlUrl: release.htmlUrl,
            publishedAt: release.publishedAt,
            asset,
        });
    } catch (error) {
        console.error('Desktop latest release fetch failed:', error);
        return response.status(400).json({ error: String(error?.message || error) });
    }
});

router.post('/overview', requireAdminMiddleware, async (_request, response) => {
    try {
        const adminSettings = await getAdminSettings();

        /** @type {import('../users.js').User[]} */
        const users = await storage.values(x => x.key.startsWith(KEY_PREFIX));

        const usersWithStats = await Promise.all(users.map(async user => {
            const directories = getUserDirectories(user.handle);
            const storageBytes = await getUserTotalStorageBytes(user.handle, directories.root);
            const effectiveQuotaBytes = getEffectiveUserQuotaBytes(user, adminSettings);

            return {
                handle: user.handle,
                name: user.name,
                admin: user.admin,
                enabled: user.enabled,
                password: Boolean(user.password),
                created: user.created,
                storageBytes: storageBytes,
                storageQuotaBytes: effectiveQuotaBytes,
                storageUsageRatio: effectiveQuotaBytes >= 0 ? storageBytes / Math.max(effectiveQuotaBytes, 1) : null,
            };
        }));

        usersWithStats.sort((x, y) => (x.created ?? 0) - (y.created ?? 0));

        const totals = {
            users: usersWithStats.length,
            enabledUsers: usersWithStats.filter(x => x.enabled).length,
            adminUsers: usersWithStats.filter(x => x.admin).length,
            protectedUsers: usersWithStats.filter(x => x.password).length,
            storageBytes: usersWithStats.reduce((acc, user) => acc + user.storageBytes, 0),
            overQuotaUsers: usersWithStats.filter(x => x.storageQuotaBytes >= 0 && x.storageBytes > x.storageQuotaBytes).length,
        };

        const security = {
            adminWithoutPassword: usersWithStats.filter(x => x.admin && !x.password).map(x => x.handle),
            disabledAdmins: usersWithStats.filter(x => x.admin && !x.enabled).map(x => x.handle),
            disabledUsers: usersWithStats.filter(x => !x.enabled).map(x => x.handle),
        };

        return response.json({
            server: {
                nodeVersion: process.version,
                platform: process.platform,
                uptimeSec: Math.floor(process.uptime()),
                now: Date.now(),
            },
            totals,
            settings: adminSettings,
            users: usersWithStats,
            security,
        });
    } catch (error) {
        console.error('Admin overview failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/settings/get', requireAdminMiddleware, async (_request, response) => {
    try {
        const settings = await getAdminSettings();
        return response.json(settings);
    } catch (error) {
        console.error('Admin settings get failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/settings/save', requireAdminMiddleware, async (request, response) => {
    try {
        const saved = await saveAdminSettings(request.body || {});
        return response.json(saved);
    } catch (error) {
        console.error('Admin settings save failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/config/get', requireAdminMiddleware, async (_request, response) => {
    try {
        const configPath = getConfigFilePath();
        if (!configPath) {
            return response.status(500).json({ error: 'Config path not initialized' });
        }

        const content = await fsPromises.readFile(configPath, 'utf8');
        return response.json({ path: configPath, content });
    } catch (error) {
        console.error('Config get failed:', error);
        return response.status(500).json({ error: String(error?.message || error) });
    }
});

router.post('/config/save', requireAdminMiddleware, async (request, response, next) => {
    try {
        assertWritable();
        const content = request.body?.content;
        if (typeof content !== 'string') {
            return response.status(400).json({ error: 'Missing config content' });
        }

        const configPath = getConfigFilePath();
        if (!configPath) {
            return response.status(500).json({ error: 'Config path not initialized' });
        }

        const parsedConfig = yaml.parse(content);
        if (parsedConfig === null || typeof parsedConfig !== 'object' || Array.isArray(parsedConfig)) {
            return response.status(400).json({ error: 'config.yaml root must be a YAML mapping.' });
        }
        const { codes: safetyCodes, errors: safetyErrors } = validateConfigSafety(parsedConfig);
        if (safetyCodes.length > 0) {
            return response.status(400).json({ error: safetyErrors.join(' '), codes: safetyCodes });
        }

        const pendingRestartCount = await withConfigWriteLock(async () => {
            await writeFileAtomic(configPath, content, { encoding: 'utf8' });
            reloadConfigCache();
            return (await readStructuredConfigState(configPath)).pendingRestart.length;
        });

        return response.json({
            ok: true,
            hotReloadApplied: true,
            restartRecommended: pendingRestartCount > 0,
            pendingRestartCount,
        });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        if (error instanceof Error && error.name.startsWith('YAML')) {
            return response.status(400).json({ error: error.message });
        }
        console.error('Config save failed:', error);
        return response.status(500).json({ error: String(error?.message || error) });
    }
});

router.post('/config/structured/get', requireAdminMiddleware, async (_request, response) => {
    try {
        const configPath = getConfigFilePath();
        if (!configPath) {
            return response.status(500).json({ error: 'Config path not initialized' });
        }

        const state = await readStructuredConfigState(configPath);
        return response.json(state);
    } catch (error) {
        console.error('Structured config get failed:', error);
        return response.status(500).json({ error: String(error?.message || error) });
    }
});

router.post('/config/structured/save', requireAdminMiddleware, async (request, response, next) => {
    try {
        assertWritable();
        const configPath = getConfigFilePath();
        if (!configPath) {
            return response.status(500).json({ error: 'Config path not initialized' });
        }

        const result = await persistStructuredConfigChanges({
            configPath,
            changes: request.body?.changes,
            safetyCheck: validateConfigSafety,
        });
        if (!result.ok) {
            if (result.status === 400) {
                return response.status(400).json({
                    error: result.error,
                    fieldErrors: result.fieldErrors ?? {},
                    codes: result.codes ?? [],
                });
            }
            return response.status(result.status).json({ error: result.error });
        }

        return response.json({
            ok: true,
            appliedKeys: result.appliedKeys,
            restartRequired: result.restartRequired,
            restartKeys: result.restartKeys,
            overriddenKeys: result.overriddenKeys,
            state: result.state,
        });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Structured config save failed:', error);
        return response.status(500).json({ error: String(error?.message || error) });
    }
});

router.post('/import-whitelist/add', requireAdminMiddleware, async (request, response, next) => {
    try {
        assertWritable();
        const configPath = getConfigFilePath();
        if (!configPath) {
            return response.status(500).json({ error: 'Config path not initialized' });
        }

        const result = await persistApprovedImportHost({
            configPath,
            safetyCheck: validateConfigSafety,
            host: request.body?.host,
        });
        if (!result.ok) {
            return response.status(result.status).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {}),
                ...(result.envKey ? { envKey: result.envKey } : {}),
                ...(result.codes ? { codes: result.codes } : {}),
            });
        }

        return response.json({
            ok: true,
            host: result.host,
            domains: result.domains,
        });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Import whitelist add failed:', error);
        return response.status(500).json({ error: String(error?.message || error) });
    }
});

router.post('/backups/config/get', requireAdminMiddleware, async (_request, response) => {
    try {
        const configPath = getConfigFilePath();
        if (!configPath) {
            return response.status(500).json({ error: 'Config path not initialized' });
        }

        const state = await readBackupConfigState(configPath);
        return response.json(state);
    } catch (error) {
        console.error('Backup config get failed:', error);
        return response.status(500).json({ error: String(error?.message || error) });
    }
});

router.post('/backups/config/save', requireAdminMiddleware, async (request, response, next) => {
    try {
        assertWritable();
        const validated = validateBackupConfigPayload(request.body);
        if (!validated.ok) {
            return response.status(400).json({ error: validated.error });
        }

        const configPath = getConfigFilePath();
        if (!configPath) {
            return response.status(500).json({ error: 'Config path not initialized' });
        }

        const result = await persistBackupConfig({
            configPath,
            safetyCheck: validateConfigSafety,
            config: validated.value,
        });
        if (!result.ok) {
            if (Array.isArray(result.codes) && result.codes.length > 0) {
                return response.status(400).json({ error: result.error, codes: result.codes });
            }
            return response.status(500).json({ error: result.error });
        }

        const state = await readBackupConfigState(configPath);
        return response.json({
            ok: true,
            ...state,
        });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Backup config save failed:', error);
        return response.status(500).json({ error: String(error?.message || error) });
    }
});

router.post('/backups/prune', requireAdminMiddleware, async (request, response, next) => {
    try {
        assertWritable();
        const rawDryRun = request.body?.dryRun;
        if (rawDryRun !== undefined && typeof rawDryRun !== 'boolean') {
            return response.status(400).json({ error: 'Field "dryRun" must be a boolean.' });
        }
        const dryRun = Boolean(rawDryRun);

        const rawNumberOfBackups = Number(getConfigValue('backups.common.numberOfBackups', 50, 'number'));
        const numberOfBackups = Number.isFinite(rawNumberOfBackups) && rawNumberOfBackups >= 0
            ? Math.floor(rawNumberOfBackups)
            : 50;
        const chatEnabled = !!getConfigValue('backups.chat.enabled', true, 'boolean');
        const rawMaxTotal = Number(getConfigValue('backups.chat.maxTotalBackups', -1, 'number'));
        const maxTotalChatBackups = chatEnabled && Number.isFinite(rawMaxTotal) && rawMaxTotal >= 0
            ? Math.floor(rawMaxTotal)
            : -1;

        const handles = await getAllUserHandles();
        const result = await pruneAllUsersBackups({
            handles,
            getBackupsDir: handle => getUserDirectories(handle).backups,
            keepPerGroup: numberOfBackups,
            maxTotalChatBackups,
            dryRun,
        });

        return response.json({
            ok: true,
            ...result,
            limits: {
                numberOfBackups,
                maxTotalChatBackups,
            },
        });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Admin backup prune failed:', error);
        return response.status(500).json({ error: String(error?.message || error) });
    }
});

router.post('/import/config', requireAdminMiddleware, uploadAvatarMiddleware, async (request, response, next) => {
    let uploadPath = '';

    try {
        assertWritable();
        if (!request.file) {
            return response.status(400).json({ error: 'No config file uploaded' });
        }
        uploadPath = request.file.path;

        const content = await fsPromises.readFile(uploadPath, 'utf8');
        const parsedConfig = yaml.parse(content);
        if (parsedConfig === null || typeof parsedConfig !== 'object' || Array.isArray(parsedConfig)) {
            return response.status(400).json({ error: 'config.yaml root must be a YAML mapping.' });
        }
        const { codes: safetyCodes, errors: safetyErrors } = validateConfigSafety(parsedConfig);
        if (safetyCodes.length > 0) {
            return response.status(400).json({ error: safetyErrors.join(' '), codes: safetyCodes });
        }

        const configPath = getConfigFilePath();
        if (!configPath) {
            return response.status(500).json({ error: 'Config path not initialized' });
        }

        const pendingRestartCount = await withConfigWriteLock(async () => {
            await writeFileAtomic(configPath, content, { encoding: 'utf8' });
            reloadConfigCache();
            return (await readStructuredConfigState(configPath)).pendingRestart.length;
        });

        return response.json({
            ok: true,
            path: configPath,
            hotReloadApplied: true,
            restartRecommended: pendingRestartCount > 0,
            pendingRestartCount,
        });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        if (error instanceof Error && error.name.startsWith('YAML')) {
            return response.status(400).json({ error: error.message });
        }
        console.error('Config import failed:', error);
        return response.status(500).json({ error: String(error?.message || error) });
    } finally {
        if (uploadPath) {
            await fsPromises.rm(uploadPath, { force: true });
        }
    }
});

router.post('/import/global-extensions', requireAdminMiddleware, uploadAvatarMiddleware, async (request, response, next) => {
    let uploadPath = '';

    try {
        assertWritable();
        if (!request.file) {
            return response.status(400).json({ error: 'No extensions ZIP uploaded' });
        }

        const originalName = String(request.file.originalname || '').trim();
        const lowerName = originalName.toLowerCase();
        if (lowerName.includes('.') && !lowerName.endsWith('.zip')) {
            return response.status(400).json({ error: 'Extensions file must be a .zip archive' });
        }

        uploadPath = request.file.path;
        const result = await importGlobalExtensionsZip(uploadPath, originalName);

        return response.json({
            ok: true,
            ...result,
        });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('Global extensions import failed:', error);
        return response.status(500).json({ error: String(error?.message || error) });
    } finally {
        if (uploadPath) {
            await fsPromises.rm(uploadPath, { force: true });
        }
    }
});

router.post('/plugins/list', requireAdminMiddleware, async (_request, response) => {
    try {
        const plugins = await listInstalledServerPlugins(SERVER_PLUGINS_DIRECTORY);
        const enabled = !!getConfigValue('enableServerPlugins', false, 'boolean');
        const withDependencies = plugins.map((plugin) => ({
            ...plugin,
            dependencyStatus: getPluginDependencyStatus(plugin.path),
        }));

        return response.json({
            ok: true,
            enabled,
            pluginsPath: path.resolve(SERVER_PLUGINS_DIRECTORY),
            plugins: withDependencies,
        });
    } catch (error) {
        console.error('Server plugin list failed:', error);
        return response.status(500).json({ error: String(error?.message || error) });
    }
});

const SERVER_PLUGINS_DISABLED_ERROR = 'Server plugins are disabled in config. Enable enableServerPlugins and restart the server first.';

router.post('/plugins/install', requireAdminMiddleware, async (request, response) => {
    try {
        if (!getConfigValue('enableServerPlugins', false, 'boolean')) {
            return response.status(403).json({ error: SERVER_PLUGINS_DISABLED_ERROR });
        }

        const repoUrl = String(request.body?.repoUrl || '').trim();
        if (!repoUrl) {
            return response.status(400).json({ error: 'Missing plugin repository URL' });
        }

        const plugin = await installServerPlugin(SERVER_PLUGINS_DIRECTORY, repoUrl);
        plugin.dependencyStatus = getPluginDependencyStatus(plugin.path);
        const enabled = !!getConfigValue('enableServerPlugins', false, 'boolean');

        return response.json({
            ok: true,
            enabled,
            restartRecommended: true,
            plugin,
        });
    } catch (error) {
        console.error('Server plugin install failed:', error);
        const statusCode = Number(error?.statusCode);
        const status = Number.isFinite(statusCode) && statusCode >= 400 ? statusCode : 500;
        return response.status(status).json({ error: String(error?.message || error) });
    }
});

router.post('/plugins/update', requireAdminMiddleware, async (request, response) => {
    try {
        if (!getConfigValue('enableServerPlugins', false, 'boolean')) {
            return response.status(403).json({ error: SERVER_PLUGINS_DISABLED_ERROR });
        }

        const directory = String(request.body?.directory || '').trim();
        if (!directory) {
            return response.status(400).json({ error: 'Missing plugin directory name' });
        }

        const plugin = await updateServerPlugin(SERVER_PLUGINS_DIRECTORY, directory);
        plugin.dependencyStatus = getPluginDependencyStatus(plugin.path);

        return response.json({
            ok: true,
            restartRecommended: true,
            plugin,
        });
    } catch (error) {
        console.error('Server plugin update failed:', error);
        const statusCode = Number(error?.statusCode);
        const status = Number.isFinite(statusCode) && statusCode >= 400 ? statusCode : 500;
        return response.status(status).json({ error: String(error?.message || error) });
    }
});

router.post('/plugins/install-dependencies', requireAdminMiddleware, async (request, response) => {
    try {
        if (!getConfigValue('enableServerPlugins', false, 'boolean')) {
            return response.status(403).json({ error: SERVER_PLUGINS_DISABLED_ERROR });
        }

        const directory = String(request.body?.directory || '').trim();
        if (!directory) {
            return response.status(400).json({ error: 'Missing plugin directory name' });
        }

        const result = await installPluginDependencies(SERVER_PLUGINS_DIRECTORY, directory);

        return response.json({
            ok: true,
            manager: result.manager,
            installed: result.installed,
            plugin: {
                directory: result.directory,
                dependencyStatus: getPluginDependencyStatus(result.path),
            },
        });
    } catch (error) {
        console.error('Server plugin dependency install failed:', error);
        const statusCode = Number(error?.statusCode);
        const status = Number.isFinite(statusCode) && statusCode >= 400 ? statusCode : 500;
        return response.status(status).json({ error: String(error?.message || error) });
    }
});

router.post('/plugins/delete', requireAdminMiddleware, async (request, response) => {
    try {
        const directory = String(request.body?.directory || '').trim();
        if (!directory) {
            return response.status(400).json({ error: 'Missing plugin directory name' });
        }

        const plugin = await removeServerPlugin(SERVER_PLUGINS_DIRECTORY, directory);

        return response.json({
            ok: true,
            restartRecommended: true,
            plugin,
        });
    } catch (error) {
        console.error('Server plugin delete failed:', error);
        const statusCode = Number(error?.statusCode);
        const status = Number.isFinite(statusCode) && statusCode >= 400 ? statusCode : 500;
        return response.status(status).json({ error: String(error?.message || error) });
    }
});

router.post('/set-quota', requireAdminMiddleware, async (request, response) => {
    try {
        const handle = String(request.body?.handle || '').trim();
        if (!handle) {
            return response.status(400).json({ error: 'Missing required fields' });
        }

        /** @type {import('../users.js').User} */
        const user = await storage.getItem(toKey(handle));
        if (!user) {
            return response.status(404).json({ error: 'User not found' });
        }

        const rawQuota = request.body?.storageQuotaBytes;
        const parsed = Number(rawQuota);
        if (rawQuota === null || rawQuota === '' || rawQuota === undefined || !Number.isFinite(parsed) || parsed < 0) {
            delete user.storageQuotaBytes;
        } else {
            user.storageQuotaBytes = Math.floor(parsed);
        }

        await storage.setItem(toKey(handle), user);
        return response.sendStatus(204);
    } catch (error) {
        console.error('Set user quota failed:', error);
        return response.sendStatus(500);
    }
});

/**
 * Slugifies a given text string.
 * - Converts to lowercase
 * - Trims whitespace
 * - Replaces spaces and special characters with hyphens
 * - Removes leading and trailing hyphens
 * - Uses lodash.deburr to remove diacritical marks
 * @param {string} text Text to slugify
 * @returns {string} Slugified text
 */
function slugify(text) {
    return lodash.deburr(String(text ?? '').toLowerCase().trim()).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

router.post('/get', requireAdminMiddleware, async (_request, response) => {
    try {
        /** @type {import('../users.js').User[]} */
        const users = await storage.values(x => x.key.startsWith(KEY_PREFIX));

        /** @type {Promise<import('../users.js').UserViewModel>[]} */
        const viewModelPromises = users
            .map(user => new Promise(resolve => {
                getUserAvatar(user.handle).then(avatar =>
                    resolve({
                        handle: user.handle,
                        name: user.name,
                        avatar: avatar,
                        admin: user.admin,
                        enabled: user.enabled,
                        created: user.created,
                        password: !!user.password,
                        storageQuotaBytes: Number.isFinite(Number(user.storageQuotaBytes)) ? Number(user.storageQuotaBytes) : null,
                        oauthProviders: Object.keys(user.oauth || {}),
                    }),
                );
            }));

        const viewModels = await Promise.all(viewModelPromises);
        viewModels.sort((x, y) => (x.created ?? 0) - (y.created ?? 0));
        return response.json(viewModels);
    } catch (error) {
        console.error('User list failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/disable', requireAdminMiddleware, async (request, response) => {
    try {
        if (!request.body.handle) {
            console.warn('Disable user failed: Missing required fields');
            return response.status(400).json({ error: 'Missing required fields' });
        }

        if (request.body.handle === request.user.profile.handle) {
            console.warn('Disable user failed: Cannot disable yourself');
            return response.status(400).json({ error: 'Cannot disable yourself' });
        }

        /** @type {import('../users.js').User} */
        const user = await storage.getItem(toKey(request.body.handle));

        if (!user) {
            console.error('Disable user failed: User not found');
            return response.status(404).json({ error: 'User not found' });
        }

        user.enabled = false;
        endAllUserSessions(user);
        evictDefaultAiUser(user.handle);
        await syncService.unregisterOwner(getUserDirectories(user.handle).root, { handle: user.handle });
        evictMfaCacheForHandle(user.handle);
        evictResetCacheForHandle(user.handle);
        await storage.setItem(toKey(request.body.handle), user);
        return response.sendStatus(204);
    } catch (error) {
        console.error('User disable failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/enable', requireAdminMiddleware, async (request, response) => {
    try {
        if (!request.body.handle) {
            console.warn('Enable user failed: Missing required fields');
            return response.status(400).json({ error: 'Missing required fields' });
        }

        /** @type {import('../users.js').User} */
        const user = await storage.getItem(toKey(request.body.handle));

        if (!user) {
            console.error('Enable user failed: User not found');
            return response.status(404).json({ error: 'User not found' });
        }

        user.enabled = true;
        await storage.setItem(toKey(request.body.handle), user);
        return response.sendStatus(204);
    } catch (error) {
        console.error('User enable failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/promote', requireAdminMiddleware, async (request, response) => {
    try {
        if (!request.body.handle) {
            console.warn('Promote user failed: Missing required fields');
            return response.status(400).json({ error: 'Missing required fields' });
        }

        /** @type {import('../users.js').User} */
        const user = await storage.getItem(toKey(request.body.handle));

        if (!user) {
            console.error('Promote user failed: User not found');
            return response.status(404).json({ error: 'User not found' });
        }

        user.admin = true;
        await storage.setItem(toKey(request.body.handle), user);
        return response.sendStatus(204);
    } catch (error) {
        console.error('User promote failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/demote', requireAdminMiddleware, async (request, response) => {
    try {
        if (!request.body.handle) {
            console.warn('Demote user failed: Missing required fields');
            return response.status(400).json({ error: 'Missing required fields' });
        }

        if (request.body.handle === request.user.profile.handle) {
            console.warn('Demote user failed: Cannot demote yourself');
            return response.status(400).json({ error: 'Cannot demote yourself' });
        }

        /** @type {import('../users.js').User} */
        const user = await storage.getItem(toKey(request.body.handle));

        if (!user) {
            console.error('Demote user failed: User not found');
            return response.status(404).json({ error: 'User not found' });
        }

        user.admin = false;
        await storage.setItem(toKey(request.body.handle), user);
        return response.sendStatus(204);
    } catch (error) {
        console.error('User demote failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/create', requireAdminMiddleware, async (request, response, next) => {
    try {
        assertWritable();
        if (!request.body.handle || !request.body.name) {
            console.warn('Create user failed: Missing required fields');
            return response.status(400).json({ error: 'Missing required fields' });
        }

        const handles = await getAllUserHandles();
        const handle = slugify(request.body.handle);

        if (!handle) {
            console.warn('Create user failed: Invalid handle');
            return response.status(400).json({ error: 'Invalid handle' });
        }

        if (handles.some(x => x === handle)) {
            console.warn('Create user failed: User with that handle already exists');
            return response.status(409).json({ error: 'User already exists' });
        }

        const salt = getPasswordSalt();
        const password = request.body.password ? getPasswordHash(request.body.password, salt) : '';
        const adminSettings = await getAdminSettings();
        const defaultQuotaBytes = Number(adminSettings?.storage?.defaultUserQuotaBytes);
        const initialSeen = await getInitialSeenVersionFields();

        const newUser = {
            handle: handle,
            name: request.body.name || 'Anonymous',
            created: Date.now(),
            password: password,
            salt: salt,
            admin: !!request.body.admin,
            enabled: true,
            storageQuotaBytes: Number.isFinite(defaultQuotaBytes) && defaultQuotaBytes >= 0 ? Math.floor(defaultQuotaBytes) : undefined,
            ...initialSeen,
        };

        await storage.setItem(toKey(handle), newUser);

        // Create user directories
        console.info('Creating data directories for', newUser.handle);
        await ensurePublicDirectoriesExist();
        const directories = getUserDirectories(newUser.handle);
        await checkForNewContent([directories], [CONTENT_TYPES.SETTINGS]);
        evictStatsForHandle(newUser.handle);
        return response.json({ handle: newUser.handle });
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('User create failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/delete', requireAdminMiddleware, async (request, response, next) => {
    try {
        assertWritable();
        if (!request.body.handle || typeof request.body.handle !== 'string') {
            console.warn('Delete user failed: Missing required fields');
            return response.status(400).json({ error: 'Missing required fields' });
        }

        if (request.body.handle === request.user.profile.handle) {
            console.warn('Delete user failed: Cannot delete yourself');
            return response.status(400).json({ error: 'Cannot delete yourself' });
        }

        if (request.body.handle === DEFAULT_USER.handle) {
            console.warn('Delete user failed: Cannot delete default user');
            return response.status(400).json({ error: 'Sorry, but the default user cannot be deleted. It is required as a fallback.' });
        }

        const userKey = toKey(request.body.handle);
        const user = await storage.getItem(userKey);

        if (!user) {
            console.warn('Delete user failed: User not found');
            return response.status(404).json({ error: 'User not found' });
        }

        const targetHandle = request.body.handle;
        const directories = getUserDirectories(targetHandle);

        // Disable the user in keyv and unregister them from the sync scheduler
        // BEFORE acquiring the per-user writer lock so any in-flight sync cycle
        // waiting on the writer lock can finish and drain without deadlocking,
        // and no poll/idle timer can re-enter or recreate the user directory.
        if (user.enabled) {
            user.enabled = false;
            await storage.setItem(userKey, user);
        }
        await syncService.unregisterOwner(directories.root, { handle: targetHandle });

        const performDelete = async () => {
            assertWritable();
            await cancelSettingsBackups(directories.root);
            // Order: snapshot character avatar filenames for cache invalidation,
            // evict cached stats, sweep engine rows, run the optional fs.rm dir
            // wipe, drop derived caches, and finally remove the keyv record.
            // engine.deleteUser runs BEFORE fs.rm so sqlite can close+evict its
            // cached Database handle without racing the directory rm.
            let preAvatars = [];
            if (typeof directories.characters === 'string' && directories.characters && fs.existsSync(directories.characters)) {
                try {
                    preAvatars = fs.readdirSync(directories.characters, { withFileTypes: true })
                        .filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.png')
                        .map(entry => entry.name);
                } catch {
                    preAvatars = [];
                }
            }
            const prePaths = preAvatars.map(name => path.join(directories.characters, name));

            evictStatsForHandle(targetHandle);
            await getStorageEngine().deleteUser(targetHandle);

            if (request.body.purge) {
                console.info('Deleting data directories for', targetHandle);
                await fsPromises.rm(directories.root, { recursive: true, force: true });
            }

            invalidateAllCharacterCaches(targetHandle, { avatars: preAvatars, filePaths: prePaths });
            diskCache.syncQueue.add(targetHandle);
            deleteRecentChatIndexForHandle(targetHandle);
            invalidateLegacyThemeMigration(targetHandle);
            invalidateSkillMemoryIndex(targetHandle);
            evictUserSkillResources(targetHandle);
            evictDefaultAiUser(targetHandle);
            evictMfaCacheForHandle(targetHandle);
            evictResetCacheForHandle(targetHandle);
            evictStorageUsageCache(targetHandle);
            evictUserDirectoriesCache(targetHandle);

            const trashTarget = globalThis.DATA_ROOT || directories;
            await purgeUserTrash(trashTarget, targetHandle);
            clearIdempotencyStoreForHandle(targetHandle);
            DataMaidService.clearTokensForHandle(targetHandle);
            await revokeAllApiTokensForHandle(targetHandle);

            await storage.removeItem(toAvatarKey(targetHandle));
            await storage.removeItem(userKey);
        };

        await withWriterLock(directories.root, performDelete);

        return response.sendStatus(204);
    } catch (error) {
        if (isForwardedStorageError(error)) {
            return next(error);
        }
        console.error('User delete failed:', error);
        return response.sendStatus(500);
    }
});

router.post('/slugify', requireAdminMiddleware, async (request, response) => {
    try {
        if (!request.body.text) {
            console.warn('Slugify failed: Missing required fields');
            return response.status(400).json({ error: 'Missing required fields' });
        }

        const text = slugify(request.body.text);

        return response.send(text);
    } catch (error) {
        console.error('Slugify failed:', error);
        return response.sendStatus(500);
    }
});

function respondAnnouncementError(error, response) {
    if (error instanceof AnnouncementValidationError) {
        return response.status(400).json({ error: error.message });
    }
    console.error('Announcement endpoint failed:', error);
    return response.status(500).json({ error: 'internal' });
}

router.post('/announcements/list', requireAdminMiddleware, async (_request, response) => {
    try {
        const items = await listAnnouncements();
        return response.json({ items });
    } catch (error) {
        return respondAnnouncementError(error, response);
    }
});

router.post('/announcements/create', requireAdminMiddleware, async (request, response) => {
    try {
        const body = request.body || {};
        const item = await createAnnouncement({
            level: body.level,
            title: body.title,
            body: body.body,
            createdBy: request.user?.profile?.handle || 'admin',
        });
        return response.json({ item });
    } catch (error) {
        return respondAnnouncementError(error, response);
    }
});

router.post('/announcements/update', requireAdminMiddleware, async (request, response) => {
    try {
        const body = request.body || {};
        if (typeof body.id !== 'string' || !body.id) {
            return response.status(400).json({ error: 'id is required' });
        }
        const item = await updateAnnouncement({
            id: body.id,
            level: body.level,
            title: body.title,
            body: body.body,
        });
        if (item === null) {
            return response.status(404).json({ error: 'not found' });
        }
        return response.json({ item });
    } catch (error) {
        return respondAnnouncementError(error, response);
    }
});

router.post('/announcements/delete', requireAdminMiddleware, async (request, response) => {
    try {
        const body = request.body || {};
        if (typeof body.id !== 'string' || !body.id) {
            return response.status(400).json({ error: 'id is required' });
        }
        const ok = await deleteAnnouncement({ id: body.id });
        if (!ok) return response.status(404).json({ error: 'not found' });
        return response.sendStatus(204);
    } catch (error) {
        return respondAnnouncementError(error, response);
    }
});

// ----------------------------------------------------------------------------
// Storage engine status / migration
// ----------------------------------------------------------------------------
//
// Two admin endpoints back the migration UI / CLI. They live in this file so
// they pick up `requireAdminMiddleware` automatically (same pattern as the
// existing /storage/* user-account endpoints above).
//
// Concurrency model: a module-level `_migrationState` object holds resume
// state for the most recent attempt (null before the first run and after a
// successful swap); `_migrationActive` says whether a request is executing
// right now. The on-disk migration lock blocks overlapping migrations whose
// target fingerprint differs. The migration itself is synchronous from the
// HTTP caller's perspective — we don't return
// until the per-user copy + verify pass is done (no SSE / progress stream).
// The endpoint flips the global
// read-only flag via setReadOnly() for the duration; the storage error
// middleware turns the resulting StorageReadOnlyError from concurrent writers
// into a 503.

let _migrationState = null;
// Whether a /storage/migrate request is executing right now. Distinct from
// `_migrationState`, which is retained after a failed run so a retry can
// resume the users that already finished.
let _migrationActive = false;
let _lastMigrationAt = null;

/**
 * Return the current engine mode by inspecting the live engine instance.
 * Each engine sets `this.kind = '<mode>'` in its constructor; we read that
 * rather than chaining instanceof checks so the list of supported modes
 * stays in one place (the engine classes themselves).
 */
function detectCurrentMode() {
    const engine = getStorageEngine();
    const kind = engine?.kind;
    if (kind === 'fs' || kind === 'sqlite' || kind === 'mysql' || kind === 'postgres') {
        return kind;
    }
    return 'unknown';
}

function buildRepos(engine) {
    return {
        chat: new ChatRepo({ engine }),
        settings: new SettingsRepo({ engine }),
        preset: new PresetRepo({ engine }),
        worldInfo: new WorldInfoRepo({ engine }),
        namedDoc: new NamedDocRepo({ engine }),
        group: new GroupRepo({ engine }),
        stats: new StatsRepo({ engine }),
    };
}

router.post('/storage/status', requireAdminMiddleware, async (_request, response) => {
    return response.send({
        currentMode: detectCurrentMode(),
        migrationInProgress: _migrationActive,
        readOnly: isReadOnly(),
        lastMigration: _lastMigrationAt,
        state: serializeStatus(_migrationState, Date.now()),
    });
});

async function withSortedWriterLocks(handles, fn) {
    const sortedHandles = [...new Set(handles)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const seenRoots = new Set();
    const roots = [];
    for (const handle of sortedHandles) {
        const root = path.resolve(getUserDirectories(handle).root);
        if (seenRoots.has(root)) continue;
        seenRoots.add(root);
        roots.push(root);
    }
    const acquireNext = async (index) => {
        if (index >= roots.length) {
            return fn(sortedHandles);
        }
        return withWriterLock(roots[index], () => acquireNext(index + 1));
    };
    return acquireNext(0);
}

router.post('/storage/migrate', requireAdminMiddleware, async (request, response) => {
    const targetMode = request.body?.targetMode;
    const SUPPORTED_MODES = ['fs', 'sqlite', 'mysql', 'postgres'];
    if (!SUPPORTED_MODES.includes(targetMode)) {
        return response.status(400).send({
            error: 'invalid_target_mode',
            message: `targetMode must be one of: ${SUPPORTED_MODES.join(', ')}`,
        });
    }

    // For shared-DB engines (mysql, postgres) the request body may carry
    // connection credentials; if absent, fall back to config.yaml so an
    // operator who has already filled storage.{mysql,postgres} in the
    // config file can trigger migration without re-typing the URL.
    // resolveStorageDbConfig tracks which fields came from the body so
    // persistStorageBackendToConfig only rewrites the ones the operator
    // actually typed.
    function resolveDbConfig(mode) {
        return resolveStorageDbConfig({
            inline: request.body?.[mode],
            fromConfig: getConfigValue(`storage.${mode}`, null),
        });
    }

    let mysqlResolved = null;
    let postgresResolved = null;
    if (targetMode === 'mysql') {
        mysqlResolved = resolveDbConfig('mysql');
        if (!mysqlResolved) {
            return response.status(400).send({
                error: 'mysql_config_missing',
                message: 'mode=mysql requires storage.mysql.url (in request body or config.yaml)',
            });
        }
    }
    if (targetMode === 'postgres') {
        postgresResolved = resolveDbConfig('postgres');
        if (!postgresResolved) {
            return response.status(400).send({
                error: 'postgres_config_missing',
                message: 'mode=postgres requires storage.postgres.url (in request body or config.yaml)',
            });
        }
    }
    const mysqlConfig = mysqlResolved?.engine ?? null;
    const postgresConfig = postgresResolved?.engine ?? null;

    const sourceMode = detectCurrentMode();
    if (sourceMode === targetMode && _migrationState == null) {
        return response.status(400).send({
            error: 'already_in_target_mode',
            currentMode: sourceMode,
        });
    }

    const fingerprint = computeFingerprint({ targetMode, mysqlConfig, postgresConfig });
    const decision = shouldResume(_migrationState, fingerprint);
    if (decision.kind === 'conflict') {
        return response.status(409).send({
            error: 'migration_in_progress_different_target',
            message: 'a different migration target is already in progress; POST /storage/migrate/reset to clear',
            currentTargetMode: _migrationState.targetMode,
        });
    }

    const dataRoot = globalThis.DATA_ROOT;
    if (!dataRoot) {
        return response.status(500).send({
            error: 'data_root_missing',
            message: 'globalThis.DATA_ROOT is not set; server bootstrap incomplete',
        });
    }
    const backupRoot = path.join(dataRoot, '_storage-migrations');

    // Cross-process lock (spec §C item 6): refuse the request if another
    // process (a parallel admin call, or the CLI in `scripts/storage-migrate.js`)
    // is already migrating against the same dataRoot. Without this guard the
    // two would race on the source→dest copy and the engine swap. Acquired
    // here — after dataRoot is known but before any per-user work — so a
    // contended request never touches user state.
    const lockHolderId = makeHolderId();
    try {
        await acquireMigrationLock({ dataRoot, holderId: lockHolderId });
    } catch (lockErr) {
        return response.status(409).send({
            error: 'migration_locked',
            message: lockErr?.message || String(lockErr),
        });
    }

    // Heartbeat (spec §4.5): a real migration can run well past the 60s
    // default TTL — a multi-user dataRoot with large worldbooks routinely
    // does. Without a refresh loop the lock would expire mid-migration and
    // a competing acquirer could evict us between per-user steps. Started
    // here (after acquire succeeded, so we never arm a timer that races a
    // 409 return) and stopped in the matching `finally` below.
    const heartbeat = startHeartbeat({ dataRoot, holderId: lockHolderId });

    // The lock is ours and the request is doing migration work from here on;
    // status must report an active run even during setup before the per-user
    // loop starts. Cleared in the finally below.
    _migrationActive = true;

    let destEngine;
    let readOnlyAcquired = false;
    const prevReadOnly = isReadOnly();
    const closeDestEngine = async () => {
        const engineToClose = destEngine;
        destEngine = null;
        if (engineToClose?.close) {
            try {
                await engineToClose.close();
            } catch (closeErr) {
                console.error('Failed to close migration destination engine:', closeErr);
            }
        }
    };
    try {
        const handles = await getAllUserHandles();
        if (decision.kind === 'fresh') {
            _migrationState = createState({
                targetMode, fingerprint, handles, now: new Date().toISOString(),
            });
        } else {
            // Resume: detect users registered since the original attempt to avoid
            // silently dropping them on the dest swap. Operator must reset and retry.
            const knownHandles = new Set(Object.keys(_migrationState.perUser));
            const newHandles = handles.filter(h => !knownHandles.has(h));
            if (newHandles.length > 0) {
                return response.status(409).send({
                    error: 'migration_handles_changed',
                    message: 'new users registered since the original migration attempt; POST /storage/migrate/reset and retry',
                    newHandles,
                });
            }
        }

        const sourceEngine = getStorageEngine();
        const sourceRepos = buildRepos(sourceEngine);
        if (targetMode === 'mysql' || targetMode === 'postgres') {
            const preflight = await preflightNameLengths({
                dstMode: targetMode,
                sourceRepos,
                handles,
            });
            if (!preflight.ok) {
                return response.status(400).send({
                    error: 'migration_name_too_long',
                    message: formatPreflightOffenders(preflight.offenders),
                    offenders: preflight.offenders,
                });
            }
        }
        if (targetMode === 'sqlite') {
            const { SqliteEngine } = await import('../storage/engines/sqlite-engine.js');
            destEngine = new SqliteEngine({ directoriesByHandle: getUserDirectories });
        } else if (targetMode === 'fs') {
            destEngine = new FsEngine({ directoriesByHandle: getUserDirectories });
        } else if (targetMode === 'mysql') {
            const { MysqlEngine } = await import('../storage/engines/mysql-engine.js');
            destEngine = new MysqlEngine(mysqlConfig);
        } else {
            const { PgEngine } = await import('../storage/engines/postgres-engine.js');
            destEngine = new PgEngine(postgresConfig);
        }

        const runner = new MigrationRunner({
            sourceRepos,
            sourceEngine,
            destRepos: buildRepos(destEngine),
            snapshotPaths: {
                dataRoot,
                backupRoot,
                getUserRoot: (h) => getUserDirectories(h).root,
            },
        });

        const startedAt = Date.now();
        const toRun = pendingHandles(_migrationState);

        return await withSortedWriterLocks(handles, async (sortedHandles) => {
            try {
                // Drain pending settings autosaves and unsaved stats under the
                // writer locks BEFORE entering read-only mode so every pending
                // mutation is persisted into sourceEngine and copied to target.
                const preFlushOutcomes = await Promise.allSettled(
                    sortedHandles.map(handle => flushSettingsBackups(getUserDirectories(handle).root)),
                );
                for (let i = 0; i < preFlushOutcomes.length; i += 1) {
                    if (preFlushOutcomes[i].status === 'rejected') {
                        console.error(`Settings autosave flush failed for ${sortedHandles[i]} before storage migration:`, preFlushOutcomes[i].reason);
                    }
                }
                await flushAllStats();

                setReadOnly(true);
                readOnlyAcquired = true;
                for (const handle of toRun) {
                    markStart(_migrationState, handle, new Date().toISOString());
                    try {
                        const onProgress = (event) => {
                            // Each runner-emitted progress update carries (stage, counts)
                            // so /storage/status surfaces per-user progress while the
                            // migration is mid-flight.
                            markStage(_migrationState, handle, {
                                stage: event?.stage ?? null,
                                counts: event?.counts ?? null,
                            }, new Date().toISOString());
                        };
                        const stats = await runner.migrateUser(handle, { onProgress });
                        markDone(_migrationState, handle, new Date().toISOString(), {
                            settings: stats.settings,
                            presets: stats.presets,
                            preset_states: stats.preset_states,
                            worlds: stats.worlds,
                            chats: stats.chats,
                            chat_states: stats.chat_states,
                            named_docs: stats.named_docs,
                            groups: stats.groups,
                            stats: stats.stats,
                        });
                    } catch (err) {
                        markFailed(_migrationState, handle, err?.message || String(err), new Date().toISOString());
                        console.error(`Storage migration error for ${handle}:`, err);
                    }
                }

                if (!isAllDone(_migrationState)) {
                    await closeDestEngine();
                    return response.status(500).send({
                        ok: false,
                        perUser: _migrationState.perUser,
                        durationMs: Date.now() - startedAt,
                        currentMode: sourceMode,
                        message: 'one or more users failed to migrate; source engine retained, run POST /storage/migrate again to resume',
                    });
                }

                await closeDestEngine();

                const oldEngine = sourceEngine;
                await initStorage({
                    mode: targetMode,
                    directoriesByHandle: getUserDirectories,
                    mysql: mysqlConfig,
                    postgres: postgresConfig,
                });
                if (oldEngine?.close) {
                    try {
                        await oldEngine.close();
                    } catch (closeErr) {
                        console.error('Failed to close previous storage engine:', closeErr);
                    }
                }

                // Commit migration metadata and config.yaml immediately after the
                // engine swap succeeds so a post-swap cache-refresh failure can
                // never leave the running engine on targetMode while config.yaml
                // and _migrationState still point at sourceMode.
                _lastMigrationAt = new Date().toISOString();
                const finalPerUser = _migrationState.perUser;
                _migrationState = null;

                const persistResult = await persistStorageBackendToConfig({
                    configPath: getConfigFilePath(),
                    safetyCheck: validateConfigSafety,
                    targetMode,
                    mysqlInline: mysqlResolved?.inlineFields ?? null,
                    postgresInline: postgresResolved?.inlineFields ?? null,
                });
                if (!persistResult.ok) {
                    console.error('Storage config persist failed:', persistResult.error);
                }

                const cacheRefreshWarnings = [];
                try {
                    await syncService.refreshAfterStorageSwap();
                } catch (syncErr) {
                    const message = syncErr?.message || String(syncErr);
                    console.error('Failed to refresh sync scheduler after storage swap:', syncErr);
                    cacheRefreshWarnings.push(`sync scheduler refresh failed: ${message}`);
                }
                try {
                    await replaceAllStatsFromStorage();
                } catch (statsErr) {
                    const message = statsErr?.message || String(statsErr);
                    console.error('Failed to reload stats after storage swap:', statsErr);
                    cacheRefreshWarnings.push(`stats reload failed: ${message}`);
                }
                for (const handle of sortedHandles) {
                    try {
                        await invalidateRecentChatIndex({ handle, directories: getUserDirectories(handle) });
                    } catch (indexErr) {
                        const message = indexErr?.message || String(indexErr);
                        console.error(`Failed to invalidate recent chat index for ${handle} after storage swap:`, indexErr);
                        cacheRefreshWarnings.push(`recent chat index invalidation failed for ${handle}: ${message}`);
                    }
                }

                return response.send({
                    ok: true,
                    perUser: finalPerUser,
                    durationMs: Date.now() - startedAt,
                    currentMode: targetMode,
                    configPersisted: persistResult.ok,
                    configPersistError: persistResult.ok ? undefined : persistResult.error,
                    ...(cacheRefreshWarnings.length > 0 ? { cacheRefreshWarnings } : {}),
                });
            } finally {
                if (readOnlyAcquired) {
                    setReadOnly(prevReadOnly);
                    readOnlyAcquired = false;
                }
            }
        });
    } catch (err) {
        console.error('Storage migration failed:', err);
        await closeDestEngine();
        return response.status(500).send({
            error: 'migration_error',
            message: err?.message || String(err),
        });
    } finally {
        if (readOnlyAcquired) {
            setReadOnly(prevReadOnly);
        }
        // Always release the lock, whether the migration ran to completion,
        // returned a 500 partial-failure, threw, or short-circuited via an
        // early `return response.status(...)` from inside the try. Release
        // is conditional on holder match so it's safe even in the
        // pathological case of a TTL-eviction overlap.
        //
        // Stop the heartbeat first — clearing the interval before release
        // means we can't race ourselves (a tick already fired but mid-acquire
        // would re-write the lockfile after release rms it). `stopHeartbeat`
        // is null-safe so this is fine even if we never got that far.
        _migrationActive = false;
        stopHeartbeat(heartbeat);
        await releaseMigrationLock({ dataRoot, holderId: lockHolderId });
    }
});

router.post('/storage/migrate/reset', requireAdminMiddleware, async (request, response) => {
    if (request.body?.confirm !== true) {
        return response.status(400).send({
            error: 'reset_requires_confirm',
            message: 'pass { confirm: true } to reset in-memory migration state',
        });
    }
    if (_migrationActive) {
        return response.status(409).send({
            error: 'migration_in_progress',
            message: 'a migration is currently running; wait for it to finish before resetting',
        });
    }
    _migrationState = null;
    setReadOnly(false);
    return response.send({ ok: true });
});

/**
 * POST /storage/inspect-any — admin Storage Inspector · 看任意用户或全平台聚合。
 *
 * Body: { target: string, path?: string[] }
 *   target = '<handle>'   → 看该 user
 *   target = '__all__'    → 全平台聚合(depth ≤ 2 · depth ≥ 3 返回 redirect 让前端跳该 user)
 *
 * Response 200: InspectorResponse · 或 { redirect: { target, path } }(aggregate 深钻时)
 * Response 400: { error: { code, message } }  E_INVALID_PATH · E_NOT_INSPECTABLE
 * Response 404: { error: { code: 'E_TARGET_NOT_FOUND', message } } 用户不存在
 * Response 500: { error: { code: 'E_INTERNAL', message } }
 * (403 由 requireAdminMiddleware 触发 · 不在本 handler 内处理)
 */
router.post('/storage/inspect-any', requireAdminMiddleware, async (request, response) => {
    const abortController = new AbortController();
    response.once('close', () => {
        if (!response.writableEnded) {
            abortController.abort();
        }
    });
    try {
        const { target, path: rawPath } = request.body ?? {};
        if (typeof target !== 'string' || target.length === 0) {
            return response.status(400).json({ error: { code: 'E_INVALID_PATH', message: 'target required' } });
        }
        const pathArr = Array.isArray(rawPath) ? rawPath : [];
        const adminSettings = await getAdminSettings();

        if (target === '__all__') {
            // Aggregate 模式
            if (pathArr.length >= 2) {
                // depth ≥ 3(L2 是 [categoryKey, userHandle],再深就 redirect 到该 user)
                const [categoryKey, userHandle, ...rest] = pathArr;
                if (categoryKey && userHandle) {
                    return response.json({ redirect: { target: userHandle, path: [categoryKey, ...rest] } });
                }
            }
            const handles = await getAllUserHandles();
            const users = handles.map(h => {
                const dirs = getUserDirectories(h);
                return { handle: h, root: dirs.root };
            });
            if (pathArr.length === 0) {
                return response.json(await enumerateAggregateRoot(users, adminSettings, { signal: abortController.signal }));
            }
            // L1 aggregate(单类别下的用户 top 排列)
            return response.json(await enumerateAggregateCategory(users, pathArr[0], { signal: abortController.signal }));
        }

        // Specific user 模式
        const knownTarget = target === request.user?.profile?.handle || Boolean(await storage.getItem(toKey(target)));
        if (!knownTarget) {
            return response.status(404).json({ error: { code: 'E_TARGET_NOT_FOUND', message: `user ${target} not found` } });
        }

        const dirs = getUserDirectories(target);
        try {
            await fsPromises.access(dirs.root);
        } catch {
            return response.status(404).json({ error: { code: 'E_TARGET_NOT_FOUND', message: `user ${target} not found` } });
        }
        // 无 quota 语义(admin 视图不套配额) · 传 -1 表示 unlimited
        const pseudoUser = { handle: target, storageQuotaBytes: -1 };
        const result = await resolvePath(dirs.root, pathArr, {
            target: { type: 'user', handle: target },
            user: pseudoUser,
            adminSettings,
            signal: abortController.signal,
        });
        // pure lib 默认 target.handle:null · 这里补齐当前 admin 指定的目标
        result.target = { type: 'user', handle: target };
        return response.json(result);
    } catch (err) {
        if (err?.name === 'AbortError' && (response.destroyed || response.writableEnded)) {
            return;
        }
        if (err instanceof StorageInspectorError) {
            const status = err.code === 'E_TARGET_NOT_FOUND' ? 404 : 400;
            return response.status(status).json({ error: { code: err.code, message: err.message } });
        }
        console.error('storage-inspector /inspect-any error:', err);
        return response.status(500).json({ error: { code: 'E_INTERNAL', message: String(err?.message ?? err) } });
    }
});
