import net from 'node:net';
import ipaddr from 'ipaddr.js';
import ipMatching from 'ip-matching';
import { RateLimiterRes } from 'rate-limiter-flexible';
import { getConfigValue } from './util/config.js';

const noopMiddleware = (_req, _res, next) => next();
/** @deprecated Do not use. A global middleware is provided at the application level. */
export const jsonParser = noopMiddleware;
/** @deprecated Do not use. A global middleware is provided at the application level. */
export const urlencodedParser = noopMiddleware;

/**
 * Gets the IP address of the client from the request object.
 * @param {import('express').Request} req Request object
 * @returns {string} IP address of the client
 */
export function getIpFromRequest(req) {
    let clientIp = req.socket.remoteAddress;
    if (!clientIp) {
        return 'unknown';
    }
    let ip = ipaddr.parse(clientIp);
    // Check if the IP address is IPv4-mapped IPv6 address
    if (ip.kind() === 'ipv6' && ip instanceof ipaddr.IPv6 && ip.isIPv4MappedAddress()) {
        const ipv4 = ip.toIPv4Address().toString();
        clientIp = ipv4;
    } else {
        clientIp = ip.toString();
    }
    return clientIp;
}

/**
 * Checks if an IP address matches any of the given patterns.
 * @param {string} ip IP address to check
 * @param {string[]} patterns IP addresses, wildcards or CIDR ranges
 * @returns {boolean} True if the address matches a pattern. False for anything that is not an IP address.
 */
export function ipMatchesAny(ip, patterns) {
    try {
        return patterns.some(pattern => ipMatching.matches(ip, ipMatching.getMatch(pattern)));
    } catch {
        return false;
    }
}

/**
 * @typedef {object} ForwardedIpOptions
 * @property {boolean} xRealIp Read the X-Real-IP header
 * @property {boolean} cfConnectingIp Read the CF-Connecting-IP header
 * @property {boolean} xForwardedFor Read the X-Forwarded-For header
 * @property {boolean} requireTrustedProxy Only read the headers of a request that a trusted proxy sent
 * @property {string[]} trustedProxies IP patterns of the trusted proxies. A single '*' trusts everyone.
 */

/**
 * Checks if an address is one of the trusted proxies.
 * @param {string} ip IP address to check
 * @param {string[]} trustedProxies IP patterns of the trusted proxies
 * @returns {boolean} True if the address is a trusted proxy
 */
function isTrustedProxy(ip, trustedProxies) {
    return trustedProxies.includes('*') || ipMatchesAny(ip, trustedProxies);
}

/**
 * Parses and validates a single IP address literal from a forwarding header.
 * Rejects non-IP strings, comma-separated multi-value claims, and garbage payloads.
 * @param {unknown} raw Raw header value or token
 * @returns {string|undefined} Trimmed valid IP literal, or undefined if invalid
 */
function parseValidIp(raw) {
    if (raw === undefined || raw === null) {
        return undefined;
    }
    const trimmed = String(raw).trim();
    if (!trimmed || net.isIP(trimmed) === 0) {
        return undefined;
    }
    return trimmed;
}

/**
 * Reads the client IP address from the forwarding headers of a request.
 * @param {import('node:http').IncomingHttpHeaders} headers Request headers
 * @param {string} peerIp Address the request was received from
 * @param {ForwardedIpOptions} options Which headers to read, and from whom
 * @returns {string|undefined} The client IP address, if a header names one
 */
export function readForwardedIp(headers, peerIp, options) {
    // Anyone can send these headers. They only mean something when a known proxy has written them.
    if (options.requireTrustedProxy && !isTrustedProxy(peerIp, options.trustedProxies)) {
        return undefined;
    }

    // Prefer CF-Connecting-IP over X-Real-IP when enabled so Cloudflare Tunnel
    // users cannot be spoofed by client-supplied X-Real-IP headers.
    if (options.cfConnectingIp) {
        const cfIp = parseValidIp(headers['cf-connecting-ip']);
        if (cfIp) {
            return cfIp;
        }
    }

    // Check if X-Real-IP is available and valid
    if (options.xRealIp) {
        const realIp = parseValidIp(headers['x-real-ip']);
        if (realIp) {
            return realIp;
        }
    }

    // Check for X-Forwarded-For and parse if available
    if (headers['x-forwarded-for'] && options.xForwardedFor) {
        const ipList = headers['x-forwarded-for'].toString().split(',').map(ip => ip.trim()).filter(Boolean);
        if (ipList.length === 0) {
            return undefined;
        }
        if (!options.requireTrustedProxy) {
            return parseValidIp(ipList[0]);
        }
        // Every proxy appends the address it received the request from, so the list is read from the end.
        // The client is the last address that is not a proxy of ours. Entries before it are whatever the client sent.
        const candidate = ipList.findLast(ip => !isTrustedProxy(ip, options.trustedProxies)) ?? ipList[0];
        return parseValidIp(candidate);
    }

    // If none of the headers are available, return undefined
    return undefined;
}

