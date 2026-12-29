import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RUNTIME_TREE_VERSION_FILE = '.runtime-tree-version';
const PACKAGED_RUNTIME_TREE_VERSION_FILE = 'runtime-tree-version.txt';
const RUNTIME_TREE_MARKER_FILE = '.bundle-tree-version';
const SERVER_PLUGINS_ALIAS = '_server-plugins';

function isSymbolicLink(targetPath) {
    try {
        return fs.lstatSync(targetPath).isSymbolicLink();
    } catch {
        return false;
    }
}

function pathExistsOrSymlink(targetPath) {
    try {
        fs.lstatSync(targetPath);
        return true;
    } catch {
        return false;
    }
}

/**
 * Copies children that do not exist in the target directory. Used for the
 * one-time migration from the dataRoot plugin and extension directories that
 * the zero-copy layout introduced, without overwriting files already present
 * in the runtime tree.
 */
function copyMissingChildren(sourceDir, targetDir) {
    if (!fs.existsSync(sourceDir)) {
        return 0;
    }
    fs.mkdirSync(targetDir, { recursive: true });
    let copied = 0;
    for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
        const sourceChild = path.join(sourceDir, entry.name);
        const targetChild = path.join(targetDir, entry.name);
        if (pathExistsOrSymlink(targetChild)) {
            continue;
        }
        fs.cpSync(sourceChild, targetChild, { recursive: true, dereference: true, force: false });
        copied += 1;
    }
    return copied;
}

/**
 * Removes top-level symlinks left by the zero-copy runtime layout. Copying
 * over a symlink would write through it into the read-only bundle.
 */
function detachRuntimeSymlinks(runtimeRoot) {
    if (!fs.existsSync(runtimeRoot)) {
        return;
    }
    for (const entry of fs.readdirSync(runtimeRoot, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) {
            fs.unlinkSync(path.join(runtimeRoot, entry.name));
        }
    }
}

function migrateLegacyConfig({ runtimeRoot, configPath }) {
    const legacyConfig = path.join(runtimeRoot, 'config.yaml');
    if (!fs.existsSync(configPath) && !isSymbolicLink(legacyConfig) && fs.existsSync(legacyConfig)) {
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.copyFileSync(legacyConfig, configPath);
    }
}

function migrateLegacyServerPlugins({ runtimeRoot, dataRoot, serverPluginsRoot }) {
    const aliasPath = path.join(runtimeRoot, SERVER_PLUGINS_ALIAS);
    if (pathExistsOrSymlink(aliasPath) && !isSymbolicLink(aliasPath)) {
        copyMissingChildren(aliasPath, serverPluginsRoot);
        fs.rmSync(aliasPath, { recursive: true, force: true });
    }
    copyMissingChildren(path.join(dataRoot, 'plugins'), serverPluginsRoot);
}

function migrateLegacyGlobalExtensions({ dataRoot, globalExtensionsRoot }) {
    copyMissingChildren(path.join(dataRoot, 'extensions', 'third-party'), globalExtensionsRoot);
}

function readRuntimeTreeVersion(sourceRoot) {
    // The packaged HAP drops dotfiles, so the HarmonyOS build writes the same
    // version to a plain file name as well.
    for (const name of [PACKAGED_RUNTIME_TREE_VERSION_FILE, RUNTIME_TREE_VERSION_FILE]) {
        try {
            const value = fs.readFileSync(path.join(sourceRoot, name), 'utf8').trim();
            if (value) {
                return value;
            }
        } catch {
            // try the next marker; fall back when running from an unstaged checkout
        }
    }
    return 'unstaged';
}

/**
 * Prepare the HarmonyOS writable runtime directory by copying the read-only
 * bundle into it. HarmonyOS app sandboxes reject symlink creation, so the
 * runtime cannot use the zero-copy layout that works on iOS and Android.
 *
 * The copy is a merge, never a wipe: server plugins, global third-party
 * extensions, whitelist.txt, and any other user-created files stay in the
 * runtime tree across app updates. The bundle tree version marker skips the
 * copy on subsequent launches.
 *
 * @param {object} options
 * @param {string} options.sourceRoot
 * @param {string} options.runtimeRoot
 * @param {string} options.dataRoot
 * @param {string} [options.port='8000']
 * @param {Function} [options.log]
 */
