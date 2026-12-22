import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';

import express from 'express';
import ipaddr from 'ipaddr.js';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';

import { isTcpListenerReachable } from './listener-recovery.js';
import { getLanAddressCandidates, isLoopbackBaseUrl, isMainServerLoopbackOnly, isManagedLanAddress } from './util.js';

const CGNAT_OVERLAY_CIDR = '100.64.0.0/10';
const DEFAULT_HOLD_TTL_MS = 10 * 60 * 1000;
const DEFAULT_RATE_LIMIT_POINTS = 20;
const DEFAULT_RATE_LIMIT_DURATION_SEC = 60;
const TCP_PORT_MIN = 1;
// downstream-limit(protocol): RFC 9293 TCP 16-bit unsigned port field ceiling is 65535
const TCP_PORT_MAX = 65535;
const FAILURE_RATE_LIMIT_STATUSES = new Set([401, 404, 410, 412]);

/**
 * @typedef {{ url: string, address: string, port: number, iface: string }} LanListenerEndpoint
 * @typedef {{ address: string, port: number, code: string, message: string }} LanListenerError
 * @typedef {{ mode: 'main' | 'managed' | 'disabled', active: boolean, endpoints: LanListenerEndpoint[], errors: LanListenerError[] }} LanListenerStatus
 * @typedef {{ ok: true, status: LanListenerStatus } | { ok: false, status: number, code: string, error: string }} HoldSelectResult
 * @typedef {{ address: string | null, error: LanListenerError | null, release: () => Promise<void> }} AcceptHoldHandle
 */

/**
 * @returns {LanListenerStatus}
 */
function createEmptyStatus(mode = 'disabled') {
    return {
        mode,
        active: false,
        endpoints: [],
        errors: [],
    };
}

/**
 * Checks whether an IP address falls within a CIDR subnet.
 * Returns `false` for malformed inputs or IPv4/IPv6 family mismatches.
 *
 * @param {string} ip IP address string
 * @param {string} cidr CIDR range string
 * @returns {boolean} True when the address belongs to the CIDR range
 */
export function isIpInCidr(ip, cidr) {
    if (typeof ip !== 'string' || typeof cidr !== 'string') {
        return false;
    }
    const cleanIp = ip.trim();
    const cleanCidr = cidr.trim();
    if (!cleanIp || !cleanCidr) {
        return false;
    }
    try {
        const parsedIp = ipaddr.parse(cleanIp);
        const parsedCidr = ipaddr.parseCIDR(cleanCidr);
        if (parsedIp.kind() !== parsedCidr[0].kind()) {
            return false;
        }
        return parsedIp.match(parsedCidr);
    } catch {
        return false;
    }
}

/**
 * Queries the OS IPv4 routing table using a connected UDP socket without
 * sending packets, returning the selected local source IPv4 address.
 *
 * @param {string} ip Target IPv4 address
 * @param {number} port Target TCP/UDP port
 * @returns {Promise<string | null>} Local IPv4 address or null when unroutable
 */
async function defaultUdpRouteProbe(ip, port) {
    const socket = dgram.createSocket('udp4');
    try {
        await new Promise((resolve, reject) => {
            const onError = (error) => reject(error);
            socket.once('error', onError);
            socket.connect(port, ip, () => {
                socket.removeListener('error', onError);
                resolve();
            });
        });
        return socket.address().address;
    } catch {
        return null;
    } finally {
        try {
            socket.close();
        } catch {
            // Ignore already-closed sockets when connect fails synchronously.
        }
    }
}

/**
 * Resolves a hostname to its first IPv4 address via OS DNS lookup.
 *
 * @param {string} hostname Hostname to resolve
 * @returns {Promise<string | null>} Resolved IPv4 address or null
 */
async function defaultLookupIPv4(hostname) {
    try {
        const resolved = await dns.lookup(hostname, { family: 4 });
        return resolved?.address || null;
    } catch {
        return null;
    }
}

/**
 * Checks whether a single interface candidate represents a managed-eligible address
 * on a non-cellular adapter.
 *
 * @param {{ address: string, iface: string }} candidate Candidate interface entry
 * @returns {boolean} True when eligible
 */
function isManagedCandidateEntry(candidate) {
    return isManagedLanAddress(candidate.address, {
        [candidate.iface]: [{ address: candidate.address, family: 'IPv4', internal: false }],
    });
}

/**
 * Checks whether a target IPv4 address shares an interface subnet or belongs
 * with the candidate to the shared CGNAT overlay range (`100.64.0.0/10`).
 *
 * @param {string} targetIp Target IPv4 address
 * @param {{ address: string, cidr?: string | null }} candidate Local interface candidate
 * @returns {boolean} True when on-link or both in `100.64.0.0/10`
 */
function isOnLinkOrOverlayMatch(targetIp, candidate) {
    if (candidate.cidr && isIpInCidr(targetIp, candidate.cidr)) {
        return true;
    }
    return isIpInCidr(targetIp, CGNAT_OVERLAY_CIDR) && isIpInCidr(candidate.address, CGNAT_OVERLAY_CIDR);
}

