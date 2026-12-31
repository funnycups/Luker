import dns from 'node:dns';
import fs from 'node:fs';
import process from 'node:process';
import http from 'node:http';
import https from 'node:https';
import { Agent } from 'agent-base';
import ipaddr from 'ipaddr.js';
import { ProxyAgent, proxies } from 'proxy-agent';
import { isValidUrl } from './util/lan-network.js';
import { color } from './util/terminal.js';
import { redactError, redactText, sanitizeUrl } from './util/redact.js';
import { attachNetAgentDescriptor } from './net/agent-descriptor.js';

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
const NPM_PROXY_CONFIG_ENV_RE = /^npm_config_(?:(?:https?_)?proxy|all_proxy|no_?proxy)$/;

/**
 * WeakRef-backed cache that reuses live Agent instances while they remain
 * referenced by active requests or socket handles, and automatically prunes
 * map entries upon garbage collection without violently destroying in-flight sockets.
 * @template {object} T
 * @returns {{ get: (key: string) => T | undefined, set: (key: string, agent: T) => void }}
 */
function createWeakAgentCache() {
    /** @type {Map<string, WeakRef<T>>} */
    const map = new Map();
    const registry = new globalThis.FinalizationRegistry(({ key, ref }) => {
        if (map.get(key) === ref) {
            map.delete(key);
        }
    });
    return {
        get(key) {
            const ref = map.get(key);
            if (!ref) {
                return undefined;
            }
            const live = ref.deref();
            if (!live) {
                map.delete(key);
                return undefined;
            }
            return live;
        },
        set(key, agent) {
            const ref = new globalThis.WeakRef(agent);
            map.set(key, ref);
            registry.register(agent, { key, ref });
        },
    };
}

const requestProxyAgents = createWeakAgentCache();
/** @type {{ url: string, agent: import('node:http').Agent & { getResolver: () => Promise<(url: string, host?: string) => Promise<string>>, cache?: any } } | null} */
let activePacProxyEntry = null;
let requestProxyKeepAlive = false;
let globalProxyUrl = '';
/** @type {(() => string) | null} */
let globalProxyUrlResolver = null;
/** @type {((url: string) => string | Promise<string>) | null} */
let systemProxyResolver = null;
/** @type {((url: string) => string | Promise<string>) | null} */
let activeGlobalProxyResolver = null;
/** @type {ProxyAgent | null} */
let installedGlobalProxyAgent = null;
/** @type {{ captured: boolean, allProxy: string | undefined, noProxy: string | undefined }} */
let savedAmbientProxyEnv = {
    captured: false,
    allProxy: undefined,
    noProxy: undefined,
};
/** @type {Map<import('node:http').Agent, number>} */
const retainedSnapshotAgents = new Map();
/** @type {WeakMap<object, Set<import('node:http').Agent>>} */
const snapshotAgentSets = new WeakMap();
/** @type {WeakMap<ProxyAgent, Map<import('node:http').Agent, ProxyAgent>>} */
const untrustedProxyAgentWrappers = new WeakMap();
/** @type {WeakSet<ProxyAgent>} */
const globalUntrustedProxyWrappers = new WeakSet();
/** @type {WeakMap<object, WeakMap<object, ReturnType<typeof createWeakAgentCache>>>} */
const requestUntrustedProxyWrappers = new WeakMap();

function extractOriginRequestPath(rawPath) {
    const pathStr = typeof rawPath === 'string' ? rawPath : '/';
    if (/^https?:\/\//i.test(pathStr)) {
        try {
            const parsedOrigin = new URL(pathStr);
            return `${parsedOrigin.pathname}${parsedOrigin.search}`;
        } catch {
            return '/';
        }
    }
    return pathStr.startsWith('/') ? pathStr : `/${pathStr}`;
}

function resolveRequestTargetAuthority(req, opts) {
    const secureEndpoint = Boolean(opts?.secureEndpoint);
    const defaultPort = secureEndpoint ? 443 : 80;
    const rawDialHost = (typeof opts?.hostname === 'string' && opts.hostname.trim())
        ? opts.hostname.trim()
        : ((typeof opts?.host === 'string' && opts.host.trim()) ? opts.host.trim() : '');

    if (rawDialHost) {
        let hostPart = rawDialHost;
        let inlinePort = '';
        if (rawDialHost.startsWith('[')) {
            const bracketMatch = /^\[([^\]]+)\](?::(\d+))?$/.exec(rawDialHost);
            if (bracketMatch) {
                hostPart = bracketMatch[1];
                inlinePort = bracketMatch[2] || '';
            } else {
                hostPart = rawDialHost.replace(/^\[|\]$/g, '');
            }
        } else {
            const hostPortMatch = /^([^:]+):(\d+)$/.exec(rawDialHost);
            if (hostPortMatch) {
                hostPart = hostPortMatch[1];
                inlinePort = hostPortMatch[2];
            }
        }

        const formattedHost = hostPart.includes(':') ? `[${hostPart}]` : hostPart;
        const rawPort = (opts?.port !== undefined && opts?.port !== null && opts?.port !== '')
            ? opts.port
            : inlinePort;
        const numericPort = rawPort !== '' ? Number(rawPort) : defaultPort;
        const portSuffix = Number.isInteger(numericPort) && numericPort > 0 && numericPort !== defaultPort
            ? `:${numericPort}`
            : '';
        return `${formattedHost}${portSuffix}`;
    }

    const headerHost = typeof req?.getHeader === 'function' ? req.getHeader('host') : undefined;
    if (typeof headerHost === 'string' && headerHost.trim()) {
        return headerHost.trim();
    }
    const fallbackPort = opts?.port && Number(opts.port) !== defaultPort ? `:${opts.port}` : '';
    return `localhost${fallbackPort}`;
}

