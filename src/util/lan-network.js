import { promises as dnsPromise } from 'node:dns';
import os from 'node:os';
import ipaddr from 'ipaddr.js';

/**
 * Checks if the string is a valid URL.
 * @param {string} url String to check
 * @returns {boolean} If the URL is valid
 */
export function isValidUrl(url) {
    try {
        new URL(url);
        return true;
    } catch (error) {
        return false;
    }
}

/**
 * removes starting `[` or ending `]` from hostname.
 * @param {string} hostname hostname to use
 * @returns {string} hostname plus the modifications
 */
export function urlHostnameToIPv6(hostname) {
    if (hostname.startsWith('[')) {
        hostname = hostname.slice(1);
    }
    if (hostname.endsWith(']')) {
        hostname = hostname.slice(0, -1);
    }
    return hostname;
}

/**
 * Test if can resolve a dns name.
 * @param {string} name Domain name to use
 * @param {boolean} useIPv6 If use IPv6
 * @param {boolean} useIPv4 If use IPv4
 * @returns Promise<boolean> If the URL is valid
 */
export async function canResolve(name, useIPv6 = true, useIPv4 = true) {
    try {
        let v6Resolved = false;
        let v4Resolved = false;

        if (useIPv6) {
            try {
                await dnsPromise.resolve6(name);
                v6Resolved = true;
            } catch (error) {
                v6Resolved = false;
            }
        }

        if (useIPv4) {
            try {
                await dnsPromise.resolve(name);
                v4Resolved = true;
            } catch (error) {
                v4Resolved = false;
            }
        }

        return v6Resolved || v4Resolved;
    } catch (error) {
        return false;
    }
}

/**
 * Checks the network interfaces to determine the presence of IPv6 and IPv4 addresses.
 *
 * @typedef {object} IPQueryResult
 * @property {boolean} hasIPv6Any - Whether the computer has any IPv6 address, including (`::1`).
 * @property {boolean} hasIPv4Any - Whether the computer has any IPv4 address, including (`127.0.0.1`).
 * @property {boolean} hasIPv6Local - Whether the computer has local IPv6 address (`::1`).
 * @property {boolean} hasIPv4Local - Whether the computer has local IPv4 address (`127.0.0.1`).
 * @returns {Promise<IPQueryResult>} A promise that resolves to an array containing:
 */
export async function getHasIP() {
    let hasIPv6Any = false;
    let hasIPv6Local = false;

    let hasIPv4Any = false;
    let hasIPv4Local = false;

    const interfaces = os.networkInterfaces();

    for (const iface of Object.values(interfaces)) {
        if (iface === undefined) {
            continue;
        }

        for (const info of iface) {
            if (info.family === 'IPv6') {
                hasIPv6Any = true;
                if (info.address === '::1') {
                    hasIPv6Local = true;
                }
            }

            if (info.family === 'IPv4') {
                hasIPv4Any = true;
                if (info.address === '127.0.0.1') {
                    hasIPv4Local = true;
                }
            }
            if (hasIPv6Any && hasIPv4Any && hasIPv6Local && hasIPv4Local) break;
        }
        if (hasIPv6Any && hasIPv4Any && hasIPv6Local && hasIPv4Local) break;
    }

    return { hasIPv6Any, hasIPv4Any, hasIPv6Local, hasIPv4Local };
}

const PHYSICAL_LAN_IFACE_PATTERN = /^(wlan|swlan|ap|softap|wifi|wi-fi|wl[a-z0-9]|eth|en\d|eno|enp|ens|em\d|bridge\d+|以太网|本地连接)/i;
const CELLULAR_WAN_IFACE_PATTERN = /^(rmnet|ccmni|pdp_ip|wwan|wwp|mbim|qmi|seth_lte|clat)/i;
const VIRTUAL_OVERLAY_IFACE_PATTERN = /^(tun|tap|utun|ppp|wg|tailscale|zt|clash|sing|mihomo|flclash|meta|v2ray|nekobox|docker|br-|veth|podman|virbr|vmnet|vboxnet|vethernet|wsl|hyper-v|ham|npcap)/i;
const VIRTUAL_OVERLAY_IFACE_SUBSTRING_PATTERN = /(vethernet|wsl|hyper-v|clash|mihomo|sing-box|tailscale|docker)/i;
const LAN_TIER_ORDER = { lan: 0, private: 1, other: 2, deprioritized: 3 };

