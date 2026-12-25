// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import {
    parseProxyBypassList,
    parseUrlAllowingIpv6Zone,
    shouldBypassProxy,
    validateSupportedProxyUrl,
} from './request-proxy.js';
import { redactError } from './util/redact.js';

const execFileAsync = promisify(execFile);

const WINDOWS_INTERNET_SETTINGS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const MACOS_SCUTIL_PATH = '/usr/sbin/scutil';
const GNOME_PROXY_SCHEMA = 'org.gnome.system.proxy';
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
 * @property {boolean} [reversedBypass]
 */

function createEmptyOsProxyConfig() {
    return {
        http: '',
        https: '',
        socks: '',
        all: '',
        pac: '',
        bypass: [],
    };
}

function parsePositivePort(rawPort) {
    const trimmed = String(rawPort ?? '').trim();
    if (!trimmed || !/^\d+$/.test(trimmed)) {
        return null;
    }
    const portNum = Number(trimmed);
    return Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : null;
}

/**
 * Builds and validates a proxy URL from separate OS host and port fields
 * (macOS `scutil`, Linux GNOME `gsettings`, or KDE `kioslaverc` space-separated
 * host/port pairs), handling explicit scheme prefixes, raw IPv6 literals,
 * missing/zero ports, and optional credentials.
 * @param {string} rawHost
 * @param {string | number | undefined} rawPort
 * @param {string} [defaultProtocol='http']
 * @param {{ username?: string, password?: string }} [auth]
 * @returns {string}
 */