// `http-proxy-agent` trusts `req.getHeader('host')` over socket dial options
// and skips `setRequestProps` on direct `connect()` calls when `req.path`
// contains `://` (for example in query parameters). Wrap the lazy HTTP proxy
// loader so every `ProxyAgent` and `GuardedHttpAgent` consumer preserves the
// true target authority.
const rawHttpProxyAgentLoader = proxies.http[0];
let normalizedHttpProxyAgentPromise = null;
function loadNormalizedHttpProxyAgent() {
    if (!normalizedHttpProxyAgentPromise) {
        normalizedHttpProxyAgentPromise = rawHttpProxyAgentLoader().then((HttpProxyAgent) => (
            class NormalizedHttpProxyAgent extends HttpProxyAgent {
                constructor(uri, opts) {
                    super(uri, opts);
                    this.preparedRequests = new WeakSet();
                }

                setRequestProps(req, opts) {
                    const originPath = extractOriginRequestPath(req?.path);
                    const protocol = opts?.secureEndpoint ? 'https:' : 'http:';
                    const authority = resolveRequestTargetAuthority(req, opts);
                    req.path = `${protocol}//${authority}${originPath}`;

                    const headers = typeof this.proxyHeaders === 'function'
                        ? this.proxyHeaders()
                        : { ...this.proxyHeaders };
                    if (this.proxy?.username || this.proxy?.password) {
                        const auth = `${decodeURIComponent(this.proxy.username)}:${decodeURIComponent(this.proxy.password)}`;
                        headers['Proxy-Authorization'] = `Basic ${Buffer.from(auth).toString('base64')}`;
                    }
                    if (!headers['Proxy-Connection']) {
                        headers['Proxy-Connection'] = this.keepAlive ? 'Keep-Alive' : 'close';
                    }
                    for (const name of Object.keys(headers)) {
                        const value = headers[name];
                        if (value) {
                            req.setHeader(name, value);
                        }
                    }
                    if (req && typeof req === 'object') {
                        this.preparedRequests.add(req);
                    }
                }

                async connect(req, opts) {
                    if (req && typeof req === 'object' && this.preparedRequests.has(req)) {
                        this.preparedRequests.delete(req);
                    } else if (typeof req?.path === 'string') {
                        req._header = null;
                        this.setRequestProps(req, opts);
                        this.preparedRequests.delete(req);
                    }
                    return super.connect(req, opts);
                }
            }
        ));
    }
    return normalizedHttpProxyAgentPromise;
}
for (const proto of ['http', 'https']) {
    if (Object.hasOwn(proxies, proto)) {
        proxies[proto] = [loadNormalizedHttpProxyAgent, proxies[proto][1]];
    }
}

// `ProxyAgent.prototype.connect` derives the proxy-lookup authority from
// `req.getHeader('host')` instead of socket dial options and checks `upgrade`
// case-sensitively. Construct the target URL from the actual socket dial
// authority and normalized origin path so spoofed `Host` headers cannot bypass
// loopback or routing rules.
class NormalizedProxyAgent extends ProxyAgent {
    async connect(req, opts) {
        const { secureEndpoint } = opts;
        const upgradeHeader = typeof req?.getHeader === 'function' ? req.getHeader('upgrade') : undefined;
        const isWebSocket = typeof upgradeHeader === 'string' && upgradeHeader.toLowerCase() === 'websocket';
        const protocol = secureEndpoint
            ? (isWebSocket ? 'wss:' : 'https:')
            : (isWebSocket ? 'ws:' : 'http:');
        const authority = resolveRequestTargetAuthority(req, opts);
        const originPath = extractOriginRequestPath(req?.path);
        const targetUrl = `${protocol}//${authority}${originPath}`;

        const proxy = await this.getProxyForUrl(targetUrl, req);
        if (!proxy) {
            return secureEndpoint ? this.httpsAgent : this.httpAgent;
        }

        const cacheKey = `${protocol}+${proxy}`;
        let agent = this.cache.get(cacheKey);
        if (!agent) {
            const proxyUrl = new URL(proxy);
            const proxyProto = proxyUrl.protocol.replace(/:$/, '').toLowerCase();
            if (!Object.hasOwn(proxies, proxyProto)) {
                throw new Error(`Unsupported protocol for proxy URL: ${sanitizeUrl(proxy)}`);
            }
            const AgentCtor = await proxies[proxyProto][secureEndpoint || isWebSocket ? 1 : 0]();
            agent = new AgentCtor(proxy, this.connectOpts);
            this.cache.set(cacheKey, agent);
        }
        return agent;
    }
}

class UnderlyingDirectPacAgent extends Agent {
    connect(_req, opts) {
        return resolveUnderlyingDirectAgent(Boolean(opts.secureEndpoint));
    }
}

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
 * Supported proxy URL protocols derived directly from `proxy-agent`
 * (used for server configuration and host/OS system proxies, including `pac+*`).
 * @type {readonly string[]}
 */
export const SUPPORTED_PROXY_PROTOCOLS = Object.freeze(Object.keys(proxies));

/**
 * Concrete proxy URL protocols permitted for per-request `network_proxy`
 * overrides. Excludes `pac+*` schemes so request bodies cannot supply PAC
 * script URIs.
 * @type {readonly string[]}
 */
export const SUPPORTED_REQUEST_PROXY_PROTOCOLS = Object.freeze(
    SUPPORTED_PROXY_PROTOCOLS.filter((proto) => !proto.startsWith('pac+')),
);
const SUPPORTED_REQUEST_PROXY_PROTOCOL_SET = new Set(SUPPORTED_REQUEST_PROXY_PROTOCOLS);

function isValidExplicitPort(port) {
    if (port === '') {
        return true;
    }
    if (!/^\d+$/.test(port)) {
        return false;
    }
    const portNum = Number(port);
    return Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535;
}

function hasValidPercentEncoding(...segments) {
    try {
        for (const segment of segments) {
            if (segment) {
                decodeURIComponent(segment);
            }
        }
        return true;
    } catch {
        return false;
    }
}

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
    const protocol = parsed.protocol.replace(/:$/, '').toLowerCase();
    if (!Object.hasOwn(proxies, protocol)) {
        return '';
    }

    if (protocol.startsWith('pac+')) {
        const innerRaw = trimmed.slice(4);
        let innerParsed;
        try {
            innerParsed = new URL(innerRaw);
        } catch {
            return '';
        }
        const innerProto = innerParsed.protocol.replace(/:$/, '').toLowerCase();
        if (innerProto !== protocol.slice(4)) {
            return '';
        }
        if (innerProto === 'data') {
            return innerParsed.pathname ? trimmed : '';
        }
        if (innerProto === 'file') {
            return (innerParsed.pathname && hasValidPercentEncoding(innerParsed.pathname)) ? trimmed : '';
        }
        if (!innerRaw.slice(innerParsed.protocol.length).startsWith('//')) {
            return '';
        }
        if (!innerParsed.hostname || /\s/.test(innerParsed.hostname) || !isValidExplicitPort(innerParsed.port)) {
            return '';
        }
        if (!hasValidPercentEncoding(
            innerParsed.username,
            innerParsed.password,
            innerProto === 'ftp' ? innerParsed.pathname : '',
        )) {
            return '';
        }
        if (innerProto === 'ftp' && (!innerParsed.pathname || !decodeURIComponent(innerParsed.pathname))) {
            return '';
        }
        return trimmed;
    }

    if (!trimmed.slice(parsed.protocol.length).startsWith('//')) {
        return '';
    }
    if (!parsed.hostname || /\s/.test(parsed.hostname) || !isValidExplicitPort(parsed.port)) {
        return '';
    }
    if (!hasValidPercentEncoding(parsed.username, parsed.password)) {
        return '';
    }
    return trimmed;
}

