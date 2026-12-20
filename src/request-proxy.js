import process from 'node:process';
import http from 'node:http';
import https from 'node:https';
import ipaddr from 'ipaddr.js';
import { ProxyAgent, proxies } from 'proxy-agent';
import { isValidUrl, color } from './util.js';
import { redactError, sanitizeUrl } from './util/redact.js';

const LOG_HEADER = '[Request Proxy]';

// Every cached agent owns a socket pool, so the same proxy URL reuses one
// agent across requests instead of building a new pool each time.
/** @type {Map<string, ProxyAgent>} */
const requestProxyAgents = new Map();
let requestProxyKeepAlive = false;
let globalProxyUrl = '';
/** @type {((url: string) => string | Promise<string>) | null} */
let systemProxyResolver = null;
/** @type {((url: string) => string | Promise<string>) | null} */
let activeGlobalProxyResolver = null;

/**
 * Registers a host-provided dynamic system proxy resolver (for example,
 * Electron's `session.defaultSession.resolveProxy`). Pass `null` to clear.
 * Only consulted when Luker's explicit `requestProxy.enabled` is false.
 * @param {((url: string) => string | Promise<string>) | null} resolver
 */
export function setSystemProxyResolver(resolver) {
    systemProxyResolver = typeof resolver === 'function' ? resolver : null;
}

/**
 * Returns true if a dynamic host system proxy resolver is registered.
 * @returns {boolean}
 */
export function hasSystemProxyResolver() {
    return systemProxyResolver !== null;
}

/**
 * Supported proxy URL protocols derived directly from `proxy-agent`.
 * @type {readonly string[]}
 */
export const SUPPORTED_PROXY_PROTOCOLS = Object.freeze(Object.keys(proxies));

/**
 * Validates that a string is a supported proxy URL and returns the trimmed URL,
 * or `''` if invalid or unsupported.
 * @param {unknown} rawUrl
 * @returns {string}
 */
export function validateSupportedProxyUrl(rawUrl) {
    const trimmed = String(rawUrl ?? '').trim();
    if (!trimmed) {
        return '';
    }
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        return '';
    }
    const protocol = parsed.protocol.replace(/:$/, '');
    if (!Object.hasOwn(proxies, protocol)) {
        return '';
    }
    return trimmed;
}

/**
 * Parses a Chromium / Electron `session.resolveProxy()` directive string
 * (e.g. `"PROXY 127.0.0.1:7890; DIRECT"`, `"SOCKS5 127.0.0.1:1080"`, `"DIRECT"`)
 * into a proxy URL accepted by `proxy-agent`, or `''` for a direct connection.
 * @param {unknown} directive
 * @returns {string}
 */
export function parseChromiumProxyDirective(directive) {
    const raw = String(directive ?? '').trim();
    if (!raw) {
        return '';
    }

    const entries = raw.split(';');
    for (const part of entries) {
        const trimmed = part.trim();
        if (!trimmed) {
            continue;
        }
        const upper = trimmed.toUpperCase();
        if (upper === 'DIRECT') {
            return '';
        }
        const match = /^([A-Z0-9_]+)\s+(\S+)$/i.exec(trimmed);
        if (!match) {
            continue;
        }
        const schemeToken = match[1].toUpperCase();
        const hostPort = match[2];
        let protocol;
        switch (schemeToken) {
            case 'PROXY':
            case 'HTTP':
                protocol = 'http';
                break;
            case 'HTTPS':
                protocol = 'https';
                break;
            case 'SOCKS':
            case 'SOCKS5':
                protocol = 'socks5';
                break;
            case 'SOCKS4':
                protocol = 'socks4';
                break;
            default:
                continue;
        }
        const candidate = validateSupportedProxyUrl(`${protocol}://${hostPort}`);
        if (candidate) {
            return candidate;
        }
    }

    return '';
}

/**
 * Normalizes a proxy value returned by a dynamic system resolver (accepting
 * either a direct proxy URL or a Chromium proxy directive string).
 * @param {unknown} value
 * @returns {string}
 */
function normalizeResolvedProxyValue(value) {
    const raw = String(value ?? '').trim();
    if (!raw) {
        return '';
    }
    if (raw.includes('://')) {
        return validateSupportedProxyUrl(raw);
    }
    return parseChromiumProxyDirective(raw);
}

