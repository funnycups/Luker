import process from 'node:process';
import http from 'node:http';
import https from 'node:https';
import ipaddr from 'ipaddr.js';
import { ProxyAgent, proxies } from 'proxy-agent';
import { isValidUrl } from './util/lan-network.js';
import { color } from './util/terminal.js';
import { redactError, sanitizeUrl } from './util/redact.js';

const LOG_HEADER = '[Request Proxy]';
// Guarded environment keys that `simple-git`'s built-in security plugins strip
// from ambient `process.env`, but reject if echoed back explicitly via `.env()`.
const GUARDED_GIT_ENV_KEYS = new Set([
    'editor',
    'visual',
    'pager',
    'prefix',
    'ssh_askpass',
]);

// Every cached agent owns a socket pool, so the same proxy URL reuses one
// agent across requests instead of building a new pool each time.
/** @type {Map<string, ProxyAgent>} */
const requestProxyAgents = new Map();
/** @type {Map<string, import('node:http').Agent & { getResolver: () => Promise<(url: string, host?: string) => Promise<string>> }>} */
const pacProxyAgents = new Map();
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
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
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
 * Returns true if `reqUrl` points directly to the PAC script referenced by
 * `pacProxyUrl` (for example `pac+http://proxy.corp/proxy.pac` when fetching
 * `http://proxy.corp/proxy.pac`), preventing self-referential proxy recursion.
 * @param {string} reqUrl
 * @param {string} pacProxyUrl
 * @returns {boolean}
 */
function isPacScriptSelfRequest(reqUrl, pacProxyUrl) {
    if (!/^pac\+/i.test(pacProxyUrl)) {
        return false;
    }
    try {
        return new URL(reqUrl).href === new URL(pacProxyUrl.slice(4)).href;
    } catch {
        return false;
    }
}

/**
 * Resolves a `pac+<scheme>:...` proxy URL for `targetUrl` into a concrete proxy
 * URL (such as `http://127.0.0.1:7890` or `socks5://127.0.0.1:1080`) suitable
 * for external tools (`git`, `npm`), or `''` for `DIRECT`.
 * @param {string} pacProxyUrl
 * @param {string} targetUrl
 * @returns {Promise<string>}
 */
async function resolvePacProxyForUrl(pacProxyUrl, targetUrl) {
    const parsedPac = new URL(pacProxyUrl);
    const pacProtocol = parsedPac.protocol.replace(/:$/, '').toLowerCase();
    const proxyEntry = Object.hasOwn(proxies, pacProtocol) ? proxies[pacProtocol] : null;
    if (!proxyEntry) {
        throw new Error(`Unsupported PAC proxy protocol: ${parsedPac.protocol}`);
    }

    let pacAgent = pacProxyAgents.get(pacProxyUrl);
    if (!pacAgent) {
        const PacProxyAgentCtor = await proxyEntry[1]();
        pacAgent = new PacProxyAgentCtor(pacProxyUrl, { keepAlive: false, agent: false });
        pacProxyAgents.set(pacProxyUrl, pacAgent);
    }

    const findProxyForURL = await pacAgent.getResolver();
    const targetHostname = new URL(targetUrl).hostname.replace(/^\[|\]$/g, '');
    const directive = await findProxyForURL(targetUrl, targetHostname);
    return parseChromiumProxyDirective(directive);
}

/**
 * Resolves the effective global or system proxy URL for `targetUrl`, or `''`
 * when requests should connect directly. May return a `pac+...` URL when a PAC
 * script is active (which `ProxyAgent` handles directly for Node HTTP requests).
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
 * Resolves a concrete proxy URL (`http://`, `https://`, `socks*://`) for
 * `targetUrl`, evaluating PAC scripts when needed so child processes (`git`,
 * `npm`) receive a directly usable proxy endpoint. Returns `''` for direct
 * connections.
 * @param {string} targetUrl
 * @returns {Promise<string>}
 */
export async function resolveConcreteProxyForUrl(targetUrl) {
    const proxyUrl = await resolveProxyForUrl(targetUrl);
    if (!proxyUrl) {
        return '';
    }
    if (/^pac\+/i.test(proxyUrl)) {
        try {
            return await resolvePacProxyForUrl(proxyUrl, targetUrl);
        } catch (error) {
            throw new Error(`Failed to resolve PAC proxy ${sanitizeUrl(proxyUrl)}: ${error?.message || error}`);
        }
    }
    return proxyUrl;
}

/**
 * Builds an environment override for child processes (`git`, `npm`) from a
 * resolved concrete proxy URL. Strips ambient guarded git/editor keys so
 * passing the object to `simple-git`'s `.env()` does not trip its
 * `blockUnsafeOperationsPlugin` / `allowEnvironment` guards when the host
 * shell sets variables such as `GIT_EDITOR` or `EDITOR`.
 * Returns `null` when `proxyUrl` is empty.
 * @param {string} proxyUrl
 * @param {NodeJS.ProcessEnv} [baseEnv=process.env]
 * @returns {Record<string, string | undefined> | null}
 */