/**
 * Validates that a string is a supported concrete proxy URL permitted for
 * per-request `network_proxy` overrides (rejecting `pac+*` schemes) and returns
 * the trimmed URL, or `''` if invalid or disallowed.
 * @param {unknown} rawUrl
 * @returns {string}
 */
export function validateRequestProxyUrl(rawUrl) {
    const validated = validateSupportedProxyUrl(rawUrl);
    if (!validated) {
        return '';
    }
    const protocol = new URL(validated).protocol.replace(/:$/, '').toLowerCase();
    return SUPPORTED_REQUEST_PROXY_PROTOCOL_SET.has(protocol) ? validated : '';
}

function createProxyValidationError(message) {
    return Object.assign(new Error(message), { status: 400 });
}

export function parseAndValidateRequestProxyUrl(url) {
    return parseRequestProxyUrlOrThrow(url);
}

function parseRequestProxyUrlOrThrow(url) {
    const raw = String(url ?? '').trim();
    if (!raw) {
        return '';
    }

    let parsed;
    try {
        parsed = new URL(raw);
    } catch {
        throw createProxyValidationError(`Invalid proxy URL: ${sanitizeUrl(raw)}`);
    }

    const protocol = parsed.protocol.replace(/:$/, '').toLowerCase();
    if (!SUPPORTED_REQUEST_PROXY_PROTOCOL_SET.has(protocol)) {
        if (protocol.startsWith('pac+')) {
            throw createProxyValidationError(`Unsupported proxy protocol: ${parsed.protocol} (PAC proxies are not allowed for per-request network_proxy)`);
        }
        throw createProxyValidationError(`Unsupported proxy protocol: ${parsed.protocol}`);
    }
    if (!validateRequestProxyUrl(raw)) {
        throw createProxyValidationError(`Invalid proxy URL: ${sanitizeUrl(raw)}`);
    }

    return raw;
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
                protocol = 'socks5h';
                break;
            case 'SOCKS4':
                protocol = 'socks4a';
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
    const trimmed = input.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        try {
            const parsedJson = JSON.parse(trimmed);
            if (Array.isArray(parsedJson) && parsedJson.every(item => typeof item === 'string')) {
                return parseProxyBypassList(parsedJson);
            }
        } catch {
            // Bracketed IPv6 literal such as `[::1]`; fall through to delimiter split.
        }
    }
    return trimmed
        .split(/[,;|\s]+/)
        .map(item => item.trim())
        .filter(Boolean);
}

/**
 * Strips surrounding brackets, URL `%25` zone encoding, and trailing FQDN dots,
 * and separates an optional IPv6 zone identifier (`fe80::1%en0`).
 * @param {string} rawHost
 * @param {{ fromUrl?: boolean }} [options]
 * @returns {{ host: string, addrPart: string, zone: string, ip: import('ipaddr.js').IPv4 | import('ipaddr.js').IPv6 | null }}
 */
function parseNormalizedHost(rawHost, { fromUrl = false } = {}) {
    let bare = String(rawHost || '')
        .trim()
        .replace(/\.+$/, '')
        .replace(/^\[|\]$/g, '')
        .replace(/\.+$/, '');
    if (!bare) {
        return { host: '', addrPart: '', zone: '', ip: null };
    }
    if (fromUrl && bare.includes('%25')) {
        try {
            bare = decodeURIComponent(bare);
        } catch {
            bare = bare.replace(/%25/gi, '%');
        }
    } else if (bare.includes('%25')) {
        bare = bare.replace(/%25/gi, '%');
    }

    const lower = bare.toLowerCase();
    let addrPart = lower;
    let zone = '';
    const pctIndex = lower.indexOf('%');
    if (pctIndex > 0) {
        const candidateAddr = lower.slice(0, pctIndex);
        if (ipaddr.IPv6.isValid(candidateAddr)) {
            addrPart = candidateAddr;
            zone = lower.slice(pctIndex + 1);
        }
    }

    let ip = null;
    if (ipaddr.isValid(addrPart)) {
        try {
            ip = ipaddr.parse(addrPart);
        } catch {
            ip = null;
        }
    }

    return { host: lower, addrPart, zone, ip };
}

function unwrapIpv4Mapped(ip) {
    if (ip && ip.kind() === 'ipv6' && /** @type {import('ipaddr.js').IPv6} */ (ip).isIPv4MappedAddress()) {
        return /** @type {import('ipaddr.js').IPv6} */ (ip).toIPv4Address();
    }
    return ip;
}

/**
 * Returns true if `hostname` refers to the local loopback interface.
 * @param {string} hostname
 * @returns {boolean}
 */
