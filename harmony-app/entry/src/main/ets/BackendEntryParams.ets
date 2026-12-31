export interface SystemProxyEnv {
  url: string;
  bypass: string[];
}

export interface SystemProxyStatePayload {
  url: string;
  bypass: string[];
}

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code: number = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function hasControlOrWhitespace(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code: number = text.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Formats a HarmonyOS `connection.HttpProxy` snapshot into the environment
 * payload understood by the embedded Node.js backend, or returns `undefined`
 * when no valid HTTP proxy is active.
 */
export function formatSystemProxyEnv(
  host: string,
  port: number,
  exclusionList: string[]
): SystemProxyEnv | undefined {
  const trimmedHost: string = host.trim();
  if (trimmedHost.length === 0 || hasControlOrWhitespace(trimmedHost)) {
    return undefined;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return undefined;
  }
  const formattedHost: string =
    trimmedHost.includes(':') && !trimmedHost.startsWith('[')
      ? `[${trimmedHost}]`
      : trimmedHost;
  const bypass: string[] = [];
  for (let i = 0; i < exclusionList.length; i++) {
    const raw: string = exclusionList[i];
    if (hasControlChar(raw)) {
      continue;
    }
    const parts: string[] = raw.split(/[,;|]/);
    for (let j = 0; j < parts.length; j++) {
      const item: string = parts[j].trim();
      if (item.length > 0 && !hasControlOrWhitespace(item) && !bypass.includes(item)) {
        bypass.push(item);
      }
    }
  }
  return {
    url: `http://${formattedHost}:${port}`,
    bypass
  };
}

/**
 * Serializes a HarmonyOS `SystemProxyEnv` snapshot into the JSON state file
 * format consumed by the embedded Node.js backend (`LUKER_SYSTEM_PROXY_FILE`).
 */
export function formatSystemProxyStateJson(systemProxy?: SystemProxyEnv): string {
  const payload: SystemProxyStatePayload = {
    url: systemProxy !== undefined ? systemProxy.url : '',
    bypass: systemProxy !== undefined ? systemProxy.bypass : []
  };
  return JSON.stringify(payload);
}

/**
 * Normalizes a runtime version token into a single safe directory name under
 * `<cacheDir>/node-compile-cache/`.
 */
export function sanitizeCompileCacheVersion(raw: string): string {
  const trimmed: string = raw.trim();
  if (trimmed.length === 0) {
    return 'default';
  }
  const normalized: string = trimmed.replace(/[^A-Za-z0-9._-]/g, '_');
  return normalized.length > 0 ? normalized : 'default';
}

/**
 * The key=value lines the native node launcher parses.
 *
 * Kept apart from the launcher so the parameter contract can be checked
 * without loading the native node library. The launcher passes every key it
 * does not recognise straight into the node process environment, which is how
 * the backend receives the OS HTTP proxy settings and compile cache path.
 */
export function assembleEntryParams(
  dataDir: string,
  scriptPath: string,
  port: number,
  systemProxy?: SystemProxyEnv,
  compileCacheDir?: string,
  systemProxyFile?: string
): string {
  const lines: string[] = [
    `dataDir=${dataDir}`,
    `script=${scriptPath}`,
    `port=${port}`
  ];
  const trimmedProxyFile: string = systemProxyFile !== undefined ? systemProxyFile.trim() : '';
  if (trimmedProxyFile.length > 0) {
    lines.push(`LUKER_SYSTEM_PROXY_FILE=${trimmedProxyFile}`);
  } else if (
    systemProxy !== undefined
    && systemProxy.url.length > 0
    && !hasControlOrWhitespace(systemProxy.url)
  ) {
    lines.push(`LUKER_SYSTEM_PROXY_URL=${systemProxy.url}`);
    const safeBypass: string[] = [];
    for (let i = 0; i < systemProxy.bypass.length; i++) {
      const item: string = systemProxy.bypass[i].trim();
      if (item.length > 0 && !hasControlOrWhitespace(item) && !safeBypass.includes(item)) {
        safeBypass.push(item);
      }
    }
    if (safeBypass.length > 0) {
      lines.push(`LUKER_SYSTEM_PROXY_BYPASS=${safeBypass.join(',')}`);
    }
  }
  const trimmedCacheDir: string = compileCacheDir !== undefined ? compileCacheDir.trim() : '';
  if (trimmedCacheDir.length > 0) {
    lines.push(`NODE_COMPILE_CACHE=${trimmedCacheDir}`);
  }
  return lines.join('\n');
}
