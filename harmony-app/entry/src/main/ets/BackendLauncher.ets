import fs from '@ohos.file.fs';
import { common } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { connection } from '@kit.NetworkKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { findAvailablePort, startBackend } from 'libnode_ctl.so';
import { STORAGE_SERVER_URL } from './AppActions';
import { AppConfig } from './AppConfig';
import { BackendManager } from './BackendManager';
import {
  DEFAULT_LOCAL_PORT,
  localBaseUrlForPort,
  MAX_LOCAL_PORT_PROBE_ATTEMPTS,
} from './EndpointUrl';
import {
  assembleEntryParams,
  formatSystemProxyEnv,
  formatSystemProxyStateJson,
  sanitizeCompileCacheVersion,
  SystemProxyEnv
} from './BackendEntryParams';

const TAG: string = 'luker.boot';
const DOMAIN: number = 0xE1EC;
const EL2_APP_FILES: string = '/data/storage/el2/base/files';
const DATA_SUBDIR: string = 'luker-data';
const SYSTEM_PROXY_STATE_FILE: string = 'system-proxy.json';
const SYSTEM_PROXY_STATE_TMP_FILE: string = 'system-proxy.json.tmp';

let systemProxyStatePath: string = '';
let lastWrittenSystemProxyJson: string = '';
let systemProxyNetConnection: connection.NetConnection | null = null;
let systemProxyRefreshInFlight: boolean = false;
let systemProxyRefreshPending: boolean = false;

function dirExists(path: string): boolean {
  try {
    return fs.statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function pickDataDir(context: common.Context): string {
  const candidates: string[] = [
    `${EL2_APP_FILES}/${DATA_SUBDIR}`,
    EL2_APP_FILES,
    `${context.filesDir}/${DATA_SUBDIR}`,
    context.filesDir
  ];
  for (let i = 0; i < candidates.length; i++) {
    try {
      if (!dirExists(candidates[i])) {
        fs.mkdirSync(candidates[i], true);
      }
      const probe: string = `${candidates[i]}/.write-test`;
      fs.closeSync(fs.openSync(probe, fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE));
      fs.unlinkSync(probe);
      hilog.info(DOMAIN, TAG, 'data dir: %{public}s', candidates[i]);
      return candidates[i];
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'data dir unusable: %{public}s', candidates[i]);
    }
  }
  return context.tempDir;
}

function resolveScriptPath(bundleCodeDir: string): string {
  const candidates: string[] = [
    `${bundleCodeDir}/entry/resources/resfile/luker/bootstrap.js`,
    `${bundleCodeDir}/resources/resfile/luker/bootstrap.js`
  ];
  for (let i = 0; i < candidates.length; i++) {
    try {
      if (fs.statSync(candidates[i]).isFile()) {
        hilog.info(DOMAIN, TAG, 'script: %{public}s', candidates[i]);
        return candidates[i];
      }
    } catch {
      // try next candidate
    }
  }
  return candidates[0];
}

/**
 * Resolves the backend data dir without starting the backend, so the crash
 * dialog can export the previous run's node logs before a new launch rotates
 * them.
 */
export function prepareDataDir(context: common.Context): void {
  if (AppConfig.isLiteBuild()) {
    return;
  }
  if (BackendManager.dataDir === '') {
    BackendManager.dataDir = pickDataDir(context);
  }
}

async function readSystemHttpProxy(): Promise<SystemProxyEnv | undefined> {
  try {
    const httpProxy: connection.HttpProxy = await connection.getDefaultHttpProxy();
    const exclusionList: string[] = Array.isArray(httpProxy.exclusionList) ? httpProxy.exclusionList : [];
    return formatSystemProxyEnv(httpProxy.host ?? '', httpProxy.port ?? 0, exclusionList);
  } catch (e) {
    hilog.warn(DOMAIN, TAG, 'getDefaultHttpProxy unavailable: %{public}s', JSON.stringify(e));
    return undefined;
  }
}

function writeSystemProxyStateFile(targetPath: string, payload: string): void {
  const slash: number = targetPath.lastIndexOf('/');
  const parentDir: string = slash > 0 ? targetPath.slice(0, slash) : '';
  const tmpPath: string = parentDir.length > 0
    ? `${parentDir}/${SYSTEM_PROXY_STATE_TMP_FILE}`
    : `${targetPath}.tmp`;
  const file: fs.File = fs.openSync(tmpPath, fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.TRUNC);
  try {
    fs.writeSync(file.fd, payload);
  } finally {
    fs.closeSync(file);
  }
  fs.renameSync(tmpPath, targetPath);
}

function pickSystemProxyStatePath(context: common.Context, dataDir: string): string {
  const candidates: string[] = [];
  if (context.filesDir !== undefined && context.filesDir.length > 0) {
    candidates.push(`${context.filesDir}/${SYSTEM_PROXY_STATE_FILE}`);
  }
  if (dataDir === `${EL2_APP_FILES}/${DATA_SUBDIR}`) {
    candidates.push(`${EL2_APP_FILES}/${SYSTEM_PROXY_STATE_FILE}`);
  }
  candidates.push(`${dataDir}/.${SYSTEM_PROXY_STATE_FILE}`);
  for (let i = 0; i < candidates.length; i++) {
    const candidate: string = candidates[i];
    try {
      writeSystemProxyStateFile(candidate, formatSystemProxyStateJson(undefined));
      return candidate;
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'system proxy state path unusable %{public}s: %{public}s', candidate, JSON.stringify(e));
    }
  }
  return `${dataDir}/.${SYSTEM_PROXY_STATE_FILE}`;
}

