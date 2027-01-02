import path from 'node:path';
import dns from 'node:dns';
import process from 'node:process';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

import { maybeLaunchBrowser } from '../browser-launch.js';
import { formatNativeCoreStartupNotice, getNativeBindingStatus } from '../native/binding.js';
import { HAS_WASM } from '../runtime-capabilities.js';
import { serverEvents, EVENT_NAMES } from '../server-events.js';
import { loadPlugins } from '../plugin-loader.js';
import {
    initUserStorage,
    ensurePublicDirectoriesExist,
    getUserDirectories,
    getUserDirectoriesList,
    migrateSystemPrompts,
    migrateUserData,
    cleanUploads,
    verifySecuritySettings,
    migratePublicOverrides,
} from '../users.js';
import { initStorage, getStorageEngine, isReadOnly } from '../storage/index.js';
import { maybeFailFast } from '../storage/fail-fast.js';
import { recoverTransientSessions } from '../transient-sessions.js';
import { getAccessLogPath, migrateAccessLog } from '../middleware/accessLogWriter.js';
import initRequestProxy, { hasSystemProxyResolver, validateSupportedProxyUrl } from '../request-proxy.js';
import { createOsSystemProxyResolver } from '../system-proxy.js';
import initPrivateRequestFilter from '../private-request-filter.js';
import { getDockerPrivateRanges } from '../docker-networks.js';
import { storageErrorHandler } from '../middleware/storage-errors.js';
import {
    getVersion,
    color,
    removeColorFormatting,
    getSeparator,
    setupLogLevel,
    setWindowTitle,
    getConfigValue,
} from '../util.js';
import { runStartupUpdateCheck } from '../endpoints/system-update.js';
import { installLogCapture } from '../log-capture.js';
import { PUBLIC_DIRECTORIES, SERVER_PLUGINS_DIRECTORY, UPLOADS_DIRECTORY } from '../constants.js';
import { managedLanListener } from '../lan-listener.js';
import { sweepStaleStaging } from '../sync/staging.js';
import { startSyncService } from '../sync/sync-service.js';
import { init as statsInit, onExit as statsOnExit } from '../stats/service.js';
import { checkForNewContent } from '../content-seeding/index.js';
import { flushSettingsBackups, initSettingsBackups as settingsInit } from '../settings/service.js';
import { installHostWakeupListener } from '../listener-recovery.js';
import { verifyWsTicket } from '../ws-ticket-router.js';
import { createDeliveryServer } from '../ws-delivery.js';
import { attachAiPageBridgeServer, defaultAiPageBridgeHub } from '../ai/page-bridge.js';
import { disposeDefaultAiService } from '../ai/lazy-default-service.js';
import { cleanupStaleScratchDirs } from '../ai/scratch-cleanup.js';
import { diskCache } from '../characters/cache.js';
import { migrateFlatSecrets } from '../secrets/manager.js';
import { migrateGroupChatsMetadataFormat } from '../groups/migration.js';
import { migrateLegacyThemesForAllUsers } from '../themes/theme-migration.js';
import { initializeAllUserMetadata } from '../endpoints/image-metadata.js';
import { applyPendingSafeMode } from '../safe-mode.js';
import { startRestoreUploadSessionSweeper } from '../restore-upload-sessions.js';
import { startTrashCleanupScheduler, sweepExpiredTrashEntries } from '../trash/service.js';
import { ServerStartup } from './http-server.js';

/**
 * Sets the DNS resolution order based on the command line arguments.
 * @param {import('../command-line.js').CommandLineArguments} cliArgs
 */
export function setDnsResolutionOrder(cliArgs) {
    try {
        if (cliArgs.dnsPreferIPv6) {
            dns.setDefaultResultOrder('ipv6first');
            console.log('Preferring IPv6 for DNS resolution');
        } else {
            dns.setDefaultResultOrder('ipv4first');
            console.log('Preferring IPv4 for DNS resolution');
        }
    } catch (error) {
        console.warn('Failed to set DNS resolution order. Possibly unsupported in this Node version.');
    }
}

