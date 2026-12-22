// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import { execFile } from 'node:child_process';
import process from 'node:process';
import { promisify } from 'node:util';
import {
    parseProxyBypassList,
    shouldBypassProxy,
    validateSupportedProxyUrl,
} from './request-proxy.js';

const execFileAsync = promisify(execFile);

const WINDOWS_INTERNET_SETTINGS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
// Short coalescing window (ms) so bursts of concurrent outbound requests share one OS query
// while still reflecting manual OS proxy toggles promptly.
const DEFAULT_OS_PROXY_CACHE_TTL_MS = 2000;

/**
 * @typedef {object} OsProxyConfig
 * @property {string} http
 * @property {string} https
 * @property {string} socks
 * @property {string} all
 * @property {string} pac
 * @property {string[]} bypass
 */

/**
 * Formats a host and optional port into a URL authority, bracketing raw IPv6 literals.
 * @param {string} rawHost
 * @param {string | number | undefined} rawPort
 * @returns {string}
 */
function formatHostPort(rawHost, rawPort) {
    const host = String(rawHost ?? '').trim();
    if (!host) {
        return '';
    }
    const port = String(rawPort ?? '').trim();
    const isBareIpv6 = host.includes(':') && !host.startsWith('[') && !host.endsWith(']');
    const formattedHost = isBareIpv6 ? `[${host}]` : host;
    return port ? `${formattedHost}:${port}` : formattedHost;
}

/**
 * Normalizes a raw proxy endpoint string into a supported proxy URL.
 * Bare `host:port` values receive `defaultProtocol` (defaults to `http`).
 * @param {unknown} rawValue
 * @param {string} [defaultProtocol='http']
 * @returns {string}
 */
export function normalizeProxyEndpoint(rawValue, defaultProtocol = 'http') {
    const trimmed = String(rawValue ?? '').trim();
    if (!trimmed) {
        return '';
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
        return validateSupportedProxyUrl(trimmed);
    }
    return validateSupportedProxyUrl(`${defaultProtocol}://${trimmed}`);
}

/**
 * Normalizes a PAC script URL into the `pac+<scheme>://...` format accepted by `proxy-agent`.
 * @param {unknown} rawUrl
 * @returns {string}
 */
export function normalizePacProxyUrl(rawUrl) {
    const trimmed = String(rawUrl ?? '').trim();
    if (!trimmed) {
        return '';
    }
    if (/^pac\+/i.test(trimmed)) {
        return validateSupportedProxyUrl(trimmed);
    }
    if (/^(?:https?|file|ftp|data):/i.test(trimmed)) {
        return validateSupportedProxyUrl(`pac+${trimmed}`);
    }
    return '';
}

/**
 * Returns true if the parsed OS proxy config contains at least one active proxy target.
 * @param {OsProxyConfig | null | undefined} config
 * @returns {boolean}
 */
export function hasConfiguredOsProxy(config) {
    if (!config) {
        return false;
    }
    return Boolean(config.http || config.https || config.socks || config.all || config.pac);
}

/**
 * Parses `reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"` output.
 * Supports both single-endpoint and per-protocol (`http=...;https=...;socks=...`) `ProxyServer`
 * values, `ProxyOverride` bypass lists, and `AutoConfigURL` PAC scripts.
 * @param {string} output
 * @returns {OsProxyConfig}
 */
export function parseWindowsInternetSettings(output) {
    /** @type {OsProxyConfig} */
    const config = {
        http: '',
        https: '',
        socks: '',
        all: '',
        pac: '',
        bypass: [],
    };

    /** @type {Map<string, string>} */
    const values = new Map();
    for (const rawLine of String(output ?? '').split(/\r?\n/)) {
        const match = /^\s*(\S+)\s+REG_[A-Z0-9_]+\s*(.*)$/i.exec(rawLine);
        if (!match) {
            continue;
        }
        values.set(match[1].toLowerCase(), match[2].trim());
    }

    const proxyEnableRaw = values.get('proxyenable') ?? '';
    const proxyEnabled = proxyEnableRaw !== '' && Number.parseInt(proxyEnableRaw, 0) === 1;
    const proxyServer = values.get('proxyserver') ?? '';
    const proxyOverride = values.get('proxyoverride') ?? '';
    const autoConfigUrl = values.get('autoconfigurl') ?? '';

    if (proxyOverride) {
        config.bypass = parseProxyBypassList(proxyOverride);
    }

    if (proxyEnabled && proxyServer) {
        const segments = proxyServer.split(';').map(item => item.trim()).filter(Boolean);
        const hasProtocolAssignments = segments.some(segment => /^[a-z0-9]+=/i.test(segment));

        if (hasProtocolAssignments) {
            for (const segment of segments) {
                const eqIndex = segment.indexOf('=');
                if (eqIndex <= 0) {
                    continue;
                }
                const scheme = segment.slice(0, eqIndex).trim().toLowerCase();
                const endpoint = segment.slice(eqIndex + 1).trim();
                if (!endpoint) {
                    continue;
                }
                if (scheme === 'http') {
                    config.http = normalizeProxyEndpoint(endpoint, 'http');
                } else if (scheme === 'https') {
                    // WinINET `https=host:port` specifies an HTTP CONNECT proxy for HTTPS traffic.
                    config.https = normalizeProxyEndpoint(endpoint, 'http');
                } else if (scheme === 'socks' || scheme === 'socks5') {
                    config.socks = normalizeProxyEndpoint(endpoint, 'socks5');
                } else if (scheme === 'socks4') {
                    config.socks = normalizeProxyEndpoint(endpoint, 'socks4');
                }
            }
        } else {
            config.all = normalizeProxyEndpoint(proxyServer, 'http');
        }
    }

    if (autoConfigUrl) {
        config.pac = normalizePacProxyUrl(autoConfigUrl);
    }

    return config;
}