/**
 * Normalizes a proxy bypass list from an array or delimiter-separated string
 * (comma, semicolon, pipe, or whitespace).
 * @param {unknown} input
 * @returns {string[]}
 */
export function parseProxyBypassList(input) {
    if (Array.isArray(input)) {
        return input
            .flatMap(item => parseProxyBypassList(item))
            .filter(Boolean);
    }
    if (typeof input !== 'string') {
        return [];
    }
    return input
        .split(/[,;|\s]+/)
        .map(item => item.trim())
        .filter(Boolean);
}

/**
 * Returns true if `hostname` refers to the local loopback interface.
 * @param {string} hostname
 * @returns {boolean}
 */
export function isLoopbackHost(hostname) {
    const bare = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
    if (!bare) {
        return false;
    }
    if (bare === 'localhost' || bare.endsWith('.localhost')) {
        return true;
    }
    if (!ipaddr.isValid(bare)) {
        return false;
    }
    try {
        return ipaddr.parse(bare).range() === 'loopback';
    } catch {
        return false;
    }
}

/**
 * Escapes regex metacharacters except `*`, converting `*` to `.*`.
 * @param {string} pattern
 * @returns {RegExp}
 */
function compileWildcardHostRegex(pattern) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`, 'i');
}

/**
 * Determines whether `targetUrl` should bypass the proxy according to
 * `bypassList` and optional loopback protection.
 * @param {string} targetUrl
 * @param {string[] | string} bypassList
 * @param {{ bypassLoopback?: boolean }} [options]
 * @returns {boolean}
 */
export function shouldBypassProxy(targetUrl, bypassList, { bypassLoopback = false } = {}) {
    let parsed;
    try {
        parsed = new URL(targetUrl);
    } catch {
        return false;
    }

    const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!hostname) {
        return false;
    }

    if (bypassLoopback && isLoopbackHost(hostname)) {
        return true;
    }

    const defaultPort = (parsed.protocol === 'https:' || parsed.protocol === 'wss:') ? '443' : '80';
    const targetPort = parsed.port || defaultPort;
    const isTargetIp = ipaddr.isValid(hostname);
    let parsedTargetIp = null;
    if (isTargetIp) {
        try {
            parsedTargetIp = ipaddr.parse(hostname);
        } catch {
            parsedTargetIp = null;
        }
    }

    const rules = parseProxyBypassList(bypassList);
    for (const rawRule of rules) {
        const rule = rawRule
            .toLowerCase()
            .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
            .replace(/\/$/, '');
        if (!rule) {
            continue;
        }
        if (rule === '*') {
            return true;
        }
        if (rule === '<local>') {
            if (!hostname.includes('.') && !isTargetIp) {
                return true;
            }
            continue;
        }

        if (rule.includes('/')) {
            if (parsedTargetIp) {
                try {
                    const [cidrAddr, prefixLen] = ipaddr.parseCIDR(rule);
                    if (parsedTargetIp.kind() === cidrAddr.kind() && parsedTargetIp.match([cidrAddr, prefixLen])) {
                        return true;
                    }
                } catch {
                    // Malformed CIDR entry in OS bypass list — skip entry.
                }
            }
            continue;
        }

        let patternHost = rule;
        let patternPort = '';
        const bracketedWithPort = /^\[([^\]]+)\]:(\d+)$/.exec(rule);
        const bracketedOnly = /^\[([^\]]+)\]$/.exec(rule);
        const hostWithPort = /^([^:]+):(\d+)$/.exec(rule);
        if (bracketedWithPort) {
            patternHost = bracketedWithPort[1];
            patternPort = bracketedWithPort[2];
        } else if (bracketedOnly) {
            patternHost = bracketedOnly[1];
        } else if (hostWithPort) {
            patternHost = hostWithPort[1];
            patternPort = hostWithPort[2];
        }

        if (patternPort && patternPort !== targetPort) {
            continue;
        }

        if (patternHost.startsWith('*.')) {
            const suffix = patternHost.slice(2);
            if (suffix && (hostname === suffix || hostname.endsWith(`.${suffix}`))) {
                return true;
            }
        } else if (patternHost.startsWith('.')) {
            const suffix = patternHost.slice(1);
            if (suffix && (hostname === suffix || hostname.endsWith(`.${suffix}`))) {
                return true;
            }
        } else if (patternHost.includes('*')) {
            if (compileWildcardHostRegex(patternHost).test(hostname)) {
                return true;
            }
        } else if (hostname === patternHost) {
            return true;
        }
    }

    return false;
}

/**
 * The global proxy configured at startup. The inspector reports it so a
 * request's route can be explained after the fact.
 * @returns {{ enabled: boolean, url: string }}
 */
export function getGlobalProxyInfo() {
    return { enabled: Boolean(globalProxyUrl), url: globalProxyUrl };
}

/**
 * Resolves the effective global or system proxy URL for `targetUrl`, or `''`
 * when requests should connect directly.
 * @param {string} targetUrl
 * @returns {Promise<string>}
 */
export async function resolveProxyForUrl(targetUrl) {
    if (!activeGlobalProxyResolver) {
        return '';
    }
    return String(await activeGlobalProxyResolver(targetUrl) || '');
}

/**
 * Builds an environment override for child `git` processes when a global or
 * system proxy applies to `targetUrl`. Returns `null` when no proxy applies.
 * @param {string} targetUrl
 * @returns {Promise<Record<string, string | undefined> | null>}
 */
export async function buildProxyEnvForUrl(targetUrl) {
    const proxyUrl = await resolveProxyForUrl(targetUrl);
    if (!proxyUrl) {
        return null;
    }
    return {
        ...process.env,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        all_proxy: proxyUrl,
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        ALL_PROXY: proxyUrl,
        no_proxy: '',
        NO_PROXY: '',
    };
}

/**
 * Create an agent bound to one proxy URL. Returns undefined when no URL is
 * configured. Explicit agents override the global agents installed by
 * initRequestProxy, which is what makes a per-profile proxy take precedence.
 * @param {unknown} url
 * @returns {ProxyAgent | undefined}
 */
export function createRequestProxyAgent(url) {
    const raw = String(url ?? '').trim();
    if (!raw) {
        return undefined;
    }

    let parsed;
    try {
        parsed = new URL(raw);
    } catch {
        throw new Error(`Invalid proxy URL: ${raw}`);
    }

    const protocol = parsed.protocol.replace(/:$/, '');
    if (!Object.hasOwn(proxies, protocol)) {
        throw new Error(`Unsupported proxy protocol: ${parsed.protocol}`);
    }

    const cached = requestProxyAgents.get(raw);
    if (cached) {
        return cached;
    }

    const agent = new ProxyAgent({
        getProxyForUrl: () => raw,
        keepAlive: requestProxyKeepAlive,
    });
    requestProxyAgents.set(raw, agent);
    return agent;
}

/**
 * Bind a fetch implementation to an explicit agent.
 * @param {typeof fetch} fetchImpl
 * @param {import('node:http').Agent | undefined} agent
 * @returns {typeof fetch}
 */
export function createProxyBoundFetch(fetchImpl, agent) {
    if (!agent) {
        return fetchImpl;
    }
    return (url, options = {}) => fetchImpl(url, { ...options, agent });
}

/**
 * Installs a ProxyAgent on Node's global HTTP/HTTPS agents using `getProxyForUrl`.
 * @param {(url: string) => string | Promise<string>} getProxyForUrl
 * @param {boolean} enableKeepAlive
 */
function installGlobalProxyAgent(getProxyForUrl, enableKeepAlive) {
    const httpAgent = http.globalAgent;
    const httpsAgent = https.globalAgent;
    const proxyAgent = new ProxyAgent({
        httpAgent,
        httpsAgent,
        keepAlive: enableKeepAlive,
        getProxyForUrl,
    });
    http.globalAgent = proxyAgent;
    https.globalAgent = proxyAgent;
    activeGlobalProxyResolver = getProxyForUrl;
}

/**
 * Initialize request proxy.
 * Precedence (below per-profile `network_proxy`):
 * 1. Explicit `requestProxy.enabled: true` (`url`, `bypass`)
 * 2. Registered dynamic host resolver (`setSystemProxyResolver`, e.g. Electron)
 * 3. Host-provided static `systemProxyUrl` / `systemProxyBypass` (mobile shells)
 *
 * @param {ProxySettings} settings Proxy settings.
 * @typedef {object} ProxySettings
 * @property {boolean} enabled Whether explicit proxy is enabled.
 * @property {string} url Explicit proxy URL.
 * @property {string[]} bypass List of hosts to bypass explicit proxy.
 * @property {string} [systemProxyUrl] Host-supplied OS system proxy URL.
 * @property {string[] | string} [systemProxyBypass] Host-supplied OS bypass list.
 * @property {boolean} enableKeepAlive Enable HTTP/HTTPS keep-alive.
 * @property {boolean} privateRequestFilterEnabled Whether the private request filter is enabled.
 */
export default function initRequestProxy({
    enabled,
    url,
    bypass,
    systemProxyUrl = '',
    systemProxyBypass = [],
    enableKeepAlive,
    privateRequestFilterEnabled,
}) {
    requestProxyKeepAlive = Boolean(enableKeepAlive);
    globalProxyUrl = '';
    activeGlobalProxyResolver = null;

    try {
        if (enabled) {
            if (privateRequestFilterEnabled) {
                console.warn(color.yellow(LOG_HEADER), 'Warning: Request proxy is enabled while private request filter is also enabled. Only URLs that BYPASS the request proxy will be checked.');
                console.warn(color.yellow(LOG_HEADER), 'To ensure all requests are properly filtered, disable the request proxy.');
            }

            const explicitUrl = String(url || '').trim();
            if (!explicitUrl) {
                console.error(color.red(LOG_HEADER), 'No proxy URL provided');
                return;
            }

            if (!isValidUrl(explicitUrl) || !validateSupportedProxyUrl(explicitUrl)) {
                console.error(color.red(LOG_HEADER), 'Invalid proxy URL provided');
                return;
            }

            globalProxyUrl = explicitUrl;
            process.env.all_proxy = explicitUrl;
            const parsedBypass = parseProxyBypassList(bypass);
            if (parsedBypass.length > 0) {
                process.env.no_proxy = parsedBypass.join(',');
            }

            const getProxyForUrl = (reqUrl) => (
                shouldBypassProxy(reqUrl, parsedBypass, { bypassLoopback: false }) ? '' : explicitUrl
            );
            installGlobalProxyAgent(getProxyForUrl, enableKeepAlive);

            console.info();
            console.info(color.green(LOG_HEADER), 'Proxy URL is used:', color.blue(sanitizeUrl(explicitUrl)));
            console.info();
            return;
        }

        if (systemProxyResolver) {
            const resolver = systemProxyResolver;
            if (privateRequestFilterEnabled) {
                console.warn(color.yellow(LOG_HEADER), 'Warning: System proxy resolver is active while private request filter is also enabled. Only URLs that BYPASS the proxy will be checked.');
            }
            const getProxyForUrl = async (reqUrl) => {
                if (shouldBypassProxy(reqUrl, [], { bypassLoopback: true })) {
                    return '';
                }
                const resolved = await resolver(reqUrl);
                return normalizeResolvedProxyValue(resolved);
            };
            installGlobalProxyAgent(getProxyForUrl, enableKeepAlive);

            console.info();
            console.info(color.green(LOG_HEADER), 'Using host system proxy resolver');
            console.info();
            return;
        }

        const trimmedSystemUrl = String(systemProxyUrl || '').trim();
        if (!trimmedSystemUrl) {
            return;
        }

        if (!isValidUrl(trimmedSystemUrl) || !validateSupportedProxyUrl(trimmedSystemUrl)) {
            console.error(color.red(LOG_HEADER), 'Invalid system proxy URL provided');
            return;
        }

        if (privateRequestFilterEnabled) {
            console.warn(color.yellow(LOG_HEADER), 'Warning: System proxy is active while private request filter is also enabled. Only URLs that BYPASS the proxy will be checked.');
        }

        globalProxyUrl = trimmedSystemUrl;
        const parsedSystemBypass = parseProxyBypassList(systemProxyBypass);
        const getProxyForUrl = (reqUrl) => (
            shouldBypassProxy(reqUrl, parsedSystemBypass, { bypassLoopback: true }) ? '' : trimmedSystemUrl
        );
        installGlobalProxyAgent(getProxyForUrl, enableKeepAlive);

        console.info();
        console.info(color.green(LOG_HEADER), 'System proxy URL is used:', color.blue(sanitizeUrl(trimmedSystemUrl)));
        console.info();
    } catch (error) {
        console.error(color.red(LOG_HEADER), 'Failed to initialize request proxy:', redactError(error));
    }
}
