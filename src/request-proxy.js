import process from 'node:process';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { Agent } from 'agent-base';
import ipaddr from 'ipaddr.js';
import { ProxyAgent, proxies } from 'proxy-agent';
import { isValidUrl } from './util/lan-network.js';
import { color } from './util/terminal.js';
import { redactError, redactText, sanitizeUrl } from './util/redact.js';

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
/** @type {WeakMap<object, string>} */
const capturedRawArrayHeaders = new WeakMap();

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

    const headerHost = readClientRequestHeader(req, 'host');
    if (typeof headerHost === 'string' && headerHost.trim()) {
        return headerHost.trim();
    }
    const fallbackPort = opts?.port && Number(opts.port) !== defaultPort ? `:${opts.port}` : '';
    return `localhost${fallbackPort}`;
}

function extractLeadingHeaderBlock(data) {
    if (typeof data === 'string') {
        const endOfHeaders = data.indexOf('\r\n\r\n');
        return endOfHeaders !== -1 ? data.slice(0, endOfHeaders + 4) : null;
    }
    if (Buffer.isBuffer(data)) {
        const endOfHeaders = data.indexOf('\r\n\r\n');
        return endOfHeaders !== -1 ? data.subarray(0, endOfHeaders + 4).toString('latin1') : null;
    }
    return null;
}

function isFoldedHeaderContinuationLine(line) {
    return line.startsWith(' ') || line.startsWith('\t');
}

function readClientRequestHeader(req, name) {
    const direct = typeof req?.getHeader === 'function' ? req.getHeader(name) : undefined;
    if (direct !== undefined) {
        return direct;
    }
    const headerBlock = typeof req?._header === 'string'
        ? req._header
        : (
            extractLeadingHeaderBlock(req?.outputData?.[0]?.data)
            ?? ((req && typeof req === 'object') ? (capturedRawArrayHeaders.get(req) ?? null) : null)
        );
    if (!headerBlock) {
        return undefined;
    }
    const targetLower = name.toLowerCase();
    const lines = headerBlock.slice(0, -4).split('\r\n');
    const matches = [];
    let lastMatched = false;
    for (let i = 1; i < lines.length; i += 1) {
        const line = lines[i];
        if (isFoldedHeaderContinuationLine(line)) {
            if (lastMatched && matches.length > 0) {
                const continuation = line.trim();
                if (continuation) {
                    matches[matches.length - 1] = `${matches[matches.length - 1]} ${continuation}`;
                }
            }
            continue;
        }
        lastMatched = false;
        const colonIdx = line.indexOf(':');
        if (colonIdx <= 0) {
            continue;
        }
        if (line.slice(0, colonIdx).trim().toLowerCase() === targetLower) {
            matches.push(line.slice(colonIdx + 1).trim());
            lastMatched = true;
        }
    }
    if (matches.length === 0) {
        return undefined;
    }
    return matches.length === 1 ? matches[0] : matches.join(', ');
}

function captureRawArrayHeaderBlock(req) {
    if (!req || typeof req.getHeaderNames !== 'function' || req.getHeaderNames().length > 0) {
        return null;
    }
    return typeof req._header === 'string'
        ? req._header
        : extractLeadingHeaderBlock(req.outputData?.[0]?.data);
}

function ensureCapturedRawArrayHeaderBlock(req) {
    if (!req || typeof req !== 'object') {
        return null;
    }
    const existing = capturedRawArrayHeaders.get(req);
    if (typeof existing === 'string') {
        return existing;
    }
    const captured = captureRawArrayHeaderBlock(req);
    if (typeof captured === 'string') {
        capturedRawArrayHeaders.set(req, captured);
        return captured;
    }
    return null;
}