/**
 * Gets the forwarded header options from the config.
 * @param {Partial<ForwardedIpOptions>} [overrides] Values to use instead of the configured ones
 * @returns {ForwardedIpOptions} Options for reading the forwarding headers
 */
function getForwardedIpOptions(overrides = {}) {
    return {
        xRealIp: !!getConfigValue('forwardedHeaders.xRealIp', true, 'boolean'),
        cfConnectingIp: !!getConfigValue('forwardedHeaders.cfConnectingIp', false, 'boolean'),
        xForwardedFor: !!getConfigValue('forwardedHeaders.xForwardedFor', true, 'boolean'),
        requireTrustedProxy: !!getConfigValue('forwardedHeaders.requireTrustedProxy', true, 'boolean'),
        trustedProxies: getTrustedProxies(),
        ...overrides,
    };
}

/**
 * Gets the valid entries of the configured trusted proxies.
 * @returns {string[]} IP patterns of the trusted proxies
 */
function getTrustedProxies() {
    const configured = getConfigValue('forwardedHeaders.trustedProxies', ['127.0.0.1', '::1']);
    const entries = Array.isArray(configured) ? configured : [];
    return entries.includes('*')
        ? ['*']
        : filterValidIpPatterns(entries, (entry, message) => `Warning: Ignoring invalid forwardedHeaders.trustedProxies entry ${entry} - ${message}`);
}

/** Fixed boolean flags per forwarding-header kind so guidance logs at most once per header type with O(1) state. */
const hintedIgnoredHeaderTypes = {
    cfConnectingIp: false,
    xRealIp: false,
    xForwardedFor: false,
};

/**
 * Prints a hint when forwarding headers were sent by someone who is not a trusted proxy.
 * @param {import('express').Request} req Express request object
 * @param {string} peerIp Address the request was received from
 * @param {ForwardedIpOptions} options Options the headers were read with
 */
function hintAtIgnoredHeaders(req, peerIp, options) {
    /** @type {'cfConnectingIp' | 'xRealIp' | 'xForwardedFor' | null} */
    let matchedHeaderType = null;
    if (options.cfConnectingIp && parseValidIp(req.headers['cf-connecting-ip']) !== undefined) {
        matchedHeaderType = 'cfConnectingIp';
    } else if (options.xRealIp && parseValidIp(req.headers['x-real-ip']) !== undefined) {
        matchedHeaderType = 'xRealIp';
    } else if (options.xForwardedFor && readForwardedIp(req.headers, peerIp, { ...options, requireTrustedProxy: false }) !== undefined) {
        matchedHeaderType = 'xForwardedFor';
    }
    if (!matchedHeaderType || hintedIgnoredHeaderTypes[matchedHeaderType]) {
        return;
    }
    hintedIgnoredHeaderTypes[matchedHeaderType] = true;
    console.warn(`Ignored the forwarded client address in a request from ${peerIp}, which is not a trusted proxy. If this is your reverse proxy, add it to forwardedHeaders.trustedProxies in config.yaml.`);
}

/**
 * Get the client IP address from the request headers.
 * With `forwardedHeaders.requireTrustedProxy` enabled, the headers are only read if a trusted proxy sent the request.
 * @param {import('express').Request} req Express request object
 * @returns {string|undefined} The client IP address
 */
export function getRealOrForwardedIp(req) {
    const peerIp = getIpFromRequest(req);
    const options = getForwardedIpOptions();
    const forwardedIp = readForwardedIp(req.headers, peerIp, options);
    if (forwardedIp === undefined && options.requireTrustedProxy) {
        hintAtIgnoredHeaders(req, peerIp, options);
    }
    return forwardedIp;
}

/**
 * Get the address the request headers name as the client, no matter who sent the request.
 * This is a claim, not a fact. Only use it to reject a request, never to allow something.
 * @param {import('express').Request} req Express request object
 * @returns {string|undefined} The claimed client IP address
 */