export async function refreshSystemProxy(): Promise<void> {
  if (systemProxyStatePath.length === 0) {
    return;
  }
  if (systemProxyRefreshInFlight) {
    systemProxyRefreshPending = true;
    return;
  }
  systemProxyRefreshInFlight = true;
  try {
    do {
      systemProxyRefreshPending = false;
      const resolved: SystemProxyEnv | undefined = await readSystemHttpProxy();
      const payload: string = formatSystemProxyStateJson(resolved);
      if (payload === lastWrittenSystemProxyJson) {
        continue;
      }
      try {
        writeSystemProxyStateFile(systemProxyStatePath, payload);
        lastWrittenSystemProxyJson = payload;
        const summary: string = resolved !== undefined ? resolved.url : 'direct';
        hilog.info(DOMAIN, TAG, 'updated system HTTP proxy state: %{public}s', summary);
      } catch (e) {
        hilog.error(DOMAIN, TAG, 'failed to update system HTTP proxy state file: %{public}s', JSON.stringify(e));
      }
    } while (systemProxyRefreshPending);
  } finally {
    systemProxyRefreshInFlight = false;
  }
}

async function startSystemProxyMonitoring(stateFilePath: string): Promise<void> {
  systemProxyStatePath = stateFilePath;
  lastWrittenSystemProxyJson = '';
  await refreshSystemProxy();

  if (systemProxyNetConnection !== null) {
    return;
  }
  try {
    const netConn: connection.NetConnection = connection.createNetConnection();
    netConn.on('netAvailable', (_data: connection.NetHandle) => {
      refreshSystemProxy();
    });
    netConn.on('netConnectionPropertiesChange', (_data: connection.NetConnectionPropertyInfo) => {
      refreshSystemProxy();
    });
    netConn.on('netLost', (_data: connection.NetHandle) => {
      refreshSystemProxy();
    });
    netConn.on('netUnavailable', () => {
      refreshSystemProxy();
    });
    netConn.register((error: BusinessError) => {
      if (error) {
        hilog.error(DOMAIN, TAG, 'failed to register system proxy netConnection: %{public}d %{public}s', error.code, error.message);
        return;
      }
      hilog.info(DOMAIN, TAG, 'registered system proxy netConnection');
    });
    systemProxyNetConnection = netConn;
  } catch (e) {
    hilog.error(DOMAIN, TAG, 'failed to initialize system proxy netConnection: %{public}s', JSON.stringify(e));
  }
}

export function stopSystemProxyMonitoring(): void {
  const active: connection.NetConnection | null = systemProxyNetConnection;
  systemProxyNetConnection = null;
  if (active === null) {
    return;
  }
  try {
    active.unregister((error: BusinessError) => {
      if (error) {
        hilog.warn(DOMAIN, TAG, 'failed to unregister system proxy netConnection: %{public}d %{public}s', error.code, error.message);
      }
    });
  } catch (e) {
    hilog.warn(DOMAIN, TAG, 'unregister system proxy netConnection threw: %{public}s', JSON.stringify(e));
  }
}

function readBundledRuntimeTreeVersion(scriptPath: string): string {
  const slash: number = scriptPath.lastIndexOf('/');
  const sourceRoot: string = slash > 0 ? scriptPath.slice(0, slash) : '';
  if (sourceRoot.length === 0) {
    return 'unstaged';
  }
  const candidates: string[] = [
    `${sourceRoot}/runtime-tree-version.txt`,
    `${sourceRoot}/.runtime-tree-version`
  ];
  for (let i = 0; i < candidates.length; i++) {
    try {
      const value: string = fs.readTextSync(candidates[i]).trim();
      if (value.length > 0) {
        return value;
      }
    } catch {
      // try next version marker
    }
  }
  return 'unstaged';
}