export function isLoopbackHost(hostname) {
    const { host, ip } = parseNormalizedHost(hostname);
    if (!host) {
        return false;
    }
    if (
        host === 'localhost'
        || host.endsWith('.localhost')
        || host === 'ip6-localhost'
        || host === 'ip6-loopback'
    ) {
        return true;
    }
    const effectiveIp = unwrapIpv4Mapped(ip);
    if (!effectiveIp) {
        return false;
    }
    return effectiveIp.range() === 'loopback';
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

const RFC6874_IPV6_ZONE_URL_RE = /^([a-z][a-z0-9+.-]*:\/\/(?:[^/?#@]*@)?\[)([^\]%]+)(?:%25|%)([^\]]+)(\](?:[:/?#].*)?)$/i;

/**
 * Parses `targetUrl` with WHATWG `URL`, extracting any RFC 6874 IPv6 zone ID
 * (`http://[fe80::1%25en0]:8080/...`) that WHATWG `new URL()` rejects directly.
 * @param {string} rawUrl
 * @returns {{ parsed: URL, zoneOverride: string } | null}
 */
export function parseUrlAllowingIpv6Zone(rawUrl) {
    const str = String(rawUrl || '').trim();
    if (!str) {
        return null;
    }
    const zoneMatch = RFC6874_IPV6_ZONE_URL_RE.exec(str);
    if (zoneMatch && ipaddr.IPv6.isValid(zoneMatch[2])) {
        try {
            return {
                parsed: new URL(`${zoneMatch[1]}${zoneMatch[2]}${zoneMatch[4]}`),
                zoneOverride: zoneMatch[3].toLowerCase(),
            };
        } catch {
            return null;
        }
    }
    try {
        return { parsed: new URL(str), zoneOverride: '' };
    } catch {
        return null;
    }
}

function isProxiableTargetUrl(targetUrl) {
    const result = parseUrlAllowingIpv6Zone(targetUrl);
    if (!result) {
        return false;
    }
    const protocol = result.parsed.protocol.toLowerCase();
    return protocol === 'http:' || protocol === 'https:' || protocol === 'ws:' || protocol === 'wss:';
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
    const urlResult = parseUrlAllowingIpv6Zone(targetUrl);
    if (!urlResult) {
        return false;
    }
    const { parsed, zoneOverride } = urlResult;

    const normalizedTarget = parseNormalizedHost(parsed.hostname, { fromUrl: true });
    const hostname = normalizedTarget.host;
    const targetZone = zoneOverride || normalizedTarget.zone;
    const parsedTargetIp = normalizedTarget.ip;
    if (!hostname) {
        return false;
    }

    if (bypassLoopback && isLoopbackHost(hostname)) {
        return true;
    }

    const defaultPort = (parsed.protocol === 'https:' || parsed.protocol === 'wss:') ? '443' : '80';
    const targetPort = parsed.port || defaultPort;
    const isTargetIp = parsedTargetIp !== null;
    const effectiveTargetIp = unwrapIpv4Mapped(parsedTargetIp);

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
                    if (effectiveTargetIp && effectiveTargetIp.kind() === cidrAddr.kind() && effectiveTargetIp.match([cidrAddr, prefixLen])) {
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
        const bracketedWithPort = /^\[([^\]]+)\]\.*:(\d+)$/.exec(rule);
        const bracketedOnly = /^\[([^\]]+)\]\.*$/.exec(rule);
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

        const { host: normalizedPatternHost, zone: ruleZone, ip: parsedRuleIp } = parseNormalizedHost(patternHost);
        if (!normalizedPatternHost) {
            continue;
        }

        if (parsedTargetIp && parsedRuleIp) {
            if (ruleZone && ruleZone !== targetZone) {
                continue;
            }
            const directIpMatch = parsedTargetIp.kind() === parsedRuleIp.kind()
                && parsedTargetIp.toNormalizedString() === parsedRuleIp.toNormalizedString();
            const effectiveRuleIp = unwrapIpv4Mapped(parsedRuleIp);
            const mappedIpMatch = Boolean(
                effectiveTargetIp
                && effectiveRuleIp
                && effectiveTargetIp.kind() === effectiveRuleIp.kind()
                && effectiveTargetIp.toNormalizedString() === effectiveRuleIp.toNormalizedString(),
            );
            if (directIpMatch || mappedIpMatch) {
                return true;
            }
            continue;
        }

        if (normalizedPatternHost.startsWith('*.')) {
            const suffix = normalizedPatternHost.slice(2);
            if (suffix && (hostname === suffix || hostname.endsWith(`.${suffix}`))) {
                return true;
            }
        } else if (normalizedPatternHost.startsWith('.')) {
            const suffix = normalizedPatternHost.slice(1);
            if (suffix && (hostname === suffix || hostname.endsWith(`.${suffix}`))) {
                return true;
            }
        } else if (normalizedPatternHost.includes('*')) {
            if (compileWildcardHostRegex(normalizedPatternHost).test(hostname)) {
                return true;
            }
        } else if (hostname === normalizedPatternHost) {
            return true;
        }
    }

    return false;
}

/**
 * The active global or host system proxy. The inspector reports it so a
 * request's route can be explained after the fact.
 * @returns {{ enabled: boolean, url: string }}
 */
export function getGlobalProxyInfo() {
    const activeUrl = globalProxyUrlResolver ? globalProxyUrlResolver() : globalProxyUrl;
    return { enabled: Boolean(activeUrl), url: activeUrl };
}

/**
 * Creates a stat-cached reader for a host-maintained JSON file carrying live
 * OS system proxy state (`{ "url": string, "bypass": string[] }`).
 * Re-reads whenever `ino`, `mtimeMs`, `ctimeMs`, or `size` changes so atomic
 * rename replacements take effect immediately without restarting the server.
 * @param {string} filePath
 * @returns {() => { url: string, bypass: string[] }}
 */
function createSystemProxyFileReader(filePath) {
    /** @type {{ ino: number, mtimeMs: number, ctimeMs: number, size: number, snapshot: { url: string, bypass: string[] } } | null} */
    let cached = null;
    /** @type {{ url: string, bypass: string[] }} */
    const emptySnapshot = Object.freeze({ url: '', bypass: [] });

    return () => {
        let stat;
        try {
            stat = fs.statSync(filePath);
        } catch (error) {
            if (error?.code === 'ENOENT') {
                cached = null;
                return emptySnapshot;
            }
            console.error(color.red(LOG_HEADER), `Failed to stat system proxy file ${filePath}:`, redactError(error));
            return cached ? cached.snapshot : emptySnapshot;
        }

        if (
            cached
            && cached.ino === stat.ino
            && cached.mtimeMs === stat.mtimeMs
            && cached.ctimeMs === stat.ctimeMs
            && cached.size === stat.size
        ) {
            return cached.snapshot;
        }

        try {
            const rawText = fs.readFileSync(filePath, 'utf8').trim();
            if (!rawText) {
                const snapshot = emptySnapshot;
                cached = { ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, snapshot };
                return snapshot;
            }
            const parsed = JSON.parse(rawText);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw new Error('Expected a JSON object');
            }
            const rawUrl = String(parsed.url ?? '').trim();
            let validUrl = '';
            if (rawUrl) {
                const validated = isValidUrl(rawUrl) ? validateSupportedProxyUrl(rawUrl) : '';
                if (!validated) {
                    console.error(color.red(LOG_HEADER), 'Invalid proxy URL in system proxy file:', sanitizeUrl(rawUrl));
                } else {
                    validUrl = validated;
                }
            }
            const bypass = parseProxyBypassList(parsed.bypass);
            const snapshot = Object.freeze({ url: validUrl, bypass });
            cached = { ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, snapshot };
            return snapshot;
        } catch (error) {
            console.error(color.red(LOG_HEADER), `Failed to read system proxy file ${filePath}:`, redactError(error));
            return cached ? cached.snapshot : emptySnapshot;
        }
    };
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
    if (!isProxiableTargetUrl(targetUrl)) {
        return '';
    }
    const validatedPacUrl = validateSupportedProxyUrl(pacProxyUrl);
    if (!validatedPacUrl) {
        throw new Error(`Invalid PAC proxy URL: ${sanitizeUrl(pacProxyUrl)}`);
    }
    const parsedPac = new URL(validatedPacUrl);
    const pacProtocol = parsedPac.protocol.replace(/:$/, '').toLowerCase();
    const proxyEntry = Object.hasOwn(proxies, pacProtocol) ? proxies[pacProtocol] : null;
    if (!proxyEntry) {
        throw new Error(`Unsupported PAC proxy protocol: ${parsedPac.protocol}`);
    }

    let pacAgent = activePacProxyEntry?.url === validatedPacUrl ? activePacProxyEntry.agent : null;
    if (!pacAgent) {
        const PacProxyAgentCtor = await proxyEntry[1]();
        // Route PAC script fetches (including 3xx redirect hops) through the
        // unwrapped underlying direct agent so loading the PAC script never
        // self-deadlocks on global ProxyAgent while still enforcing PrivateRequestAgent.
        pacAgent = new PacProxyAgentCtor(validatedPacUrl, {
            keepAlive: false,
            agent: new UnderlyingDirectPacAgent({ keepAlive: false }),
        });
        activePacProxyEntry = { url: validatedPacUrl, agent: pacAgent };
    }

    const findProxyForURL = await pacAgent.getResolver();
    // `get-uri` throws an unimplemented error on subsequent calls when a cached
    // HTTP response carries 3xx `redirects` entries with fresh Cache-Control/Expires.
    if (pacAgent.cache && typeof pacAgent.cache === 'object' && 'redirects' in pacAgent.cache) {
        delete pacAgent.cache.redirects;
    }
    const parsedTarget = parseUrlAllowingIpv6Zone(targetUrl);
    if (!parsedTarget) {
        return '';
    }
    const targetHostname = parsedTarget.parsed.hostname.replace(/^\[|\]$/g, '');
    const directive = await findProxyForURL(parsedTarget.parsed.href, targetHostname);
    return parseChromiumProxyDirective(directive);
}

/**
 * Evaluates a resolved proxy URL (`http://`, `socks*://`, or `pac+...`) against
 * `targetUrl`, reducing PAC scripts to a concrete proxy URL or `''` (`DIRECT`).
 * @param {string} rawProxyUrl
 * @param {string} targetUrl
 * @returns {Promise<string>}
 */
export async function evaluateProxyUrlForTarget(rawProxyUrl, targetUrl) {
    const trimmed = String(rawProxyUrl ?? '').trim();
    if (!trimmed || !isProxiableTargetUrl(targetUrl)) {
        return '';
    }
    if (/^pac\+/i.test(trimmed)) {
        if (isPacScriptSelfRequest(targetUrl, trimmed)) {
            return '';
        }
        try {
            return await resolvePacProxyForUrl(trimmed, targetUrl);
        } catch (error) {
            throw new Error(`Failed to resolve PAC proxy ${sanitizeUrl(trimmed)}: ${redactText(error?.message || error)}`);
        }
    }
    return trimmed;
}

/**
 * Resolves the effective global or system proxy URL for `targetUrl`, or `''`
 * when requests should connect directly. May return a `pac+...` URL when a PAC
 * script is active.
 * @param {string} targetUrl
 * @returns {Promise<string>}
 */
export async function resolveProxyForUrl(targetUrl) {
    if (!activeGlobalProxyResolver || !isProxiableTargetUrl(targetUrl)) {
        return '';
    }
    return String(await activeGlobalProxyResolver(targetUrl) || '');
}

/**
 * Resolves a concrete proxy URL (`http://`, `https://`, `socks*://`) for
 * `targetUrl`, evaluating PAC scripts when needed so child processes (`git`,
 * `npm`) and guarded transports receive a directly usable proxy endpoint.
 * Returns `''` for direct connections.
 * @param {string} targetUrl
 * @returns {Promise<string>}
 */
export async function resolveConcreteProxyForUrl(targetUrl) {
    const proxyUrl = await resolveProxyForUrl(targetUrl);
    if (!proxyUrl) {
        return '';
    }
    return evaluateProxyUrlForTarget(proxyUrl, targetUrl);
}

/**
 * Builds an environment override for child processes (`git`, `npm`) from a
 * resolved concrete proxy URL. Strips ambient guarded git/editor keys so
 * passing the object to `simple-git`'s `.env()` does not trip its
 * `blockUnsafeOperationsPlugin` / `allowEnvironment` guards, and strips
 * `npm_config_*proxy` overrides so `npm` honors the single-invocation proxy.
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
        if (
            lower.startsWith('git_')
            || GUARDED_GIT_ENV_KEYS.has(lower)
            || NPM_PROXY_CONFIG_ENV_RE.test(lower)
        ) {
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

function applyEnvValue(key, value) {
    if (value === undefined) {
        delete process.env[key];
    } else {
        process.env[key] = value;
    }
}

function isRetainedBySnapshot(agent) {
    return Boolean(agent && (retainedSnapshotAgents.get(agent) || 0) > 0);
}

function releaseSnapshotAgents(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') {
        return;
    }
    const retained = snapshotAgentSets.get(snapshot);
    if (!retained) {
        return;
    }
    snapshotAgentSets.delete(snapshot);
    for (const agent of retained) {
        const remaining = (retainedSnapshotAgents.get(agent) || 0) - 1;
        if (remaining <= 0) {
            retainedSnapshotAgents.delete(agent);
        } else {
            retainedSnapshotAgents.set(agent, remaining);
        }
    }
}

function destroyUntrustedWrappersForGlobalAgent(proxyAgent) {
    if (!proxyAgent) {
        return;
    }
    const wrappers = untrustedProxyAgentWrappers.get(proxyAgent);
    if (!wrappers) {
        return;
    }
    untrustedProxyAgentWrappers.delete(proxyAgent);
    for (const wrapper of wrappers.values()) {
        try {
            wrapper.destroy?.();
        } catch {
            /* ignore */
        }
    }
}

