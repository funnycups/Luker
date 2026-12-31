import fs from '@ohos.file.fs';
import { zlib } from '@kit.BasicServicesKit';
import { deviceInfo } from '@kit.BasicServicesKit';
import { systemShare } from '@kit.ShareKit';
import { uniformTypeDescriptor as utd } from '@kit.ArkData';
import { fileUri } from '@kit.CoreFileKit';
import { common, bundleManager } from '@kit.AbilityKit';
import BuildProfile from 'BuildProfile';
import { getBackendStatus } from 'libnode_ctl.so';
import { readAll, StoredReport } from './CrashReportStore';
import { readStartupDiagnostics, STARTUP_DIAGNOSTICS_FILE } from './StartupDiagnosticsStore';
import { AppConfig } from '../AppConfig';
import { BackendManager } from '../BackendManager';
import {
  DIAGNOSTICS_ZIP_RETENTION_COUNT,
  DiagnosticZipEntry,
  selectDiagnosticZipsToPrune,
} from '../BridgeSecurityPolicy';
import { originOf } from '../ExternalLinkPolicy';
import { flavorName, formatDiagnosticsEndpoint } from '../LitePolicy';

const TAIL_BYTES: number = 512 * 1024;

function ensureDir(dir: string): void {
  try {
    fs.mkdirSync(dir, true);
  } catch {
    // exists
  }
}

function writeText(path: string, text: string): void {
  const file = fs.openSync(path, fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.TRUNC);
  fs.writeSync(file.fd, text);
  fs.closeSync(file);
}

function clearDirFiles(dir: string): void {
  let names: string[] = [];
  try {
    names = fs.listFileSync(dir);
  } catch {
    return;
  }
  for (let i = 0; i < names.length; i++) {
    try {
      fs.unlinkSync(dir + '/' + names[i]);
    } catch {
      // ignore non-file or missing
    }
  }
}

function copyNewestTrace(captureDir: string, tracesStagingDir: string): void {
  let names: string[] = [];
  try {
    names = fs.listFileSync(captureDir);
  } catch {
    return;
  }
  let bestName: string = '';
  let bestMtime: number = -1;
  for (let i = 0; i < names.length; i++) {
    const name: string = names[i];
    if (!name.startsWith('luker-trace-') || !name.endsWith('.json')) {
      continue;
    }
    try {
      const stat = fs.statSync(captureDir + '/' + name);
      if (stat.size <= 0) {
        continue;
      }
      if (stat.mtime > bestMtime || (stat.mtime === bestMtime && name > bestName)) {
        bestMtime = stat.mtime;
        bestName = name;
      }
    } catch {
      // skip unreadable entry
    }
  }
  if (bestName === '') {
    return;
  }
  ensureDir(tracesStagingDir);
  try {
    fs.copyFileSync(captureDir + '/' + bestName, tracesStagingDir + '/' + bestName);
  } catch {
    // ignore copy error so crash logs still export
  }
}

function copyTail(src: string, dst: string): void {
  let size: number = 0;
  try {
    size = fs.statSync(src).size;
  } catch {
    writeText(dst, '<log not found: ' + src + '>');
    return;
  }
  const start: number = size > TAIL_BYTES ? size - TAIL_BYTES : 0;
  const len: number = size - start;
  const inFile = fs.openSync(src, fs.OpenMode.READ_ONLY);
  const buf: ArrayBuffer = new ArrayBuffer(len);
  const bytesRead: number = fs.readSync(inFile.fd, buf, { offset: start, length: len });
  fs.closeSync(inFile);
  const outFile = fs.openSync(dst, fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.TRUNC);
  fs.writeSync(outFile.fd, buf.slice(0, bytesRead));
  fs.closeSync(outFile);
}

function buildSummary(filesDir: string): string {
  const isLite: boolean = AppConfig.isLiteBuild();
  const lines: string[] = [];
  lines.push(isLite ? 'Luker Lite diagnostics bundle' : 'Luker diagnostics bundle');
  lines.push('generatedAt=' + new Date().toISOString());
  lines.push('device=' + deviceInfo.brand + ' ' + deviceInfo.productModel);
  lines.push('os=' + deviceInfo.osFullName);
  let resolvedBundleName: string = BuildProfile.BUNDLE_NAME;
  try {
    const info = bundleManager.getBundleInfoForSelfSync(
      bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT);
    if (info.name && info.name.length > 0) {
      resolvedBundleName = info.name;
    }
    lines.push('bundleName=' + resolvedBundleName);
    lines.push('versionName=' + info.versionName + ', versionCode=' + info.versionCode);
  } catch {
    lines.push('bundleName=' + resolvedBundleName);
    lines.push('versionName=<unknown>');
  }
  lines.push('flavor=' + flavorName(isLite));
  const resolvedUrl: string = AppConfig.resolveBaseUrl();
  const endpointOrigin: string = originOf(resolvedUrl);
  lines.push('endpoint=' + formatDiagnosticsEndpoint(endpointOrigin.length > 0 ? endpointOrigin : resolvedUrl));
  if (!isLite) {
    let backend: string = '<unavailable>';
    try {
      backend = getBackendStatus();
    } catch {
      // keep default
    }
    lines.push('backendStatus=' + backend);
  }
  lines.push('filesDir=' + filesDir);
  return lines.join('\n');
}