export async function prepareHarmonyRuntime({
    sourceRoot,
    runtimeRoot,
    dataRoot,
    port = '8000',
    log = () => {},
}) {
    const resolvedSource = path.resolve(sourceRoot);
    const resolvedRuntime = path.resolve(runtimeRoot);
    const resolvedData = path.resolve(dataRoot);
    const serverPluginsRoot = path.join(resolvedRuntime, 'plugins');
    const globalExtensionsRoot = path.join(resolvedRuntime, 'public', 'scripts', 'extensions', 'third-party');
    const backupsRoot = path.join(resolvedData, 'backups');
    const configPath = path.join(resolvedData, 'config.yaml');

    fs.mkdirSync(resolvedData, { recursive: true });
    fs.mkdirSync(path.dirname(resolvedRuntime), { recursive: true });
    fs.mkdirSync(resolvedRuntime, { recursive: true });

    // Preserve a config written by the previous copied runtime before the
    // bundle copy can overwrite it. The server reads the dataRoot config.
    migrateLegacyConfig({ runtimeRoot: resolvedRuntime, configPath });

    // Detach any symlinks from the zero-copy layout before copying.
    detachRuntimeSymlinks(resolvedRuntime);

    const treeVersion = readRuntimeTreeVersion(resolvedSource);
    const markerPath = path.join(resolvedRuntime, RUNTIME_TREE_MARKER_FILE);
    let currentMarker = '';
    try {
        currentMarker = fs.readFileSync(markerPath, 'utf8').trim();
    } catch {
        // no marker yet — first launch or an update from the copied layout
    }

    const serverEntry = path.join(resolvedRuntime, 'server.js');
    const copyNeeded = currentMarker !== treeVersion || !fs.existsSync(serverEntry);
    const copiedAt = Date.now();
    if (copyNeeded) {
        log('BOOT', `staging runtime copy ${resolvedSource} -> ${resolvedRuntime} (tree=${treeVersion})`);
        let copiedEntries = 0;
        for (const entry of fs.readdirSync(resolvedSource, { withFileTypes: true })) {
            if (entry.name === RUNTIME_TREE_VERSION_FILE || entry.name === PACKAGED_RUNTIME_TREE_VERSION_FILE) {
                continue;
            }
            const sourceEntry = path.join(resolvedSource, entry.name);
            const targetEntry = path.join(resolvedRuntime, entry.name);
            if (entry.name === 'whitelist.txt' && pathExistsOrSymlink(targetEntry)) {
                continue;
            }
            if (entry.name === '_prebuilt-bundles' && pathExistsOrSymlink(targetEntry)) {
                fs.rmSync(targetEntry, { recursive: true, force: true });
            }
            fs.cpSync(sourceEntry, targetEntry, {
                recursive: true,
                force: true,
                dereference: true,
            });
            copiedEntries += 1;
        }
        fs.writeFileSync(markerPath, `${treeVersion}\n`, 'utf8');
        log('BOOT', `runtime copy done in ${Date.now() - copiedAt}ms entries=${copiedEntries}`);
    } else {
        log('BOOT', 'runtime copy up to date; skipping');
    }

    fs.mkdirSync(serverPluginsRoot, { recursive: true });
    fs.mkdirSync(globalExtensionsRoot, { recursive: true });
    fs.mkdirSync(backupsRoot, { recursive: true });

    // The zero-copy build kept these under dataRoot. Move them into the
    // runtime tree once so the server plugin loader sees the runtime layout.
    migrateLegacyServerPlugins({ runtimeRoot: resolvedRuntime, dataRoot: resolvedData, serverPluginsRoot });
    migrateLegacyGlobalExtensions({ dataRoot: resolvedData, globalExtensionsRoot });

    const pkgPath = path.join(serverPluginsRoot, 'package.json');
    if (!fs.existsSync(pkgPath)) {
        fs.writeFileSync(
            pkgPath,
            JSON.stringify({ name: 'sillytavern-plugins', type: 'commonjs' }),
            'utf8',
        );
    }

    const prebuiltCandidate = path.join(resolvedRuntime, '_prebuilt-bundles');
    let prebuiltBundlesDir = null;
    try {
        if (fs.statSync(prebuiltCandidate).isDirectory()) {
            prebuiltBundlesDir = prebuiltCandidate;
        }
    } catch (error) {
        if (error?.code !== 'ENOENT') {
            throw error;
        }
    }

    const cliArgs = [
        '--port', String(port),
        '--dataRoot', resolvedData,
        '--serverPluginsPath', serverPluginsRoot,
        '--globalExtensionsPath', globalExtensionsRoot,
        '--configPath', configPath,
        '--backupsPath', backupsRoot,
    ];

    return {
        runtimeRoot: resolvedRuntime,
        dataRoot: resolvedData,
        serverPluginsRoot,
        globalExtensionsRoot,
        configPath,
        backupsRoot,
        prebuiltBundlesDir,
        cliArgs,
    };
}