function unwrapGlobalProxyAgentAndRestoreEnv() {
    if (installedGlobalProxyAgent) {
        if (http.globalAgent === installedGlobalProxyAgent) {
            http.globalAgent = installedGlobalProxyAgent.httpAgent;
        }
        if (https.globalAgent === installedGlobalProxyAgent) {
            https.globalAgent = installedGlobalProxyAgent.httpsAgent;
        }
        if (!isRetainedBySnapshot(installedGlobalProxyAgent)) {
            destroyUntrustedWrappersForGlobalAgent(installedGlobalProxyAgent);
            try {
                installedGlobalProxyAgent.destroy();
            } catch {
                /* ignore */
            }
        }
        installedGlobalProxyAgent = null;
    }

    if (savedAmbientProxyEnv.captured) {
        applyEnvValue('all_proxy', savedAmbientProxyEnv.allProxy);
        applyEnvValue('no_proxy', savedAmbientProxyEnv.noProxy);
        savedAmbientProxyEnv = {
            captured: false,
            allProxy: undefined,
            noProxy: undefined,
        };
    }
}

/**
 * Captures the active global proxy agent and resolver state so short-lived CLI
 * callers can install proxy routing for a single run and restore prior state.
 * @returns {{
 *   httpAgent: import('node:http').Agent,
 *   httpsAgent: import('node:https').Agent,
 *   globalProxyUrl: string,
 *   activeGlobalProxyResolver: ((url: string) => string | Promise<string>) | null,
 *   installedGlobalProxyAgent: ProxyAgent | null,
 *   savedAmbientProxyEnv: { captured: boolean, allProxy: string | undefined, noProxy: string | undefined },
 *   requestProxyKeepAlive: boolean,
 *   allProxyEnv: string | undefined,
 *   noProxyEnv: string | undefined,
 * }}
 */