function buildHostPortEndpoint(rawHost, rawPort, defaultProtocol = 'http', auth = {}) {
    const host = String(rawHost ?? '').trim();
    if (!host) {
        return '';
    }
    const portStr = String(rawPort ?? '').trim();
    const parsedPort = portStr !== '' ? parsePositivePort(portStr) : null;
    if (portStr !== '' && parsedPort === null) {
        return '';
    }

    let candidateUrl = '';
    let hadExplicitTrailingSlash = false;

    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) {
        hadExplicitTrailingSlash = host.endsWith('/');
        let parsed;
        try {
            parsed = new URL(host);
        } catch {
            return '';
        }
        if (parsedPort !== null && !parsed.port) {
            parsed.port = String(parsedPort);
        }
        candidateUrl = parsed.toString();
    } else {
        const bracketedWithPort = /^\[([^\]]+)\]:(\d+)$/.exec(host);
        const hostWithPort = /^([^:]+):(\d+)$/.exec(host);
        let bareHost = host;
        let effectivePort = parsedPort;

        if (bracketedWithPort) {
            bareHost = `[${bracketedWithPort[1]}]`;
            effectivePort = effectivePort ?? parsePositivePort(bracketedWithPort[2]);
        } else if (hostWithPort) {
            bareHost = hostWithPort[1];
            effectivePort = effectivePort ?? parsePositivePort(hostWithPort[2]);
        }

        if (effectivePort === null) {
            return '';
        }
        const isBareIpv6 = bareHost.includes(':') && !bareHost.startsWith('[') && !bareHost.endsWith(']');
        const formattedHost = isBareIpv6 ? `[${bareHost}]` : bareHost;
        candidateUrl = `${defaultProtocol}://${formattedHost}:${effectivePort}`;
    }

    let parsedCandidate;
    try {
        parsedCandidate = new URL(candidateUrl);
    } catch {
        return '';
    }

    const username = String(auth?.username ?? '');
    const password = String(auth?.password ?? '');
    if (username || password) {
        parsedCandidate.username = encodeURIComponent(username);
        parsedCandidate.password = encodeURIComponent(password);
    }

    const serialized = parsedCandidate.toString();
    const normalized = (!hadExplicitTrailingSlash && parsedCandidate.pathname === '/' && !parsedCandidate.search && !parsedCandidate.hash)
        ? serialized.replace(/\/$/, '')
        : serialized;
    return validateSupportedProxyUrl(normalized);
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
    if (/^pac\+/i.test(trimmed) || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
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
    const config = createEmptyOsProxyConfig();

    /** @type {Map<string, string>} */
    const values = new Map();
    for (const rawLine of String(output ?? '').split(/\r?\n/)) {
        const match = /^\s*(.+?)\s+REG_[A-Z0-9_]+\s*(.*)$/i.exec(rawLine);
        if (!match) {
            continue;
        }
        values.set(match[1].trim().toLowerCase(), match[2].trim());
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
        const segments = proxyServer.split(/[;\s]+/).map(item => item.trim()).filter(Boolean);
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
                    config.socks = normalizeProxyEndpoint(endpoint, 'socks5h');
                } else if (scheme === 'socks4') {
                    config.socks = normalizeProxyEndpoint(endpoint, 'socks4a');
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
    const config = createEmptyOsProxyConfig();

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
    if (entries.get('ExcludeSimpleHostnames') === '1' && !config.bypass.includes('<local>')) {
        config.bypass.push('<local>');
    }

    if (entries.get('HTTPEnable') === '1') {
        const host = entries.get('HTTPProxy') ?? '';
        const port = entries.get('HTTPPort') ?? '';
        if (host) {
            config.http = buildHostPortEndpoint(host, port, 'http');
        }
    }

    if (entries.get('HTTPSEnable') === '1') {
        const host = entries.get('HTTPSProxy') ?? '';
        const port = entries.get('HTTPSPort') ?? '';
        if (host) {
            // macOS HTTPSProxy points to an HTTP CONNECT proxy unless an explicit scheme is present.
            config.https = buildHostPortEndpoint(host, port, 'http');
        }
    }

    if (entries.get('SOCKSEnable') === '1') {
        const host = entries.get('SOCKSProxy') ?? '';
        const port = entries.get('SOCKSPort') ?? '';
        if (host) {
            config.socks = buildHostPortEndpoint(host, port, 'socks5h');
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

function unquoteGVariantString(raw) {
    const trimmed = String(raw ?? '').trim();
    if (
        (trimmed.startsWith('\'') && trimmed.endsWith('\''))
        || (trimmed.startsWith('"') && trimmed.endsWith('"'))
    ) {
        return trimmed.slice(1, -1).replace(/\\([\\'"])/g, '$1');
    }
    return trimmed;
}

function parseGVariantStringArray(raw) {
    const trimmed = String(raw ?? '').trim().replace(/^@as\s+/, '').trim();
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
        return [];
    }
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) {
        return [];
    }
    const items = [];
    const tokenRe = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[^,\s]+/g;
    let match;
    while ((match = tokenRe.exec(inner)) !== null) {
        const val = unquoteGVariantString(match[0]).trim();
        if (val) {
            items.push(val);
        }
    }
    return parseProxyBypassList(items);
}

/**
 * Parses `gsettings list-recursively org.gnome.system.proxy` output on Linux GNOME.
 * @param {string} output
 * @returns {OsProxyConfig}
 */
export function parseGnomeGsettingsProxy(output) {
    const config = createEmptyOsProxyConfig();
    /** @type {Map<string, string>} */
    const entries = new Map();

    for (const rawLine of String(output ?? '').split(/\r?\n/)) {
        const match = /^\s*(org\.gnome\.system\.proxy(?:\.[a-z0-9_-]+)?)\s+([a-z0-9_-]+)\s+(.+?)\s*$/i.exec(rawLine);
        if (!match) {
            continue;
        }
        entries.set(`${match[1].toLowerCase()} ${match[2].toLowerCase()}`, match[3]);
    }

    const mode = unquoteGVariantString(entries.get('org.gnome.system.proxy mode') ?? '').toLowerCase();
    const rawIgnoreHosts = entries.get('org.gnome.system.proxy ignore-hosts') ?? '';
    if (rawIgnoreHosts) {
        config.bypass = parseGVariantStringArray(rawIgnoreHosts);
    }

    if (mode === 'auto') {
        const pacUrl = unquoteGVariantString(entries.get('org.gnome.system.proxy autoconfig-url') ?? '');
        if (pacUrl) {
            config.pac = normalizePacProxyUrl(pacUrl);
        }
        return config;
    }

    if (mode !== 'manual') {
        config.bypass = [];
        return config;
    }

    // `org.gnome.system.proxy.http enabled` is deprecated (`Unused; ignore`) in
    // `gsettings-desktop-schemas` with a schema default of `false`; GNOME activates
    // manual HTTP/HTTPS/SOCKS proxies solely via `mode === 'manual'` + host/port.
    const httpHost = unquoteGVariantString(entries.get('org.gnome.system.proxy.http host') ?? '');
    const httpPort = unquoteGVariantString(entries.get('org.gnome.system.proxy.http port') ?? '');
    const useAuth = unquoteGVariantString(entries.get('org.gnome.system.proxy.http use-authentication') ?? '').toLowerCase() === 'true';
    const authUser = useAuth ? unquoteGVariantString(entries.get('org.gnome.system.proxy.http authentication-user') ?? '') : '';
    const authPassword = useAuth ? unquoteGVariantString(entries.get('org.gnome.system.proxy.http authentication-password') ?? '') : '';
    config.http = buildHostPortEndpoint(httpHost, httpPort, 'http', {
        username: authUser,
        password: authPassword,
    });

    const httpsHost = unquoteGVariantString(entries.get('org.gnome.system.proxy.https host') ?? '');
    const httpsPort = unquoteGVariantString(entries.get('org.gnome.system.proxy.https port') ?? '');
    const explicitHttps = buildHostPortEndpoint(httpsHost, httpsPort, 'http');
    const useSameProxy = unquoteGVariantString(entries.get('org.gnome.system.proxy use-same-proxy') ?? '').toLowerCase() === 'true';
    config.https = explicitHttps || (useSameProxy ? config.http : '');

    const socksHost = unquoteGVariantString(entries.get('org.gnome.system.proxy.socks host') ?? '');
    const socksPort = unquoteGVariantString(entries.get('org.gnome.system.proxy.socks port') ?? '');
    config.socks = buildHostPortEndpoint(socksHost, socksPort, 'socks5h');

    return config;
}

function normalizeKdeProxyEndpoint(rawValue, defaultProtocol) {
    const trimmed = String(rawValue ?? '').trim();
    if (!trimmed) {
        return '';
    }
    const spacePortMatch = /^(\S+)\s+(\d+)$/.exec(trimmed);
    if (spacePortMatch) {
        return buildHostPortEndpoint(spacePortMatch[1], spacePortMatch[2], defaultProtocol);
    }
    return normalizeProxyEndpoint(trimmed, defaultProtocol);
}

/**
 * Parses KDE `kioslaverc` `[Proxy Settings]` INI configuration on Linux.
 * @param {string} output
 * @returns {OsProxyConfig}
 */
export function parseKdeKioslavercProxy(output) {
    const config = createEmptyOsProxyConfig();
    /** @type {Map<string, string>} */
    const entries = new Map();
    let inProxySection = false;
    let sawSectionHeader = false;

    for (const rawLine of String(output ?? '').split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
            continue;
        }
        const sectionMatch = /^\[([^\]]+)\](?:\[\$[a-z]+\])*$/i.exec(trimmed);
        if (sectionMatch) {
            sawSectionHeader = true;
            inProxySection = sectionMatch[1].trim().toLowerCase() === 'proxy settings';
            continue;
        }
        if (sawSectionHeader && !inProxySection) {
            continue;
        }
        const eqIndex = trimmed.indexOf('=');
        if (eqIndex <= 0) {
            continue;
        }
        const key = trimmed.slice(0, eqIndex).trim().toLowerCase();
        const value = trimmed.slice(eqIndex + 1).trim();
        entries.set(key, value);
    }

    const proxyType = Number.parseInt(entries.get('proxytype') ?? '0', 10);
    if (proxyType !== 1 && proxyType !== 2) {
        return config;
    }

    const reversedRaw = (entries.get('reversedexception') ?? '').toLowerCase();
    const reversedException = reversedRaw === 'true' || reversedRaw === '1';
    const noProxyFor = entries.get('noproxyfor') ?? '';
    if (noProxyFor) {
        config.bypass = parseProxyBypassList(noProxyFor);
    }
    if (reversedException) {
        config.reversedBypass = true;
    }

    if (proxyType === 1) {
        config.http = normalizeKdeProxyEndpoint(entries.get('httpproxy') ?? '', 'http');
        config.https = normalizeKdeProxyEndpoint(entries.get('httpsproxy') ?? '', 'http');
        config.socks = normalizeKdeProxyEndpoint(entries.get('socksproxy') ?? '', 'socks5h');
    } else if (proxyType === 2) {
        const pacScript = entries.get('proxy config script') ?? '';
        if (pacScript) {
            config.pac = normalizePacProxyUrl(pacScript);
        }
    }

    return config;
}

function normalizeNoProxyEnvBypassList(rawBypass) {
    return parseProxyBypassList(rawBypass).map((rule) => {
        if (
            rule === '*'
            || rule === '<local>'
            || rule.includes('*')
            || rule.includes('/')
            || rule.startsWith('.')
            || rule.startsWith('[')
        ) {
            return rule;
        }
        const hostOnly = rule.replace(/:\d+$/, '');
        if (!hostOnly || hostOnly.includes(':') || /^\d+(?:\.\d+){3}$/.test(hostOnly)) {
            return rule;
        }
        // Per POSIX/curl/npm `NO_PROXY` convention, bare domain names match both
        // the domain itself and its subdomains (`internal.corp` -> `.internal.corp`).
        return `.${rule}`;
    });
}

/**
 * Parses standard proxy environment variables (`http_proxy`/`HTTP_PROXY`,
 * `https_proxy`/`HTTPS_PROXY`, `all_proxy`/`ALL_PROXY`, `no_proxy`/`NO_PROXY`),
 * honoring lowercase variables over uppercase per standard POSIX/curl convention.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env=process.env]
 * @returns {OsProxyConfig}
 */
export function parseEnvProxyConfig(env = process.env) {
    const source = env ?? {};
    const rawHttp = source.http_proxy || source.HTTP_PROXY || '';
    const rawHttps = source.https_proxy || source.HTTPS_PROXY || '';
    const rawAll = source.all_proxy || source.ALL_PROXY || '';
    const rawBypass = source.no_proxy || source.NO_PROXY || '';

    return {
        http: normalizeProxyEndpoint(rawHttp, 'http'),
        https: normalizeProxyEndpoint(rawHttps, 'http'),
        socks: '',
        all: normalizeProxyEndpoint(rawAll, 'http'),
        pac: '',
        bypass: normalizeNoProxyEnvBypassList(rawBypass),
    };
}

/**
 * Selects the effective proxy URL for `targetUrl` from a parsed `OsProxyConfig`,
 * respecting protocol separation, bypass rules, and loopback protection.
 * @param {OsProxyConfig | null | undefined} config
 * @param {string} targetUrl
 * @returns {string}
 */
export function selectProxyFromOsConfig(config, targetUrl) {
    if (!hasConfiguredOsProxy(config)) {
        return '';
    }

    const parsedTarget = parseUrlAllowingIpv6Zone(targetUrl);
    if (!parsedTarget) {
        return '';
    }
    const protocol = parsedTarget.parsed.protocol.toLowerCase();

    if (protocol !== 'http:' && protocol !== 'https:' && protocol !== 'ws:' && protocol !== 'wss:') {
        return '';
    }

    if (config.reversedBypass) {
        if (shouldBypassProxy(targetUrl, [], { bypassLoopback: true })) {
            return '';
        }
        const matched = config.bypass.length > 0 && shouldBypassProxy(targetUrl, config.bypass, { bypassLoopback: false });
        if (!matched) {
            return '';
        }
    } else if (shouldBypassProxy(targetUrl, config.bypass, { bypassLoopback: true })) {
        return '';
    }

    const candidates = (protocol === 'https:' || protocol === 'wss:')
        ? [config.https, config.socks, config.all, config.pac]
        : [config.http, config.socks, config.all, config.pac];

    for (const candidate of candidates) {
        if (candidate) {
            return candidate;
        }
    }

    return '';
}

async function queryLinuxGnomeProxy(execFileImpl) {
    try {
        const { stdout } = await execFileImpl('gsettings', ['list-recursively', GNOME_PROXY_SCHEMA], {
            encoding: 'utf8',
        });
        return parseGnomeGsettingsProxy(stdout);
    } catch (error) {
        const detail = `${error?.stderr || ''} ${error?.message || ''}`;
        if (error?.code === 'ENOENT' || /no such schema/i.test(detail)) {
            return null;
        }
        throw error;
    }
}

async function queryLinuxKdeProxy(env, fsImpl) {
    const configHome = String(env?.XDG_CONFIG_HOME || '').trim() || path.join(os.homedir(), '.config');
    const kioslavercPath = path.join(configHome, 'kioslaverc');
    try {
        const content = await fsImpl.promises.readFile(kioslavercPath, 'utf8');
        return parseKdeKioslavercProxy(content);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return null;
        }
        throw error;
    }
}

/**
 * Queries the host OS proxy configuration on Windows, macOS, or Linux.
 * Returns `null` on unsupported platforms or when the expected OS tool/key is absent,
 * and propagates unexpected OS query failures to the caller.
 * @param {{
 *   platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
 *   execFileImpl?: (file: string, args: string[], options?: object) => Promise<{ stdout: string, stderr?: string }>,
 *   fsImpl?: Pick<typeof fs, 'promises'>,
 * }} [options]
 * @returns {Promise<OsProxyConfig | null>}
 */
export async function queryNativeOsProxyConfig({
    platform = process.platform,
    env = process.env,
    execFileImpl = execFileAsync,
    fsImpl = fs,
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
            const detail = `${error?.stderr || ''} ${error?.message || ''}`;
            if (error?.code === 'ENOENT' || (error?.code === 1 && !/access is denied/i.test(detail))) {
                return null;
            }
            throw error;
        }
    }

    if (platform === 'darwin') {
        try {
            const { stdout } = await execFileImpl(MACOS_SCUTIL_PATH, ['--proxy'], {
                encoding: 'utf8',
            });
            return parseMacScutilProxy(stdout);
        } catch (error) {
            if (error?.code === 'ENOENT') {
                return null;
            }
            throw error;
        }
    }

    if (platform === 'linux') {
        const desktop = `${env?.XDG_CURRENT_DESKTOP || ''} ${env?.DESKTOP_SESSION || ''}`;
        const preferKde = /\bkde\b/i.test(desktop) || Boolean(env?.KDE_FULL_SESSION);
        if (preferKde) {
            const kdeCfg = await queryLinuxKdeProxy(env, fsImpl);
            if (hasConfiguredOsProxy(kdeCfg)) {
                return kdeCfg;
            }
            return (await queryLinuxGnomeProxy(execFileImpl)) ?? kdeCfg;
        }

        const gnomeCfg = await queryLinuxGnomeProxy(execFileImpl);
        if (hasConfiguredOsProxy(gnomeCfg)) {
            return gnomeCfg;
        }
        return (await queryLinuxKdeProxy(env, fsImpl)) ?? gnomeCfg;
    }

    return null;
}

/**
 * Creates a dynamic resolver function compatible with `setSystemProxyResolver()`.
 * Precedence:
 * 1. Explicit proxy environment variables (`http_proxy`/`HTTPS_PROXY`/`ALL_PROXY`)
 * 2. Native OS proxy settings (Windows Internet Settings / macOS `scutil` / Linux GNOME & KDE)
 *
 * @param {{
 *   platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
 *   execFileImpl?: (file: string, args: string[], options?: object) => Promise<{ stdout: string, stderr?: string }>,
 *   fsImpl?: Pick<typeof fs, 'promises'>,
 *   cacheTtlMs?: number,
 *   now?: () => number,
 * }} [options]
 * @returns {((targetUrl: string) => Promise<string>) & { hasActiveProxy: () => Promise<boolean>, clearCache: () => void }}
 */
export function createOsSystemProxyResolver({
    platform = process.platform,
    env = undefined,
    execFileImpl = execFileAsync,
    fsImpl = fs,
    cacheTtlMs = DEFAULT_OS_PROXY_CACHE_TTL_MS,
    now = Date.now,
} = {}) {
    let cacheEpoch = 0;
    /** @type {{ config: OsProxyConfig | null, expiresAt: number } | null} */
    let cachedOsConfig = null;
    /** @type {{ epoch: number, promise: Promise<OsProxyConfig | null> } | null} */
    let inFlightQuery = null;

    async function getOsConfig() {
        const currentTime = now();
        if (cachedOsConfig && currentTime < cachedOsConfig.expiresAt) {
            return cachedOsConfig.config;
        }
        if (!inFlightQuery || inFlightQuery.epoch !== cacheEpoch) {
            const queryEpoch = cacheEpoch;
            const promise = queryNativeOsProxyConfig({
                platform,
                env: env ?? process.env,
                execFileImpl,
                fsImpl,
            })
                .then((config) => {
                    if (queryEpoch === cacheEpoch) {
                        cachedOsConfig = {
                            config,
                            expiresAt: now() + cacheTtlMs,
                        };
                    }
                    return config;
                })
                .catch((error) => {
                    console.error('[System Proxy] Failed to query OS proxy settings:', redactError(error));
                    if (queryEpoch === cacheEpoch && cachedOsConfig) {
                        return cachedOsConfig.config;
                    }
                    return null;
                })
                .finally(() => {
                    if (inFlightQuery?.promise === promise) {
                        inFlightQuery = null;
                    }
                });
            inFlightQuery = { epoch: queryEpoch, promise };
        }
        return inFlightQuery.promise;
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
        if (envConfig.bypass.length > 0 && shouldBypassProxy(targetUrl, envConfig.bypass, { bypassLoopback: true })) {
            return '';
        }

        const osConfig = await getOsConfig();
        return selectProxyFromOsConfig(osConfig, targetUrl);
    };

    resolver.hasActiveProxy = async () => {
        const envConfig = parseEnvProxyConfig(env ?? process.env);
        if (envConfig.bypass.includes('*')) {
            return false;
        }
        if (hasConfiguredOsProxy(envConfig)) {
            return true;
        }
        const osConfig = await getOsConfig();
        if (osConfig?.reversedBypass) {
            if (!osConfig.bypass?.length) {
                return false;
            }
        } else if (osConfig?.bypass?.includes('*')) {
            return false;
        }
        return hasConfiguredOsProxy(osConfig);
    };

    resolver.clearCache = () => {
        cacheEpoch += 1;
        cachedOsConfig = null;
        inFlightQuery = null;
    };

    return resolver;
}