function rewriteSerializedHeaderBlock(rawHeaderBlock, req) {
    const lines = rawHeaderBlock.slice(0, -4).split('\r\n');
    const reqLineMatch = /^(\S+)\s+\S+\s+(HTTP\/\d+\.\d+)$/i.exec(lines[0] || '');
    const requestLine = reqLineMatch
        ? `${reqLineMatch[1]} ${req.path} ${reqLineMatch[2]}`
        : `${req.method || 'GET'} ${req.path} HTTP/1.1`;

    const rawNames = typeof req.getRawHeaderNames === 'function'
        ? req.getRawHeaderNames()
        : (typeof req.getHeaderNames === 'function' ? req.getHeaderNames() : []);
    /** @type {Map<string, { name: string, value: unknown, emitted: boolean }>} */
    const overrides = new Map();
    for (const rawName of rawNames) {
        const value = typeof req.getHeader === 'function' ? req.getHeader(rawName) : undefined;
        if (value !== undefined) {
            overrides.set(rawName.toLowerCase(), { name: rawName, value, emitted: false });
        }
    }

    const outLines = [requestLine];
    const pushFormattedHeader = (headerName, headerValue) => {
        if (Array.isArray(headerValue)) {
            for (const item of headerValue) {
                outLines.push(`${headerName}: ${item}`);
            }
        } else {
            outLines.push(`${headerName}: ${headerValue}`);
        }
    };

    let skippingOverriddenContinuation = false;
    for (let i = 1; i < lines.length; i += 1) {
        const line = lines[i];
        if (isFoldedHeaderContinuationLine(line)) {
            if (!skippingOverriddenContinuation) {
                outLines.push(line);
            }
            continue;
        }
        skippingOverriddenContinuation = false;
        const colonIdx = line.indexOf(':');
        if (colonIdx > 0) {
            const lower = line.slice(0, colonIdx).trim().toLowerCase();
            const override = overrides.get(lower);
            if (override) {
                if (!override.emitted) {
                    pushFormattedHeader(override.name, override.value);
                    override.emitted = true;
                }
                skippingOverriddenContinuation = true;
                continue;
            }
        }
        outLines.push(line);
    }

    for (const override of overrides.values()) {
        if (!override.emitted) {
            pushFormattedHeader(override.name, override.value);
            override.emitted = true;
        }
    }

    return `${outLines.join('\r\n')}\r\n\r\n`;
}

function hasSerializedRequestHeader(req) {
    return Boolean(
        req
        && (
            typeof req._header === 'string'
            || req._headerSent
            || (Array.isArray(req.outputData) && req.outputData.length > 0)
        ),
    );
}

function adjustRequestOutputSize(req, sizeDelta) {
    if (sizeDelta === 0) {
        return;
    }
    if (typeof req.outputSize === 'number') {
        req.outputSize += sizeDelta;
    }
    if (typeof req._onPendingData === 'function') {
        req._onPendingData(sizeDelta);
    }
}

function patchQueuedLeadingHeaderChunk(req) {
    if (!Array.isArray(req.outputData) || req.outputData.length === 0 || typeof req._header !== 'string') {
        return;
    }
    const first = req.outputData[0]?.data;
    if (typeof first === 'string') {
        const endOfHeaders = first.indexOf('\r\n\r\n');
        if (endOfHeaders !== -1) {
            const updated = req._header + first.slice(endOfHeaders + 4);
            req.outputData[0].data = updated;
            adjustRequestOutputSize(req, updated.length - first.length);
        }
    } else if (Buffer.isBuffer(first)) {
        const endOfHeaders = first.indexOf('\r\n\r\n');
        if (endOfHeaders !== -1) {
            const updated = Buffer.concat([
                Buffer.from(req._header, 'latin1'),
                first.subarray(endOfHeaders + 4),
            ]);
            req.outputData[0].data = updated;
            adjustRequestOutputSize(req, updated.length - first.length);
        }
    }
}

function refreshSerializedRequestHeader(req, rawArrayHeaderBlock = null) {
    if (!req) {
        return;
    }
    const wasHeaderSent = Boolean(req._headerSent);
    if (typeof rawArrayHeaderBlock === 'string') {
        req._header = rewriteSerializedHeaderBlock(rawArrayHeaderBlock, req);
        patchQueuedLeadingHeaderChunk(req);
        req._headerSent = wasHeaderSent;
        return;
    }
    if (typeof req._implicitHeader !== 'function') {
        return;
    }
    const hasOutputQueue = Array.isArray(req.outputData);
    const prevOutputLen = hasOutputQueue ? req.outputData.length : 0;
    const prevOutputSize = typeof req.outputSize === 'number' ? req.outputSize : 0;

    req._header = null;
    req._implicitHeader();

    // `_storeHeader()` invokes `this._send('')` when `Expect: 100-continue` is
    // present; discard the duplicate entry when `outputData[0]` already exists.
    if (hasOutputQueue && prevOutputLen > 0 && req.outputData.length > prevOutputLen) {
        req.outputData.length = prevOutputLen;
        if (typeof req.outputSize === 'number') {
            const extraSize = req.outputSize - prevOutputSize;
            req.outputSize = prevOutputSize;
            if (extraSize !== 0 && typeof req._onPendingData === 'function') {
                req._onPendingData(-extraSize);
            }
        }
    }

    patchQueuedLeadingHeaderChunk(req);

    if (wasHeaderSent) {
        req._headerSent = true;
    }
}