export function captureRequestProxyState() {
    const snapshot = {
        httpAgent: http.globalAgent,
        httpsAgent: https.globalAgent,
        globalProxyUrl,
        globalProxyUrlResolver,
        activeGlobalProxyResolver,
        installedGlobalProxyAgent,
        savedAmbientProxyEnv: { ...savedAmbientProxyEnv },
        requestProxyKeepAlive,
        allProxyEnv: process.env.all_proxy,
        noProxyEnv: process.env.no_proxy,
    };
    const retained = new Set([http.globalAgent, https.globalAgent, installedGlobalProxyAgent].filter(Boolean));
    for (const agent of retained) {
        retainedSnapshotAgents.set(agent, (retainedSnapshotAgents.get(agent) || 0) + 1);
    }
    snapshotAgentSets.set(snapshot, retained);
    return snapshot;
}

/**
 * Restores global proxy agent and resolver state captured by
 * `captureRequestProxyState()`.
 * @param {ReturnType<typeof captureRequestProxyState>} snapshot
 */
export function restoreRequestProxyState(snapshot) {
    releaseSnapshotAgents(snapshot);
    const currentHttp = http.globalAgent;
    const currentHttps = https.globalAgent;
    if (currentHttp && currentHttp !== snapshot.httpAgent && !isRetainedBySnapshot(currentHttp)) {
        try { currentHttp.destroy?.(); } catch { /* ignore */ }
    }
    if (currentHttps && currentHttps !== snapshot.httpsAgent && currentHttps !== currentHttp && !isRetainedBySnapshot(currentHttps)) {
        try { currentHttps.destroy?.(); } catch { /* ignore */ }
    }
    if (
        installedGlobalProxyAgent
        && installedGlobalProxyAgent !== snapshot.installedGlobalProxyAgent
        && installedGlobalProxyAgent !== currentHttp
        && installedGlobalProxyAgent !== currentHttps
        && !isRetainedBySnapshot(installedGlobalProxyAgent)
    ) {
        destroyUntrustedWrappersForGlobalAgent(installedGlobalProxyAgent);
        try { installedGlobalProxyAgent.destroy?.(); } catch { /* ignore */ }
    }
    activePacProxyEntry = null;

    http.globalAgent = snapshot.httpAgent;
    https.globalAgent = snapshot.httpsAgent;
    globalProxyUrl = snapshot.globalProxyUrl;
    globalProxyUrlResolver = snapshot.globalProxyUrlResolver ?? null;
    activeGlobalProxyResolver = snapshot.activeGlobalProxyResolver;
    installedGlobalProxyAgent = snapshot.installedGlobalProxyAgent ?? null;
    savedAmbientProxyEnv = snapshot.savedAmbientProxyEnv
        ? { ...snapshot.savedAmbientProxyEnv }
        : { captured: false, allProxy: undefined, noProxy: undefined };
    requestProxyKeepAlive = snapshot.requestProxyKeepAlive;

    applyEnvValue('all_proxy', snapshot.allProxyEnv);
    applyEnvValue('no_proxy', snapshot.noProxyEnv);
}

function resolveUnderlyingDirectAgent(secure) {
    const current = secure ? https.globalAgent : http.globalAgent;
    if (installedGlobalProxyAgent && current === installedGlobalProxyAgent) {
        return secure ? installedGlobalProxyAgent.httpsAgent : installedGlobalProxyAgent.httpAgent;
    }
    return current;
}

/**
 * Create an agent bound to one concrete per-request proxy URL (`http:`, `https:`,
 * `socks*`). Returns undefined when no URL is configured and rejects `pac+*`
 * URLs. Explicit agents override the global agents installed by
 * initRequestProxy, which is what makes a per-profile proxy take precedence.
 * @param {unknown} url
 * @returns {ProxyAgent | undefined}
 */