export function getClaimedForwardedIp(req) {
    return getRealOrForwardedIp(req) ?? readForwardedIp(req.headers, getIpFromRequest(req), getForwardedIpOptions({ requireTrustedProxy: false }));
}

/**
 * Gets the IP address of the client, optionally including the real/forwarded IP from headers.
 * Most common use cases: key for rate limiter, logging, etc. where you want to have the real client IP if behind a reverse proxy.
 * @param {import('express').Request} request Request object
 * @param {boolean} includeHeaderIp Whether to include the real/forwarded IP from headers
 * @returns {string} IP address of the client (will include "forwarded" info if includeHeaderIp is true and headers are present)
 */
export function getIpAddress(request, includeHeaderIp) {
    const socketIp = getIpFromRequest(request);
    const forwardedIp = includeHeaderIp && getRealOrForwardedIp(request);
    return forwardedIp ? `${socketIp} (forwarded: ${forwardedIp})` : socketIp;
}

function firstHeaderToken(raw) {
    if (typeof raw !== 'string') return '';
    const commaIdx = raw.indexOf(',');
    return (commaIdx >= 0 ? raw.slice(0, commaIdx) : raw).trim();
}

function readForwardedProto(request) {
    const xfp = firstHeaderToken(request?.get?.('x-forwarded-proto')).toLowerCase();
    if (xfp === 'http' || xfp === 'https') {
        return xfp;
    }
    const forwarded = firstHeaderToken(request?.get?.('forwarded'));
    if (!forwarded) {
        return '';
    }
    const match = /(?:^|;)\s*proto=(?:"([^"]+)"|([^;\s]+))/i.exec(forwarded);
    const proto = (match?.[1] || match?.[2] || '').trim().toLowerCase();
    return (proto === 'http' || proto === 'https') ? proto : '';
}

/**
 * Parses and validates an HTTP Host / X-Forwarded-Host header value.
 * Rejects whitespace, control characters, userinfo, paths, queries, fragments,
 * unbracketed IPv6, non-standard IPv4 encodings, and out-of-range ports.
 * Normalizes IPv6 literals via `ipaddr.parse` and strips trailing FQDN dots on hostnames.
 * @param {unknown} value
 * @returns {{ type: 'ipv4' | 'ipv6' | 'hostname', value: string } | null}
 */
