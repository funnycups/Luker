#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups
//
// storage-migrate — headless CLI front-end for MigrationRunner.
//
// Use this when you need to copy a user's per-handle state between any pair
// of storage engines (fs / sqlite / mysql / postgres) without going through
// the admin web UI — e.g. on a headless container, during automated
// provisioning, or to perform a dry-run audit of source data before
// swapping backends.
//
// The script does NOT mutate config.yaml. After a successful migration the
// operator edits `storage.mode` and restarts the server so the live engine
// picks up the new backend.

import fs from 'node:fs';
import process from 'node:process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { serverDirectory } from '../src/server-directory.js';

// ---------------------------------------------------------------------------
// Argument parsing — kept import-free + side-effect-free so `--help`, missing
// args, etc. exit immediately without dragging in node-persist, config.yaml,
// better-sqlite3 native bindings, or anything else from the server modules.
// The CLI test suite leans on this: it spawns the script with various arg
// combinations and asserts on exit codes / stderr.
// ---------------------------------------------------------------------------

function parseArgs(argv) {
    const args = {
        from: null,
        to: null,
        handle: null,
        configPath: null,
        dryRun: false,
        help: false,
        mysqlUrl: null,
        mysqlPoolSize: null,
        postgresUrl: null,
        postgresPoolSize: null,
        fromZip: null,
        mode: null,
        globalExtensionsPath: null,
        includeGlobalExtensions: false,
    };
    const readValue = (flag, inlineValue, index) => {
        if (inlineValue !== undefined) {
            return { value: inlineValue, nextIndex: index };
        }
        const nextArg = argv[index + 1];
        if (nextArg === undefined || nextArg.startsWith('-')) {
            throw new Error(`Missing value for ${flag}`);
        }
        return { value: nextArg, nextIndex: index + 1 };
    };
    for (let i = 2; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            args.help = true;
            continue;
        }
        if (arg === '--dry-run') {
            args.dryRun = true;
            continue;
        }
        if (arg === '--include-global-extensions') {
            args.includeGlobalExtensions = true;
            continue;
        }
        const eqIndex = arg.indexOf('=');
        const flag = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
        const inlineValue = eqIndex >= 0 ? arg.slice(eqIndex + 1) : undefined;
        if (flag === '--from') {
            const parsed = readValue('--from', inlineValue, i);
            i = parsed.nextIndex;
            args.from = parsed.value;
        } else if (flag === '--to') {
            const parsed = readValue('--to', inlineValue, i);
            i = parsed.nextIndex;
            args.to = parsed.value;
        } else if (flag === '--handle') {
            const parsed = readValue('--handle', inlineValue, i);
            i = parsed.nextIndex;
            args.handle = parsed.value;
        } else if (flag === '--configPath') {
            const parsed = readValue('--configPath', inlineValue, i);
            i = parsed.nextIndex;
            args.configPath = parsed.value;
        } else if (flag === '--mysql-url') {
            const parsed = readValue('--mysql-url', inlineValue, i);
            i = parsed.nextIndex;
            args.mysqlUrl = parsed.value;
        } else if (flag === '--mysql-pool-size') {
            const parsed = readValue('--mysql-pool-size', inlineValue, i);
            i = parsed.nextIndex;
            args.mysqlPoolSize = Number(parsed.value);
        } else if (flag === '--postgres-url') {
            const parsed = readValue('--postgres-url', inlineValue, i);
            i = parsed.nextIndex;
            args.postgresUrl = parsed.value;
        } else if (flag === '--postgres-pool-size') {
            const parsed = readValue('--postgres-pool-size', inlineValue, i);
            i = parsed.nextIndex;
            args.postgresPoolSize = Number(parsed.value);
        } else if (flag === '--from-zip') {
            const parsed = readValue('--from-zip', inlineValue, i);
            i = parsed.nextIndex;
            args.fromZip = parsed.value;
        } else if (flag === '--mode') {
            const parsed = readValue('--mode', inlineValue, i);
            i = parsed.nextIndex;
            args.mode = parsed.value;
        } else if (flag === '--globalExtensionsPath') {
            const parsed = readValue('--globalExtensionsPath', inlineValue, i);
            i = parsed.nextIndex;
            args.globalExtensionsPath = parsed.value;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    return args;
}

function printHelp() {
    console.log(`storage-migrate — migrate Luker user data between storage backends

Usage:
  node scripts/storage-migrate.js --from <mode> --to <mode> [options]

Modes:
  fs                     Per-user JSON/JSONL files on disk
  sqlite                 Per-user better-sqlite3 database
  mysql                  Shared MySQL 8.0+ database keyed by handle
  postgres               Shared PostgreSQL 14+ database keyed by handle

Options:
  --from <mode>          Source engine (required)
  --to <mode>            Destination engine (required)
  --configPath <path>    Path to config.yaml (default: <repo>/config.yaml)
  --handle <handle>      Migrate only a specific user handle (default: all users)
  --dry-run              Enumerate + verify source data without writing destination or taking a backup
  --mysql-url <url>      MySQL connection string (required if --from=mysql or --to=mysql,
                         unless storage.mysql.url is already set in config.yaml)
  --mysql-pool-size <n>  MySQL pool size (default: storage.mysql.poolSize or 10)
  --postgres-url <url>   PostgreSQL connection string (same rule as --mysql-url)
  --postgres-pool-size <n> PostgreSQL pool size (default: storage.postgres.poolSize or 10)
  --from-zip <path>      Cross-mode restore: ingest a backup ZIP into the live storage
                         engine (declared in config.yaml). Source engine is read from
                         the ZIP's _engine_meta.json. When the source is mysql/postgres,
                         also pass --mysql-url / --postgres-url for the scratch DB.
  --mode <merge|overwrite> Restore mode for --from-zip (default: overwrite, which takes
                         a snapshot before restore so a failure can roll back).
  --handle <handle>      Target handle for --from-zip (default: source handle from ZIP)
  --include-global-extensions
                         Also restore host-wide global third-party extensions from the ZIP
                         into globalExtensionsPath (off by default, matching the web UI).
  --globalExtensionsPath <path>
                         Override globalExtensionsPath from config.yaml when restoring
                         global extensions with --from-zip --include-global-extensions.
  --help, -h             Show this message

Examples:
  node scripts/storage-migrate.js --from fs --to sqlite
  node scripts/storage-migrate.js --from sqlite --to fs --handle alice --dry-run
  node scripts/storage-migrate.js --from fs --to mysql --mysql-url mysql://luker:pw@db:3306/luker
  node scripts/storage-migrate.js --from-zip ./backup.zip --handle alice
  node scripts/storage-migrate.js --from-zip ./mysql-backup.zip --handle alice \\
      --mysql-url mysql://luker:pw@scratch:3306/luker_scratch

Behavior:
  Backup of each user's source state is written to <dataRoot>/_storage-migrations/<timestamp>-<handle>/
  before any destination writes. Backups are never deleted automatically.

  This script does NOT swap the active storage.mode in config.yaml. After a successful migration,
  edit your config.yaml and restart the server to use the new backend.
`);
}

const VALID_MODES = ['fs', 'sqlite', 'mysql', 'postgres'];

function validateArgs(args) {
    // Validation order matters: --help short-circuits everything else (already
    // handled by the caller); after that we surface the most operator-useful
    // hint per call rather than dumping every problem at once.

    // --from-zip is a separate mode: ingest a ZIP into the live engine
    // (declared in config.yaml). It does NOT require --from/--to but does
    // require either --handle or the ZIP to carry a source handle in meta.
    if (args.fromZip) {
        if (args.from || args.to) {
            return { ok: false, message: '--from-zip is mutually exclusive with --from / --to.' };
        }
        if (args.dryRun) {
            return { ok: false, message: '--dry-run is not supported for --from-zip.' };
        }
        if (args.mode && args.mode !== 'merge' && args.mode !== 'overwrite') {
            return { ok: false, message: '--mode must be merge or overwrite.' };
        }
        return { ok: true };
    }

    if (!args.from || !args.to) {
        return { ok: false, message: 'Both --from and --to are required (or use --from-zip).' };
    }
    if (!VALID_MODES.includes(args.from) || !VALID_MODES.includes(args.to)) {
        return {
            ok: false,
            message: `--from and --to must be one of: ${VALID_MODES.join(', ')} (got --from=${args.from} --to=${args.to})`,
        };
    }
    if (args.from === args.to) {
        return { ok: false, message: '--from and --to must differ.' };
    }
    if (args.mysqlPoolSize !== null && !Number.isFinite(args.mysqlPoolSize)) {
        return { ok: false, message: '--mysql-pool-size must be a number.' };
    }
    if (args.postgresPoolSize !== null && !Number.isFinite(args.postgresPoolSize)) {
        return { ok: false, message: '--postgres-pool-size must be a number.' };
    }
    return { ok: true };
}

// ---------------------------------------------------------------------------
// Bootstrap helpers — invoked only after arg validation passes.
// ---------------------------------------------------------------------------

async function bootstrap({ configPath: configPathArg = null, globalExtensionsPath: globalExtensionsPathArg = null, dryRun = false } = {}) {
    const resolvedConfigPath = configPathArg
        ? path.resolve(configPathArg)
        : path.resolve(serverDirectory, 'config.yaml');
    if (!fs.existsSync(resolvedConfigPath) || !fs.statSync(resolvedConfigPath).isFile()) {
        console.error(`Config file not found: ${resolvedConfigPath}`);
        process.exit(2);
    }

    const { setConfigFilePath, getConfigValue } = await import('../src/util.js');
    setConfigFilePath(resolvedConfigPath);

    const configDir = path.dirname(resolvedConfigPath);
    const rawDataRoot = getConfigValue('dataRoot', './data');
    const dataRoot = path.resolve(configDir, rawDataRoot);
    globalThis.DATA_ROOT = dataRoot;

    const { setGlobalExtensionsDirectory } = await import('../src/constants.js');
    if (globalExtensionsPathArg) {
        setGlobalExtensionsDirectory(path.resolve(globalExtensionsPathArg));
    } else {
        const configuredGlobalExtensionsPath = getConfigValue('globalExtensionsPath', null);
        if (typeof configuredGlobalExtensionsPath === 'string' && configuredGlobalExtensionsPath.trim()) {
            setGlobalExtensionsDirectory(path.resolve(configDir, configuredGlobalExtensionsPath));
        }
    }

    const { initUserStorage, getAllUserHandles, getUserDirectories } = await import('../src/users.js');
    if (dryRun) {
        if (!fs.existsSync(dataRoot) || !fs.statSync(dataRoot).isDirectory()) {
            console.error(`Data root directory not found: ${dataRoot}`);
            process.exit(2);
        }
        const storageDir = path.join(dataRoot, '_storage');
        if (fs.existsSync(storageDir) && fs.statSync(storageDir).isDirectory()) {
            const storage = (await import('node-persist')).default;
            await storage.init({
                dir: storageDir,
                ttl: false,
                expiredInterval: 0,
            });
            return { dataRoot, getAllUserHandles, getUserDirectories, getConfigValue };
        }
        return {
            dataRoot,
            getAllUserHandles: async () => [],
            getUserDirectories,
            getConfigValue,
        };
    }

    await initUserStorage(dataRoot);
    return { dataRoot, getAllUserHandles, getUserDirectories, getConfigValue };
}

async function buildEnginesAndRepos({ fromMode, toMode, getUserDirectories, dbConfigs }) {
    const { FsEngine } = await import('../src/storage/engines/fs-engine.js');
    const { SqliteEngine } = await import('../src/storage/engines/sqlite-engine.js');
    const { MysqlEngine } = await import('../src/storage/engines/mysql-engine.js');
    const { PgEngine } = await import('../src/storage/engines/postgres-engine.js');
    const { ChatRepo } = await import('../src/storage/repositories/chat-repo.js');
    const { SettingsRepo } = await import('../src/storage/repositories/settings-repo.js');
    const { PresetRepo } = await import('../src/storage/repositories/preset-repo.js');
    const { WorldInfoRepo } = await import('../src/storage/repositories/world-info-repo.js');
    const { NamedDocRepo } = await import('../src/storage/repositories/named-doc-repo.js');
    const { GroupRepo } = await import('../src/storage/repositories/group-repo.js');
    const { StatsRepo } = await import('../src/storage/repositories/stats-repo.js');

    function buildEngine(mode) {
        if (mode === 'fs') return new FsEngine({ directoriesByHandle: getUserDirectories });
        if (mode === 'sqlite') return new SqliteEngine({ directoriesByHandle: getUserDirectories });
        if (mode === 'mysql') return new MysqlEngine(dbConfigs.mysql);
        if (mode === 'postgres') return new PgEngine(dbConfigs.postgres);
        throw new Error(`unknown engine mode: ${mode}`);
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

    const sourceEngine = buildEngine(fromMode);
    const destEngine = buildEngine(toMode);
    return {
        sourceEngine,
        destEngine,
        sourceRepos: buildRepos(sourceEngine),
        destRepos: buildRepos(destEngine),
    };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
    let args;
    try {
        args = parseArgs(process.argv);
    } catch (err) {
        console.error(`Argument error: ${err.message}\n`);
        printHelp();
        process.exit(2);
    }

    if (args.help) {
        printHelp();
        process.exit(0);
    }

    const v = validateArgs(args);
    if (!v.ok) {
        console.error(v.message);
        console.error('');
        printHelp();
        process.exit(2);
    }

    // From here on we need a real config + data root + node-persist.
    const { dataRoot, getAllUserHandles, getUserDirectories, getConfigValue } = await bootstrap({
        configPath: args.configPath,
        globalExtensionsPath: args.globalExtensionsPath,
        dryRun: args.dryRun,
    });

    // Branch: --from-zip uses the cross-mode-restore orchestrator instead of
    // the live-engine MigrationRunner path. The destination engine is the
    // live one (from config.yaml's storage.mode); the source engine kind is
    // read from the ZIP's _engine_meta.json.
    if (args.fromZip) {
        await runFromZip({ args, dataRoot, getAllUserHandles, getUserDirectories });
        return;
    }

    // Resolve mysql/postgres credentials: CLI flag wins, fall back to config.yaml.
    function resolveDbConfig(mode, urlFlag, poolSizeFlag) {
        if (urlFlag) {
            return { url: urlFlag, poolSize: poolSizeFlag ?? undefined };
        }
        const fromConfig = getConfigValue(`storage.${mode}`, null);
        if (fromConfig && typeof fromConfig.url === 'string' && fromConfig.url) {
            return {
                url: fromConfig.url,
                poolSize: poolSizeFlag ?? (Number.isFinite(fromConfig.poolSize) ? fromConfig.poolSize : undefined),
            };
        }
        return null;
    }

    const dbConfigs = { mysql: null, postgres: null };
    const dbModesInUse = new Set([args.from, args.to].filter(m => m === 'mysql' || m === 'postgres'));
    if (dbModesInUse.has('mysql')) {
        dbConfigs.mysql = resolveDbConfig('mysql', args.mysqlUrl, args.mysqlPoolSize);
        if (!dbConfigs.mysql) {
            console.error('mode=mysql requires --mysql-url or storage.mysql.url in config.yaml');
            process.exit(2);
        }
    }
    if (dbModesInUse.has('postgres')) {
        dbConfigs.postgres = resolveDbConfig('postgres', args.postgresUrl, args.postgresPoolSize);
        if (!dbConfigs.postgres) {
            console.error('mode=postgres requires --postgres-url or storage.postgres.url in config.yaml');
            process.exit(2);
        }
    }

    const allHandles = await getAllUserHandles();
    if (args.handle && !allHandles.includes(args.handle)) {
        console.error(`Handle "${args.handle}" not found. Known handles: ${allHandles.join(', ') || '(none)'}`);
        process.exit(2);
    }
    const handles = args.handle ? [args.handle] : allHandles;

    if (handles.length === 0) {
        console.log('No users found. Nothing to migrate.');
        process.exit(0);
    }

    const { sourceEngine, destEngine, sourceRepos, destRepos } = await buildEnginesAndRepos({
        fromMode: args.from,
        toMode: args.to,
        getUserDirectories,
        dbConfigs,
    });

    const { MigrationRunner } = await import('../src/storage/migration/runner.js');
    const { acquireMigrationLock, releaseMigrationLock, makeHolderId, startHeartbeat, stopHeartbeat } = await import('../src/storage/migration/lock.js');
    const backupRoot = path.join(dataRoot, '_storage-migrations');
    const runner = new MigrationRunner({
        sourceRepos,
        sourceEngine,
        destRepos,
        snapshotPaths: {
            dataRoot,
            backupRoot,
            getUserRoot: (h) => getUserDirectories(h).root,
        },
        dryRun: args.dryRun,
    });

    // Cross-process lock (spec §C item 6): refuse to run if the admin route
    // (or another CLI invocation) is already migrating this dataRoot. Mirrors
    // the admin route's acquire/finally pattern so the two entry points
    // genuinely interlock — without this the CLI could happily race a live
    // admin migration on the same data root.
    const lockHolderId = makeHolderId();
    try {
        await acquireMigrationLock({ dataRoot, holderId: lockHolderId });
    } catch (lockErr) {
        console.error(`Cannot acquire migration lock: ${lockErr?.message || String(lockErr)}`);
        console.error('');
        console.error('Another migration is already running against this dataRoot. Wait for it to finish,');
        console.error(`or if you believe the lock is stale, inspect/remove ${path.join(dataRoot, '_migration.lock')}.`);
        // Best-effort close so we don't leak DB pool sockets on the exit.
        if (sourceEngine.close) { try { await sourceEngine.close(); } catch { /* best-effort */ } }
        if (destEngine.close) { try { await destEngine.close(); } catch { /* best-effort */ } }
        process.exit(2);
    }

    console.log(`Migration: ${args.from} -> ${args.to}${args.dryRun ? ' (dry run)' : ''}`);
    console.log(`Users: ${handles.join(', ')}`);
    console.log(`Backup root: ${backupRoot}`);
    console.log('');

    // VARCHAR(128) preflight: MySQL and Postgres truncate or raise mid-copy
    // when a name doesn't fit. Surface the conflict up front so the operator
    // can rename in the live app before the migration begins writing.
    if (args.to === 'mysql' || args.to === 'postgres') {
        const { preflightNameLengths, formatPreflightOffenders } = await import('../src/storage/migration/preflight.js');
        const { PRESET_FOLDER_BY_API_ID } = await import('../src/storage/repositories/preset-repo.js');
        const { BUCKET_TO_DIR } = await import('../src/storage/repositories/named-doc-repo.js');
        const preflight = await preflightNameLengths({
            dstMode: args.to,
            sourceRepos,
            handles,
            namedDocBuckets: Object.keys(BUCKET_TO_DIR),
            presetApiIds: Object.keys(PRESET_FOLDER_BY_API_ID),
        });
        if (!preflight.ok) {
            console.error(formatPreflightOffenders(preflight.offenders));
            if (sourceEngine.close) {
                try { await sourceEngine.close(); } catch (closeErr) { console.warn(`Failed to close source engine: ${closeErr?.message || closeErr}`); }
            }
            if (destEngine.close) {
                try { await destEngine.close(); } catch (closeErr) { console.warn(`Failed to close destination engine: ${closeErr?.message || closeErr}`); }
            }
            await releaseMigrationLock({ dataRoot, holderId: lockHolderId }).catch((unlockErr) => {
                console.warn(`Failed to release migration lock: ${unlockErr?.message || unlockErr}`);
            });
            process.exit(2);
        }
    }

    // Heartbeat (spec §4.5): the CLI is the long-running entry point — a
    // multi-user dataRoot migration will routinely exceed the 60s default
    // TTL. Without a refresh loop the lock would expire mid-run and an
    // admin route invocation could evict us. Armed after a successful
    // acquire so we never start a timer for a 409-path; torn down in the
    // matching `finally` below before release.
    const heartbeat = startHeartbeat({ dataRoot, holderId: lockHolderId });

    let okCount = 0;
    let failCount = 0;
    try {
        const result = await runMigration({
            runner,
            handles,
        });
        okCount = result.okCount;
        failCount = result.failCount;
    } finally {
        // Release the lock before the NEXT STEPS message so a follow-up
        // `storage-migrate` invocation (e.g. operator re-runs to mop up a
        // failed user) isn't blocked while we're still printing.
        //
        // Stop the heartbeat first so a pending tick can't write to the
        // lockfile after release rms it. `stopHeartbeat` is null-safe.
        stopHeartbeat(heartbeat);
        await releaseMigrationLock({ dataRoot, holderId: lockHolderId });
    }

    // Close engines before reporting summary so any teardown errors surface.
    let closeFailed = false;
    if (sourceEngine.close) {
        try {
            await sourceEngine.close();
        } catch (closeErr) {
            closeFailed = true;
            console.error(`Failed to close source engine: ${closeErr?.message || closeErr}`);
        }
    }
    if (destEngine.close) {
        try {
            await destEngine.close();
        } catch (closeErr) {
            closeFailed = true;
            console.error(`Failed to close destination engine: ${closeErr?.message || closeErr}`);
        }
    }
    if (closeFailed) {
        process.exit(1);
    }

    console.log(`Summary: ${okCount} migrated, ${failCount} failed.`);
    if (!args.dryRun && okCount > 0) {
        console.log('');
        console.log('NEXT STEPS:');
        console.log('  1. Verify your data in the destination engine.');
        console.log(`  2. Edit config.yaml: set storage.mode to "${args.to}".`);
        console.log('  3. Restart the server.');
        console.log('');
        console.log(`Backup snapshots remain at ${backupRoot} and are NOT deleted automatically.`);
    }

    process.exit(failCount > 0 ? 1 : 0);
}

/**
 * Drive a built `MigrationRunner` over `handles` via `migrateAllUsers`, which
 * is the entry point that flips `setReadOnly(true)` for the duration of the
 * batch (spec §C item 5). The per-user for-loop the CLI used previously
 * skipped that read-only enforcement and is no longer used.
 *
 * Console logging is owned by this function so the CLI keeps its existing
 * per-handle progress lines and per-user summary block; callers under test
 * can pass a `logger` to silence or capture output without screen-scraping
 * stdout. The returned `{okCount, failCount, results}` shape feeds the CLI's
 * exit-code + NEXT STEPS rendering.
 *
 * Exported so the CLI smoke test can drive it directly without spawning a
 * child node process — the test asserts read-only enforcement was active
 * mid-run via the same `onProgress` channel the runner uses.
 *
 * @param {object} opts
 * @param {import('../src/storage/migration/runner.js').MigrationRunner} opts.runner
 * @param {string[]} opts.handles
 * @param {{log: (...args: any[]) => void, error: (...args: any[]) => void}} [opts.logger]
 * @returns {Promise<{okCount: number, failCount: number, results: object}>}
 */
export async function runMigration({ runner, handles, logger = console }) {
    const log = logger.log.bind(logger);
    const error = logger.error.bind(logger);

    const total = handles.length;
    // Print the "[i/N] migrating <handle>..." header the first time we see a
    // progress event for a given handle. The runner emits `snapshotted` first
    // on real runs and `settings-copied` first on dry-runs (no snapshot stage),
    // so keying off the first event per handle is the only portable signal.
    let order = 0;
    const handleOrder = new Map();

    const results = await runner.migrateAllUsers(handles, {
        onProgress: ({ handle, stage, ...extra }) => {
            if (!handleOrder.has(handle)) {
                handleOrder.set(handle, ++order);
                log(`[${handleOrder.get(handle)}/${total}] migrating ${handle}...`);
            }
            if (stage === 'done') {
                const stats = extra.stats;
                log(
                    `  done: settings=${stats.settings} presets=${stats.presets} preset_states=${stats.preset_states}`
                    + ` worlds=${stats.worlds} chats=${stats.chats} chat_states=${stats.chat_states}`
                    + ` named_docs=${stats.named_docs} groups=${stats.groups} stats=${stats.stats}`,
                );
                // NOTE: do NOT print `stats.backupPath` here. The `done` event
                // fires inside the runner's success path BEFORE its outer
                // `finally` runs the snapshot GC (the default).
                // The path is still set on `stats` at this instant but the
                // directory is gone by the time the operator reads the log,
                // so "backup: <path>" sends them to a "No such file" hunt.
                // Failure paths take a different log line (`user-failed`)
                // and preserve the snapshot via the same GC condition.
                if (stats.errors.length > 0) {
                    log(`  warnings: ${stats.errors.length}`);
                    for (const e of stats.errors) log(`    - ${e.stage}: ${e.message}`);
                }
                log('');
                return;
            }
            if (stage === 'user-failed') {
                error(`  FAILED: ${extra.error}`);
                log('');
                return;
            }
            // Suppress `starting` for parity with the previous CLI output;
            // every other stage is informational and worth echoing.
            if (stage === 'starting') return;
            const detail = Object.keys(extra).length > 0 ? ` ${JSON.stringify(extra)}` : '';
            log(`  ${stage}${detail}`);
        },
    });

    let okCount = 0;
    let failCount = 0;
    for (const handle of handles) {
        const r = results[handle];
        // migrateAllUsers writes either a full stats object (success — even on
        // dry-run, where `verified` is intentionally false) or a thin
        // `{ handle, error, verified: false }` envelope (failure).  The
        // distinguishing field is `error`, NOT `verified`, since dry-runs
        // legitimately end with verified=false.
        if (r && typeof r.error === 'string') failCount++;
        else okCount++;
    }
    return { okCount, failCount, results };
}

/**
 * CLI handler for `--from-zip <path>`: ingest a backup ZIP into the live
 * engine via the cross-mode-restore orchestrator. Exits the process with a
 * status code matching the outcome (0 success, 1 conversion failure,
 * 2 argument / pre-flight error).
 *
 * @param {object} ctx
 * @param {object} ctx.args
 * @param {string} ctx.dataRoot
 * @param {() => Promise<string[]>} ctx.getAllUserHandles
 * @param {(handle: string) => object} ctx.getUserDirectories
 */
export async function runFromZip({ args, dataRoot, getAllUserHandles, getUserDirectories }) {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const yauzl = (await import('yauzl')).default;
    const { initStorage, getStorageEngine } = await import('../src/storage/index.js');
    const { PUBLIC_DIRECTORIES } = await import('../src/constants.js');
    const { ENGINE_META_ENTRY } = await import('../src/storage/engine-backup-entries.js');
    const { crossModeRestore } = await import('../src/storage/migration/cross-mode-restore.js');
    const { getConfigValue } = await import('../src/util.js');

    const zipPath = path.default ? path.default.resolve(args.fromZip) : path.resolve(args.fromZip);
    if (!fs.existsSync(zipPath)) {
        console.error(`--from-zip: file not found at ${zipPath}`);
        process.exit(2);
    }

    // Peek at the ZIP to find the source engine kind.
    const engineMeta = await readEngineMetaFromZipCli(zipPath, yauzl, ENGINE_META_ENTRY);
    if (!engineMeta) {
        console.error('--from-zip: backup ZIP has no _engine_meta.json. Legacy fs-only backups cannot be ingested via --from-zip; restore from the web UI on an fs-mode server instead.');
        process.exit(2);
    }
    console.log('Cross-mode restore from ZIP:');
    console.log(`  source engine: ${engineMeta.engineKind} (handle=${engineMeta.handle || '(unknown)'})`);

    // Initialize the LIVE engine from config.yaml.
    await initStorage({
        mode: getConfigValue('storage.mode', 'fs'),
        directoriesByHandle: getUserDirectories,
        mysql: getConfigValue('storage.mysql', null),
        postgres: getConfigValue('storage.postgres', null),
        acquireTimeoutMs: getConfigValue('storage.acquireTimeoutMs', 30000),
        retries: { transient: getConfigValue('storage.retries.transient', 3) },
    });
    const currentEngine = getStorageEngine();
    console.log(`  dest engine: ${currentEngine.kind}`);

    if (engineMeta.engineKind === currentEngine.kind) {
        console.error(`Source engine (${engineMeta.engineKind}) matches live engine. Use the standard restore UI instead — --from-zip is for cross-mode restores only.`);
        process.exit(2);
    }

    // Resolve the destination handle: --handle wins; else use the meta's
    // source handle; else error.
    const allHandles = await getAllUserHandles();
    const targetHandle = args.handle || engineMeta.handle;
    if (!targetHandle) {
        console.error('--from-zip: provide --handle (the ZIP does not declare a source handle in its meta).');
        process.exit(2);
    }
    if (!allHandles.includes(targetHandle)) {
        console.error(`--from-zip: handle "${targetHandle}" does not exist on this server. Existing handles: ${allHandles.join(', ') || '(none)'}`);
        process.exit(2);
    }
    console.log(`  target handle: ${targetHandle}`);

    // Resolve scratch creds if needed.
    let scratchCreds = null;
    if (engineMeta.engineKind === 'mysql') {
        if (!args.mysqlUrl) {
            console.error('--from-zip: source engine is mysql; pass --mysql-url for the scratch DB.');
            process.exit(2);
        }
        scratchCreds = { mysqlUrl: args.mysqlUrl, mysqlPoolSize: args.mysqlPoolSize ?? undefined };
    }
    if (engineMeta.engineKind === 'postgres') {
        if (!args.postgresUrl) {
            console.error('--from-zip: source engine is postgres; pass --postgres-url for the scratch DB.');
            process.exit(2);
        }
        scratchCreds = { postgresUrl: args.postgresUrl, postgresPoolSize: args.postgresPoolSize ?? undefined };
    }

    const mode = args.mode === 'merge' ? 'merge' : 'overwrite';
    const includeGlobalExtensions = Boolean(args.includeGlobalExtensions);
    const dirs = includeGlobalExtensions
        ? { ...getUserDirectories(targetHandle), globalExtensions: PUBLIC_DIRECTORIES.globalExtensions }
        : getUserDirectories(targetHandle);
    // Restore per-user categories by default; opt into host-wide global
    // extensions only when --include-global-extensions is explicitly passed
    // (matching USER_BACKUP_SELECTION_DEFAULTS in the web UI).
    const selection = {
        settings: true, secrets: true, characters: true, chats: true,
        lorebooks: true, presets: true, assets: true, extensions: true,
        globalExtensions: includeGlobalExtensions, vectors: true,
    };

    console.log(`  mode: ${mode}`);
    console.log('');
    console.log('Starting cross-mode restore...');

    try {
        const result = await crossModeRestore(
            zipPath,
            engineMeta,
            dirs,
            selection,
            mode,
            {
                dataRoot,
                currentEngine,
                onProgress: (event) => {
                    if (event?.phase === 'convert' && event.stage) {
                        console.log(`  convert: ${event.stage}`);
                    }
                },
                scratchCreds,
                includeGlobalExtensions,
            },
        );
        console.log('');
        console.log(`Done. Restored ${result.restoredCount} fs-tree files; cross-mode duration ${result.crossMode.durationMs}ms.`);
        const c = result.crossMode.converted;
        console.log(`  settings=${c.settings} presets=${c.presets} (states=${c.preset_states}) worlds=${c.worlds} chats=${c.chats} (states=${c.chat_states}) named_docs=${c.named_docs} groups=${c.groups} stats=${c.stats}`);
        if (currentEngine.close) {
            await currentEngine.close();
        }
        process.exit(0);
    } catch (err) {
        console.error(`Cross-mode restore failed: ${err?.message || err}`);
        if (err?.snapshotPath) {
            console.error(`Snapshot preserved at: ${err.snapshotPath}`);
            console.error('Run restoreFromSnapshot manually if rollback was incomplete.');
        }
        if (currentEngine.close) {
            try { await currentEngine.close(); } catch (closeErr) { console.warn(`Failed to close engine after error: ${closeErr?.message || closeErr}`); }
        }
        process.exit(1);
    }
}

function closeZipQuietly(zipfile) {
    try {
        zipfile.close();
    } catch (err) {
        // yauzl throws if close() runs twice on an already-ended handle.
        if (!/closed/i.test(String(err?.message || ''))) {
            console.warn(`Failed to close backup ZIP handle: ${err?.message || err}`);
        }
    }
}

function readEngineMetaFromZipCli(zipPath, yauzl, ENGINE_META_ENTRY) {
    return new Promise((resolve, reject) => {
        yauzl.open(zipPath, { lazyEntries: true, decodeStrings: true }, (openErr, zipfile) => {
            if (openErr) return reject(openErr);
            let settled = false;
            zipfile.readEntry();
            zipfile.on('entry', (entry) => {
                if (entry.fileName !== ENGINE_META_ENTRY) {
                    zipfile.readEntry();
                    return;
                }
                zipfile.openReadStream(entry, (streamErr, readStream) => {
                    if (settled) return;
                    if (streamErr) { settled = true; closeZipQuietly(zipfile); return reject(streamErr); }
                    const chunks = [];
                    readStream.on('data', (c) => chunks.push(c));
                    readStream.on('error', (e) => { if (!settled) { settled = true; closeZipQuietly(zipfile); reject(e); } });
                    readStream.on('end', () => {
                        if (settled) return;
                        settled = true;
                        closeZipQuietly(zipfile);
                        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); }
                    });
                });
            });
            zipfile.on('end', () => { if (!settled) { settled = true; resolve(null); } });
            zipfile.on('error', (err) => { if (!settled) { settled = true; reject(err); } });
        });
    });
}

// Only auto-run main() when invoked as a script. Importing this file from a
// test (the CLI smoke test imports `runMigration` directly) must not trigger
// the bootstrap path or attempt to call `process.exit`.
const isMainModule = process.argv[1]
    && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainModule) {
    main().catch((err) => {
        console.error('Fatal:', err?.stack || err?.message || String(err));
        process.exit(1);
    });
}