/**
 * Parses a dotted-quad IPv4 string into its four integer octets.
 * @param {string} address IPv4 address string
 * @returns {[number, number, number, number] | null} Four octets, or null if invalid
 */
function parseIPv4Octets(address) {
    const parts = String(address).split('.');
    if (parts.length !== 4) {
        return null;
    }
    const octets = [];
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) {
            return null;
        }
        const value = Number(part);
        if (value < 0 || value > 255) {
            return null;
        }
        octets.push(value);
    }
    return /** @type {[number, number, number, number]} */ (octets);
}

/**
 * Checks whether a dotted-quad IPv4 address falls in an RFC 1918 private range.
 * @param {string} address IPv4 address
 * @returns {boolean} True for 10/8, 172.16/12, and 192.168/16
 */
function isRfc1918(address) {
    const octets = parseIPv4Octets(address);
    if (!octets) {
        return false;
    }
    const [a, b] = octets;
    return a === 10
        || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 168);
}

/**
 * Checks whether an IPv4 address falls in 198.18.0.0/15 (benchmarking / synthetic proxy space).
 * @param {string} address IPv4 address
 * @returns {boolean} True when in 198.18.0.0/15
 */
function isBenchmarkRange(address) {
    const octets = parseIPv4Octets(address);
    return Boolean(octets && octets[0] === 198 && (octets[1] === 18 || octets[1] === 19));
}

/**
 * Checks whether an IPv4 address falls in 100.64.0.0/10 (shared / overlay address space).
 * @param {string} address IPv4 address
 * @returns {boolean} True when in 100.64.0.0/10
 */
function isCgnatRange(address) {
    const octets = parseIPv4Octets(address);
    return Boolean(octets && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127);
}

/**
 * Checks whether an IPv4 address falls in 10.0.0.0/8.
 * @param {string} address IPv4 address
 * @returns {boolean} True when in 10.0.0.0/8
 */
function isTenNet(address) {
    const octets = parseIPv4Octets(address);
    return Boolean(octets && octets[0] === 10);
}

// IPv4 /30 (2 usable endpoints), /31 (RFC 3021 point-to-point), and /32 (single-host route)
// represent point-to-point or host-only virtual tunnel links rather than broadcast LAN segments.
const POINT_TO_POINT_IPV4_MIN_PREFIX = 30;
const GENERIC_TUNNEL_IFACE_PATTERN = /\b(tun\d*|tap\d*|utun\d*|tunnel)\b/i;

/**
 * Checks whether an interface name identifies a virtual, proxy TUN, container, or overlay adapter.
 * @param {string} iface Interface name
 * @returns {boolean} True when virtual or overlay
 */
function isVirtualOverlayIface(iface) {
    const ifaceName = String(iface || '');
    return VIRTUAL_OVERLAY_IFACE_PATTERN.test(ifaceName)
        || VIRTUAL_OVERLAY_IFACE_SUBSTRING_PATTERN.test(ifaceName)
        || GENERIC_TUNNEL_IFACE_PATTERN.test(ifaceName);
}

/**
 * Checks whether an IPv4 CIDR string represents a point-to-point or host-only
 * tunnel prefix (`/30`, `/31`, or `/32`).
 * @param {string | undefined} cidr CIDR notation string
 * @returns {boolean} True when prefix length is 30..32
 */