function prepareCompileCacheDir(context: common.Context, scriptPath: string): string | undefined {
  const cacheRoot: string = context.cacheDir ?? '';
  if (cacheRoot.length === 0) {
    return undefined;
  }
  const versionKey: string = sanitizeCompileCacheVersion(readBundledRuntimeTreeVersion(scriptPath));
  const baseDir: string = `${cacheRoot}/node-compile-cache`;
  const targetDir: string = `${baseDir}/${versionKey}`;
  try {
    if (!dirExists(targetDir)) {
      fs.mkdirSync(targetDir, true);
    }
    const entries: string[] = fs.listFileSync(baseDir);
    for (let i = 0; i < entries.length; i++) {
      const entryName: string = entries[i];
      if (entryName === versionKey) {
        continue;
      }
      const siblingPath: string = `${baseDir}/${entryName}`;
      try {
        if (dirExists(siblingPath)) {
          fs.rmdirSync(siblingPath);
        } else {
          fs.unlinkSync(siblingPath);
        }
      } catch (e) {
        hilog.warn(DOMAIN, TAG, 'failed to prune stale compile cache %{public}s: %{public}s', siblingPath, JSON.stringify(e));
      }
    }
    return targetDir;
  } catch (e) {
    hilog.warn(DOMAIN, TAG, 'compile cache dir unavailable %{public}s: %{public}s', targetDir, JSON.stringify(e));
    return undefined;
  }
}

export function selectLocalBackendPort(): number {
  if (BackendManager.portSelected && BackendManager.inProcess) {
    return BackendManager.port;
  }
  const selected: number = findAvailablePort(DEFAULT_LOCAL_PORT, MAX_LOCAL_PORT_PROBE_ATTEMPTS);
  const maxPort: number = DEFAULT_LOCAL_PORT + MAX_LOCAL_PORT_PROBE_ATTEMPTS - 1;
  if (selected < DEFAULT_LOCAL_PORT || selected > maxPort) {
    throw new Error(`No available local port in ${DEFAULT_LOCAL_PORT}..${maxPort}`);
  }
  BackendManager.port = selected;
  BackendManager.portSelected = true;
  if (AppConfig.usesLocalRuntime()) {
    AppStorage.setOrCreate(STORAGE_SERVER_URL, localBaseUrlForPort(selected));
  }
  hilog.info(DOMAIN, TAG, 'selected local backend port: %{public}d', selected);
  return selected;
}

export function buildEntryParams(
  context: common.Context,
  systemProxy?: SystemProxyEnv,
  systemProxyFile?: string,
  resolvedDataDir?: string,
  port?: number
): string {
  const dataDir: string = resolvedDataDir !== undefined && resolvedDataDir.length > 0
    ? resolvedDataDir
    : pickDataDir(context);
  BackendManager.dataDir = dataDir;
  const scriptPath: string = resolveScriptPath(context.bundleCodeDir);
  const compileCacheDir: string | undefined = prepareCompileCacheDir(context, scriptPath);
  const resolvedPort: number = port !== undefined ? port : BackendManager.port;
  const entryParams: string = assembleEntryParams(
    dataDir,
    scriptPath,
    resolvedPort,
    systemProxy,
    compileCacheDir,
    systemProxyFile
  );
  BackendManager.entryParams = entryParams;
  return entryParams;
}

export async function launchInProcessEarly(context: common.Context): Promise<boolean> {
  if (AppConfig.isLiteBuild()) {
    hilog.warn(DOMAIN, TAG, 'launchInProcessEarly skipped in Lite build');
    return false;
  }
  if (BackendManager.launchAttempted) {
    return BackendManager.inProcess;
  }
  BackendManager.launchAttempted = true;
  BackendManager.lastLaunchError = '';
  try {
    const port: number = selectLocalBackendPort();
    const dataDir: string = pickDataDir(context);
    BackendManager.dataDir = dataDir;
    const proxyStatePath: string = pickSystemProxyStatePath(context, dataDir);
    await startSystemProxyMonitoring(proxyStatePath);
    hilog.info(DOMAIN, TAG, 'forwarding live system HTTP proxy state file: %{public}s', proxyStatePath);
    const entryParams: string = buildEntryParams(context, undefined, proxyStatePath, dataDir, port);
    const rc: string = startBackend(entryParams);
    hilog.info(DOMAIN, TAG, 'startBackend(port=%{public}d) -> %{public}s', port, rc);
    if (rc.startsWith('err:')) {
      BackendManager.lastLaunchError = rc;
      BackendManager.resetLaunchState();
      return false;
    }
    BackendManager.setInProcess();
    return true;
  } catch (e) {
    const detail: string = e instanceof Error ? e.message : String(e);
    BackendManager.lastLaunchError = `failed:${detail}`;
    BackendManager.resetLaunchState();
    hilog.error(DOMAIN, TAG, 'startBackend threw: %{public}s', detail);
    return false;
  }
}
