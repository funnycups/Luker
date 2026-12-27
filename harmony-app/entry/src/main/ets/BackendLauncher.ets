import fs from '@ohos.file.fs';
import { common } from '@kit.AbilityKit';
import { connection } from '@kit.NetworkKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { startBackend } from 'libnode_ctl.so';
import { AppConfig } from './AppConfig';
import { BackendManager } from './BackendManager';
import {
  assembleEntryParams,
  formatSystemProxyEnv,
  sanitizeCompileCacheVersion,
  SystemProxyEnv
} from './BackendEntryParams';

const TAG: string = 'luker.boot';
const DOMAIN: number = 0xE1EC;
const BACKEND_PORT: number = 8000;
const EL2_APP_FILES: string = '/data/storage/el2/base/files';
const DATA_SUBDIR: string = 'luker-data';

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

export function buildEntryParams(context: common.Context, systemProxy?: SystemProxyEnv): string {
  const dataDir: string = pickDataDir(context);
  BackendManager.dataDir = dataDir;
  const scriptPath: string = resolveScriptPath(context.bundleCodeDir);
  const compileCacheDir: string | undefined = prepareCompileCacheDir(context, scriptPath);
  const entryParams: string = assembleEntryParams(dataDir, scriptPath, BACKEND_PORT, systemProxy, compileCacheDir);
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
  try {
    const systemProxy: SystemProxyEnv | undefined = await readSystemHttpProxy();
    if (systemProxy !== undefined) {
      hilog.info(DOMAIN, TAG, 'forwarding system HTTP proxy: %{public}s', systemProxy.url);
    }
    const entryParams: string = buildEntryParams(context, systemProxy);
    const rc: string = startBackend(entryParams);
    hilog.info(DOMAIN, TAG, 'startBackend -> %{public}s', rc);
    if (rc.startsWith('err:')) {
      return false;
    }
    BackendManager.setInProcess();
    return true;
  } catch (e) {
    hilog.error(DOMAIN, TAG, 'startBackend threw: %{public}s', JSON.stringify(e));
    return false;
  }
}