export function parseHostHeader(value) {
    if (typeof value !== 'string') {
        return null;
    }
    const trimmed = value.trim();
    if (!trimmed || /[\s/\\@?#\x00-\x1F\x7F]/.test(trimmed)) {
        return null;
    }
    if (trimmed.startsWith('[')) {
        const endBracket = trimmed.indexOf(']');
        if (endBracket < 0) {
            return null;
        }
        const ipv6 = trimmed.slice(1, endBracket);
        if (net.isIP(ipv6) !== 6) {
            return null;
        }
        const rest = trimmed.slice(endBracket + 1);
        if (rest) {
            if (!/^:\d+$/.test(rest)) {
                return null;
            }
            const port = Number(rest.slice(1));
            if (port < 1 || port > 65535) {
                return null;
            }
        }
        return { type: 'ipv6', value: ipaddr.parse(ipv6).toString() };
    }

    const firstColon = trimmed.indexOf(':');
    const lastColon = trimmed.lastIndexOf(':');
    if (firstColon !== lastColon) {
        return null;
    }
    const hostPart = firstColon === -1 ? trimmed : trimmed.slice(0, firstColon);
    const portPart = firstColon === -1 ? '' : trimmed.slice(firstColon + 1);
    if (!hostPart) {
        return null;
    }
    if (firstColon !== -1) {
        if (!/^\d+$/.test(portPart)) {
            return null;
        }
        const port = Number(portPart);
        if (port < 1 || port > 65535) {
            return null;
        }
    }
    if (net.isIP(hostPart) === 4) {
        return { type: 'ipv4', value: hostPart };
    }
    try {
        const parsed = new URL(`http://${trimmed}`);
        if (!parsed.host || parsed.pathname !== '/' || parsed.username || parsed.password) {
            return null;
        }
        if (net.isIP(parsed.hostname) === 4) {
            return null;
        }
        const cleanHostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
        if (!cleanHostname || net.isIP(cleanHostname) !== 0) {
            return null;
        }
        return { type: 'hostname', value: cleanHostname };
    } catch {
        return null;
    }
}

/**
 * Normalizes a single configured `hostWhitelist.hosts` entry, tolerating ports,
 * bracketed or bare IPv6 literals, and trailing FQDN dots.
 * @param {string} rawEntry
 * @returns {{ kind: 'suffix', value: string } | { kind: 'exact', type: 'ipv4' | 'ipv6' | 'hostname', value: string } | null}
 */
function normalizeConfiguredHostEntry(rawEntry) {
    const trimmed = rawEntry.trim().toLowerCase();
    if (!trimmed) {
        return null;
    }
    if (trimmed.startsWith('.')) {
        const parsedSuffix = parseHostHeader(trimmed.slice(1));
        if (!parsedSuffix || parsedSuffix.type !== 'hostname') {
            return null;
        }
        return { kind: 'suffix', value: parsedSuffix.value };
    }
    if (net.isIP(trimmed) === 6) {
        return { kind: 'exact', type: 'ipv6', value: ipaddr.parse(trimmed).toString() };
    }
    const parsedEntry = parseHostHeader(trimmed);
    if (!parsedEntry) {
        return null;
    }
    return { kind: 'exact', type: parsedEntry.type, value: parsedEntry.value };
}

/**
 * Checks whether a Host / X-Forwarded-Host value strictly matches the
 * administrator-configured host whitelist entries (exact host/IP or `.suffix`
 * pattern). Never implicitly allows `localhost`, `*.localhost`, or unlisted IP literals.
 * @param {string} hostHeader
 * @param {string[]} allowedHosts
 * @returns {boolean}
 */
export function matchesConfiguredHostWhitelist(hostHeader, allowedHosts) {
    const parsed = parseHostHeader(hostHeader);
    if (!parsed || !Array.isArray(allowedHosts) || allowedHosts.length === 0) {
        return false;
    }
    for (const rawEntry of allowedHosts) {
        if (typeof rawEntry !== 'string') {
            continue;
        }
        const entry = normalizeConfiguredHostEntry(rawEntry);
        if (!entry) {
            continue;
        }
        if (entry.kind === 'suffix') {
            if (parsed.type === 'hostname' && (parsed.value === entry.value || parsed.value.endsWith(`.${entry.value}`))) {
                return true;
            }
        } else if (parsed.type === entry.type && parsed.value === entry.value) {
            return true;
        }
    }
    return false;
}

/**
 * Checks whether an incoming HTTP Host header is permitted by the DNS-rebinding
 * host whitelist middleware. Allows missing Host, IP literals, `localhost`,
 * `*.localhost`, and hosts matching `allowedHosts` without caching state.
 * @param {string|undefined} hostHeader
 * @param {string[]} allowedHosts
 * @returns {boolean}
 */
export function isHostHeaderAllowed(hostHeader, allowedHosts) {
    if (hostHeader === undefined) {
        return true;
    }
    const parsed = parseHostHeader(hostHeader);
    if (!parsed) {
        return false;
    }
    if (parsed.type === 'ipv4' || parsed.type === 'ipv6') {
        return true;
    }
    if (parsed.value === 'localhost' || parsed.value.endsWith('.localhost')) {
        return true;
    }
    return matchesConfiguredHostWhitelist(hostHeader, allowedHosts);
}

function getFallbackLocalHost(request, protocol) {
    let fallbackHost = '127.0.0.1';
    const rawLocalAddress = request?.socket?.localAddress;
    if (typeof rawLocalAddress === 'string') {
        const cleanLocal = rawLocalAddress.trim().replace(/^\[|\]$/g, '').split('%')[0];
        if (cleanLocal && ipaddr.isValid(cleanLocal)) {
            const parsedLocal = ipaddr.parse(cleanLocal);
            if (parsedLocal.kind() === 'ipv6' && parsedLocal instanceof ipaddr.IPv6 && !parsedLocal.isIPv4MappedAddress()) {
                if (parsedLocal.range() !== 'unspecified') {
                    fallbackHost = `[${parsedLocal.toString()}]`;
                }
            }
        }
    }

    const localPort = request?.socket?.localPort;
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
        return fallbackHost;
    }
    const defaultPort = protocol === 'https' ? 443 : 80;
    return localPort === defaultPort ? fallbackHost : `${fallbackHost}:${localPort}`;
}