export function buildProxyEnvFromUrl(proxyUrl, baseEnv = process.env) {
    const trimmed = String(proxyUrl ?? '').trim();
    if (!trimmed) {
        return null;
    }
    /** @type {Record<string, string | undefined>} */
    const sanitizedBase = {};
    for (const [key, value] of Object.entries(baseEnv ?? {})) {
        const lower = key.toLowerCase().trim();
        if (lower.startsWith('git_') || GUARDED_GIT_ENV_KEYS.has(lower)) {
            continue;
        }
        sanitizedBase[key] = value;
    }
    return {
        ...sanitizedBase,
        http_proxy: trimmed,
        https_proxy: trimmed,
        all_proxy: trimmed,
        HTTP_PROXY: trimmed,
        HTTPS_PROXY: trimmed,
        ALL_PROXY: trimmed,
        no_proxy: '',
        NO_PROXY: '',
    };
}

/**
 * Builds an environment override for child processes (`git`, `npm`) when a
 * global or system proxy applies to `targetUrl`. Evaluates PAC scripts into a
 * concrete proxy URL when active. Returns `null` when no proxy applies.
 * @param {string} targetUrl
 * @param {NodeJS.ProcessEnv} [baseEnv=process.env]
 * @returns {Promise<Record<string, string | undefined> | null>}
 */
export async function buildProxyEnvForUrl(targetUrl, baseEnv = process.env) {
    const proxyUrl = await resolveConcreteProxyForUrl(targetUrl);
    return buildProxyEnvFromUrl(proxyUrl, baseEnv);
}

/**
 * Captures the active global proxy agent and resolver state so short-lived CLI
 * callers can install proxy routing for a single run and restore prior state.
 * @returns {{
 *   httpAgent: import('node:http').Agent,
 *   httpsAgent: import('node:https').Agent,
 *   globalProxyUrl: string,
 *   activeGlobalProxyResolver: ((url: string) => string | Promise<string>) | null,
 *   requestProxyKeepAlive: boolean,
 *   allProxyEnv: string | undefined,
 *   noProxyEnv: string | undefined,
 * }}
 */
export function captureRequestProxyState() {
    return {
        httpAgent: http.globalAgent,
        httpsAgent: https.globalAgent,
        globalProxyUrl,
        activeGlobalProxyResolver,
        requestProxyKeepAlive,
        allProxyEnv: process.env.all_proxy,
        noProxyEnv: process.env.no_proxy,
    };
}

/**
 * Restores global proxy agent and resolver state captured by
 * `captureRequestProxyState()`.
 * @param {ReturnType<typeof captureRequestProxyState>} snapshot
 */