/**
 * Parses `scutil --proxy` output on macOS.
 * @param {string} output
 * @returns {OsProxyConfig}
 */
export function parseMacScutilProxy(output) {
    /** @type {OsProxyConfig} */
    const config = {
        http: '',
        https: '',
        socks: '',
        all: '',
        pac: '',
        bypass: [],
    };

    /** @type {Map<string, string>} */
    const entries = new Map();
    const exceptions = [];
    let inExceptionsArray = false;

    for (const rawLine of String(output ?? '').split(/\r?\n/)) {
        if (inExceptionsArray) {
            if (/^\s*\}\s*$/.test(rawLine)) {
                inExceptionsArray = false;
                continue;
            }
            const itemMatch = /^\s*\d+\s*:\s*(.+?)\s*$/.exec(rawLine);
            if (itemMatch && itemMatch[1]) {
                exceptions.push(itemMatch[1].trim());
            }
            continue;
        }

        if (/^\s*ExceptionsList\s*:\s*<array>\s*\{\s*$/.test(rawLine)) {
            inExceptionsArray = true;
            continue;
        }

        const kvMatch = /^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/.exec(rawLine);
        if (kvMatch) {
            entries.set(kvMatch[1], kvMatch[2]);
        }
    }

    if (exceptions.length > 0) {
        config.bypass = parseProxyBypassList(exceptions);
    }

    if (entries.get('HTTPEnable') === '1') {
        const host = entries.get('HTTPProxy') ?? '';
        const port = entries.get('HTTPPort') ?? '';
        if (host) {
            config.http = normalizeProxyEndpoint(formatHostPort(host, port), 'http');
        }
    }

    if (entries.get('HTTPSEnable') === '1') {
        const host = entries.get('HTTPSProxy') ?? '';
        const port = entries.get('HTTPSPort') ?? '';
        if (host) {
            // macOS HTTPSProxy points to an HTTP CONNECT proxy unless an explicit scheme is present.
            config.https = normalizeProxyEndpoint(formatHostPort(host, port), 'http');
        }
    }

    if (entries.get('SOCKSEnable') === '1') {
        const host = entries.get('SOCKSProxy') ?? '';
        const port = entries.get('SOCKSPort') ?? '';
        if (host) {
            config.socks = normalizeProxyEndpoint(formatHostPort(host, port), 'socks5');
        }
    }

    if (entries.get('ProxyAutoConfigEnable') === '1') {
        const pacUrl = entries.get('ProxyAutoConfigURLString') ?? '';
        if (pacUrl) {
            config.pac = normalizePacProxyUrl(pacUrl);
        }
    }

    return config;
}

/**
 * Parses standard proxy environment variables (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY`).
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env=process.env]
 * @returns {OsProxyConfig}
 */
export function parseEnvProxyConfig(env = process.env) {
    const source = env ?? {};
    const rawHttp = source.HTTP_PROXY || source.http_proxy || '';
    const rawHttps = source.HTTPS_PROXY || source.https_proxy || '';
    const rawAll = source.ALL_PROXY || source.all_proxy || '';
    const rawBypass = source.NO_PROXY || source.no_proxy || '';

    return {
        http: normalizeProxyEndpoint(rawHttp, 'http'),
        https: normalizeProxyEndpoint(rawHttps, 'http'),
        socks: '',
        all: normalizeProxyEndpoint(rawAll, 'http'),
        pac: '',
        bypass: parseProxyBypassList(rawBypass),
    };
}

/**
 * Selects the effective proxy URL for `targetUrl` from a parsed `OsProxyConfig`,
 * respecting bypass rules and always bypassing loopback targets.
 * @param {OsProxyConfig | null | undefined} config
 * @param {string} targetUrl
 * @returns {string}
 */