/**
 * Reconstruct the request's externally-visible base URL (e.g.
 * `https://example.com`) for embedding in responses that hand the client a
 * fully-qualified follow-up URL (OAuth callbacks, RFC 8628 verification URIs,
 * LAN-migration links, sync session manifests, etc.).
 *
 * Reads `X-Forwarded-Host` only when the immediate peer satisfies
 * `forwardedHeaders.requireTrustedProxy` / `forwardedHeaders.trustedProxies`.
 * Reads `X-Forwarded-Proto` (and RFC 7239 `Forwarded: proto=...`) bidirectionally
 * from trusted proxies, and allows one-way `http -> https` protocol upgrade for
 * plain-HTTP reverse-proxy upstreams without allowing untrusted downgrades.
 * Extracts the first comma-separated entry for multi-hop proxies, restricts
 * protocols to `http`/`https`, validates host syntax, and enforces
 * `hostWhitelist.hosts` (allowing exact `localhost` and valid IPv4/IPv6 literals
 * while rejecting unlisted `*.localhost` subdomains and external domains) when
 * `hostWhitelist.enabled` is active.
 * @param {import('express').Request} request Request object
 * @param {{
 *   requireTrustedProxy?: boolean,
 *   trustedProxies?: string[],
 *   hostWhitelistEnabled?: boolean,
 *   hostWhitelist?: string[],
 * }} [overrides] Optional config overrides for deterministic callers/tests
 * @returns {string} Externally-visible base URL, no trailing slash.
 */
export function getRequestBaseUrl(request, overrides = {}) {
    const peerIp = request?.socket ? getIpFromRequest(request) : 'unknown';
    const options = getForwardedIpOptions(overrides);
    const trustForwarded = !options.requireTrustedProxy || isTrustedProxy(peerIp, options.trustedProxies);

    const hostWhitelistEnabled = typeof overrides.hostWhitelistEnabled === 'boolean'
        ? overrides.hostWhitelistEnabled
        : !!getConfigValue('hostWhitelist.enabled', false, 'boolean');
    const configuredHosts = Array.isArray(overrides.hostWhitelist)
        ? overrides.hostWhitelist
        : getConfigValue('hostWhitelist.hosts', []);
    const allowedHosts = Array.isArray(configuredHosts) ? configuredHosts : [];

    let protocol = String(request?.protocol || 'http').trim().toLowerCase();
    if (protocol !== 'http' && protocol !== 'https') {
        protocol = 'http';
    }
    const forwardedProto = readForwardedProto(request);
    if (forwardedProto) {
        if (trustForwarded || (protocol === 'http' && forwardedProto === 'https')) {
            protocol = forwardedProto;
        }
    }

    const isAllowedExternalHost = (candidate) => {
        const parsed = parseHostHeader(candidate);
        if (!parsed) {
            return false;
        }
        if (!hostWhitelistEnabled) {
            return true;
        }
        if (parsed.type === 'ipv4' || parsed.type === 'ipv6' || parsed.value === 'localhost') {
            return true;
        }
        return matchesConfiguredHostWhitelist(candidate, allowedHosts);
    };

    const rawHost = firstHeaderToken(request?.get?.('host'));
    let host = isAllowedExternalHost(rawHost) ? rawHost : getFallbackLocalHost(request, protocol);
    if (trustForwarded) {
        const forwardedHost = firstHeaderToken(request?.get?.('x-forwarded-host'));
        if (isAllowedExternalHost(forwardedHost)) {
            host = forwardedHost;
        }
    }

    return `${protocol}://${host}`;
}

/**
 * Filters and validates IP patterns.
 * @param {string[]} entries - The list of IP patterns to validate
 * @param {(entry: string, message: string) => string} formatLog - The function to format the warning message for invalid entries
 * @returns {string[]} The list of valid IP patterns
 */
export function filterValidIpPatterns(entries, formatLog) {
    const validEntries = [];

    if (!Array.isArray(entries)) {
        return validEntries;
    }

    for (const entry of entries) {
        try {
            // This will throw if the entry is not a valid IP or CIDR
            ipMatching.getMatch(entry);
            validEntries.push(entry);
        } catch (e) {
            if (typeof formatLog === 'function') {
                console.warn(formatLog(entry, e?.message || 'Unknown error'));
            }
        }
    }

    return validEntries;
}

/**
 * Sets the Retry-After header on the response based on the rate limit information.
 * @param {import('express').Response} response Express response object
 * @param {RateLimiterRes} rateLimit The rate limit information from rate-limiter-flexible
 * @returns {import('express').Response} The response object with the Retry-After header set if applicable
 */
export function retryAfter(response, rateLimit) {
    if (response.headersSent || !(rateLimit instanceof RateLimiterRes)) {
        return response;
    }
    const retryAfter = Math.ceil(rateLimit.msBeforeNext / 1000);
    response.set('Retry-After', retryAfter.toString());
    return response;
}