function isPointToPointIPv4Cidr(cidr) {
    if (typeof cidr !== 'string' || !cidr) {
        return false;
    }
    try {
        const [addr, prefixLength] = ipaddr.parseCIDR(cidr);
        return addr.kind() === 'ipv4' && prefixLength >= POINT_TO_POINT_IPV4_MIN_PREFIX;
    } catch {
        return false;
    }
}

/**
 * Assigns a selection tier to an interface address pair.
 * @param {string} address IPv4 address
 * @param {string} iface Network interface name
 * @param {string} [cidr] Optional CIDR notation for the interface address
 * @returns {'lan' | 'private' | 'other' | 'deprioritized'} Candidate tier
 */
function classifyLanCandidate(address, iface, cidr = undefined) {
    const ifaceName = String(iface || '');
    if (CELLULAR_WAN_IFACE_PATTERN.test(ifaceName)
        || isVirtualOverlayIface(ifaceName)
        || isPointToPointIPv4Cidr(cidr)
        || isBenchmarkRange(address)
        || isCgnatRange(address)) {
        return 'deprioritized';
    }
    if (isRfc1918(address) && PHYSICAL_LAN_IFACE_PATTERN.test(ifaceName)) {
        return 'lan';
    }
    if (isRfc1918(address)) {
        return 'private';
    }
    return 'other';
}

/**
 * Derives an optional CIDR string from an interface address descriptor.
 * @param {os.NetworkInterfaceInfo} info Interface entry
 * @returns {string | undefined} CIDR notation when available and valid
 */
function deriveCandidateCidr(info) {
    if (typeof info?.cidr === 'string' && info.cidr.trim()) {
        return info.cidr.trim();
    }
    if (typeof info?.netmask === 'string') {
        const netmask = info.netmask.trim();
        if (ipaddr.IPv4.isValidFourPartDecimal(netmask)) {
            const prefixLength = ipaddr.IPv4.parse(netmask).prefixLengthFromSubnetMask();
            if (prefixLength !== null) {
                return `${info.address}/${prefixLength}`;
            }
        }
    }
    return undefined;
}

/**
 * Checks whether a value is a concrete IPv4 address rather than a wildcard.
 * @param {string} value Address candidate
 * @returns {boolean} True for a specific dotted-quad address
 */
function isSpecificIPv4(value) {
    const trimmed = String(value || '').trim();
    if (trimmed === '' || trimmed === '0.0.0.0') {
        return false;
    }
    return parseIPv4Octets(trimmed) !== null;
}

/**
 * Lists this host's non-loopback IPv4 addresses ranked by interface tier.
 * Internal and link-local (`169.254.0.0/16`) entries are dropped; physical LAN
 * interfaces sort ahead of generic private, other, and cellular/virtual ones,
 * with non-10/8 addresses preferred over 10/8 within the top two tiers.
 * @param {ReturnType<import('node:os').networkInterfaces>} [interfaces] Interface map, injectable for tests
 * @returns {Array<{ address: string, iface: string, tier: 'lan' | 'private' | 'other' | 'deprioritized', cidr?: string }>} Candidate addresses
 */
export function getLanAddressCandidates(interfaces = os.networkInterfaces()) {
    const candidates = [];
    for (const [iface, addrs] of Object.entries(interfaces ?? {})) {
        if (!addrs) {
            continue;
        }
        for (const info of addrs) {
            const isIPv4 = info?.family === 'IPv4' || info?.family === 4;
            if (!isIPv4 || info.internal) {
                continue;
            }
            if (String(info.address).startsWith('169.254.')) {
                continue;
            }
            const cidr = deriveCandidateCidr(info);
            const tier = classifyLanCandidate(info.address, iface, cidr);
            const entry = { address: info.address, iface, tier };
            if (cidr) {
                entry.cidr = cidr;
            }
            candidates.push(entry);
        }
    }
    candidates.sort((a, b) => {
        const tierDelta = LAN_TIER_ORDER[a.tier] - LAN_TIER_ORDER[b.tier];
        if (tierDelta !== 0) {
            return tierDelta;
        }
        if (a.tier === 'lan' || a.tier === 'private') {
            const tenDelta = Number(isTenNet(a.address)) - Number(isTenNet(b.address));
            if (tenDelta !== 0) {
                return tenDelta;
            }
        }
        if (a.iface !== b.iface) {
            return a.iface < b.iface ? -1 : 1;
        }
        return 0;
    });
    return candidates;
}