export function createRequestProxyAgent(url) {
    const raw = parseRequestProxyUrlOrThrow(url);
    if (!raw) {
        return undefined;
    }

    const cacheKey = `${requestProxyKeepAlive ? 'ka' : 'noka'}:${raw}`;
    const cached = requestProxyAgents.get(cacheKey);
    if (cached) {
        return cached;
    }

    const agent = new NormalizedProxyAgent({
        getProxyForUrl: () => raw,
        keepAlive: requestProxyKeepAlive,
    });
    attachNetAgentDescriptor(agent, {
        kind: 'policy',
        trustPolicy: 'default',
        proxyUrl: raw,
    });
    requestProxyAgents.set(cacheKey, agent);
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

function hasPrivateAddressPolicy(agent) {
    return Boolean(agent && typeof /** @type {any} */ (agent).isAddressAllowed === 'function');
}

async function shouldEnforceDirectUntrustedPolicy(reqUrl, policyAgent) {
    if (!hasPrivateAddressPolicy(policyAgent)) {
        return false;
    }
    const urlResult = parseUrlAllowingIpv6Zone(reqUrl);
    if (!urlResult) {
        return true;
    }
    const { host, addrPart, ip } = parseNormalizedHost(urlResult.parsed.hostname, { fromUrl: true });
    if (!host) {
        return true;
    }
    if (isLoopbackHost(host)) {
        return true;
    }
    const typedPolicy = /** @type {{ isAddressAllowed: (address: string) => boolean, logBlocked?: boolean }} */ (policyAgent);
    if (ip) {
        return !typedPolicy.isAddressAllowed(addrPart);
    }

    // For hostname targets on untrusted external fetches, inspect local DNS
    // resolution before handing the request to a proxy so wildcard DNS domains
    // (such as 127.0.0.1.nip.io) cannot tunnel into private/loopback services
    // through a local proxy, while unresolved external domains remain eligible
    // for remote proxy resolution.
    let records = [];
    try {
        records = await dns.promises.lookup(host, { all: true });
    } catch {
        return false;
    }
    const blocked = Array.isArray(records)
        ? records.find((entry) => entry?.address && !typedPolicy.isAddressAllowed(entry.address))
        : null;
    if (blocked) {
        const message = `Blocked request to private IP address: ${blocked.address} (${host}). To allow it, add the address or its range to privateAddressWhitelist.allowedRanges in config.yaml.`;
        if (typedPolicy.logBlocked) {
            console.error(color.red('[Private Request Filter]'), message);
        }
        throw new Error(message);
    }
    return false;
}

/**
 * Wraps an untrusted-request agent (from `getUntrustedRequestAgent()`, or
 * `undefined` when global filtering/delegation applies) with a validated
 * per-request `network_proxy`. Targets that are loopback, blocked private IP
 * literals, or hostnames resolving to blocked private IPs are intercepted by
 * the active `PrivateRequestAgent` policy (including across 3xx redirects).
 * @template {import('node:http').Agent | undefined} T
 * @param {T} untrustedAgent
 * @param {unknown} rawProxyUrl
 * @returns {T | ProxyAgent}
 */
export function wrapUntrustedAgentWithRequestProxy(untrustedAgent, rawProxyUrl) {
    const raw = parseRequestProxyUrlOrThrow(rawProxyUrl);
    if (!raw) {
        return untrustedAgent;
    }

    let directHttpAgent;
    let directHttpsAgent;
    if (untrustedAgent && globalUntrustedProxyWrappers.has(/** @type {any} */ (untrustedAgent))) {
        directHttpAgent = /** @type {any} */ (untrustedAgent).httpAgent;
        directHttpsAgent = /** @type {any} */ (untrustedAgent).httpsAgent;
    } else if (untrustedAgent) {
        directHttpAgent = untrustedAgent;
        directHttpsAgent = untrustedAgent;
    } else {
        directHttpAgent = resolveUnderlyingDirectAgent(false);
        directHttpsAgent = resolveUnderlyingDirectAgent(true);
    }

    let byHttps = requestUntrustedProxyWrappers.get(directHttpAgent);
    if (!byHttps) {
        byHttps = new WeakMap();
        requestUntrustedProxyWrappers.set(directHttpAgent, byHttps);
    }
    let cache = byHttps.get(directHttpsAgent);
    if (!cache) {
        cache = createWeakAgentCache();
        byHttps.set(directHttpsAgent, cache);
    }

    const cacheKey = `${requestProxyKeepAlive ? 'ka' : 'noka'}:${raw}`;
    const cached = cache.get(cacheKey);
    if (cached) {
        return cached;
    }

    const wrapped = new NormalizedProxyAgent({
        httpAgent: directHttpAgent,
        httpsAgent: directHttpsAgent,
        keepAlive: requestProxyKeepAlive,
        getProxyForUrl: async (reqUrl) => {
            if (!isProxiableTargetUrl(reqUrl)) {
                return '';
            }
            const parsedTarget = parseUrlAllowingIpv6Zone(reqUrl);
            const isSecure = parsedTarget?.parsed.protocol === 'https:' || parsedTarget?.parsed.protocol === 'wss:';
            const policyAgent = isSecure ? directHttpsAgent : directHttpAgent;
            if (await shouldEnforceDirectUntrustedPolicy(reqUrl, policyAgent)) {
                return '';
            }
            return raw;
        },
    });
    attachNetAgentDescriptor(wrapped, {
        kind: 'policy',
        trustPolicy: 'untrusted',
        proxyUrl: raw,
        shouldBypassProxyForTarget: (reqUrl) => {
            if (!isProxiableTargetUrl(reqUrl)) {
                return true;
            }
            const parsedTarget = parseUrlAllowingIpv6Zone(reqUrl);
            const isSecure = parsedTarget?.parsed.protocol === 'https:' || parsedTarget?.parsed.protocol === 'wss:';
            const policyAgent = isSecure ? directHttpsAgent : directHttpAgent;
            return shouldEnforceDirectUntrustedPolicy(reqUrl, policyAgent);
        },
    });
    cache.set(cacheKey, wrapped);
    return wrapped;
}

/**
 * Wraps a direct untrusted-request agent (`strictAgent` or Docker
 * `configuredOnlyAgent`) so each outbound request consults the active global
 * or dynamic system proxy resolver at request time, falling back to
 * `directAgent` whenever no proxy applies (`DIRECT`, bypass/loopback rules,
 * private-IP policy rejection, or OS system proxy disabled at runtime).
 * @template {import('node:http').Agent} T
 * @param {T} directAgent
 * @returns {T | ProxyAgent}
 */
export function wrapUntrustedAgentWithGlobalProxy(directAgent) {
    if (!directAgent || !installedGlobalProxyAgent || !activeGlobalProxyResolver) {
        return directAgent;
    }
    let wrappers = untrustedProxyAgentWrappers.get(installedGlobalProxyAgent);
    if (!wrappers) {
        wrappers = new Map();
        untrustedProxyAgentWrappers.set(installedGlobalProxyAgent, wrappers);
    }
    let wrapped = wrappers.get(directAgent);
    if (!wrapped) {
        const globalProxyAgent = installedGlobalProxyAgent;
        wrapped = new NormalizedProxyAgent({
            httpAgent: directAgent,
            httpsAgent: directAgent,
            keepAlive: requestProxyKeepAlive,
            getProxyForUrl: async (reqUrl, req) => {
                if (!isProxiableTargetUrl(reqUrl)) {
                    return '';
                }
                if (await shouldEnforceDirectUntrustedPolicy(reqUrl, directAgent)) {
                    return '';
                }
                return globalProxyAgent.getProxyForUrl(reqUrl, req);
            },
        });
        attachNetAgentDescriptor(wrapped, {
            kind: 'policy',
            trustPolicy: 'untrusted',
        });
        globalUntrustedProxyWrappers.add(wrapped);
        wrappers.set(directAgent, wrapped);
    }
    return wrapped;
}

/**
 * Installs a ProxyAgent on Node's global HTTP/HTTPS agents using `getProxyForUrl`.
 * Evaluates PAC scripts into concrete proxy endpoints (or `''` on `DIRECT`) so
 * PAC `DIRECT` decisions still pass through the underlying `httpAgent` /
 * `httpsAgent` (e.g. `PrivateRequestAgent`) instead of bypassing it via raw
 * `net.connect`.
 * @param {(url: string) => string | Promise<string>} getProxyForUrl
 * @param {boolean} enableKeepAlive
 */
function installGlobalProxyAgent(getProxyForUrl, enableKeepAlive) {
    const httpAgent = http.globalAgent;
    const httpsAgent = https.globalAgent;
    const proxyAgent = new NormalizedProxyAgent({
        httpAgent,
        httpsAgent,
        keepAlive: enableKeepAlive,
        getProxyForUrl: async (reqUrl) => {
            if (!isProxiableTargetUrl(reqUrl)) {
                return '';
            }
            const resolved = String((await getProxyForUrl(reqUrl)) || '').trim();
            if (!resolved) {
                return '';
            }
            return evaluateProxyUrlForTarget(resolved, reqUrl);
        },
    });
    attachNetAgentDescriptor(proxyAgent, {
        kind: 'policy',
        trustPolicy: 'default',
    });
    http.globalAgent = proxyAgent;
    https.globalAgent = proxyAgent;
    installedGlobalProxyAgent = proxyAgent;
    activeGlobalProxyResolver = getProxyForUrl;
}

/**
 * Initialize request proxy.
 * Precedence (below per-profile `network_proxy`):
 * 1. Explicit `requestProxy.enabled: true` (`url`, `bypass`)
 * 2. Registered dynamic host resolver (`setSystemProxyResolver`, e.g. Electron)
 * 3. Host-maintained dynamic state file (`systemProxyFile`, mobile shells)
 * 4. Host-provided static `systemProxyUrl` / `systemProxyBypass`
 * 5. Optional native OS system proxy resolver (`osSystemProxyResolver`, pure Node.js)
 *
 * @param {ProxySettings} settings Proxy settings.
 * @typedef {object} ProxySettings
 * @property {boolean} enabled Whether explicit proxy is enabled.
 * @property {string} url Explicit proxy URL.
 * @property {string[]} bypass List of hosts to bypass explicit proxy.
 * @property {string} [systemProxyFile] Host-maintained JSON file carrying live OS system proxy state.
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
    systemProxyFile = '',
    systemProxyUrl = '',
    systemProxyBypass = [],
    osSystemProxyResolver = null,
    enableKeepAlive,
    privateRequestFilterEnabled,
    quiet = false,
}) {
    unwrapGlobalProxyAgentAndRestoreEnv();
    requestProxyKeepAlive = Boolean(enableKeepAlive);
    globalProxyUrl = '';
    globalProxyUrlResolver = null;
    activeGlobalProxyResolver = null;
    activePacProxyEntry = null;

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
            const parsedBypass = parseProxyBypassList(bypass);
            if (!/^pac\+/i.test(explicitUrl)) {
                savedAmbientProxyEnv = {
                    captured: true,
                    allProxy: process.env.all_proxy,
                    noProxy: process.env.no_proxy,
                };
                process.env.all_proxy = explicitUrl;
                if (parsedBypass.length > 0) {
                    process.env.no_proxy = parsedBypass.join(',');
                } else {
                    delete process.env.no_proxy;
                }
            }

            const getProxyForUrl = (reqUrl) => {
                if (!isProxiableTargetUrl(reqUrl) || isPacScriptSelfRequest(reqUrl, explicitUrl)) {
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
                if (!isProxiableTargetUrl(reqUrl) || shouldBypassProxy(reqUrl, [], { bypassLoopback: true })) {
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

        const trimmedSystemProxyFile = String(systemProxyFile || '').trim();
        if (trimmedSystemProxyFile) {
            if (privateRequestFilterEnabled && !quiet) {
                console.warn(color.yellow(LOG_HEADER), 'Warning: Dynamic system proxy file is active while private request filter is also enabled. Only URLs that BYPASS the proxy will be checked.');
            }
            const readSnapshot = createSystemProxyFileReader(trimmedSystemProxyFile);
            globalProxyUrlResolver = () => readSnapshot().url;
            const getProxyForUrl = (reqUrl) => {
                if (!isProxiableTargetUrl(reqUrl)) {
                    return '';
                }
                const { url: currentUrl, bypass: currentBypass } = readSnapshot();
                if (!currentUrl || isPacScriptSelfRequest(reqUrl, currentUrl)) {
                    return '';
                }
                return shouldBypassProxy(reqUrl, currentBypass, { bypassLoopback: true }) ? '' : currentUrl;
            };
            installGlobalProxyAgent(getProxyForUrl, enableKeepAlive);

            if (!quiet) {
                const initial = readSnapshot();
                const initialLabel = initial.url ? sanitizeUrl(initial.url) : 'direct';
                console.info();
                console.info(color.green(LOG_HEADER), 'Watching host system proxy file:', color.blue(trimmedSystemProxyFile), `(initial: ${initialLabel})`);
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
                if (!isProxiableTargetUrl(reqUrl) || isPacScriptSelfRequest(reqUrl, trimmedSystemUrl)) {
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
                if (!isProxiableTargetUrl(reqUrl) || shouldBypassProxy(reqUrl, [], { bypassLoopback: true })) {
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
