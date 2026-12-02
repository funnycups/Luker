export interface SystemProxyEnv {
  url: string;
  bypass: string[];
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
    const parts: string[] = raw.split(/[,;|]/);
    for (let j = 0; j < parts.length; j++) {
      const item: string = parts[j].trim();
      if (item.length > 0 && !bypass.includes(item)) {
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
 * The key=value lines the native node launcher parses.
 *
 * Kept apart from the launcher so the parameter contract can be checked
 * without loading the native node library. The launcher passes every key it
 * does not recognise straight into the node process environment, which is how
 * the capture client learns which process hosts the WebView and how the
 * backend receives the OS HTTP proxy settings.
 */
export function assembleEntryParams(
  dataDir: string,
  scriptPath: string,
  port: number,
  hostPid: number,
  systemProxy?: SystemProxyEnv
): string {
  const lines: string[] = [
    `dataDir=${dataDir}`,
    `script=${scriptPath}`,
    `port=${port}`,
    `LUKER_HOST_PID=${hostPid}`
  ];
  if (systemProxy !== undefined && systemProxy.url.length > 0) {
    lines.push(`LUKER_SYSTEM_PROXY_URL=${systemProxy.url}`);
    if (systemProxy.bypass.length > 0) {
      lines.push(`LUKER_SYSTEM_PROXY_BYPASS=${systemProxy.bypass.join(',')}`);
    }
  }
  return lines.join('\n');
}