function formatLogLine(level, args) {
    const timestamp = new Date().toISOString();
    const text = args
        .map(item => (item instanceof Error ? (item.stack || item.message) : String(item)))
        .join(' ');
    return `[${timestamp}] [${level}] ${text}\n`;
}

/**
 * Coalesces log writes into serialized asynchronous appends during normal
 * operation while keeping a synchronous drain path for fatal and exit hooks.
 * @param {string} logFile
 * @param {{ onError?: (error: unknown) => void }} [options]
 */
export function createAsyncFileLogger(logFile, { onError } = {}) {
    /** @type {string[]} */
    const pending = [];
    /** @type {Promise<void> | null} */
    let flushPromise = null;
    let scheduled = false;

    const drainAsync = async () => {
        let hadError = false;
        while (pending.length > 0) {
            const batch = pending.splice(0, pending.length).join('');
            try {
                await fs.promises.appendFile(logFile, batch, 'utf8');
            } catch (error) {
                hadError = true;
                onError?.(error);
                break;
            }
        }
        return hadError;
    };

    const startDrain = () => {
        if (flushPromise) {
            return flushPromise;
        }
        flushPromise = drainAsync().then((hadError) => {
            flushPromise = null;
            if (!hadError && pending.length > 0 && !scheduled) {
                scheduleFlush();
            }
        });
        return flushPromise;
    };

    const scheduleFlush = () => {
        if (scheduled || flushPromise) {
            return;
        }
        scheduled = true;
        queueMicrotask(() => {
            scheduled = false;
            if (pending.length > 0) {
                void startDrain();
            }
        });
    };

    const log = (level, ...args) => {
        pending.push(formatLogLine(level, args));
        scheduleFlush();
    };

    const flushSync = () => {
        if (pending.length === 0) {
            return;
        }
        const batch = pending.splice(0, pending.length).join('');
        try {
            fs.appendFileSync(logFile, batch, 'utf8');
        } catch (error) {
            onError?.(error);
        }
    };

    const logSync = (level, ...args) => {
        pending.push(formatLogLine(level, args));
        flushSync();
    };

    const flush = async () => {
        while (pending.length > 0 || flushPromise) {
            const active = flushPromise ?? startDrain();
            await active;
        }
    };

    return { log, logSync, flush, flushSync };
}

/**
 * Resolves the target directory for Node's V8 compile cache, preferring the
 * native host's NODE_COMPILE_CACHE environment variable over the fallback path.
 * @param {{ env?: Record<string, string | undefined>, fallbackDir?: string | null }} [options]
 * @returns {string | null}
 */
export function resolveCompileCacheDir({ env = process.env, fallbackDir = null } = {}) {
    const configured = typeof env?.NODE_COMPILE_CACHE === 'string' ? env.NODE_COMPILE_CACHE.trim() : '';
    if (configured.length > 0) {
        return configured;
    }
    return fallbackDir || null;
}

/**
 * Enables Node's V8 compile cache when supported by the runtime.
 * @param {{ env?: Record<string, string | undefined>, fallbackDir?: string | null, log?: (level: string, ...args: unknown[]) => void }} [options]
 */
export function enableBootstrapCompileCache({
    env = process.env,
    fallbackDir = null,
    log,
} = {}) {
    if (env?.NODE_DISABLE_COMPILE_CACHE) {
        return { enabled: false, status: 'disabled', directory: null };
    }
    if (typeof module?.enableCompileCache !== 'function') {
        return { enabled: false, status: 'unsupported', directory: null };
    }
    const targetDir = resolveCompileCacheDir({ env, fallbackDir });
    if (!targetDir) {
        return { enabled: false, status: 'unconfigured', directory: null };
    }
    try {
        fs.mkdirSync(targetDir, { recursive: true });
    } catch (error) {
        log?.('WARN', `compile cache dir creation failed (${targetDir}): ${error?.message ?? error}`);
        return { enabled: false, status: 'failed', directory: targetDir, message: String(error?.message ?? error) };
    }
    const result = module.enableCompileCache(targetDir);
    const statusMap = module.constants?.compileCacheStatus;
    const enabled = result?.status === statusMap?.ENABLED || result?.status === statusMap?.ALREADY_ENABLED;
    if (!enabled && result?.message) {
        log?.('WARN', `compile cache unavailable (${targetDir}): ${result.message}`);
    }
    return {
        enabled,
        status: result?.status ?? null,
        directory: result?.directory ?? targetDir,
        message: result?.message,
    };
}