/**
 * Creates lifecycle controllers preserving production startup and shutdown order.
 *
 * @param {object} options
 * @param {import('express').Express} options.app
 * @param {import('../command-line.js').CommandLineArguments} options.cliArgs
 * @param {string} [options.dataRoot]
 * @param {{ runWebpackCompiler: (opts?: { pruneCache?: boolean }) => Promise<void>, dispose: () => void }} options.webpackMiddleware
 * @param {Map<number, { id: number, method: string, path: string, startedAt: number }>} options.inFlightRequests
 * @param {() => void} options.apply404Middleware
 * @param {Record<string, any>} [options.deps]
 * @returns {{ preSetupTasks: () => Promise<void>, postSetupTasks: (result: import('./http-server.js').ServerStartupResult, serverStartup: ServerStartup) => Promise<void>, startServer: () => Promise<void>, exitProcess: () => Promise<void> }}
 */
export async function configureOutboundNetworking({
    cliArgs,
    getConfigValueFn = getConfigValue,
    getDockerPrivateRangesFn = getDockerPrivateRanges,
    hasSystemProxyResolverFn = hasSystemProxyResolver,
    createOsSystemProxyResolverFn = createOsSystemProxyResolver,
    validateSupportedProxyUrlFn = validateSupportedProxyUrl,
    initPrivateRequestFilterFn = initPrivateRequestFilter,
    initRequestProxyFn = initRequestProxy,
}) {
    const trimmedSystemProxyFile = String(cliArgs.systemProxyFile || '').trim();
    const trimmedSystemProxyUrl = String(cliArgs.systemProxyUrl || '').trim();
    const hasValidExplicitProxy = Boolean(
        cliArgs.requestProxyEnabled && validateSupportedProxyUrlFn(cliArgs.requestProxyUrl),
    );
    const hasValidStaticSystemProxy = Boolean(
        !cliArgs.requestProxyEnabled && !trimmedSystemProxyFile && validateSupportedProxyUrlFn(trimmedSystemProxyUrl),
    );
    const hasHostSystemProxy = !cliArgs.requestProxyEnabled && (hasSystemProxyResolverFn() || Boolean(trimmedSystemProxyFile));
    const shouldUseNativeOsProxy = !cliArgs.requestProxyEnabled && !trimmedSystemProxyUrl && !hasHostSystemProxy;
    const osSystemProxyResolver = shouldUseNativeOsProxy ? createOsSystemProxyResolverFn() : null;

    const requestFilterOptions = {
        listen: cliArgs.listen,
        userAccounts: !!getConfigValueFn('enableUserAccounts', false, 'boolean'),
        mode: getConfigValueFn('privateAddressWhitelist.mode', 'auto'),
        privateAddressWhitelist: getConfigValueFn('privateAddressWhitelist.allowedRanges', ['127.0.0.0/8', '::1/128']),
        dockerRanges: await getDockerPrivateRangesFn(),
        logBlocked: !!getConfigValueFn('privateAddressWhitelist.log.blockedRequests', true, 'boolean'),
        logAllowed: !!getConfigValueFn('privateAddressWhitelist.log.allowedRequests', false, 'boolean'),
        allowUnresolvedHosts: !!getConfigValueFn('privateAddressWhitelist.allowUnresolvedHosts', false, 'boolean'),
        enableKeepAlive: cliArgs.enableKeepAlive,
        requestProxyEnabled: Boolean(
            hasValidExplicitProxy || hasValidStaticSystemProxy,
        ),
    };
    const privateRequestFilterEnabled = initPrivateRequestFilterFn(requestFilterOptions);

    initRequestProxyFn({
        enabled: cliArgs.requestProxyEnabled,
        url: cliArgs.requestProxyUrl,
        bypass: cliArgs.requestProxyBypass,
        systemProxyFile: cliArgs.systemProxyFile,
        systemProxyUrl: cliArgs.systemProxyUrl,
        systemProxyBypass: cliArgs.systemProxyBypass,
        osSystemProxyResolver,
        enableKeepAlive: cliArgs.enableKeepAlive,
        privateRequestFilterEnabled,
    });
}