function pruneOldDiagnosticZips(cacheDir: string, protectedZipName: string): void {
  let names: string[] = [];
  try {
    names = fs.listFileSync(cacheDir);
  } catch {
    return;
  }
  const entries: Array<DiagnosticZipEntry> = [];
  for (let i = 0; i < names.length; i++) {
    const name: string = names[i];
    if (!name.startsWith('luker-diagnostics-') || !name.endsWith('.zip')) {
      continue;
    }
    let mtime: number = 0;
    try {
      mtime = fs.statSync(cacheDir + '/' + name).mtime;
    } catch {
      continue;
    }
    entries.push({ name: name, mtime: mtime });
  }
  const stale: Array<string> = selectDiagnosticZipsToPrune(
    entries,
    DIAGNOSTICS_ZIP_RETENTION_COUNT,
    protectedZipName,
  );
  for (let i = 0; i < stale.length; i++) {
    try {
      fs.unlinkSync(cacheDir + '/' + stale[i]);
    } catch {
      // ignore already removed file
    }
  }
}

export async function exportTo(context: common.UIAbilityContext): Promise<string> {
  const isLite: boolean = AppConfig.isLiteBuild();
  const filesDir: string = context.filesDir;
  const nodeLogDir: string = BackendManager.dataDir !== '' ? BackendManager.dataDir : filesDir;
  const staging: string = context.cacheDir + '/diagnostics';
  ensureDir(staging);
  ensureDir(staging + '/crashes');
  if (!isLite) {
    ensureDir(staging + '/node');
  } else {
    clearDirFiles(staging + '/node');
  }

  writeText(staging + '/summary.txt', buildSummary(filesDir));

  const startupSnapshot: string | null = readStartupDiagnostics(filesDir);
  const stagedStartupPath: string = staging + '/' + STARTUP_DIAGNOSTICS_FILE;
  if (startupSnapshot !== null) {
    writeText(stagedStartupPath, startupSnapshot);
  } else {
    try {
      fs.unlinkSync(stagedStartupPath);
    } catch {
      // absent
    }
  }

  const reports: StoredReport[] = readAll(filesDir);
  for (let i = 0; i < reports.length; i++) {
    writeText(staging + '/crashes/' + reports[i].name, reports[i].body);
  }

  if (!isLite) {
    copyTail(nodeLogDir + '/node-boot.log', staging + '/node/node-boot.log');
    copyTail(nodeLogDir + '/node-boot.prev.log', staging + '/node/node-boot.prev.log');
    copyTail(nodeLogDir + '/bootstrap.log', staging + '/node/bootstrap.log');
  }

  clearDirFiles(staging + '/traces');
  copyNewestTrace(filesDir + '/cdp', staging + '/traces');

  const zipName: string = 'luker-diagnostics-' + Date.now() + '.zip';
  const zipPath: string = context.cacheDir + '/' + zipName;
  await zlib.compressFile(staging, zipPath, {
    level: zlib.CompressLevel.COMPRESS_LEVEL_DEFAULT_COMPRESSION,
    memLevel: zlib.MemLevel.MEM_LEVEL_DEFAULT,
    strategy: zlib.CompressStrategy.COMPRESS_STRATEGY_DEFAULT_STRATEGY
  });
  pruneOldDiagnosticZips(context.cacheDir, zipName);

  const record: systemShare.SharedRecord = {
    utd: utd.UniformDataType.ARCHIVE,
    uri: fileUri.getUriFromPath(zipPath),
    title: context.resourceManager.getStringSync(
      isLite ? $r('app.string.export_share_title_lite').id : $r('app.string.export_share_title').id)
  };
  const data: systemShare.SharedData = new systemShare.SharedData(record);
  const controller: systemShare.ShareController = new systemShare.ShareController(data);
  try {
    await controller.show(context, {
      selectionMode: systemShare.SelectionMode.SINGLE,
      previewMode: systemShare.SharePreviewMode.DEFAULT
    });
  } catch (e) {
    throw new Error('share failed for ' + zipPath + ': ' + String(e));
  }
  return zipPath;
}