/**
 * Checks whether an IPv4 address belongs to an eligible non-cellular local interface
 * for the demand-driven managed LAN listener.
 * @param {string} address Candidate IPv4 address
 * @param {ReturnType<import('node:os').networkInterfaces>} [interfaces] Interface map, injectable for tests
 * @returns {boolean} True when eligible for managed LAN serving
 */
export function isManagedLanAddress(address, interfaces = os.networkInterfaces()) {
    const target = String(address || '').trim();
    if (!target || !(isRfc1918(target) || isCgnatRange(target)) || isBenchmarkRange(target)) {
        return false;
    }
    for (const [iface, addrs] of Object.entries(interfaces ?? {})) {
        if (!addrs || CELLULAR_WAN_IFACE_PATTERN.test(iface)) {
            continue;
        }
        for (const info of addrs) {
            const isIPv4 = info?.family === 'IPv4' || info?.family === 4;
            if (isIPv4 && !info.internal && info.address === target) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Checks whether a base URL targets a loopback host (`localhost`, `::1`, or `127.0.0.0/8`).
 * @param {string | null | undefined} value URL string
 * @returns {boolean} True when the URL hostname is loopback
 */
export function isLoopbackBaseUrl(value) {
    if (value == null || String(value).trim() === '') {
        return false;
    }
    let url;
    try {
        url = new URL(String(value).trim());
    } catch {
        return false;
    }
    const hostname = url.hostname.toLowerCase();
    if (hostname === 'localhost' || hostname === '::1' || hostname === '[::1]') {
        return true;
    }
    const octets = parseIPv4Octets(hostname);
    return Boolean(octets && octets[0] === 127);
}

const TCP_PORT_MIN = 1;
// downstream-limit(protocol): RFC 9293 TCP 16-bit unsigned port field ceiling is 65535
const TCP_PORT_MAX = 65535;

/**
 * Checks whether a value is a valid dotted-quad IPv4 address in `127.0.0.0/8`.
 * @param {unknown} value Address candidate
 * @returns {boolean} True for dotted-quad IPv4 loopback addresses
 */
function isLoopbackIPv4Address(value) {
    return typeof value === 'string'
        && ipaddr.IPv4.isValidFourPartDecimal(value)
        && ipaddr.IPv4.parse(value).range() === 'loopback';
}

/**
 * Checks whether a value is a valid IPv6 loopback address (`::1` or `[::1]`).
 * @param {unknown} value Address candidate
 * @returns {boolean} True for IPv6 loopback addresses
 */
function isLoopbackIPv6Address(value) {
    const raw = String(value ?? '').trim();
    const unbracketed = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
    return ipaddr.IPv6.isValid(unbracketed)
        && ipaddr.IPv6.parse(unbracketed).range() === 'loopback';
}

/**
 * Checks whether a string IP address falls in a local/private/overlay range.
 * @param {string} value IP address string
 * @returns {boolean} True for private, CGNAT, loopback, link-local, or ULA addresses
 */
function isPrivateOrLocalIp(value) {
    let parsed = ipaddr.parse(value);
    if (parsed.kind() === 'ipv6' && parsed instanceof ipaddr.IPv6 && parsed.isIPv4MappedAddress()) {
        parsed = parsed.toIPv4Address();
    }
    if (parsed.kind() === 'ipv4') {
        return ['private', 'loopback', 'linkLocal', 'carrierGradeNat'].includes(parsed.range());
    }
    return ['uniqueLocal', 'loopback', 'linkLocal'].includes(parsed.range());
}

/**
 * Determines whether the main HTTP/HTTPS server binds only to loopback addresses,
 * aligned with `getIPv4ListenUrl`, `getIPv6ListenUrl`, and `ServerStartup`.
 * @param {{ listen?: boolean, listenAddressIPv4?: string, listenAddressIPv6?: string, enableIPv4?: boolean | string, enableIPv6?: boolean | string } | null | undefined} cliArgs
 * @returns {boolean} True when no active listener binds a non-loopback address
 */
export function isMainServerLoopbackOnly(cliArgs) {
    if (!cliArgs?.listen) {
        return true;
    }
    const ipv4Active = cliArgs.enableIPv4 !== false;
    const ipv6Active = cliArgs.enableIPv6 === true || cliArgs.enableIPv6 === 'auto';
    if (ipv4Active && !isLoopbackIPv4Address(cliArgs.listenAddressIPv4)) {
        return false;
    }
    if (ipv6Active && !isLoopbackIPv6Address(cliArgs.listenAddressIPv6)) {
        return false;
    }
    return true;
}

/**
 * Checks whether a base URL points to a domain name (excluding `localhost`) or a
 * public IP address outside private, loopback, link-local, CGNAT, and ULA ranges.
 * @param {string | null | undefined} value URL string
 * @returns {boolean} True for public IP or non-localhost domain HTTP(S) URLs
 */
export function isPublicOrDomainBaseUrl(value) {
    if (value == null || String(value).trim() === '') {
        return false;
    }
    let url;
    try {
        url = new URL(String(value).trim());
    } catch {
        return false;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return false;
    }
    const hostname = urlHostnameToIPv6(url.hostname.toLowerCase());
    if (ipaddr.isValid(hostname)) {
        return !isPrivateOrLocalIp(hostname);
    }
    return hostname !== 'localhost';
}

/**
 * Returns the configured non-loopback pinned IPv4 listen address when it is absent
 * from the host's active non-internal interfaces, or `null` otherwise.
 * @param {{ listen?: boolean, listenAddressIPv4?: string, enableIPv4?: boolean | string } | null | undefined} cliArgs
 * @param {ReturnType<import('node:os').networkInterfaces>} [interfaces] Interface map, injectable for tests
 * @returns {string | null} Missing pinned IPv4 address or null
 */
export function getUnavailablePinnedIPv4(cliArgs, interfaces = os.networkInterfaces()) {
    if (!cliArgs?.listen || cliArgs.enableIPv4 === false) {
        return null;
    }
    const pinned = String(cliArgs.listenAddressIPv4 ?? '').trim();
    if (!isSpecificIPv4(pinned) || isLoopbackIPv4Address(pinned)) {
        return null;
    }
    for (const addrs of Object.values(interfaces ?? {})) {
        if (!addrs) {
            continue;
        }
        for (const info of addrs) {
            const isIPv4 = info?.family === 'IPv4' || info?.family === 4;
            if (isIPv4 && !info.internal && info.address === pinned) {
                return null;
            }
        }
    }
    return pinned;
}

/**
 * Builds detailed candidate base URLs a LAN peer could use to reach this server.
 *
 * When `options.managed` is true and the main server is loopback-only, eligible
 * non-cellular private/overlay interface addresses are included using the local
 * listener scheme and port from `cliArgs`, with only Tier 0/1 (`lan` / `private`)
 * marked `autoSelect: true`. Unavailable pinned non-loopback IPv4 addresses are omitted.
 * @param {string} primaryBaseUrl Origin derived from the request
 * @param {{ listen?: boolean, listenAddressIPv4?: string, listenAddressIPv6?: string, enableIPv4?: boolean | string, enableIPv6?: boolean | string, ssl?: boolean, port?: number | string }} [cliArgs] Listen configuration
 * @param {ReturnType<import('node:os').networkInterfaces>} [interfaces] Interface map, injectable for tests
 * @param {{ managed?: boolean }} [options] Candidate selection options
 * @returns {Array<{ url: string, address: string, iface: string, tier: 'lan' | 'private' | 'other' | 'deprioritized', autoSelect: boolean }>} Candidate details
 */
export function buildLanUrlCandidateDetails(primaryBaseUrl, cliArgs = {}, interfaces = os.networkInterfaces(), options = {}) {
    const { managed = false } = options || {};
    const loopbackOnly = isMainServerLoopbackOnly(cliArgs);
    if (loopbackOnly && !managed) {
        return [];
    }
    const useManagedOrigin = managed && loopbackOnly;
    let primary;
    if (useManagedOrigin) {
        const port = Number(cliArgs?.port);
        if (Number.isInteger(port) && port >= TCP_PORT_MIN && port <= TCP_PORT_MAX) {
            const scheme = cliArgs?.ssl ? 'https' : 'http';
            primary = new URL(`${scheme}://127.0.0.1:${port}`);
        } else {
            try {
                primary = new URL(String(primaryBaseUrl));
            } catch {
                return [];
            }
        }
    } else {
        try {
            primary = new URL(String(primaryBaseUrl));
        } catch {
            return [];
        }
    }
    const pinned = String(cliArgs?.listenAddressIPv4 || '').trim();
    const rankedCandidates = getLanAddressCandidates(interfaces);
    if (!loopbackOnly && cliArgs?.enableIPv4 === false) {
        return [];
    }
    if (!loopbackOnly && isSpecificIPv4(pinned)) {
        if (isLoopbackIPv4Address(pinned) || getUnavailablePinnedIPv4(cliArgs, interfaces)) {
            return [];
        }
        const match = rankedCandidates.find(candidate => candidate.address === pinned);
        const matchingIface = match?.iface || '';
        const url = new URL(primary.toString());
        url.hostname = pinned;
        return [{
            url: url.origin,
            address: pinned,
            iface: matchingIface,
            tier: match?.tier ?? classifyLanCandidate(pinned, matchingIface, match?.cidr),
            autoSelect: true,
        }];
    }
    const seen = new Set();
    const details = [];
    for (const candidate of rankedCandidates) {
        if (useManagedOrigin && !isManagedLanAddress(candidate.address, interfaces)) {
            continue;
        }
        const url = new URL(primary.toString());
        url.hostname = candidate.address;
        if (seen.has(url.origin)) {
            continue;
        }
        seen.add(url.origin);
        const autoSelect = !loopbackOnly
            ? (candidate.tier === 'lan' || candidate.tier === 'private' || candidate.tier === 'other')
            : (candidate.tier === 'lan' || candidate.tier === 'private');
        details.push({
            url: url.origin,
            address: candidate.address,
            iface: candidate.iface,
            tier: candidate.tier,
            autoSelect,
        });
    }
    return details;
}

/**
 * Builds the base URLs a LAN peer could use to reach this server.
 *
 * The pairing link derives its address from the request `Host` header, which
 * is the loopback address whenever the app was opened through it (the mobile
 * app does exactly that). When the server listens beyond loopback, this
 * returns the request origin with each reachable interface address
 * substituted, so the UI can offer the address a peer can actually reach.
 *
 * Returns an empty list when the server is loopback-only, because advertising
 * a LAN address the server is not bound to would be wrong.
 * @param {string} primaryBaseUrl Origin derived from the request
 * @param {{ listen?: boolean, listenAddressIPv4?: string }} [cliArgs] Listen configuration
 * @param {ReturnType<import('node:os').networkInterfaces>} [interfaces] Interface map, injectable for tests
 * @returns {string[]} Candidate origins, most likely first
 */
export function buildLanBaseUrlCandidates(primaryBaseUrl, cliArgs = {}, interfaces = os.networkInterfaces()) {
    return buildLanUrlCandidateDetails(primaryBaseUrl, cliArgs, interfaces, { managed: false }).map(detail => detail.url);
}