export function createServerLifecycle({
    app,
    cliArgs,
    dataRoot = cliArgs?.dataRoot ?? globalThis.DATA_ROOT,
    webpackMiddleware,
    inFlightRequests,
    apply404Middleware,
    deps = {},
}) {
    const resolvedDataRoot = dataRoot;
    const initUserStorageFn = deps.initUserStorage ?? initUserStorage;
    const setDnsResolutionOrderFn = deps.setDnsResolutionOrder ?? setDnsResolutionOrder;
    const ensurePublicDirectoriesExistFn = deps.ensurePublicDirectoriesExist ?? ensurePublicDirectoriesExist;
    const sweepStaleStagingFn = deps.sweepStaleStaging ?? sweepStaleStaging;
    const isReadOnlyFn = deps.isReadOnly ?? isReadOnly;
    const migrateUserDataFn = deps.migrateUserData ?? migrateUserData;
    const migrateSystemPromptsFn = deps.migrateSystemPrompts ?? migrateSystemPrompts;
    const migratePublicOverridesFn = deps.migratePublicOverrides ?? migratePublicOverrides;
    const verifySecuritySettingsFn = deps.verifySecuritySettings ?? verifySecuritySettings;
    const initStorageFn = deps.initStorage ?? initStorage;
    const getStorageEngineFn = deps.getStorageEngine ?? getStorageEngine;
    const getUserDirectoriesFn = deps.getUserDirectories ?? getUserDirectories;
    const getUserDirectoriesListFn = deps.getUserDirectoriesList ?? getUserDirectoriesList;
    const maybeFailFastFn = deps.maybeFailFast ?? maybeFailFast;
    const recoverTransientSessionsFn = deps.recoverTransientSessions ?? recoverTransientSessions;
    const sweepExpiredTrashEntriesFn = deps.sweepExpiredTrashEntries ?? sweepExpiredTrashEntries;
    const startTrashCleanupSchedulerFn = deps.startTrashCleanupScheduler ?? startTrashCleanupScheduler;
    const startRestoreUploadSessionSweeperFn = deps.startRestoreUploadSessionSweeper ?? startRestoreUploadSessionSweeper;
    const getVersionFn = deps.getVersion ?? getVersion;
    const getNativeBindingStatusFn = deps.getNativeBindingStatus ?? getNativeBindingStatus;
    const runStartupUpdateCheckFn = deps.runStartupUpdateCheck ?? runStartupUpdateCheck;
    const migrateGroupChatsMetadataFormatFn = deps.migrateGroupChatsMetadataFormat ?? migrateGroupChatsMetadataFormat;
    const checkForNewContentFn = deps.checkForNewContent ?? checkForNewContent;
    const migrateLegacyThemesForAllUsersFn = deps.migrateLegacyThemesForAllUsers ?? migrateLegacyThemesForAllUsers;
    const migrateFlatSecretsFn = deps.migrateFlatSecrets ?? migrateFlatSecrets;
    const cleanUploadsFn = deps.cleanUploads ?? cleanUploads;
    const migrateAccessLogFn = deps.migrateAccessLog ?? migrateAccessLog;
    const diskCacheImpl = deps.diskCache ?? diskCache;
    const settingsInitFn = deps.settingsInit ?? settingsInit;
    const flushSettingsBackupsFn = deps.flushSettingsBackups ?? flushSettingsBackups;
    const statsInitFn = deps.statsInit ?? statsInit;
    const statsOnExitFn = deps.statsOnExit ?? statsOnExit;
    const initializeAllUserMetadataFn = deps.initializeAllUserMetadata ?? initializeAllUserMetadata;
    const applyPendingSafeModeFn = deps.applyPendingSafeMode ?? applyPendingSafeMode;
    const loadPluginsFn = deps.loadPlugins ?? loadPlugins;
    const serverPluginsDirectory = deps.serverPluginsDirectory ?? SERVER_PLUGINS_DIRECTORY;
    const storageErrorHandlerImpl = deps.storageErrorHandler ?? storageErrorHandler;
    const managedLanListenerImpl = deps.managedLanListener ?? managedLanListener;
    const initPrivateRequestFilterFn = deps.initPrivateRequestFilter ?? initPrivateRequestFilter;
    const getDockerPrivateRangesFn = deps.getDockerPrivateRanges ?? getDockerPrivateRanges;
    const initRequestProxyFn = deps.initRequestProxy ?? initRequestProxy;
    const hasSystemProxyResolverFn = deps.hasSystemProxyResolver ?? hasSystemProxyResolver;
    const validateSupportedProxyUrlFn = deps.validateSupportedProxyUrl ?? validateSupportedProxyUrl;
    const createOsSystemProxyResolverFn = deps.createOsSystemProxyResolver ?? createOsSystemProxyResolver;
    const getConfigValueFn = deps.getConfigValue ?? getConfigValue;
    const setWindowTitleFn = deps.setWindowTitle ?? setWindowTitle;
    const ServerStartupImpl = deps.ServerStartup ?? ServerStartup;
    const startSyncServiceFn = deps.startSyncService ?? startSyncService;
    const installHostWakeupListenerFn = deps.installHostWakeupListener ?? installHostWakeupListener;
    const createDeliveryServerFn = deps.createDeliveryServer ?? createDeliveryServer;
    const attachAiPageBridgeServerFn = deps.attachAiPageBridgeServer ?? attachAiPageBridgeServer;
    const aiPageBridgeHub = deps.aiPageBridgeHub ?? defaultAiPageBridgeHub;
    const aiServiceImpl = deps.aiService ?? null;
    const cleanupStaleScratchDirsFn = deps.cleanupStaleScratchDirs ?? cleanupStaleScratchDirs;
    const verifyWsTicketFn = deps.verifyWsTicket ?? verifyWsTicket;
    const maybeLaunchBrowserFn = deps.maybeLaunchBrowser ?? maybeLaunchBrowser;
    const getAccessLogPathFn = deps.getAccessLogPath ?? getAccessLogPath;
    const setupLogLevelFn = deps.setupLogLevel ?? setupLogLevel;
    const installLogCaptureFn = deps.installLogCapture ?? installLogCapture;
    const serverEventsImpl = deps.serverEvents ?? serverEvents;
    const processRef = deps.processRef ?? process;
    const exit = deps.exit ?? ((code) => process.exit(code));

    let stopTrashCleanupScheduler = null;
    let stopRestoreUploadSessionSweeper = null;
    let cleanupPlugins = null;
    let consoleTitle = processRef.title;
    let isExiting = false;

    async function exitProcess() {
        if (isExiting) return;
        isExiting = true;
        try {
            const outcomes = await Promise.allSettled((await getUserDirectoriesListFn()).map(directories => flushSettingsBackupsFn(directories.root)));
            const failures = outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason);
            if (failures.length) throw new globalThis.AggregateError(failures, 'Settings backup shutdown failed');
        } catch (error) {
            console.error('Could not drain settings backups before shutdown:', error);
            processRef.exitCode = 1;
        }
        await statsOnExitFn();
        if (typeof cleanupPlugins === 'function') {
            try {
                await cleanupPlugins();
            } catch (error) {
                console.error('Failed to clean up server plugins before shutdown:', error);
            }
        }
        try {
            await managedLanListenerImpl.dispose();
        } catch (error) {
            console.error('Failed to stop managed LAN protocol listener before shutdown:', error);
        }
        if (typeof stopTrashCleanupScheduler === 'function') {
            stopTrashCleanupScheduler();
            stopTrashCleanupScheduler = null;
        }
        if (typeof stopRestoreUploadSessionSweeper === 'function') {
            stopRestoreUploadSessionSweeper();
            stopRestoreUploadSessionSweeper = null;
        }
        webpackMiddleware.dispose();
        diskCacheImpl.dispose();
        if (aiServiceImpl) {
            aiServiceImpl.dispose?.();
        } else {
            disposeDefaultAiService();
        }
        setWindowTitleFn(consoleTitle);
        exit();
    }

    /**
     * Tasks that need to be run before the server starts listening.
     * @returns {Promise<void>}
     */
    async function preSetupTasks() {
        const version = await getVersionFn();

        // Print formatted header
        console.log();
        console.log(`Luker ${version.lukerVersion}`);
        if (version.gitBranch && version.commitDate) {
            const date = new Date(version.commitDate);
            const localDate = date.toLocaleString('en-US', { timeZoneName: 'short' });
            console.log(`Running '${version.gitBranch}' (${version.gitRevision}) - ${localDate}`);
        }
        console.log();
        const nativeCoreNotice = formatNativeCoreStartupNotice(getNativeBindingStatusFn());
        if (nativeCoreNotice.level === 'info') {
            console.info(color.green('[Native Core]'), nativeCoreNotice.message);
        } else {
            console.warn(color.yellow('[Native Core]'), nativeCoreNotice.message);
        }
        if (!HAS_WASM) {
            console.log(color.yellow('Runtime: WebAssembly unavailable (JITless). Local inference, AVIF/WebP images, and non-OpenAI exact tokenization are degraded.'));
        }
        try {
            cleanupStaleScratchDirsFn();
        } catch (error) {
            console.warn('Failed to clean up stale AI scratch directories:', error);
        }

        // Configure private request filter and outbound proxy before any startup
        // network traffic (startup update checks, plugin auto-updates, etc.).
        await configureOutboundNetworking({
            cliArgs,
            getConfigValueFn,
            getDockerPrivateRangesFn,
            hasSystemProxyResolverFn,
            createOsSystemProxyResolverFn,
            validateSupportedProxyUrlFn,
            initPrivateRequestFilterFn,
            initRequestProxyFn,
        });

        if (version.gitManageable) {
            runStartupUpdateCheckFn(version).catch((err) => {
                console.warn('Startup update check failed:', err?.message || err);
            });
        }

        const directories = await getUserDirectoriesListFn();

        // Schema migrations must complete before downstream readers run, because
        // diskCache.verify / initializeAllUserMetadata / settingsInit / statsInit
        // all consume whatever shape these migrations leave behind.
        await migrateGroupChatsMetadataFormatFn(directories);

        // Content seeding can add new characters/worlds; finish before the
        // metadata/cache stages scan those directories.
        await checkForNewContentFn(directories);
        await migrateLegacyThemesForAllUsersFn(directories);

        migrateFlatSecretsFn(directories);
        cleanUploadsFn();
        migrateAccessLogFn();

        // IO-bound, mutually-independent: each touches disjoint state
        // (diskCache -> character PNGs, settingsInit -> settings backups,
        // statsInit -> stats DB, initializeAllUserMetadata -> avatar metadata).
        await Promise.all([
            diskCacheImpl.verify(directories),
            settingsInitFn(),
            statsInitFn(),
            initializeAllUserMetadataFn(directories),
        ]);

        // If the native launcher's boot watchdog left a sentinel (i.e. the
        // previous launch never produced a successful /api/ping), expand each
        // user's `disabledExtensions` to cover every third-party extension on
        // disk before any client connects. Re-enabling happens one-by-one from
        // the regular extensions UI.
        try {
            await applyPendingSafeModeFn(resolvedDataRoot);
        } catch (err) {
            console.warn('safe-mode: failed to apply pending sentinel', err?.message || err);
        }

        cleanupPlugins = await loadPluginsFn(app, serverPluginsDirectory);

        // Storage-layer typed errors (StorageReadOnlyError / ConflictError /
        // NotFoundError) thrown or forwarded by any of the routers above (both
        // built-in endpoints and server plugins) are mapped to clean HTTP
        // responses here. Reposition the single handler mounted by
        // `createServerApp` so it sits AFTER `loadPlugins(...)` and BEFORE
        // `apply404Middleware` without double-mounting.
        const routerStack = app?._router?.stack;
        if (Array.isArray(routerStack)) {
            for (let i = routerStack.length - 1; i >= 0; i--) {
                if (routerStack[i]?.handle === storageErrorHandler || routerStack[i]?.handle === storageErrorHandlerImpl) {
                    routerStack.splice(i, 1);
                }
            }
        }
        app.use(storageErrorHandlerImpl);

        consoleTitle = processRef.title;

        // Set up event listeners for a graceful shutdown
        processRef.on('SIGINT', exitProcess);
        processRef.on('SIGTERM', exitProcess);
        processRef.on('uncaughtException', (err) => {
            console.error('Uncaught exception:', err);
            exitProcess();
        });
        // Express 4 does not forward async route handler rejections to
        // `next(err)`, so any unhandled rejection inside an `async` route would,
        // by Node defaults, transition to `uncaughtException` and tear the
        // process down. Log them and keep the server alive instead — a single
        // failing request should never take the whole server with it.
        processRef.on('unhandledRejection', (reason) => {
            console.error('Unhandled promise rejection:', reason);
        });
        // Make every process exit auditable: a silent crash with no stderr
        // output is otherwise indistinguishable from a clean shutdown. The
        // exit-hook writes straight to stderr.fd because the console wrapper
        // may already be torn down at that point, and it dumps any in-flight
        // requests so the offending endpoint is identifiable.
        processRef.on('beforeExit', (code) => {
            console.warn('Process beforeExit', { code, intentionalShutdown: isExiting });
        });
        processRef.on('exit', (code) => {
            try {
                const lines = [`Process exit code=${code} intentionalShutdown=${isExiting}`];
                if (inFlightRequests?.size > 0) {
                    lines.push(`  in-flight requests (${inFlightRequests.size}):`);
                    for (const r of inFlightRequests.values()) {
                        lines.push(`    - ${r.method} ${r.path} (${Date.now() - r.startedAt}ms)`);
                    }
                }
                processRef.stderr.write(lines.join('\n') + '\n');
            } catch { /* ignore */ }
        });

        // Wait for frontend libs to compile
        await webpackMiddleware.runWebpackCompiler({ pruneCache: true });
    }

    /**
     * Tasks that need to be run after the server starts listening.
     * @param {import('./http-server.js').ServerStartupResult} result The result of the server startup
     * @param {ServerStartup} serverStartup The ServerStartup instance managing bound HTTP/HTTPS servers
     * @returns {Promise<void>}
     */
    async function postSetupTasks(result, serverStartup) {
        startSyncServiceFn().catch(error => console.error('[sync] scheduler start failed', error));

        const recoverServerListeners = async () => {
            await serverStartup.ensureListening();
            await managedLanListenerImpl.ensureListening();
        };

        installHostWakeupListenerFn({
            onResume: recoverServerListeners,
        });

        // Mount the WS delivery layer. Every /api/ws-delivery upgrade must
        // carry a single-use ticket via `Sec-WebSocket-Protocol:
        // luker-ws-ticket.<ticket>`. Tickets are minted on
        // `POST /api/ws-ticket` (see wsTicketRouter mount in private-endpoints.js)
        // which is gated by the full HTTP middleware stack — Basic Auth,
        // cookieSession, setUserData, requireLogin, CSRF — so the WS channel
        // is trusted the moment the upgrade completes.
        if (result.servers && result.servers.length > 0) {
            for (const server of result.servers) {
                createDeliveryServerFn({
                    httpServer: server,
                    verifyTicket: verifyWsTicketFn,
                    onKernelSocketShutdown: recoverServerListeners,
                });
                attachAiPageBridgeServerFn({
                    httpServer: server,
                    verifyTicket: verifyWsTicketFn,
                    hub: aiPageBridgeHub,
                });
            }
        }

        const browserLaunchHostname = await cliArgs.getBrowserLaunchHostname(result);
        const browserLaunchUrl = cliArgs.getBrowserLaunchUrl(browserLaunchHostname);
        const browserLaunchApp = String(getConfigValueFn('browserLaunch.browser', 'default') ?? '');

        await maybeLaunchBrowserFn({
            enabled: cliArgs.browserLaunchEnabled,
            url: browserLaunchUrl,
            browser: browserLaunchApp,
        });

        if (cliArgs.heartbeatInterval > 0) {
            // Convert seconds to milliseconds for the timer
            const intervalMs = cliArgs.heartbeatInterval * 1000;
            const heartbeatPath = path.join(resolvedDataRoot, 'heartbeat.json');

            console.log(`Heartbeat enabled. Updating ${color.green(heartbeatPath)} every ${cliArgs.heartbeatInterval} seconds`);

            const writeHeartbeat = () => {
                try {
                    writeFileAtomicSync(heartbeatPath, JSON.stringify({ timestamp: Date.now() }), 'utf8');
                } catch (err) {
                    console.error(`Failed to write heartbeat file at ${color.green(heartbeatPath)}:`, err.message);
                }
            };

            // Write immediately
            writeHeartbeat();

            // Loop using the converted milliseconds
            setInterval(writeHeartbeat, intervalMs).unref();
        }

        setWindowTitleFn('Luker WebServer');

        let logListen = 'Luker is listening on';

        if (result.useIPv6 && !result.v6Failed) {
            logListen += color.green(
                ' IPv6: ' + cliArgs.getIPv6ListenUrl().host,
            );
        }

        if (result.useIPv4 && !result.v4Failed) {
            logListen += color.green(
                ' IPv4: ' + cliArgs.getIPv4ListenUrl().host,
            );
        }

        const goToLog = `Go to: ${color.blue(browserLaunchUrl)} to open Luker`;
        const plainGoToLog = removeColorFormatting(goToLog);

        console.log(logListen);
        if (cliArgs.listen) {
            console.log();
            console.log('To limit connections to internal localhost only ([::1] or 127.0.0.1), change the setting in config.yaml to "listen: false".');
            console.log('Check the "access.log" file in the data directory to inspect incoming connections:', color.green(getAccessLogPathFn()));
        }
        console.log('\n' + getSeparator(plainGoToLog.length) + '\n');
        console.log(goToLog);
        console.log('\n' + getSeparator(plainGoToLog.length) + '\n');

        setupLogLevelFn();
        installLogCaptureFn();
        serverEventsImpl.emit(EVENT_NAMES.SERVER_STARTED, { url: browserLaunchUrl });
    }

    /**
     * Executes the full server startup chain without swallowing fatal errors.
     * @returns {Promise<void>}
     */
    function startServer() {
        // Keep the event loop referenced until HTTP listeners bind (or startup
        // rejects) so asynchronous startup work that does not hold an active
        // loop handle (such as streaming WebAssembly compilation) cannot exit
        // the process prematurely with code 0.
        const startupKeepAlive = setInterval(() => {}, 2147483647);
        const releaseKeepAlive = () => clearInterval(startupKeepAlive);

        let startupPromise;
        try {
            // User storage module needs to be initialized before starting the server
            startupPromise = initUserStorageFn(resolvedDataRoot);
        } catch (error) {
            releaseKeepAlive();
            throw error;
        }

        return startupPromise
            .then(() => setDnsResolutionOrderFn(cliArgs))
            .then(ensurePublicDirectoriesExistFn)
            .then(async () => {
                if (!isReadOnlyFn()) {
                    await sweepStaleStagingFn(deps.globalExtensionsDirectory ?? PUBLIC_DIRECTORIES.globalExtensions);
                }
            })
            .then(migrateUserDataFn)
            .then(migrateSystemPromptsFn)
            .then(migratePublicOverridesFn)
            .then(verifySecuritySettingsFn)
            .then(() => initStorageFn({
                mode: getConfigValueFn('storage.mode', 'fs'),
                directoriesByHandle: getUserDirectoriesFn,
                mysql: getConfigValueFn('storage.mysql', null),
                postgres: getConfigValueFn('storage.postgres', null),
                acquireTimeoutMs: getConfigValueFn('storage.acquireTimeoutMs', 30000),
                retries: { transient: getConfigValueFn('storage.retries.transient', 3) },
            }))
            // Optional crash-on-boot: when storage.failFast=true, ping the engine
            // once and exit(1) on failure so the server doesn't accept traffic on a
            // broken storage stack. Default is false (lazy connect).
            .then(() => maybeFailFastFn(getStorageEngineFn(), getConfigValueFn('storage.failFast', false)))
            .then(async () => recoverTransientSessionsFn(await getUserDirectoriesListFn()))
            .then(async () => {
                try {
                    const counts = await sweepExpiredTrashEntriesFn(resolvedDataRoot);
                    if (counts.removed > 0) {
                        console.info(`[trash] swept ${counts.removed}/${counts.scanned} expired trash entries`);
                    }
                } catch (err) {
                    console.warn('[trash] startup sweep failed (non-fatal):', err?.message || err);
                }
                stopTrashCleanupScheduler = startTrashCleanupSchedulerFn(resolvedDataRoot);
                stopRestoreUploadSessionSweeper = startRestoreUploadSessionSweeperFn(
                    path.join(resolvedDataRoot, UPLOADS_DIRECTORY),
                );
            })
            // Cross-mode restore scratch sweep — best-effort, runs in the background
            // so a slow disk doesn't block server start. Removes _xrestore_<id>
            // dirs under <dataRoot>/_storage-migrations/ older than 24h (left over
            // when a previous cross-mode restore was SIGKILL'd mid-run).
            .then(() => {
                const runGcScratch = deps.gcScratch
                    ? () => deps.gcScratch({ dataRoot: resolvedDataRoot, maxAgeMs: 24 * 3600 * 1000 })
                    : () => import('../storage/migration/gc-scratch.js')
                        .then(({ gcScratch }) => gcScratch({
                            dataRoot: resolvedDataRoot,
                            maxAgeMs: 24 * 3600 * 1000,
                        }));
                runGcScratch()
                    .then((counts) => {
                        if (counts.scanned > 0) {
                            console.info(`[gc-scratch] swept ${counts.removed}/${counts.scanned} stale scratch dirs (kept ${counts.kept}, errors ${counts.errors})`);
                        }
                    })
                    .catch((err) => {
                        console.warn('[gc-scratch] sweep failed (non-fatal):', err?.message || err);
                    });
            })
            .then(preSetupTasks)
            .then(apply404Middleware)
            .then(async () => {
                const serverStartup = new ServerStartupImpl(app, cliArgs);
                const result = await serverStartup.start();
                return postSetupTasks(result, serverStartup);
            })
            .finally(releaseKeepAlive);
    }

    return {
        preSetupTasks,
        postSetupTasks,
        startServer,
        exitProcess,
    };
}