export function selectProxyFromOsConfig(config, targetUrl) {
    if (!hasConfiguredOsProxy(config)) {
        return '';
    }

    if (shouldBypassProxy(targetUrl, config.bypass, { bypassLoopback: true })) {
        return '';
    }

    let protocol = 'https:';
    try {
        protocol = new URL(targetUrl).protocol.toLowerCase();
    } catch {
        return '';
    }

    const candidates = (protocol === 'https:' || protocol === 'wss:')
        ? [config.https, config.http, config.socks, config.all, config.pac]
        : [config.http, config.socks, config.all, config.pac];

    for (const candidate of candidates) {
        if (candidate) {
            return candidate;
        }
    }

    return '';
}

/**
 * Queries the host OS proxy configuration on Windows or macOS.
 * Returns `null` on unsupported platforms or when the OS has no proxy settings key.
 * @param {{
 *   platform?: NodeJS.Platform,
 *   execFileImpl?: (file: string, args: string[], options?: object) => Promise<{ stdout: string, stderr?: string }>,
 * }} [options]
 * @returns {Promise<OsProxyConfig | null>}
 */
export async function queryNativeOsProxyConfig({
    platform = process.platform,
    execFileImpl = execFileAsync,
} = {}) {
    if (platform === 'win32') {
        try {
            const { stdout } = await execFileImpl('reg', ['query', WINDOWS_INTERNET_SETTINGS_KEY], {
                windowsHide: true,
                encoding: 'utf8',
            });
            return parseWindowsInternetSettings(stdout);
        } catch (error) {
            // `reg query` exits with code 1 when the registry key does not exist.
            if (error?.code === 'ENOENT' || error?.code === 1) {
                return null;
            }
            console.warn('[System Proxy] Failed to query Windows Internet Settings:', error?.message || error);
            return null;
        }
    }

    if (platform === 'darwin') {
        try {
            const { stdout } = await execFileImpl('scutil', ['--proxy'], {
                encoding: 'utf8',
            });
            return parseMacScutilProxy(stdout);
        } catch (error) {
            if (error?.code === 'ENOENT') {
                return null;
            }
            console.warn('[System Proxy] Failed to query macOS system proxy:', error?.message || error);
            return null;
        }
    }

    return null;
}

/**
 * Creates a dynamic resolver function compatible with `setSystemProxyResolver()`.
 * Precedence:
 * 1. Explicit proxy environment variables (`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`)
 * 2. Native OS proxy settings (Windows Internet Settings registry / macOS `scutil --proxy`)
 *
 * @param {{
 *   platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
 *   execFileImpl?: (file: string, args: string[], options?: object) => Promise<{ stdout: string, stderr?: string }>,
 *   cacheTtlMs?: number,
 *   now?: () => number,
 * }} [options]
 * @returns {((targetUrl: string) => Promise<string>) & { hasActiveProxy: () => Promise<boolean>, clearCache: () => void }}
 */
export function createOsSystemProxyResolver({
    platform = process.platform,
    env = undefined,
    execFileImpl = execFileAsync,
    cacheTtlMs = DEFAULT_OS_PROXY_CACHE_TTL_MS,
    now = Date.now,
} = {}) {
    /** @type {{ config: OsProxyConfig | null, expiresAt: number } | null} */
    let cachedOsConfig = null;
    /** @type {Promise<OsProxyConfig | null> | null} */
    let inFlightQuery = null;

    async function getOsConfig() {
        const currentTime = now();
        if (cachedOsConfig && currentTime < cachedOsConfig.expiresAt) {
            return cachedOsConfig.config;
        }
        if (!inFlightQuery) {
            inFlightQuery = queryNativeOsProxyConfig({ platform, execFileImpl })
                .then((config) => {
                    cachedOsConfig = {
                        config,
                        expiresAt: now() + cacheTtlMs,
                    };
                    return config;
                })
                .finally(() => {
                    inFlightQuery = null;
                });
        }
        return inFlightQuery;
    }

    /**
     * @param {string} targetUrl
     * @returns {Promise<string>}
     */
    const resolver = async (targetUrl) => {
        const envConfig = parseEnvProxyConfig(env ?? process.env);
        if (hasConfiguredOsProxy(envConfig)) {
            return selectProxyFromOsConfig(envConfig, targetUrl);
        }

        const osConfig = await getOsConfig();
        return selectProxyFromOsConfig(osConfig, targetUrl);
    };

    resolver.hasActiveProxy = async () => {
        const envConfig = parseEnvProxyConfig(env ?? process.env);
        if (hasConfiguredOsProxy(envConfig)) {
            return true;
        }
        const osConfig = await getOsConfig();
        return hasConfiguredOsProxy(osConfig);
    };

    resolver.clearCache = () => {
        cachedOsConfig = null;
    };

    return resolver;
}