// `http-proxy-agent` resolves `new URL(req.path, base)`, which interprets leading
// `//host/...` paths as scheme-relative authority overrides, trusts `req.getHeader('host')`
// over socket dial options, and skips `setRequestProps` on direct `connect()` calls when
// `req.path` contains `://`. Wrap the lazy HTTP proxy loader so every `ProxyAgent`,
// `PacProxyAgent`, and `GuardedHttpAgent` consumer preserves the true target authority and TLS SNI.
const rawHttpProxyAgentLoader = proxies.http[0];
let normalizedHttpProxyAgentPromise = null;
function loadNormalizedHttpProxyAgent() {
    if (!normalizedHttpProxyAgentPromise) {
        normalizedHttpProxyAgentPromise = rawHttpProxyAgentLoader().then((HttpProxyAgent) => (
            class NormalizedHttpProxyAgent extends HttpProxyAgent {
                constructor(uri, opts) {
                    super(uri, opts);
                    this.preparedRequests = new WeakSet();
                    if (
                        this.proxy?.protocol === 'https:'
                        && this.connectOpts
                        && this.connectOpts.servername === undefined
                        && typeof this.connectOpts.host === 'string'
                        && this.connectOpts.host
                        && !net.isIP(this.connectOpts.host)
                    ) {
                        this.connectOpts = {
                            ...this.connectOpts,
                            servername: this.connectOpts.host,
                        };
                    }
                }

                addRequest(req, opts) {
                    const hadSerializedHeader = hasSerializedRequestHeader(req);
                    const rawArrayHeader = ensureCapturedRawArrayHeaderBlock(req);
                    if (req) {
                        req._header = null;
                    }
                    this.setRequestProps(req, opts);
                    if (hadSerializedHeader) {
                        refreshSerializedRequestHeader(req, rawArrayHeader);
                    }
                    return (/** @type {any} */ (Agent.prototype)).addRequest.call(this, req, opts);
                }

                setRequestProps(req, opts) {
                    ensureCapturedRawArrayHeaderBlock(req);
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
                    const hadSerializedHeader = hasSerializedRequestHeader(req);
                    const rawArrayHeader = ensureCapturedRawArrayHeaderBlock(req);
                    if (req && typeof req === 'object' && this.preparedRequests.has(req)) {
                        this.preparedRequests.delete(req);
                    } else if (typeof req?.path === 'string') {
                        req._header = null;
                        this.setRequestProps(req, opts);
                        this.preparedRequests.delete(req);
                    }
                    if (hadSerializedHeader || hasSerializedRequestHeader(req)) {
                        refreshSerializedRequestHeader(req, rawArrayHeader);
                    }
                    const socket = this.proxy?.protocol === 'https:'
                        ? tls.connect(this.connectOpts)
                        : net.connect(this.connectOpts);
                    await once(socket, 'connect');
                    return socket;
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

// `socks-proxy-agent` reads WHATWG `url.hostname` without stripping surrounding
// `[...]` brackets on IPv6 literals, causing `SocksClient` to fail DNS lookup with
// `ENOTFOUND [::1]`. Wrap the lazy SOCKS agent loader once so every `ProxyAgent`
// and `GuardedHttpAgent` consumer unbrackets IPv6 SOCKS proxy hosts cleanly.
const rawSocksAgentLoader = proxies.socks[0];
let normalizedSocksProxyAgentPromise = null;
function loadNormalizedSocksProxyAgent() {
    if (!normalizedSocksProxyAgentPromise) {
        normalizedSocksProxyAgentPromise = rawSocksAgentLoader().then((SocksProxyAgent) => (
            class NormalizedSocksProxyAgent extends SocksProxyAgent {
                constructor(uri, opts) {
                    super(uri, opts);
                    if (typeof this.proxy?.host === 'string') {
                        this.proxy.host = this.proxy.host.replace(/^\[|\]$/g, '');
                    }
                }
            }
        ));
    }
    return normalizedSocksProxyAgentPromise;
}
for (const proto of ['socks', 'socks4', 'socks4a', 'socks5', 'socks5h']) {
    if (Object.hasOwn(proxies, proto)) {
        proxies[proto] = [loadNormalizedSocksProxyAgent, loadNormalizedSocksProxyAgent];
    }
}

// `ProxyAgent.prototype.connect` builds `new URL(req.path, `${protocol}//${host}`)`,
// which throws `ERR_INVALID_URL` or smuggles a spoofed authority into `getProxyForUrl`
// when `req.path` starts with `//` or `Host` differs from the socket dial options.
// Construct the target URL from the actual socket dial authority and normalized origin path.
class NormalizedProxyAgent extends ProxyAgent {
    addRequest(req, opts) {
        ensureCapturedRawArrayHeaderBlock(req);
        return super.addRequest(req, opts);
    }

    async connect(req, opts) {
        ensureCapturedRawArrayHeaderBlock(req);
        const { secureEndpoint } = opts;
        const upgradeHeader = readClientRequestHeader(req, 'upgrade');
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
 * Supported proxy URL protocols derived directly from `proxy-agent`.
 * @type {readonly string[]}
 */
export const SUPPORTED_PROXY_PROTOCOLS = Object.freeze(Object.keys(proxies));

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

    let pacAgent = pacProxyAgents.get(validatedPacUrl);
    if (!pacAgent) {
        const PacProxyAgentCtor = await proxyEntry[1]();
        // Route PAC script fetches (including 3xx redirect hops) through the
        // unwrapped underlying direct agent so loading the PAC script never
        // self-deadlocks on global ProxyAgent while still enforcing PrivateRequestAgent.
        pacAgent = new PacProxyAgentCtor(validatedPacUrl, {
            keepAlive: false,
            agent: new UnderlyingDirectPacAgent({ keepAlive: false }),
        });
        pacProxyAgents.set(validatedPacUrl, pacAgent);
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
    for (const agent of pacProxyAgents.values()) {
        try { agent.destroy?.(); } catch { /* ignore */ }
    }
    pacProxyAgents.clear();

    http.globalAgent = snapshot.httpAgent;
    https.globalAgent = snapshot.httpsAgent;
    globalProxyUrl = snapshot.globalProxyUrl;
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
        throw new Error(`Invalid proxy URL: ${sanitizeUrl(raw)}`);
    }

    const protocol = parsed.protocol.replace(/:$/, '').toLowerCase();
    if (!Object.hasOwn(proxies, protocol)) {
        throw new Error(`Unsupported proxy protocol: ${parsed.protocol}`);
    }
    if (!validateSupportedProxyUrl(raw)) {
        throw new Error(`Invalid proxy URL: ${sanitizeUrl(raw)}`);
    }

    const cacheKey = `${requestProxyKeepAlive ? 'ka' : 'noka'}:${raw}`;
    const cached = requestProxyAgents.get(cacheKey);
    if (cached) {
        return cached;
    }

    const isPac = /^pac\+/i.test(raw);
    const agent = new NormalizedProxyAgent({
        ...(isPac ? {
            httpAgent: resolveUnderlyingDirectAgent(false),
            httpsAgent: resolveUnderlyingDirectAgent(true),
        } : {}),
        getProxyForUrl: isPac
            ? (reqUrl) => evaluateProxyUrlForTarget(raw, reqUrl)
            : () => raw,
        keepAlive: requestProxyKeepAlive,
    });
    if (isPac) {
        Object.defineProperties(agent, {
            httpAgent: { get: () => resolveUnderlyingDirectAgent(false), configurable: true },
            httpsAgent: { get: () => resolveUnderlyingDirectAgent(true), configurable: true },
        });
    }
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

/**
 * Wraps a direct untrusted-request agent (`strictAgent` or Docker
 * `configuredOnlyAgent`) so each outbound request consults the active global
 * or dynamic system proxy resolver at request time, falling back to
 * `directAgent` whenever no proxy applies (`DIRECT`, bypass/loopback rules, or
 * OS system proxy disabled at runtime).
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
            getProxyForUrl: (reqUrl, req) => globalProxyAgent.getProxyForUrl(reqUrl, req),
        });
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
    unwrapGlobalProxyAgentAndRestoreEnv();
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