/**
 * Formats a candidate entry into the resolved route return shape.
 *
 * @param {{ address: string, iface: string, cidr?: string, tier: string }} candidate Candidate interface entry
 * @returns {{ address: string, iface: string, cidr: string | null, tier: string }}
 */
function toResolvedRoute(candidate) {
    return {
        address: candidate.address,
        iface: candidate.iface,
        cidr: candidate.cidr ?? null,
        tier: candidate.tier,
    };
}

/**
 * Resolves the local managed interface that routes traffic to `targetIp:targetPort`.
 * Direct on-link subnet or `100.64.0.0/10` overlay matches take precedence when a
 * virtual tunnel or cellular default route overrides OS UDP route probing; routed
 * Tier 0/1 LAN interfaces are accepted across subnets when no local interface is on-link.
 *
 * @param {string} targetIp Target peer IPv4 address
 * @param {number} targetPort Target peer port
 * @param {ReturnType<import('node:os').networkInterfaces>} [interfaces] Interface map
 * @param {(ip: string, port: number) => Promise<string | null>} [probeLocalIp] Route probe implementation
 * @returns {Promise<{ address: string, iface: string, cidr: string | null, tier: string } | null>} Matched route interface or null
 */
export async function resolveLocalRouteAddress(
    targetIp,
    targetPort,
    interfaces = os.networkInterfaces(),
    probeLocalIp = defaultUdpRouteProbe,
) {
    const cleanTargetIp = String(targetIp || '').trim();
    const port = Number(targetPort);
    if (!net.isIPv4(cleanTargetIp)
        || isIpInCidr(cleanTargetIp, '127.0.0.0/8')
        || !Number.isInteger(port)
        || port < TCP_PORT_MIN
        || port > TCP_PORT_MAX) {
        return null;
    }

    const managedCandidates = getLanAddressCandidates(interfaces)
        .filter(entry => isManagedCandidateEntry(entry));
    if (managedCandidates.length === 0) {
        return null;
    }

    let localIp = null;
    try {
        localIp = await probeLocalIp(cleanTargetIp, port);
    } catch {
        localIp = null;
    }
    const cleanLocalIp = String(localIp || '').trim();
    const probedCandidate = cleanLocalIp
        ? managedCandidates.find(entry => entry.address === cleanLocalIp) ?? null
        : null;

    if (probedCandidate && isOnLinkOrOverlayMatch(cleanTargetIp, probedCandidate)) {
        return toResolvedRoute(probedCandidate);
    }

    const onLinkCandidate = managedCandidates.find(entry => isOnLinkOrOverlayMatch(cleanTargetIp, entry));
    if (onLinkCandidate) {
        return toResolvedRoute(onLinkCandidate);
    }

    if (probedCandidate && (probedCandidate.tier === 'lan' || probedCandidate.tier === 'private')) {
        return toResolvedRoute(probedCandidate);
    }

    return null;
}

/**
 * Extracts the peer socket IP directly from `request.socket.remoteAddress`,
 * stripping any IPv4-mapped IPv6 prefix and ignoring forwarded proxy headers.
 *
 * @param {import('express').Request} request Express request
 * @returns {string} Normalized socket IP address
 */
function normalizeSocketIp(request) {
    const raw = String(request?.socket?.remoteAddress || '').trim();
    if (!raw) {
        return 'unknown';
    }
    return raw.replace(/^::ffff:/i, '');
}

/**
 * Builds Express middleware that enforces failure-only per-socket-IP throttling.
 *
 * @param {RateLimiterMemory} limiter Failure bucket store
 * @returns {import('express').RequestHandler} Express middleware
 */
function createFailureRateLimitMiddleware(limiter) {
    return async (request, response, next) => {
        const ip = normalizeSocketIp(request);
        try {
            const existing = await limiter.get(ip);
            if (existing && existing.consumedPoints >= limiter.points) {
                const retryAfter = Math.max(1, Math.ceil(existing.msBeforeNext / 1000));
                response.setHeader('Retry-After', String(retryAfter));
                return response.status(429).json({
                    error: 'Too many failed attempts. Try again later.',
                    code: 'RATE_LIMITED',
                });
            }
        } catch (error) {
            return next(error);
        }

        response.on('finish', () => {
            const status = response.statusCode;
            if (FAILURE_RATE_LIMIT_STATUSES.has(status)) {
                limiter.consume(ip).catch((error) => {
                    if (!(error instanceof RateLimiterRes)) {
                        console.error('[sync] managed LAN rate limiter consume failed:', error);
                    }
                });
            } else if (status === 200) {
                limiter.delete(ip).catch((error) => {
                    console.error('[sync] managed LAN rate limiter reset failed:', error);
                });
            }
        });

        return next();
    };
}

/**
 * Creates Express middleware that throttles repeated auth/token failures per
 * direct socket IP and clears the bucket on HTTP 200 responses.
 *
 * @param {{ rateLimitPoints?: number, rateLimitDurationSec?: number }} [options]
 * @returns {import('express').RequestHandler} Express middleware
 */
