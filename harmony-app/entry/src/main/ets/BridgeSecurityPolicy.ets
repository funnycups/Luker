import { originOf } from './ExternalLinkPolicy';

export const DEFAULT_DOWNLOAD_FILE_NAME: string = 'luker-download';
// Retain only the 3 most recent exported diagnostics zips under cacheDir.
export const DIAGNOSTICS_ZIP_RETENTION_COUNT: number = 3;
export const DIAGNOSTICS_ZIP_PREFIX: string = 'luker-diagnostics-';
export const DIAGNOSTICS_ZIP_SUFFIX: string = '.zip';

export interface DiagnosticZipEntry {
  name: string;
  mtime: number;
}

const HTTP_PREFIX: string = 'http://';
const HTTPS_PREFIX: string = 'https://';

function isHttpOrigin(origin: string): boolean {
  return origin.startsWith(HTTP_PREFIX) || origin.startsWith(HTTPS_PREFIX);
}

/**
 * Returns true when `candidateOrigin` matches `appOrigin` or represents a
 * same-hostname default-port `http -> https` TLS upgrade of `appOrigin`.
 * Never permits `https -> http` downgrades or cross-port matches.
 */
export function isAllowedAppOrigin(candidateOrigin: string, appOrigin: string): boolean {
  if (!isHttpOrigin(appOrigin) || candidateOrigin.length === 0) {
    return false;
  }
  if (candidateOrigin === appOrigin) {
    return true;
  }
  if (appOrigin.startsWith(HTTP_PREFIX)) {
    const authority: string = appOrigin.substring(HTTP_PREFIX.length);
    const isDefaultPort: boolean = authority.startsWith('[')
      ? authority.endsWith(']')
      : !authority.includes(':');
    if (isDefaultPort && authority.length > 0 && candidateOrigin === HTTPS_PREFIX + authority) {
      return true;
    }
  }
  return false;
}

/**
 * Authorizes a privileged `LukerHarmony` bridge invocation.
 *
 * Requires:
 * 1. `configuredBaseUrl` resolves to a valid HTTP(S) app origin.
 * 2. The tracked main-frame URL (`currentMainFrameUrl`) matches `appOrigin`
 *    (or its same-host default-port HTTPS upgrade).
 * 3. When available, `livePageUrl` (`controller.getUrl()`) matches `appOrigin`.
 * 4. When available, `callingFrameUrl` (`controller.getLastJavascriptProxyCallingFrameUrl()`)
 *    matches `appOrigin`, blocking cross-origin, `data:`, and `srcdoc` iframes.
 */
export function isAuthorizedBridgeCaller(
  currentMainFrameUrl: string,
  configuredBaseUrl: string,
  livePageUrl: string = '',
  callingFrameUrl: string = '',
): boolean {
  const appOrigin: string = originOf(configuredBaseUrl);
  if (!isHttpOrigin(appOrigin)) {
    return false;
  }
  const mainOrigin: string = originOf(currentMainFrameUrl);
  if (!isAllowedAppOrigin(mainOrigin, appOrigin)) {
    return false;
  }
  if (livePageUrl.length > 0 && !isAllowedAppOrigin(originOf(livePageUrl), appOrigin)) {
    return false;
  }
  if (callingFrameUrl.length > 0 && !isAllowedAppOrigin(originOf(callingFrameUrl), appOrigin)) {
    return false;
  }
  return true;
}

/**
 * Updates the tracked main-frame document URL only for committed page
 * lifecycle transitions (`page_begin`, `page_end`, `reset`), ignoring
 * intercepted download requests (`load_intercept`) such as `blob:` or `data:`
 * links that never navigate the active document.
 */
export function nextTrackedMainFrameUrl(
  currentMainFrameUrl: string,
  eventKind: 'load_intercept' | 'page_begin' | 'page_end' | 'reset',
  eventUrl: string = '',
): string {
  if (eventKind === 'load_intercept') {
    return currentMainFrameUrl;
  }
  if (eventKind === 'reset') {
    return '';
  }
  return eventUrl;
}

/**
 * Sanitizes a browser-suggested download file name into a safe single path
 * segment by stripping path separators (`/` and `\`), control characters,
 * `..` traversal sequences, and leading/trailing dots and whitespace.
 * Falls back to `luker-download` when empty.
 */
export function sanitizeDownloadFileName(raw: string | undefined | null): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    return DEFAULT_DOWNLOAD_FILE_NAME;
  }
  let cleaned: string = '';
  for (let i = 0; i < raw.length; i++) {
    const code: number = raw.charCodeAt(i);
    if (code <= 0x1F || code === 0x7F) {
      continue;
    }
    const ch: string = raw.charAt(i);
    if (ch === '/' || ch === '\\') {
      continue;
    }
    cleaned += ch;
  }
  while (cleaned.includes('..')) {
    cleaned = cleaned.replace(/\.\./g, '');
  }
  let start: number = 0;
  let end: number = cleaned.length;
  while (start < end) {
    const ch: string = cleaned.charAt(start);
    if (ch === '.' || ch <= ' ') {
      start += 1;
    } else {
      break;
    }
  }
  while (end > start) {
    const ch: string = cleaned.charAt(end - 1);
    if (ch === '.' || ch <= ' ') {
      end -= 1;
    } else {
      break;
    }
  }
  cleaned = cleaned.substring(start, end);
  if (cleaned.length === 0 || cleaned === '.' || cleaned === '..') {
    return DEFAULT_DOWNLOAD_FILE_NAME;
  }
  return cleaned;
}

/**
 * Returns the filenames of stale `luker-diagnostics-*.zip` archives to remove
 * so at most `keepCount` archives remain (always keeping `protectedName`).
 */
export function selectDiagnosticZipsToPrune(
  entries: Array<DiagnosticZipEntry>,
  keepCount: number = DIAGNOSTICS_ZIP_RETENTION_COUNT,
  protectedName: string = '',
): Array<string> {
  if (keepCount < 0) {
    return [];
  }
  const matching: Array<DiagnosticZipEntry> = [];
  for (let i = 0; i < entries.length; i++) {
    const entry: DiagnosticZipEntry = entries[i];
    if (entry.name.startsWith(DIAGNOSTICS_ZIP_PREFIX) && entry.name.endsWith(DIAGNOSTICS_ZIP_SUFFIX)) {
      matching.push(entry);
    }
  }
  if (matching.length <= keepCount) {
    return [];
  }
  matching.sort((a: DiagnosticZipEntry, b: DiagnosticZipEntry): number => {
    const aProtected: boolean = protectedName.length > 0 && a.name === protectedName;
    const bProtected: boolean = protectedName.length > 0 && b.name === protectedName;
    if (aProtected !== bProtected) {
      return aProtected ? -1 : 1;
    }
    if (b.mtime !== a.mtime) {
      return b.mtime - a.mtime;
    }
    if (a.name === b.name) {
      return 0;
    }
    return a.name > b.name ? -1 : 1;
  });
  const stale: Array<string> = [];
  for (let i = keepCount; i < matching.length; i++) {
    stale.push(matching[i].name);
  }
  return stale;
}