export function ensureBootstrapTempDir({
    env = process.env,
    fallbackDir = null,
    log,
} = {}) {
    const configured = ['TMPDIR', 'TMP', 'TEMP']
        .map((key) => (typeof env?.[key] === 'string' ? env[key].trim() : ''))
        .find((value) => value.length > 0);
    const targetDir = configured || fallbackDir || null;
    if (!targetDir) {
        return null;
    }
    try {
        fs.mkdirSync(targetDir, { recursive: true });
    } catch (error) {
        log?.('WARN', `temp dir creation failed (${targetDir}): ${error?.message ?? error}`);
        return null;
    }
    if (!configured && env) {
        env.TMPDIR = targetDir;
    }
    return targetDir;
}

function isDirectEntry(moduleUrl) {
    if (!process.argv[1]) {
        return false;
    }
    const selfPath = fileURLToPath(moduleUrl);
    if (path.resolve(process.argv[1]) === path.resolve(selfPath)) {
        return true;
    }
    try {
        return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
    } catch {
        return false;
    }
}

async function runMain() {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    const sourceRoot = path.resolve(__dirname);
    const dataRoot = process.env.LUKER_DATA_ROOT || path.join(sourceRoot, 'data');
    const runtimeRoot = process.env.LUKER_RUNTIME_ROOT || path.join(path.dirname(dataRoot), 'luker-runtime');
    const port = process.env.PORT || '8000';

    fs.mkdirSync(dataRoot, { recursive: true });
    const logFile = path.join(dataRoot, 'bootstrap.log');

    const logger = createAsyncFileLogger(logFile, {
        onError: (error) => {
            console.error('[bootstrap] failed to append bootstrap.log:', error);
        },
    });
    const appendLog = logger.log;

    process.on('uncaughtException', error => logger.logSync('UNCAUGHT_EXCEPTION', error));
    process.on('unhandledRejection', reason => logger.logSync('UNHANDLED_REJECTION', reason));
    process.on('beforeExit', code => logger.logSync('BEFORE_EXIT', `code=${code}`));
    process.on('exit', code => logger.logSync('EXIT', `code=${code}`));

    const compileCache = enableBootstrapCompileCache({
        fallbackDir: path.join(dataRoot, '.node-compile-cache'),
        log: appendLog,
    });
    appendLog(
        'BOOT',
        `compileCache enabled=${compileCache.enabled} status=${compileCache.status} dir=${compileCache.directory ?? '<none>'}`,
    );

    const tmpDir = ensureBootstrapTempDir({
        fallbackDir: path.join(dataRoot, '.tmp'),
        log: appendLog,
    });
    appendLog('BOOT', `tmpDir=${tmpDir ?? '<none>'}`);

    const startedAt = Date.now();
    const prepared = await prepareHarmonyRuntime({
        sourceRoot,
        runtimeRoot,
        dataRoot,
        port,
        log: appendLog,
    });
    appendLog('BOOT', `prepareHarmonyRuntime completed in ${Date.now() - startedAt}ms`);

    if (prepared.prebuiltBundlesDir && !process.env.LUKER_PREBUILT_BUNDLES_DIR) {
        process.env.LUKER_PREBUILT_BUNDLES_DIR = prepared.prebuiltBundlesDir;
    }

    process.chdir(prepared.runtimeRoot);
    appendLog('BOOT', `sourceRoot=${sourceRoot}`);
    appendLog('BOOT', `runtimeRoot=${prepared.runtimeRoot}`);
    appendLog('BOOT', `dataRoot=${prepared.dataRoot}`);
    appendLog('BOOT', `prebuilt=${process.env.LUKER_PREBUILT_BUNDLES_DIR || '<none>'}`);

    for (let i = 0; i < prepared.cliArgs.length; i += 2) {
        const flag = prepared.cliArgs[i];
        const value = prepared.cliArgs[i + 1];
        if (!process.argv.includes(flag)) {
            process.argv.push(flag, value);
        }
    }

    appendLog('BOOT', `argv=${JSON.stringify(process.argv)}`);
    const serverEntryUrl = pathToFileURL(path.join(prepared.runtimeRoot, 'server.js')).href;
    appendLog('BOOT', `importing ${serverEntryUrl}`);
    await import(serverEntryUrl);
    appendLog('BOOT', 'server.js import resolved');
}

if (isDirectEntry(import.meta.url)) {
    await runMain();
}