export function createOfferFailureRateLimiter({
    rateLimitPoints = DEFAULT_RATE_LIMIT_POINTS,
    rateLimitDurationSec = DEFAULT_RATE_LIMIT_DURATION_SEC,
} = {}) {
    const points = Number.isFinite(Number(rateLimitPoints)) && Number(rateLimitPoints) > 0
        ? Number(rateLimitPoints)
        : DEFAULT_RATE_LIMIT_POINTS;
    const duration = Number.isFinite(Number(rateLimitDurationSec)) && Number(rateLimitDurationSec) > 0
        ? Number(rateLimitDurationSec)
        : DEFAULT_RATE_LIMIT_DURATION_SEC;

    const failureLimiter = new RateLimiterMemory({ points, duration });
    return createFailureRateLimitMiddleware(failureLimiter);
}

/**
 * Builds the isolated Express app served by the managed LAN protocol listener.
 * Mounts only sync protocol and single-use migration transfer endpoints behind
 * per-IP failure rate limiting, returning 404 for every other route.
 *
 * @param {{ syncProtocolRouter?: import('express').Router | null, migrationTransferRouter?: import('express').Router | null, rateLimitPoints?: number, rateLimitDurationSec?: number }} [options]
 * @returns {import('express').Express} Protocol-only Express application
 */
export function createManagedProtocolApp({
    syncProtocolRouter = null,
    migrationTransferRouter = null,
    rateLimitPoints = DEFAULT_RATE_LIMIT_POINTS,
    rateLimitDurationSec = DEFAULT_RATE_LIMIT_DURATION_SEC,
} = {}) {
    const app = express();
    app.disable('x-powered-by');

    const failureRateLimit = createOfferFailureRateLimiter({
        rateLimitPoints,
        rateLimitDurationSec,
    });

    app.post('/api/sync/v1/session/offer', failureRateLimit);
    app.get('/api/users/transfer/backup/:token', failureRateLimit);

    if (syncProtocolRouter) {
        app.use('/api/sync/v1', syncProtocolRouter);
    }
    if (migrationTransferRouter) {
        app.use('/api/users', migrationTransferRouter);
    }
    app.use((_request, response) => response.status(404).end());

    return app;
}

function parseManagedPort(cliArgs) {
    const port = Number(cliArgs?.port);
    return Number.isInteger(port) && port >= TCP_PORT_MIN && port <= TCP_PORT_MAX ? port : null;
}

export function resolveListenerMode(cliArgs) {
    if (!cliArgs || typeof cliArgs !== 'object') {
        return 'disabled';
    }
    if (!isMainServerLoopbackOnly(cliArgs)) {
        return 'main';
    }
    if (parseManagedPort(cliArgs) === null) {
        return 'disabled';
    }
    return 'managed';
}

function normalizeHoldAddresses({ address = null, addresses = undefined } = {}) {
    const rawList = Array.isArray(addresses)
        ? addresses
        : (address !== null && address !== undefined ? [address] : []);
    const normalized = [];
    const seen = new Set();
    for (const entry of rawList) {
        if (typeof entry !== 'string') {
            continue;
        }
        const trimmed = entry.trim();
        if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            normalized.push(trimmed);
        }
    }
    return normalized;
}

function closeServer(server, { force = false } = {}) {
    try {
        server.close();
    } catch {
        // Ignore servers that were not actively listening.
    }
    if (force) {
        if (typeof server.closeAllConnections === 'function') {
            server.closeAllConnections();
        }
    } else if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
    }
}