export function restoreRequestProxyState(snapshot) {
    const currentHttp = http.globalAgent;
    const currentHttps = https.globalAgent;
    if (currentHttp && currentHttp !== snapshot.httpAgent) {
        try { currentHttp.destroy?.(); } catch { /* ignore */ }
    }
    if (currentHttps && currentHttps !== snapshot.httpsAgent && currentHttps !== currentHttp) {
        try { currentHttps.destroy?.(); } catch { /* ignore */ }
    }
    for (const agent of pacProxyAgents.values()) {
        try { agent.destroy?.(); } catch { /* ignore */ }
    }
    pacProxyAgents.clear();

    http.globalAgent = snapshot.httpAgent;
    https.globalAgent = snapshot.httpsAgent;
    globalProxyUrl = snapshot.globalProxyUrl;
    activeGlobalProxyResolver = snapshot.activeGlobalProxyResolver;
    requestProxyKeepAlive = snapshot.requestProxyKeepAlive;

    if (snapshot.allProxyEnv === undefined) {
        delete process.env.all_proxy;
    } else {
        process.env.all_proxy = snapshot.allProxyEnv;
    }
    if (snapshot.noProxyEnv === undefined) {
        delete process.env.no_proxy;
    } else {
        process.env.no_proxy = snapshot.noProxyEnv;
    }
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
 * 4. Optional native OS system proxy resolver (`osSystemProxyResolver`, pure Node.js)
 *
 * @param {ProxySettings} settings Proxy settings.
 * @typedef {object} ProxySettings
 * @property {boolean} enabled Whether explicit proxy is enabled.
 * @property {string} url Explicit proxy URL.
 * @property {string[]} bypass List of hosts to bypass explicit proxy.
 * @property {string} [systemProxyUrl] Host-supplied OS system proxy URL.
 * @property {string[] | string} [systemProxyBypass] Host-supplied OS bypass list.
 * @property {((url: string) => string | Promise<string>) | null} [osSystemProxyResolver] Native OS proxy resolver for standalone Node.js.
 * @property {boolean} enableKeepAlive Enable HTTP/HTTPS keep-alive.
 * @property {boolean} privateRequestFilterEnabled Whether the private request filter is enabled.
 * @property {boolean} [quiet] Suppress startup console info logs.
 */
export default function initRequestProxy({
    enabled,
    url,
    bypass,
    systemProxyUrl = '',
    systemProxyBypass = [],
    osSystemProxyResolver = null,
    enableKeepAlive,
    privateRequestFilterEnabled,
    quiet = false,
}) {
    requestProxyKeepAlive = Boolean(enableKeepAlive);
    globalProxyUrl = '';
    activeGlobalProxyResolver = null;
    for (const agent of pacProxyAgents.values()) {
        try { agent.destroy?.(); } catch { /* ignore */ }
    }
    pacProxyAgents.clear();

    try {
        if (enabled) {
            if (privateRequestFilterEnabled && !quiet) {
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

            const getProxyForUrl = (reqUrl) => {
                if (isPacScriptSelfRequest(reqUrl, explicitUrl)) {
                    return '';
                }
                return shouldBypassProxy(reqUrl, parsedBypass, { bypassLoopback: false }) ? '' : explicitUrl;
            };
            installGlobalProxyAgent(getProxyForUrl, enableKeepAlive);

            if (!quiet) {
                console.info();
                console.info(color.green(LOG_HEADER), 'Proxy URL is used:', color.blue(sanitizeUrl(explicitUrl)));
                console.info();
            }
            return;
        }

        if (systemProxyResolver) {
            const resolver = systemProxyResolver;
            if (privateRequestFilterEnabled && !quiet) {
                console.warn(color.yellow(LOG_HEADER), 'Warning: System proxy resolver is active while private request filter is also enabled. Only URLs that BYPASS the proxy will be checked.');
            }
            const getProxyForUrl = async (reqUrl) => {
                if (shouldBypassProxy(reqUrl, [], { bypassLoopback: true })) {
                    return '';
                }
                const resolved = normalizeResolvedProxyValue(await resolver(reqUrl));
                return isPacScriptSelfRequest(reqUrl, resolved) ? '' : resolved;
            };
            installGlobalProxyAgent(getProxyForUrl, enableKeepAlive);

            if (!quiet) {
                console.info();
                console.info(color.green(LOG_HEADER), 'Using host system proxy resolver');
                console.info();
            }
            return;
        }

        const trimmedSystemUrl = String(systemProxyUrl || '').trim();
        if (trimmedSystemUrl) {
            if (!isValidUrl(trimmedSystemUrl) || !validateSupportedProxyUrl(trimmedSystemUrl)) {
                console.error(color.red(LOG_HEADER), 'Invalid system proxy URL provided');
                return;
            }

            if (privateRequestFilterEnabled && !quiet) {
                console.warn(color.yellow(LOG_HEADER), 'Warning: System proxy is active while private request filter is also enabled. Only URLs that BYPASS the proxy will be checked.');
            }

            globalProxyUrl = trimmedSystemUrl;
            const parsedSystemBypass = parseProxyBypassList(systemProxyBypass);
            const getProxyForUrl = (reqUrl) => {
                if (isPacScriptSelfRequest(reqUrl, trimmedSystemUrl)) {
                    return '';
                }
                return shouldBypassProxy(reqUrl, parsedSystemBypass, { bypassLoopback: true }) ? '' : trimmedSystemUrl;
            };
            installGlobalProxyAgent(getProxyForUrl, enableKeepAlive);

            if (!quiet) {
                console.info();
                console.info(color.green(LOG_HEADER), 'System proxy URL is used:', color.blue(sanitizeUrl(trimmedSystemUrl)));
                console.info();
            }
            return;
        }

        if (typeof osSystemProxyResolver === 'function') {
            const resolver = osSystemProxyResolver;
            const getProxyForUrl = async (reqUrl) => {
                if (shouldBypassProxy(reqUrl, [], { bypassLoopback: true })) {
                    return '';
                }
                const resolved = normalizeResolvedProxyValue(await resolver(reqUrl));
                return isPacScriptSelfRequest(reqUrl, resolved) ? '' : resolved;
            };
            installGlobalProxyAgent(getProxyForUrl, enableKeepAlive);

            if (!quiet) {
                console.info();
                console.info(color.green(LOG_HEADER), 'Using native OS system proxy resolver');
                console.info();
            }
        }
    } catch (error) {
        console.error(color.red(LOG_HEADER), 'Failed to initialize request proxy:', redactError(error));
    }
}
