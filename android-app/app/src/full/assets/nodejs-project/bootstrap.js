// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function formatLogLine(level, args) {
  const timestamp = new Date().toISOString();
  const text = args
    .map((item) => (item instanceof Error ? (item.stack || item.message) : String(item)))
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

/**
 * Ensures Node's `os.tmpdir()` resolves to a writable directory on mobile
 * runtimes whose OS sandbox does not expose `/tmp` or populate `TMPDIR`.
 * @param {{ env?: Record<string, string | undefined>, fallbackDir?: string | null, log?: (level: string, ...args: unknown[]) => void }} [options]
 * @returns {string | null}
 */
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

function readArgValue(argv, flag) {
  const index = argv.indexOf(flag);
  if (index !== -1 && index + 1 < argv.length) {
    return argv[index + 1];
  }
  return null;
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

  const runtimeRoot = path.resolve(__dirname);
  const dataRoot = path.join(runtimeRoot, 'data');
  const effectiveDataRoot = readArgValue(process.argv, '--dataRoot') || dataRoot;
  const logFile = path.join(runtimeRoot, 'bootstrap.log');

  const originalConsole = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };

  const logger = createAsyncFileLogger(logFile, {
    onError: (error) => {
      originalConsole.error('[bootstrap] failed to append bootstrap.log:', error);
    },
  });

  const appendLog = logger.log;

  console.log = (...args) => {
    appendLog('LOG', ...args);
    originalConsole.log(...args);
  };
  console.info = (...args) => {
    appendLog('INFO', ...args);
    originalConsole.info(...args);
  };
  console.warn = (...args) => {
    appendLog('WARN', ...args);
    originalConsole.warn(...args);
  };
  console.error = (...args) => {
    appendLog('ERROR', ...args);
    originalConsole.error(...args);
  };

  process.on('uncaughtException', (error) => {
    logger.logSync('UNCAUGHT_EXCEPTION', error);
  });
  process.on('unhandledRejection', (reason) => {
    logger.logSync('UNHANDLED_REJECTION', reason);
  });
  process.on('beforeExit', (code) => {
    logger.logSync('BEFORE_EXIT', `code=${code}`);
  });
  process.on('exit', (code) => {
    logger.logSync('EXIT', `code=${code}`);
  });

  if (!fs.existsSync(dataRoot)) {
    fs.mkdirSync(dataRoot, { recursive: true });
  }

  const compileCache = enableBootstrapCompileCache({
    fallbackDir: path.join(effectiveDataRoot, '.node-compile-cache'),
    log: appendLog,
  });
  appendLog(
    'BOOT',
    `compileCache enabled=${compileCache.enabled} status=${compileCache.status} dir=${compileCache.directory ?? '<none>'}`,
  );

  const tmpDir = ensureBootstrapTempDir({
    fallbackDir: path.join(effectiveDataRoot, '.tmp'),
    log: appendLog,
  });
  appendLog('BOOT', `tmpDir=${tmpDir ?? '<none>'}`);

  // The packager releases prebuilt frontend bundles into runtime root under
  // _prebuilt-bundles/. Hand the directory path straight to the server so
  // webpack-serve validates it once and fails fast if the package is corrupt.
  if (!process.env.LUKER_PREBUILT_BUNDLES_DIR) {
    const candidate = path.join(runtimeRoot, '_prebuilt-bundles');
    try {
      if (fs.statSync(candidate).isDirectory()) {
        process.env.LUKER_PREBUILT_BUNDLES_DIR = candidate;
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  process.chdir(runtimeRoot);
  // Management retains --serverPluginsPath; only module imports use the host-relative alias.
  process.env.LUKER_SERVER_PLUGINS_LOAD_PATH = path.join(runtimeRoot, '_server-plugins');
  appendLog('BOOT', `argv=${JSON.stringify(process.argv)}`);
  appendLog('BOOT', `cwd=${process.cwd()}`);
  appendLog('BOOT', `runtimeRoot=${runtimeRoot}`);
  appendLog('BOOT', `dataRoot=${dataRoot}`);

  const appendArg = (flag, value) => {
    if (!process.argv.includes(flag)) {
      process.argv.push(flag, value);
    }
  };

  appendArg('--port', '8000');
  appendArg('--dataRoot', dataRoot);
  appendLog('BOOT', `argv(after append)=${JSON.stringify(process.argv)}`);

  // Run Luker server entry.
  const serverEntryUrl = pathToFileURL(path.join(runtimeRoot, 'server.js')).href;
  appendLog('BOOT', `importing ${serverEntryUrl}`);
  await import(serverEntryUrl);
  appendLog('BOOT', 'server.js import resolved');
}

if (isDirectEntry(import.meta.url)) {
  await runMain();
}
