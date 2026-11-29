import fs from '@ohos.file.fs';

export const STARTUP_DIAGNOSTICS_FILE: string = 'startup-state.json';
const STARTUP_DIAGNOSTICS_TMP_FILE: string = 'startup-state.json.tmp';

/**
 * Atomically persists the latest structured frontend startup diagnostics JSON
 * under the app's filesDir so crash exports capture cold-start state and any
 * hanging or failing startup task / extension.
 */
export function writeStartupDiagnostics(filesDir: string, json: string): void {
  const trimmed: string = json.trim();
  if (trimmed === '') {
    return;
  }
  const tmpPath: string = filesDir + '/' + STARTUP_DIAGNOSTICS_TMP_FILE;
  const targetPath: string = filesDir + '/' + STARTUP_DIAGNOSTICS_FILE;
  const file = fs.openSync(tmpPath, fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.TRUNC);
  try {
    fs.writeSync(file.fd, trimmed);
  } finally {
    fs.closeSync(file);
  }
  fs.renameSync(tmpPath, targetPath);
}

/**
 * Reads the persisted startup diagnostics JSON if present and non-empty.
 */
export function readStartupDiagnostics(filesDir: string): string | null {
  const targetPath: string = filesDir + '/' + STARTUP_DIAGNOSTICS_FILE;
  let size: number = 0;
  try {
    size = fs.statSync(targetPath).size;
  } catch {
    return null;
  }
  if (size <= 0) {
    return null;
  }
  try {
    const text: string = fs.readTextSync(targetPath);
    return text.trim() === '' ? null : text;
  } catch {
    return null;
  }
}