function listenOnAddress(server, { host, port }) {
    return new Promise((resolve, reject) => {
        const onError = (error) => {
            server.removeListener('listening', onListening);
            reject(error);
        };
        const onListening = () => {
            server.removeListener('error', onError);
            resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        try {
            server.listen({ host, port });
        } catch (error) {
            server.removeListener('error', onError);
            server.removeListener('listening', onListening);
            reject(error);
        }
    });
}

async function resolveHostToIPv4(hostname, lookupHost) {
    const clean = String(hostname || '').trim().replace(/^\[|\]$/g, '');
    if (!clean) {
        return null;
    }
    if (net.isIPv4(clean)) {
        return clean;
    }
    if (net.isIPv6(clean)) {
        return null;
    }
    return lookupHost(clean);
}

function validateHoldAddressInput(address, interfaces) {
    if (address === null || address === undefined) {
        return { ok: true, address: null };
    }
    if (typeof address !== 'string') {
        return {
            ok: false,
            status: 400,
            code: 'INVALID_LAN_ADDRESS',
            error: 'Selected address is not an eligible managed LAN interface',
        };
    }
    const trimmed = address.trim();
    if (!trimmed) {
        return { ok: true, address: null };
    }
    if (!net.isIPv4(trimmed) || !isManagedLanAddress(trimmed, interfaces)) {
        return {
            ok: false,
            status: 400,
            code: 'INVALID_LAN_ADDRESS',
            error: 'Selected address is not an eligible managed LAN interface',
        };
    }
    return { ok: true, address: trimmed };
}

/**
 * Creates a demand-driven managed LAN protocol listener controller.
 *
 * @param {object} [deps] Injected runtime dependencies
 * @param {() => ({ listen?: boolean, port?: number | string, ssl?: boolean, certPath?: string, keyPath?: string, keyPassphrase?: string } | null | undefined)} [deps.getCliArgs]
 * @param {() => import('express').Express} [deps.createProtocolApp]
 * @param {() => Promise<Array<object>>} [deps.listOwners]
 * @param {(args: { userRoot: string }) => Promise<{ backends?: Record<string, object> }>} [deps.readRegistry]
 * @param {(owner: object) => Promise<boolean> | boolean} [deps.isPermitted]
 * @param {() => ReturnType<import('node:os').networkInterfaces>} [deps.getInterfaces]
 * @param {(targetIp: string, targetPort: number, interfaces: object) => Promise<{ address: string, iface: string, cidr: string | null, tier: string } | null>} [deps.resolveRoute]
 * @param {(hostname: string) => Promise<string | null>} [deps.lookupHost]
 * @param {(app: import('express').Express) => import('node:http').Server} [deps.createHttpServer]
 * @param {(sslOptions: import('node:https').ServerOptions, app: import('express').Express) => import('node:https').Server} [deps.createHttpsServer]
 * @param {(target: { host: string, port: number }) => Promise<boolean>} [deps.probeListener]
 */
export function createManagedLanListener(deps = {}) {
    const getCliArgs = deps.getCliArgs ?? (() => globalThis.COMMAND_LINE_ARGS);
    const createProtocolApp = deps.createProtocolApp ?? (() => createManagedProtocolApp({}));
    const listOwners = deps.listOwners ?? (async () => []);
    const readRegistry = deps.readRegistry ?? (async () => ({ backends: {} }));
    const isPermitted = deps.isPermitted ?? (async () => true);
    const getInterfaces = deps.getInterfaces ?? (() => os.networkInterfaces());
    const resolveRoute = deps.resolveRoute ?? ((ip, port, interfaces) => resolveLocalRouteAddress(ip, port, interfaces));
    const lookupHost = deps.lookupHost ?? defaultLookupIPv4;
    const createHttpServer = deps.createHttpServer ?? ((app) => http.createServer(app));
    const createHttpsServer = deps.createHttpsServer ?? ((sslOptions, app) => https.createServer(sslOptions, app));
    const probeListener = deps.probeListener ?? isTcpListenerReachable;

    /** @type {Map<string, { server: import('node:http').Server, address: string, port: number, url: string, iface: string }>} */
    const boundServers = new Map();
    /** @type {Map<string, { handle: string, addresses: string[], expiresAt: number, timer: ReturnType<typeof setTimeout> | null }>} */
    const pairingHolds = new Map();
    /** @type {Map<symbol, { address: string }>} */
    const acceptHolds = new Map();
    /** @type {Map<string, { handle: string, targetHandle: string, address: string | null, expiresAt: number, timer: ReturnType<typeof setTimeout> | null, inFlight: boolean }>} */
    const migrationHolds = new Map();

    /** @type {LanListenerError[]} */
    let lastErrors = [];
    /** @type {import('express').Express | null} */
    let cachedProtocolApp = null;
    let disposed = false;
    let queue = Promise.resolve();

    function enqueue(task) {
        const run = queue.then(task);
        queue = run.catch(() => {});
        return run;
    }

    function getOrCreateProtocolApp() {
        if (!cachedProtocolApp) {
            cachedProtocolApp = createProtocolApp();
        }
        return cachedProtocolApp;
    }

    function clearTimedHold(map, key) {
        if (!key) {
            return;
        }
        const existing = map.get(key);
        if (existing?.timer) {
            clearTimeout(existing.timer);
        }
        map.delete(key);
    }

    function upsertTimedHold({ map, key, ttlMs, fields, canExpire }) {
        const existing = map.get(key);
        if (existing?.timer) {
            clearTimeout(existing.timer);
        }
        const effectiveTtl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0
            ? Number(ttlMs)
            : DEFAULT_HOLD_TTL_MS;
        const entry = {
            ...fields,
            expiresAt: Date.now() + effectiveTtl,
            timer: null,
        };
        const timer = setTimeout(() => {
            void enqueue(() => {
                const current = map.get(key);
                if (current && current.timer === timer && (!canExpire || canExpire(current))) {
                    map.delete(key);
                }
                return reconcileInternal();
            });
        }, effectiveTtl);
        timer.unref?.();
        entry.timer = timer;
        map.set(key, entry);
    }

    function clearAllHoldTimers() {
        for (const hold of pairingHolds.values()) {
            if (hold.timer) {
                clearTimeout(hold.timer);
                hold.timer = null;
            }
        }
        pairingHolds.clear();
        acceptHolds.clear();
        for (const hold of migrationHolds.values()) {
            if (hold.timer) {
                clearTimeout(hold.timer);
                hold.timer = null;
            }
        }
        migrationHolds.clear();
    }

    function closeAllBoundServers({ force }) {
        for (const entry of boundServers.values()) {
            closeServer(entry.server, { force });
            if (!force) {
                console.log(`[sync] managed LAN protocol listener stopped on ${entry.url}`);
            }
        }
        boundServers.clear();
    }

    function pruneExpiredHolds(now = Date.now()) {
        for (const [peerId, hold] of pairingHolds.entries()) {
            if (hold.expiresAt <= now) {
                if (hold.timer) {
                    clearTimeout(hold.timer);
                }
                pairingHolds.delete(peerId);
            }
        }
        for (const [token, hold] of migrationHolds.entries()) {
            if (!hold.inFlight && hold.expiresAt <= now) {
                if (hold.timer) {
                    clearTimeout(hold.timer);
                }
                migrationHolds.delete(token);
            }
        }
    }

    function buildStatusSnapshot(cliArgs = getCliArgs()) {
        if (disposed) {
            return createEmptyStatus('disabled');
        }
        const mode = resolveListenerMode(cliArgs);
        if (mode !== 'managed') {
            return createEmptyStatus(mode);
        }
        const endpoints = Array.from(boundServers.values(), entry => ({
            url: entry.url,
            address: entry.address,
            port: entry.port,
            iface: entry.iface,
        }));
        return {
            mode: 'managed',
            active: endpoints.length > 0,
            endpoints,
            errors: lastErrors.map(error => ({ ...error })),
        };
    }

    async function collectPersistedDesiredIps(managedCandidates) {
        const ips = new Set();
        const owners = await listOwners();
        if (!Array.isArray(owners) || owners.length === 0) {
            return ips;
        }
        const topAutoCandidate = managedCandidates.find(c => c.tier === 'lan' || c.tier === 'private') ?? null;

        for (const owner of owners) {
            if (!owner) {
                continue;
            }
            let permitted = false;
            try {
                permitted = Boolean(await isPermitted(owner));
            } catch (error) {
                console.error('[sync] managed LAN permission check failed:', error);
                continue;
            }
            if (!permitted) {
                continue;
            }

            const userRoot = owner.userRoot ?? owner.directories?.root ?? '';
            let registry;
            try {
                registry = await readRegistry({ userRoot });
            } catch (error) {
                console.error(`[sync] managed LAN registry read failed for ${owner.handle || userRoot}:`, error);
                continue;
            }

            for (const entry of Object.values(registry?.backends ?? {})) {
                if (entry?.kind !== 'lan' || !entry?.lan?.syncSecret) {
                    continue;
                }
                const rawBaseUrl = typeof entry.lan.peerBaseUrl === 'string' ? entry.lan.peerBaseUrl.trim() : '';
                if (!rawBaseUrl) {
                    if (topAutoCandidate) {
                        ips.add(topAutoCandidate.address);
                    }
                    continue;
                }
                if (isLoopbackBaseUrl(rawBaseUrl)) {
                    continue;
                }
                let parsedUrl;
                try {
                    parsedUrl = new URL(rawBaseUrl);
                } catch {
                    continue;
                }
                if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
                    continue;
                }
                const peerIp = await resolveHostToIPv4(parsedUrl.hostname, lookupHost);
                if (!peerIp) {
                    continue;
                }
                for (const candidate of managedCandidates) {
                    if (isOnLinkOrOverlayMatch(peerIp, candidate)) {
                        ips.add(candidate.address);
                    }
                }
            }
        }
        return ips;
    }

    function createServerInstance(cliArgs) {
        const app = getOrCreateProtocolApp();
        if (cliArgs.ssl) {
            if (!cliArgs.certPath || !cliArgs.keyPath) {
                throw new Error('SSL certificate path and key path are required when SSL is enabled');
            }
            const sslOptions = {
                cert: fs.readFileSync(cliArgs.certPath),
                key: fs.readFileSync(cliArgs.keyPath),
                passphrase: String(cliArgs.keyPassphrase ?? ''),
            };
            return createHttpsServer(sslOptions, app);
        }
        return createHttpServer(app);
    }

    async function reconcileInternal() {
        const cliArgs = getCliArgs();
        if (disposed) {
            clearAllHoldTimers();
            closeAllBoundServers({ force: true });
            lastErrors = [];
            return createEmptyStatus('disabled');
        }

        const mode = resolveListenerMode(cliArgs);
        if (mode !== 'managed') {
            clearAllHoldTimers();
            closeAllBoundServers({ force: false });
            lastErrors = [];
            return createEmptyStatus(mode);
        }

        const port = parseManagedPort(cliArgs);
        const scheme = cliArgs.ssl ? 'https' : 'http';

        pruneExpiredHolds();

        const interfaces = getInterfaces();
        const managedCandidates = getLanAddressCandidates(interfaces)
            .filter(candidate => isManagedCandidateEntry(candidate));
        const liveManagedByIp = new Map();
        for (const candidate of managedCandidates) {
            if (!liveManagedByIp.has(candidate.address)) {
                liveManagedByIp.set(candidate.address, candidate);
            }
        }

        const desiredIps = new Set();
        for (const hold of pairingHolds.values()) {
            for (const addr of hold.addresses) {
                if (liveManagedByIp.has(addr)) {
                    desiredIps.add(addr);
                }
            }
        }
        for (const hold of acceptHolds.values()) {
            if (hold.address && liveManagedByIp.has(hold.address)) {
                desiredIps.add(hold.address);
            }
        }
        for (const hold of migrationHolds.values()) {
            if (hold.address && liveManagedByIp.has(hold.address)) {
                desiredIps.add(hold.address);
            }
        }

        const persistedIps = await collectPersistedDesiredIps(managedCandidates);
        for (const ip of persistedIps) {
            if (liveManagedByIp.has(ip)) {
                desiredIps.add(ip);
            }
        }

        if (disposed) {
            clearAllHoldTimers();
            closeAllBoundServers({ force: true });
            lastErrors = [];
            return createEmptyStatus('disabled');
        }

        // Stop sockets that are no longer desired or whose port/scheme changed.
        for (const [ip, entry] of boundServers.entries()) {
            const expectedUrl = new URL(`${scheme}://${ip}:${port}`).origin;
            if (!desiredIps.has(ip) || entry.port !== port || entry.url !== expectedUrl) {
                boundServers.delete(ip);
                closeServer(entry.server, { force: false });
                console.log(`[sync] managed LAN protocol listener stopped on ${entry.url}`);
            } else {
                const liveCandidate = liveManagedByIp.get(ip);
                if (liveCandidate) {
                    entry.iface = liveCandidate.iface;
                }
            }
        }

        const nextErrors = [];
        for (const ip of desiredIps) {
            if (boundServers.has(ip)) {
                continue;
            }
            const candidate = liveManagedByIp.get(ip);
            const url = new URL(`${scheme}://${ip}:${port}`).origin;
            let server;
            try {
                server = createServerInstance(cliArgs);
                await listenOnAddress(server, { host: ip, port });
                if (disposed) {
                    closeServer(server, { force: true });
                    continue;
                }
                if (typeof server.on === 'function') {
                    server.on('error', (error) => {
                        console.error(`[sync] managed LAN protocol listener error on ${url}:`, error);
                    });
                }
                boundServers.set(ip, {
                    server,
                    address: ip,
                    port,
                    url,
                    iface: candidate?.iface ?? '',
                });
                console.log(`[sync] managed LAN protocol listener started on ${url}`);
            } catch (error) {
                if (server) {
                    closeServer(server, { force: false });
                }
                const errCode = typeof error?.code === 'string' && error.code ? error.code : 'BIND_FAILED';
                const errMessage = String(error?.message || error);
                nextErrors.push({
                    address: ip,
                    port,
                    code: errCode,
                    message: errMessage,
                });
                console.error(`[sync] managed LAN protocol listener failed to bind ${ip}:${port}:`, error);
            }
        }

        if (disposed) {
            clearAllHoldTimers();
            closeAllBoundServers({ force: true });
            lastErrors = [];
            return createEmptyStatus('disabled');
        }

        lastErrors = nextErrors;
        return buildStatusSnapshot(cliArgs);
    }

    function reconcile() {
        return enqueue(() => reconcileInternal());
    }

    function getStatus() {
        return buildStatusSnapshot();
    }

    async function getStatusForOwner(owner) {
        const snapshot = buildStatusSnapshot();
        if (snapshot.mode !== 'managed') {
            return snapshot;
        }
        try {
            const permitted = Boolean(await isPermitted(owner));
            return permitted ? snapshot : createEmptyStatus('disabled');
        } catch {
            return createEmptyStatus('disabled');
        }
    }

    function getBoundUrls() {
        const snapshot = buildStatusSnapshot();
        return snapshot.mode === 'managed' ? snapshot.endpoints.map(endpoint => endpoint.url) : [];
    }

    function selectTimedHoldAddress({ map, key, notFoundError, forbiddenError, isAuthorized, address, applyAddress }) {
        return enqueue(async () => {
            pruneExpiredHolds();
            const hold = key ? map.get(key) : null;
            if (!hold) {
                await reconcileInternal();
                return {
                    ok: false,
                    status: 404,
                    code: 'HOLD_NOT_FOUND',
                    error: notFoundError,
                };
            }
            if (!isAuthorized(hold)) {
                return {
                    ok: false,
                    status: 403,
                    code: 'FORBIDDEN',
                    error: forbiddenError,
                };
            }

            const validation = validateHoldAddressInput(address, getInterfaces());
            if (!validation.ok) {
                return validation;
            }

            applyAddress(hold, validation.address);
            const status = await reconcileInternal();
            return { ok: true, status };
        });
    }

    function registerPairingHold({ peerId, handle, address = null, addresses = undefined, ttlMs = DEFAULT_HOLD_TTL_MS } = {}) {
        return enqueue(async () => {
            const cliArgs = getCliArgs();
            const mode = resolveListenerMode(cliArgs);
            if (disposed || mode !== 'managed' || !peerId) {
                return reconcileInternal();
            }
            upsertTimedHold({
                map: pairingHolds,
                key: peerId,
                ttlMs,
                fields: {
                    handle: String(handle || ''),
                    addresses: normalizeHoldAddresses({ address, addresses }),
                },
            });
            return reconcileInternal();
        });
    }

    function selectPairingHoldAddress({ peerId, handle, address = null } = {}) {
        return selectTimedHoldAddress({
            map: pairingHolds,
            key: peerId,
            notFoundError: 'Pairing hold not found or expired',
            forbiddenError: 'Cannot modify another user\'s pairing listener',
            isAuthorized: hold => hold.handle === String(handle || ''),
            address,
            applyAddress: (hold, nextAddress) => {
                hold.addresses = nextAddress ? [nextAddress] : [];
            },
        });
    }

    function releasePairingHold(peerId) {
        return enqueue(async () => {
            clearTimedHold(pairingHolds, peerId);
            return reconcileInternal();
        });
    }

    async function acquireAcceptHold({ peerBaseUrl } = {}) {
        const noopRelease = async () => {};
        const cliArgs = getCliArgs();
        if (disposed || resolveListenerMode(cliArgs) !== 'managed' || !peerBaseUrl || isLoopbackBaseUrl(peerBaseUrl)) {
            return { address: null, error: null, release: noopRelease };
        }

        let parsedUrl;
        try {
            parsedUrl = new URL(String(peerBaseUrl).trim());
        } catch {
            return { address: null, error: null, release: noopRelease };
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
            return { address: null, error: null, release: noopRelease };
        }

        const targetPort = parsedUrl.port
            ? Number(parsedUrl.port)
            : (parsedUrl.protocol === 'https:' ? 443 : 80);
        const targetIp = await resolveHostToIPv4(parsedUrl.hostname, lookupHost);
        if (!targetIp) {
            return { address: null, error: null, release: noopRelease };
        }

        return enqueue(async () => {
            if (disposed || resolveListenerMode(getCliArgs()) !== 'managed') {
                return { address: null, error: null, release: noopRelease };
            }
            const routed = await resolveRoute(targetIp, targetPort, getInterfaces());
            if (!routed?.address) {
                return { address: null, error: null, release: noopRelease };
            }

            const holdId = Symbol('acceptHold');
            acceptHolds.set(holdId, { address: routed.address });
            let status;
            try {
                status = await reconcileInternal();
            } catch (err) {
                acceptHolds.delete(holdId);
                throw err;
            }

            let released = false;
            const release = async () => {
                if (released) {
                    return;
                }
                released = true;
                await enqueue(async () => {
                    acceptHolds.delete(holdId);
                    await reconcileInternal();
                });
            };

            const bindError = status.errors.find(err => err.address === routed.address) ?? null;
            if (bindError) {
                acceptHolds.delete(holdId);
                return { address: null, error: bindError, release };
            }
            return { address: routed.address, error: null, release };
        });
    }

    function registerMigrationHold({ token, callerHandle, targetHandle, address = null, ttlMs = DEFAULT_HOLD_TTL_MS } = {}) {
        return enqueue(async () => {
            const cliArgs = getCliArgs();
            const mode = resolveListenerMode(cliArgs);
            if (disposed || mode !== 'managed' || !token) {
                return reconcileInternal();
            }
            const normalizedAddress = typeof address === 'string' && address.trim() ? address.trim() : null;
            const ownerHandle = String(callerHandle || targetHandle || '');
            upsertTimedHold({
                map: migrationHolds,
                key: token,
                ttlMs,
                fields: {
                    handle: ownerHandle,
                    targetHandle: String(targetHandle || ownerHandle),
                    address: normalizedAddress,
                    inFlight: false,
                },
                canExpire: current => !current.inFlight,
            });
            return reconcileInternal();
        });
    }

    function selectMigrationHoldAddress({ token, callerHandle, isAdmin = false, address = null } = {}) {
        return selectTimedHoldAddress({
            map: migrationHolds,
            key: token,
            notFoundError: 'Migration link not found or expired',
            forbiddenError: 'Cannot modify another user\'s migration listener',
            isAuthorized: hold => Boolean(isAdmin) || hold.handle === String(callerHandle || ''),
            address,
            applyAddress: (hold, nextAddress) => {
                hold.address = nextAddress;
            },
        });
    }

    function markMigrationInFlight(token) {
        if (!token) {
            return;
        }
        const hold = migrationHolds.get(token);
        if (!hold) {
            return;
        }
        hold.inFlight = true;
        if (hold.timer) {
            clearTimeout(hold.timer);
            hold.timer = null;
        }
    }

    function releaseMigrationHold(token) {
        return enqueue(async () => {
            clearTimedHold(migrationHolds, token);
            return reconcileInternal();
        });
    }

    function ensureListening() {
        return enqueue(async () => {
            if (disposed) {
                return createEmptyStatus('disabled');
            }
            const cliArgs = getCliArgs();
            const mode = resolveListenerMode(cliArgs);
            if (mode !== 'managed') {
                return createEmptyStatus(mode);
            }
            for (const [ip, entry] of Array.from(boundServers.entries())) {
                const reachable = await probeListener({
                    host: entry.address,
                    port: entry.port,
                });
                if (!reachable) {
                    boundServers.delete(ip);
                    closeServer(entry.server, { force: true });
                    console.info(`[sync] managed LAN protocol listener defunct on ${entry.url}; rebinding`);
                }
            }
            return reconcileInternal();
        });
    }

    async function dispose() {
        disposed = true;
        clearAllHoldTimers();
        closeAllBoundServers({ force: true });
        await enqueue(async () => {
            clearAllHoldTimers();
            closeAllBoundServers({ force: true });
            lastErrors = [];
        });
    }

    return {
        reconcile,
        ensureListening,
        getStatus,
        getStatusForOwner,
        getBoundUrls,
        registerPairingHold,
        selectPairingHoldAddress,
        releasePairingHold,
        acquireAcceptHold,
        registerMigrationHold,
        selectMigrationHoldAddress,
        markMigrationInFlight,
        releaseMigrationHold,
        dispose,
    };
}

