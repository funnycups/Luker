import net from 'node:net';

import { buildLanBaseUrlCandidates } from '../../../util.js';
import { guardedLanFetch } from '../../net-guard.js';
import { syncError } from '../../errors.js';

/** Check only health. A reverse offer would consume credentials or recurse. */
export async function checkPairCallback({ owner, baseUrl, network }) {
    if (!baseUrl) throw syncError('PEER_CALLBACK_UNREACHABLE', 'The other device cannot connect back to this device');
    let targetHostPort = '';
    try {
        targetHostPort = new URL(baseUrl).host;
    } catch {
        targetHostPort = String(baseUrl);
    }
    try {
        const response = await guardedLanFetch(owner, network)(`${baseUrl}/api/sync/v1/health`);
        if (response.status === 403) {
            await response.arrayBuffer().catch(() => {});
            throw Object.assign(
                syncError('PEER_CALLBACK_FORBIDDEN', 'The other device was rejected when connecting back (HTTP 403)'),
                targetHostPort ? { detail: targetHostPort } : {},
            );
        }
        const body = await response.json();
        if (!response.ok || !(Number(body?.protocol) >= LAN_PROTOCOL)) throw new Error('Incompatible callback health');
    } catch (error) {
        if (error?.code === 'SYNC_PRIVATE_ADDRESS' || error?.code === 'PEER_CALLBACK_FORBIDDEN') throw error;
        throw Object.assign(
            syncError('PEER_CALLBACK_UNREACHABLE', 'The other device cannot connect back to this device'),
            targetHostPort ? { detail: targetHostPort } : {},
        );
    }
}

/**
 * Version of the LAN sync protocol this server speaks. Peers whose health
 * or offer reports a lower version cannot sync with it.
 */
export const LAN_PROTOCOL = 2;

const CALLBACK_SCHEMES = ['http', 'https'];
const TCP_PORT_MIN = 1;
// downstream-limit(protocol): RFC 9293 TCP 16-bit unsigned port field ceiling is 65535
const TCP_PORT_MAX = 65535;

/**
 * @typedef {{ scheme: string, port: number, baseUrls: string[] }} SyncCallback
 */

/**
 * Addresses a peer can use to reach this server, derived from its listen
 * settings and any active managed LAN endpoints. Offers carry it so the
 * other device learns where to notify and push.
 *
 * @param {{ port?: number | string, ssl?: boolean, listen?: boolean, listenAddressIPv4?: string } | null | undefined} cliArgs
 * @param {{ managedBaseUrls?: string[] }} [options]
 * @returns {SyncCallback | null}
 */
export function selfCallback(cliArgs, { managedBaseUrls = [] } = {}) {
    const port = Number(cliArgs?.port);
    if (!isTcpPort(port)) return null;
    const scheme = cliArgs.ssl ? 'https' : 'http';
    const primary = `${scheme}://127.0.0.1:${port}`;
    const extraUrls = Array.isArray(managedBaseUrls) ? managedBaseUrls : [];
    const baseUrls = [...new Set([
        primary,
        ...buildLanBaseUrlCandidates(primary, cliArgs),
        ...extraUrls,
    ].filter(Boolean))];
    return { scheme, port, baseUrls };
}

/**
 * Base URL to reach the device that sent an offer. Only a URL whose host
 * is the address the offer came from is accepted: a listed URL first,
 * otherwise one built from that address and the callback's scheme and
 * port.
 *
 * @param {{ callback: unknown, remoteAddress: string | undefined | null }} args
 * @returns {string | null}
 */
export function pickCallbackBaseUrl({ callback, remoteAddress }) {
    if (!callback || typeof callback !== 'object') return null;
    const { scheme, port, baseUrls } = /** @type {{ scheme?: unknown, port?: unknown, baseUrls?: unknown }} */ (callback);
    if (typeof scheme !== 'string' || !CALLBACK_SCHEMES.includes(scheme)) return null;
    if (typeof port !== 'number' || !isTcpPort(port)) return null;
    const remoteHost = hostOfAddress(remoteAddress);
    if (!remoteHost) return null;
    for (const candidate of Array.isArray(baseUrls) ? baseUrls : []) {
        const url = parseHttpUrl(candidate);
        if (url && url.hostname === remoteHost) return url.origin;
    }
    return parseHttpUrl(`${scheme}://${remoteHost}:${port}`)?.origin ?? null;
}

/**
 * Whether an authenticated non-pairing offer may update a stored `peerBaseUrl`
 * to `pickedBaseUrl` derived from the offer's socket address and callback.
 *
 * - An unset stored URL is always populated (initial pairing or legacy migration).
 * - A stored IP-literal root URL may follow the peer to a new IP when scheme
 *   and effective port match (DHCP lease renewal or LAN interface switch).
 * - A stored hostname/domain URL, subpath URL, or URL with a different scheme
 *   or port (reverse proxy, TLS terminator, port-mapped container) is preserved
 *   so an unverified raw socket address cannot clobber or downgrade it.
 *
 * @param {string | null | undefined} currentBaseUrl
 * @param {string | null | undefined} pickedBaseUrl
 * @returns {boolean}
 */
export function shouldRefreshLanPeerBaseUrl(currentBaseUrl, pickedBaseUrl) {
    if (!pickedBaseUrl) return false;
    const current = String(currentBaseUrl ?? '').trim();
    if (!current) return true;
    if (current === pickedBaseUrl) return false;
    const currentUrl = parseHttpUrl(current);
    const pickedUrl = parseHttpUrl(pickedBaseUrl);
    if (!currentUrl || !pickedUrl) return false;
    if (currentUrl.pathname !== '/' || currentUrl.search || currentUrl.hash) return false;
    if (currentUrl.protocol !== pickedUrl.protocol) return false;
    if (effectivePort(currentUrl) !== effectivePort(pickedUrl)) return false;
    const currentHost = stripBrackets(currentUrl.hostname);
    const pickedHost = stripBrackets(pickedUrl.hostname);
    if (!net.isIP(currentHost) || !net.isIP(pickedHost)) return false;
    return currentHost !== pickedHost;
}

function effectivePort(url) {
    return url.port || (url.protocol === 'https:' ? '443' : '80');
}

function stripBrackets(hostname) {
    return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

function isTcpPort(port) {
    return Number.isInteger(port) && port >= TCP_PORT_MIN && port <= TCP_PORT_MAX;
}

/**
 * URL host form of a socket address: IPv4-mapped IPv6 addresses become
 * IPv4, IPv6 addresses are bracketed and canonicalized the way `URL`
 * reports `hostname`.
 *
 * @param {unknown} address
 * @returns {string | null}
 */
function hostOfAddress(address) {
    const raw = String(address ?? '').trim();
    if (!raw) return null;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(raw);
    const host = mapped ? mapped[1] : raw.includes(':') ? `[${raw}]` : raw;
    return parseHttpUrl(`http://${host}`)?.hostname ?? null;
}

/**
 * @param {unknown} value
 * @returns {URL | null}
 */
function parseHttpUrl(value) {
    if (typeof value !== 'string') return null;
    try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
    } catch {
        return null;
    }
}