/** @type {ReturnType<typeof createManagedLanListener> | null} */
let activeManagedLanListener = null;

/**
 * Late-bound singleton facade delegating to the configured managed LAN listener,
 * or returning safe disabled no-op responses when unconfigured.
 */
export const managedLanListener = {
    reconcile() {
        return activeManagedLanListener ? activeManagedLanListener.reconcile() : Promise.resolve(createEmptyStatus('disabled'));
    },
    ensureListening() {
        return activeManagedLanListener ? activeManagedLanListener.ensureListening() : Promise.resolve(createEmptyStatus('disabled'));
    },
    getStatus() {
        return activeManagedLanListener ? activeManagedLanListener.getStatus() : createEmptyStatus('disabled');
    },
    getStatusForOwner(owner) {
        return activeManagedLanListener ? activeManagedLanListener.getStatusForOwner(owner) : Promise.resolve(createEmptyStatus('disabled'));
    },
    getBoundUrls() {
        return activeManagedLanListener ? activeManagedLanListener.getBoundUrls() : [];
    },
    registerPairingHold(args) {
        return activeManagedLanListener ? activeManagedLanListener.registerPairingHold(args) : Promise.resolve(createEmptyStatus('disabled'));
    },
    selectPairingHoldAddress(args) {
        return activeManagedLanListener
            ? activeManagedLanListener.selectPairingHoldAddress(args)
            : Promise.resolve({
                ok: false,
                status: 404,
                code: 'HOLD_NOT_FOUND',
                error: 'Managed LAN listener is not configured',
            });
    },
    releasePairingHold(peerId) {
        return activeManagedLanListener ? activeManagedLanListener.releasePairingHold(peerId) : Promise.resolve(createEmptyStatus('disabled'));
    },
    acquireAcceptHold(args) {
        return activeManagedLanListener
            ? activeManagedLanListener.acquireAcceptHold(args)
            : Promise.resolve({ address: null, error: null, release: async () => {} });
    },
    registerMigrationHold(args) {
        return activeManagedLanListener ? activeManagedLanListener.registerMigrationHold(args) : Promise.resolve(createEmptyStatus('disabled'));
    },
    selectMigrationHoldAddress(args) {
        return activeManagedLanListener
            ? activeManagedLanListener.selectMigrationHoldAddress(args)
            : Promise.resolve({
                ok: false,
                status: 404,
                code: 'HOLD_NOT_FOUND',
                error: 'Managed LAN listener is not configured',
            });
    },
    markMigrationInFlight(token) {
        activeManagedLanListener?.markMigrationInFlight(token);
    },
    releaseMigrationHold(token) {
        return activeManagedLanListener ? activeManagedLanListener.releaseMigrationHold(token) : Promise.resolve(createEmptyStatus('disabled'));
    },
    async dispose() {
        const instance = activeManagedLanListener;
        activeManagedLanListener = null;
        if (instance) {
            await instance.dispose();
        }
    },
};

/**
 * Configures and activates the module-level `managedLanListener` singleton.
 *
 * @param {Parameters<typeof createManagedLanListener>[0]} [deps] Listener dependencies
 * @returns {ReturnType<typeof createManagedLanListener>} Active listener instance
 */
export function configureManagedLanListener(deps = {}) {
    if (activeManagedLanListener) {
        void activeManagedLanListener.dispose().catch(() => {});
    }
    const instance = createManagedLanListener(deps);
    activeManagedLanListener = instance;
    return instance;
}
