// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';
import { SocksClient } from 'socks';

import {
    getActivePrivateFilterPolicy,
    isPrivateIpAddress,
} from '../private-request-filter.js';
import {
    isLoopbackHost,
    parseAndValidateRequestProxyUrl,
    resolveConcreteProxyForUrl,
    validateSupportedProxyUrl,
} from '../request-proxy.js';
import { createFetchAbortError } from './abort.js';
import { redactError, redactText, sanitizeUrl } from '../util/redact.js';
import { color } from '../util/terminal.js';
import { getNetAgentDescriptor } from './agent-descriptor.js';

const PRIVATE_FILTER_LOG_HEADER = '[Private Request Filter]';

// downstream-limit(protocol): bound HTTP CONNECT proxy response header block to 64 KiB matching Node maxHeaderSize so a misbehaving proxy cannot exhaust V8 heap before tunnel upgrade
const MAX_PROXY_CONNECT_HEADER_BYTES = 64 * 1024;

export const DEFAULT_ALPN_PROTOCOLS = Object.freeze(['h2', 'http/1.1']);

function stripBrackets(hostname) {
    return String(hostname || '').trim().replace(/^\[|\]$/g, '');
}

/**
 * Wait for a `net.Socket` to establish its TCP connection while propagating
 * `AbortSignal` cancellations and pre-connect socket closes cleanly.
 *
 * @param {import('node:net').Socket} socket
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<import('node:net').Socket>}
 */
function waitForTcpConnect(socket, signal) {
    if (signal?.aborted) {
        try { socket.destroy(); } catch { /* ignore */ }
        return Promise.reject(createFetchAbortError(signal.reason));
    }
    if (!socket.connecting && !socket.pending && !socket.destroyed) {
        return Promise.resolve(socket);
    }

    return new Promise((resolve, reject) => {
        let settled = false;

        const cleanup = () => {
            socket.off('connect', onConnect);
            socket.off('error', onError);
            socket.off('close', onClose);
            if (signal) signal.removeEventListener('abort', onAbort);
        };

        const finish = (err, value) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (err) {
                try { socket.destroy(); } catch { /* ignore */ }
                reject(err);
            } else {
                resolve(value);
            }
        };

        function onConnect() {
            finish(null, socket);
        }
        function onError(err) {
            finish(err, null);
        }
        function onClose() {
            finish(Object.assign(new Error('Socket closed before connection was established'), {
                code: 'ECONNRESET',
            }), null);
        }
        function onAbort() {
            finish(createFetchAbortError(signal?.reason), null);
        }

        socket.once('connect', onConnect);
        socket.once('error', onError);
        socket.once('close', onClose);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * Wait for a `tls.TLSSocket` handshake (`secureConnect`) while propagating
 * `AbortSignal` cancellations, TLS handshake errors, and premature closes.
 *
 * @param {import('node:tls').TLSSocket} tlsSocket
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<import('node:tls').TLSSocket>}
 */
function waitForTlsHandshake(tlsSocket, signal) {
    if (signal?.aborted) {
        try { tlsSocket.destroy(); } catch { /* ignore */ }
        return Promise.reject(createFetchAbortError(signal.reason));
    }
    if (tlsSocket.encrypted && !tlsSocket.connecting && tlsSocket.alpnProtocol !== undefined && tlsSocket.authorized !== undefined) {
        // When `tls.connect` is still handshaking `connecting` may already be false
        // if wrapping an already-connected duplex socket; check `_secureEstablished`.
        if (/** @type {any} */ (tlsSocket)._secureEstablished) {
            return Promise.resolve(tlsSocket);
        }
    }

    return new Promise((resolve, reject) => {
        let settled = false;

        const cleanup = () => {
            tlsSocket.off('secureConnect', onSecureConnect);
            tlsSocket.off('error', onError);
            tlsSocket.off('close', onClose);
            if (signal) signal.removeEventListener('abort', onAbort);
        };

        const finish = (err, value) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (err) {
                try { tlsSocket.destroy(); } catch { /* ignore */ }
                reject(err);
            } else {
                resolve(value);
            }
        };

        function onSecureConnect() {
            finish(null, tlsSocket);
        }
        function onError(err) {
            finish(err, null);
        }
        function onClose() {
            finish(Object.assign(new Error('TLS socket closed before handshake completed'), {
                code: 'ECONNRESET',
            }), null);
        }
        function onAbort() {
            finish(createFetchAbortError(signal?.reason), null);
        }

        tlsSocket.once('secureConnect', onSecureConnect);
        tlsSocket.once('error', onError);
        tlsSocket.once('close', onClose);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * Establish an HTTP/1.1 `CONNECT` tunnel through an `http://` or `https://`
 * proxy server without relying on `http.ClientRequest` or fake socket replay.
 *
 * @param {object} options
 * @param {string} options.proxyUrl
 * @param {string} options.targetHostname
 * @param {number} options.targetPort
 * @param {AbortSignal | null | undefined} [options.signal]
 * @returns {Promise<import('node:net').Socket>}
 */
async function dialHttpConnectTunnel({ proxyUrl, targetHostname, targetPort, signal }) {
    const sanitizedProxy = sanitizeUrl(proxyUrl);
    const parsedProxy = new URL(proxyUrl);
    const isSecureProxy = parsedProxy.protocol === 'https:';
    const proxyHost = stripBrackets(parsedProxy.hostname);
    const proxyPort = parsedProxy.port
        ? Number(parsedProxy.port)
        : (isSecureProxy ? 443 : 80);

    const rawSocket = isSecureProxy
        ? await waitForTlsHandshake(tls.connect({
            host: proxyHost,
            port: proxyPort,
            servername: net.isIP(proxyHost) ? undefined : proxyHost,
            ALPNProtocols: ['http/1.1'],
        }), signal)
        : await waitForTcpConnect(net.connect({
            host: proxyHost,
            port: proxyPort,
        }), signal);

    const authorityHost = net.isIPv6(targetHostname) ? `[${targetHostname}]` : targetHostname;
    const authority = `${authorityHost}:${targetPort}`;
    const lines = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
        'Proxy-Connection: close',
    ];
    if (parsedProxy.username || parsedProxy.password) {
        const creds = `${decodeURIComponent(parsedProxy.username)}:${decodeURIComponent(parsedProxy.password)}`;
        lines.push(`Proxy-Authorization: Basic ${Buffer.from(creds, 'utf8').toString('base64')}`);
    }
    const connectPayload = `${lines.join('\r\n')}\r\n\r\n`;

    return new Promise((resolve, reject) => {
        let settled = false;
        /** @type {Buffer[]} */
        const chunks = [];
        let totalBytes = 0;

        const cleanup = () => {
            rawSocket.off('data', onData);
            rawSocket.off('error', onError);
            rawSocket.off('end', onEnd);
            rawSocket.off('close', onClose);
            if (signal) signal.removeEventListener('abort', onAbort);
        };

        const fail = (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            try { rawSocket.destroy(); } catch { /* ignore */ }
            reject(err);
        };

        function onAbort() {
            fail(createFetchAbortError(signal?.reason));
        }
        function onError(err) {
            const safe = redactError(err);
            fail(Object.assign(
                new Error(`Proxy connection failed (${sanitizedProxy}): ${safe?.message || safe}`),
                { code: err?.code, cause: safe },
            ));
        }
        function onEnd() {
            fail(Object.assign(
                new Error(`Proxy closed connection during CONNECT handshake (${sanitizedProxy})`),
                { code: 'ECONNRESET' },
            ));
        }
        function onClose() {
            fail(Object.assign(
                new Error(`Proxy socket closed during CONNECT handshake (${sanitizedProxy})`),
                { code: 'ECONNRESET' },
            ));
        }
        function onData(chunk) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            chunks.push(buf);
            totalBytes += buf.length;
            let combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);

            while (true) {
                const headerEnd = combined.indexOf('\r\n\r\n');
                if (headerEnd === -1) {
                    if (combined.length > MAX_PROXY_CONNECT_HEADER_BYTES) {
                        fail(new Error(`Proxy CONNECT response headers exceeded ${MAX_PROXY_CONNECT_HEADER_BYTES} bytes (${sanitizedProxy})`));
                        return;
                    }
                    chunks.length = 0;
                    if (combined.length > 0) chunks.push(combined);
                    totalBytes = combined.length;
                    return;
                }

                const headerText = combined.subarray(0, headerEnd).toString('latin1');
                const firstLineEnd = headerText.indexOf('\r\n');
                const statusLine = firstLineEnd === -1 ? headerText : headerText.slice(0, firstLineEnd);
                const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/i.exec(statusLine.trim());
                if (!match) {
                    fail(new Error(`Malformed HTTP CONNECT response from proxy (${sanitizedProxy}): ${redactText(statusLine.slice(0, 120))}`));
                    return;
                }
                const statusCode = Number(match[1]);
                const reasonPhrase = (match[2] || '').trim();
                if (statusCode >= 100 && statusCode < 200 && statusCode !== 101) {
                    combined = combined.subarray(headerEnd + 4);
                    continue;
                }
                if (statusCode !== 200) {
                    const err = Object.assign(
                        new Error(`Proxy CONNECT rejected with HTTP ${statusCode}${reasonPhrase ? ` ${redactText(reasonPhrase)}` : ''} (${sanitizedProxy})`),
                        { statusCode, proxyStatusCode: statusCode },
                    );
                    fail(err);
                    return;
                }

                const leftover = Buffer.from(combined.subarray(headerEnd + 4));
                settled = true;
                cleanup();
                rawSocket.pause();
                if (leftover.length > 0) {
                    rawSocket.unshift(leftover);
                }
                resolve(rawSocket);
                return;
            }
        }

        rawSocket.on('data', onData);
        rawSocket.once('error', onError);
        rawSocket.once('end', onEnd);
        rawSocket.once('close', onClose);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        rawSocket.write(connectPayload);
    });
}

/**
 * Establish a SOCKS4 / SOCKS4a / SOCKS5 / SOCKS5h tunnel to `targetHostname:targetPort`.
 *
 * @param {object} options
 * @param {string} options.proxyUrl
 * @param {string} options.targetHostname
 * @param {number} options.targetPort
 * @param {'default' | 'untrusted'} options.trustPolicy
 * @param {AbortSignal | null | undefined} [options.signal]
 * @returns {Promise<import('node:net').Socket>}
 */
async function dialSocksTunnel({ proxyUrl, targetHostname, targetPort, trustPolicy, signal }) {
    if (signal?.aborted) {
        throw createFetchAbortError(signal.reason);
    }

    const sanitizedProxy = sanitizeUrl(proxyUrl);
    const parsedProxy = new URL(proxyUrl);
    const scheme = parsedProxy.protocol.replace(/:$/, '').toLowerCase();
    const proxyHost = stripBrackets(parsedProxy.hostname);
    const proxyPort = Number(parsedProxy.port) || 1080;

    let socksType = 5;
    let localDnsLookup = false;
    switch (scheme) {
        case 'socks4':
            socksType = 4;
            localDnsLookup = true;
            break;
        case 'socks4a':
            socksType = 4;
            break;
        case 'socks5':
            socksType = 5;
            localDnsLookup = true;
            break;
        case 'socks':
        case 'socks5h':
            socksType = 5;
            break;
        default:
            throw new Error(`Unsupported SOCKS proxy protocol: ${parsedProxy.protocol}`);
    }

    let destinationHost = targetHostname;
    const literalTargetFamily = net.isIP(targetHostname);
    if (socksType === 4 && literalTargetFamily === 6) {
        throw new Error(`SOCKS4 proxy (${sanitizedProxy}) does not support IPv6 target: ${targetHostname}`);
    }
    if (localDnsLookup && !literalTargetFamily) {
        const resolved = await resolveAndCheckDirectHost(targetHostname, trustPolicy, signal);
        if (socksType === 4) {
            const ipv4Record = resolved.find(entry => entry.family === 4);
            if (!ipv4Record) {
                throw new Error(`SOCKS4 proxy (${sanitizedProxy}) requires a resolved IPv4 address for host: ${targetHostname}`);
            }
            destinationHost = ipv4Record.address;
        } else if (resolved.length > 0) {
            destinationHost = resolved[0].address;
        }
    }

    /** @type {import('socks').SocksProxy} */
    const proxyConfig = {
        host: proxyHost,
        port: proxyPort,
        type: /** @type {4 | 5} */ (socksType),
        ...(parsedProxy.username ? { userId: decodeURIComponent(parsedProxy.username) } : {}),
        ...(parsedProxy.password ? { password: decodeURIComponent(parsedProxy.password) } : {}),
    };

    // downstream-limit(protocol): disable the `socks` package's 30s default timer using Node's max 32-bit timer integer so user AbortSignal owns cancellation
    const MAX_INT32_TIMER_MS = 2_147_483_647;
    const client = new SocksClient({
        proxy: proxyConfig,
        command: 'connect',
        destination: {
            host: destinationHost,
            port: targetPort,
        },
        timeout: MAX_INT32_TIMER_MS,
    });

    return await new Promise((resolve, reject) => {
        let settled = false;

        const cleanup = () => {
            client.removeListener('established', onEstablished);
            client.removeListener('error', onError);
            if (signal) signal.removeEventListener('abort', onAbort);
        };

        const onAbort = () => {
            if (settled) return;
            settled = true;
            cleanup();
            try { /** @type {any} */ (client).socket?.destroy(); } catch { /* ignore */ }
            reject(createFetchAbortError(signal?.reason));
        };

        const onError = (error) => {
            if (settled) return;
            settled = true;
            cleanup();
            try { /** @type {any} */ (client).socket?.destroy(); } catch { /* ignore */ }
            if (signal?.aborted) {
                reject(createFetchAbortError(signal.reason));
                return;
            }
            const safe = redactError(error);
            reject(Object.assign(
                new Error(`SOCKS proxy connection failed (${sanitizedProxy}): ${safe?.message || safe}`),
                { code: error?.code, cause: safe },
            ));
        };

        const onEstablished = (info) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (signal?.aborted) {
                try { info.socket.destroy(); } catch { /* ignore */ }
                reject(createFetchAbortError(signal.reason));
                return;
            }
            const recvBuf = /** @type {any} */ (client).receiveBuffer;
            info.socket.pause();
            if (recvBuf && typeof recvBuf.length === 'number' && recvBuf.length > 0 && typeof recvBuf.get === 'function') {
                const excessData = recvBuf.get(recvBuf.length);
                if (excessData && excessData.length > 0) {
                    info.socket.unshift(excessData);
                }
            }
            resolve(info.socket);
        };

        client.once('established', onEstablished);
        client.once('error', onError);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        try {
            client.connect();
        } catch (err) {
            onError(err);
        }
    });
}

function checkPrivatePolicyIp(policy, ip, contextHost = '') {
    if (!policy) return;
    if (!isPrivateIpAddress(ip)) return;
    if (policy.isAddressAllowed(ip)) {
        if (policy.logAllowed) {
            console.info(color.green(PRIVATE_FILTER_LOG_HEADER), 'Allowed request to private IP address:', color.blue(ip));
        }
        return;
    }
    const suffix = contextHost ? ` (${contextHost})` : '';
    const msg = `Blocked request to private IP address: ${ip}${suffix}. To allow it, add the address or its range to privateAddressWhitelist.allowedRanges in config.yaml.`;
    if (policy.logBlocked) {
        console.error(color.red(PRIVATE_FILTER_LOG_HEADER), msg);
    }
    throw new Error(msg);
}

/**
 * Resolve `hostname` via DNS and enforce the active `PrivateRequestFilter`
 * policy (`'default'` or `'untrusted'`). Returns pinned `{ address, family }`
 * records so subsequent socket creation cannot suffer DNS rebinding TOCTOU.
 *
 * @param {string} hostname
 * @param {'default' | 'untrusted'} trustPolicy
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<Array<{ address: string, family: 4 | 6 }>>}
 */
async function resolveAndCheckDirectHost(hostname, trustPolicy, signal) {
    if (signal?.aborted) {
        throw createFetchAbortError(signal.reason);
    }
    const policy = getActivePrivateFilterPolicy(trustPolicy);
    const literalFamily = net.isIP(hostname);
    const checkIp = (ip) => checkPrivatePolicyIp(policy, ip);

    if (literalFamily === 4 || literalFamily === 6) {
        checkIp(hostname);
        return [{ address: hostname, family: literalFamily }];
    }

    if (policy && isLoopbackHost(hostname)) {
        const cleanLower = hostname.replace(/\.+$/, '').toLowerCase();
        const syntheticIp = (cleanLower === 'ip6-localhost' || cleanLower === 'ip6-loopback')
            ? '::1'
            : '127.0.0.1';
        checkIp(syntheticIp);
    }

    let records = [];
    try {
        records = await dns.promises.lookup(hostname, { all: true });
    } catch (dnsErr) {
        if (!policy) {
            throw dnsErr;
        }
        records = [];
    }

    if (signal?.aborted) {
        throw createFetchAbortError(signal.reason);
    }

    if (!Array.isArray(records) || records.length === 0) {
        if (policy && !policy.allowUnresolvedHosts) {
            const msg = `Unable to resolve host: ${hostname}. Set privateAddressWhitelist.allowUnresolvedHosts to true to bypass this check.`;
            console.error(color.red(PRIVATE_FILTER_LOG_HEADER), msg);
            throw new Error(msg);
        }
        return [];
    }

    for (const entry of records) {
        checkIp(entry.address);
    }

    return records.map(entry => ({
        address: entry.address,
        family: /** @type {4 | 6} */ (entry.family === 6 ? 6 : 4),
    }));
}

/**
 * Dial an HTTPS request via a `GuardedHttpAgent` (from `src/net/outbound-guard.js`)
 * while passing `ALPNProtocols` so guarded HTTPS calls negotiate HTTP/2 natively.
 *
 * @param {any} guardedAgent
 * @param {URL} url
 * @param {readonly string[]} alpnProtocols
 * @param {AbortSignal | null | undefined} signal
 */
async function dialViaGuardedAgent(guardedAgent, url, alpnProtocols, signal) {
    if (signal?.aborted) {
        throw createFetchAbortError(signal.reason);
    }
    const hostname = stripBrackets(url.hostname);
    const port = Number(url.port) || 443;
    const path = `${url.pathname || '/'}${url.search || ''}`;

    const reqHeaders = new Map([['host', url.host]]);
    const reqStub = Object.assign(new EventEmitter(), {
        path,
        destroyed: false,
        aborted: false,
        getHeader(name) {
            return reqHeaders.get(String(name || '').toLowerCase());
        },
        setHeader(name, val) {
            reqHeaders.set(String(name || '').toLowerCase(), val);
        },
        destroy() {
            this.destroyed = true;
            this.emit('close');
        },
    });

    const onAbort = () => {
        reqStub.aborted = true;
        reqStub.destroyed = true;
        reqStub.emit('abort');
        reqStub.emit('close');
    };
    if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
        const produced = await guardedAgent.connect(reqStub, {
            host: hostname,
            hostname,
            port,
            path,
            secureEndpoint: true,
            ...(alpnProtocols?.length ? { ALPNProtocols: [...alpnProtocols] } : {}),
        });

        const tlsSocket = await waitForTlsHandshake(/** @type {import('node:tls').TLSSocket} */ (produced), signal);
        return {
            kind: /** @type {const} */ ('socket'),
            protocol: /** @type {'h2' | 'http/1.1'} */ (tlsSocket.alpnProtocol === 'h2' ? 'h2' : 'http/1.1'),
            socket: tlsSocket,
        };
    } catch (err) {
        if (signal?.aborted) {
            throw createFetchAbortError(signal.reason);
        }
        throw err;
    } finally {
        if (signal) {
            signal.removeEventListener('abort', onAbort);
        }
    }
}

/**
 * Unified protocol-agnostic outbound dialer.
 *
 * Resolves proxy routing (explicit per-request proxy > global/system/PAC proxy > direct),
 * enforces SSRF private-address policy (`'default'` or `'untrusted'`) with DNS pinning,
 * establishes proxy tunnels (`HTTP/HTTPS CONNECT` or `SOCKS4/4a/5/5h`), and runs a single
 * TLS handshake with ALPN `['h2', 'http/1.1']` to select HTTP/2 or HTTP/1.1 with zero retries.
 *
 * @param {URL} url
 * @param {object} [options]
 * @param {AbortSignal | null} [options.signal]
 * @param {string} [options.proxyUrl]
 * @param {'default' | 'untrusted'} [options.trustPolicy]
 * @param {any} [options.agent]
 * @param {readonly string[]} [options.alpnProtocols]
 * @param {string | Buffer | Array<string | Buffer>} [options.ca]
 * @param {boolean} [options.rejectUnauthorized]
 * @returns {Promise<
 *   | { kind: 'socket', protocol: 'h2' | 'http/1.1', socket: import('node:net').Socket | import('node:tls').TLSSocket }
 *   | { kind: 'http-forward-proxy', protocol: 'http/1.1', proxyUrl: string }
 *   | { kind: 'custom-agent', protocol: 'http/1.1', agent: import('node:http').Agent }
 * >}
 */
export async function dialOutbound(url, {
    signal = null,
    proxyUrl = '',
    trustPolicy = 'default',
    agent = undefined,
    alpnProtocols = DEFAULT_ALPN_PROTOCOLS,
    ca = undefined,
    rejectUnauthorized = true,
} = {}) {
    if (signal?.aborted) {
        throw createFetchAbortError(signal.reason);
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new TypeError(`Unsupported URL protocol: ${url.protocol}`);
    }

    let effectiveTrustPolicy = trustPolicy;
    let explicitProxyUrl = proxyUrl ? parseAndValidateRequestProxyUrl(proxyUrl) : '';
    const bypassGlobalProxy = agent === false;
    /** @type {((targetUrl: string) => boolean | Promise<boolean>) | null} */
    let shouldBypassExplicitProxy = null;

    if (agent !== undefined && agent !== null && agent !== false) {
        const descriptor = getNetAgentDescriptor(agent);
        if (!descriptor) {
            return {
                kind: 'custom-agent',
                protocol: 'http/1.1',
                agent,
            };
        }
        if (descriptor.kind === 'guarded' && descriptor.guardedAgent) {
            if (url.protocol !== 'https:') {
                return {
                    kind: 'custom-agent',
                    protocol: 'http/1.1',
                    agent: descriptor.guardedAgent,
                };
            }
            return dialViaGuardedAgent(descriptor.guardedAgent, url, alpnProtocols, signal);
        }
        if (descriptor.trustPolicy) {
            effectiveTrustPolicy = descriptor.trustPolicy;
        }
        if (!explicitProxyUrl && descriptor.proxyUrl) {
            explicitProxyUrl = parseAndValidateRequestProxyUrl(descriptor.proxyUrl);
        }
        if (typeof descriptor.shouldBypassProxyForTarget === 'function') {
            shouldBypassExplicitProxy = descriptor.shouldBypassProxyForTarget;
        }
    }

    const isHttps = url.protocol === 'https:';
    const hostname = stripBrackets(url.hostname);
    if (!hostname) {
        throw new TypeError(`Invalid URL: missing hostname in ${url.href}`);
    }
    const port = Number(url.port) || (isHttps ? 443 : 80);

    // Enforce untrusted literal loopback / disallowed private-IP / wildcard-DNS
    // protection BEFORE delegating to any explicit or global proxy so cross-host
    // untrusted fetches cannot use a local proxy to reach loopback or private services.
    let forceDirectForUntrusted = bypassGlobalProxy && !explicitProxyUrl;
    /** @type {Array<{ address: string, family: 4 | 6 }>} */
    let untrustedPinnedRecords = [];
    let untrustedPolicy = null;
    let untrustedDnsUnresolved = false;
    if (effectiveTrustPolicy === 'untrusted') {
        if (shouldBypassExplicitProxy) {
            if (await shouldBypassExplicitProxy(url.href)) {
                forceDirectForUntrusted = true;
            }
        } else {
            untrustedPolicy = getActivePrivateFilterPolicy('untrusted');
            if (untrustedPolicy) {
                if (isLoopbackHost(hostname)) {
                    forceDirectForUntrusted = true;
                } else if (net.isIP(hostname) && !untrustedPolicy.isAddressAllowed(hostname)) {
                    forceDirectForUntrusted = true;
                } else if (!net.isIP(hostname)) {
                    let preflightRecords = [];
                    let lookupFailed = false;
                    try {
                        preflightRecords = await dns.promises.lookup(hostname, { all: true });
                    } catch {
                        lookupFailed = true;
                    }
                    if (lookupFailed || !Array.isArray(preflightRecords) || preflightRecords.length === 0) {
                        untrustedDnsUnresolved = true;
                    } else {
                        for (const entry of preflightRecords) {
                            checkPrivatePolicyIp(untrustedPolicy, entry.address, hostname);
                        }
                        untrustedPinnedRecords = preflightRecords.map(entry => ({
                            address: entry.address,
                            family: /** @type {4 | 6} */ (entry.family === 6 ? 6 : 4),
                        }));
                    }
                }
            }
        }
    } else if (!forceDirectForUntrusted) {
        // Global private filter also rejects literal loopback names even when a global proxy is active
        // (matches `checkPrivateRequestUrl` in `src/private-request-filter.js`).
        const defaultPolicy = getActivePrivateFilterPolicy('default');
        if (!explicitProxyUrl && defaultPolicy && isLoopbackHost(hostname) && !net.isIP(hostname)) {
            forceDirectForUntrusted = true;
        }
    }

    let resolvedProxyUrl = '';
    if (!forceDirectForUntrusted) {
        if (explicitProxyUrl) {
            resolvedProxyUrl = explicitProxyUrl;
        } else if (!bypassGlobalProxy) {
            resolvedProxyUrl = await resolveConcreteProxyForUrl(url.href);
        }
    }

    if (!resolvedProxyUrl && untrustedDnsUnresolved && untrustedPolicy && !untrustedPolicy.allowUnresolvedHosts) {
        const msg = `Unable to resolve host: ${hostname}. Set privateAddressWhitelist.allowUnresolvedHosts to true to bypass this check.`;
        console.error(color.red(PRIVATE_FILTER_LOG_HEADER), msg);
        throw new Error(msg);
    }

    if (signal?.aborted) {
        throw createFetchAbortError(signal.reason);
    }

    if (resolvedProxyUrl) {
        if (!validateSupportedProxyUrl(resolvedProxyUrl)) {
            throw new Error(`Invalid proxy URL: ${sanitizeUrl(resolvedProxyUrl)}`);
        }
        const parsedProxy = new URL(resolvedProxyUrl);
        const proxyScheme = parsedProxy.protocol.replace(/:$/, '').toLowerCase();

        // Pin CONNECT / SOCKS tunnel target to the verified public IP when an
        // untrusted SSRF policy resolved `hostname` locally, eliminating the
        // second-lookup DNS rebinding window at the proxy while keeping TLS SNI
        // and certificate verification bound to `hostname`.
        const proxyDialTargetHost = (isHttps && untrustedPinnedRecords.length > 0)
            ? (proxyScheme === 'socks4'
                ? (untrustedPinnedRecords.find(r => r.family === 4)?.address || hostname)
                : untrustedPinnedRecords[0].address)
            : hostname;

        if (!isHttps && (proxyScheme === 'http' || proxyScheme === 'https')) {
            return {
                kind: 'http-forward-proxy',
                protocol: 'http/1.1',
                proxyUrl: resolvedProxyUrl,
            };
        }

        let tunnelSocket;
        if (proxyScheme.startsWith('socks')) {
            tunnelSocket = await dialSocksTunnel({
                proxyUrl: resolvedProxyUrl,
                targetHostname: proxyDialTargetHost,
                targetPort: port,
                trustPolicy: effectiveTrustPolicy,
                signal,
            });
        } else if (proxyScheme === 'http' || proxyScheme === 'https') {
            tunnelSocket = await dialHttpConnectTunnel({
                proxyUrl: resolvedProxyUrl,
                targetHostname: proxyDialTargetHost,
                targetPort: port,
                signal,
            });
        } else {
            throw new Error(`Unsupported proxy protocol: ${parsedProxy.protocol}`);
        }

        if (!isHttps) {
            return {
                kind: 'socket',
                protocol: 'http/1.1',
                socket: tunnelSocket,
            };
        }

        try {
            const tlsSocket = await waitForTlsHandshake(tls.connect({
                socket: tunnelSocket,
                servername: net.isIP(hostname) ? undefined : hostname,
                checkServerIdentity: (_host, cert) => tls.checkServerIdentity(hostname, cert),
                rejectUnauthorized,
                ...(ca ? { ca } : {}),
                ...(alpnProtocols?.length ? { ALPNProtocols: [...alpnProtocols] } : {}),
            }), signal);

            return {
                kind: 'socket',
                protocol: tlsSocket.alpnProtocol === 'h2' ? 'h2' : 'http/1.1',
                socket: tlsSocket,
            };
        } catch (err) {
            try { tunnelSocket.destroy(); } catch { /* ignore */ }
            throw err;
        }
    }

    // Direct connection path: validate DNS against active SSRF policy and pin resolved IPs.
    const pinnedAnswers = untrustedPinnedRecords.length > 0
        ? untrustedPinnedRecords
        : await resolveAndCheckDirectHost(hostname, effectiveTrustPolicy, signal);

    /** @type {import('node:net').NetConnectOpts} */
    let connectTarget;
    if (pinnedAnswers.length > 1) {
        connectTarget = {
            host: hostname,
            port,
            autoSelectFamily: true,
            lookup: (_host, opts, callback) => {
                if (typeof opts === 'function') {
                    opts(null, pinnedAnswers[0].address, pinnedAnswers[0].family);
                    return;
                }
                if (opts?.all) {
                    callback(null, pinnedAnswers.map(entry => ({ ...entry })));
                    return;
                }
                callback(null, pinnedAnswers[0].address, pinnedAnswers[0].family);
            },
        };
    } else if (pinnedAnswers.length === 1) {
        connectTarget = {
            host: pinnedAnswers[0].address,
            port,
            family: pinnedAnswers[0].family,
        };
    } else {
        const fallbackPolicy = getActivePrivateFilterPolicy(effectiveTrustPolicy);
        connectTarget = {
            host: hostname,
            port,
            ...(fallbackPolicy ? {
                lookup: (lookupHost, opts, callback) => {
                    const cb = typeof opts === 'function' ? opts : callback;
                    const lookupOpts = typeof opts === 'function' ? {} : (opts || {});
                    dns.lookup(lookupHost, { ...lookupOpts, all: true }, (err, addresses) => {
                        if (err) {
                            cb(err);
                            return;
                        }
                        const list = Array.isArray(addresses) ? addresses : [];
                        try {
                            for (const item of list) {
                                if (item?.address) {
                                    checkPrivatePolicyIp(fallbackPolicy, item.address, lookupHost);
                                }
                            }
                        } catch (policyErr) {
                            cb(/** @type {NodeJS.ErrnoException} */ (policyErr));
                            return;
                        }
                        if (lookupOpts.all) {
                            cb(null, list);
                        } else if (list.length > 0) {
                            cb(null, list[0].address, list[0].family);
                        } else {
                            cb(Object.assign(new Error(`queryA ENODATA ${lookupHost}`), { code: 'ENODATA' }));
                        }
                    });
                },
            } : {}),
        };
    }

    if (!isHttps) {
        const tcpSocket = await waitForTcpConnect(net.connect(connectTarget), signal);
        return {
            kind: 'socket',
            protocol: 'http/1.1',
            socket: tcpSocket,
        };
    }

    const isLiteralIp = Boolean(net.isIP(hostname));
    const tlsSocket = await waitForTlsHandshake(tls.connect({
        ...connectTarget,
        servername: isLiteralIp ? undefined : hostname,
        ...(!isLiteralIp ? { checkServerIdentity: (_host, cert) => tls.checkServerIdentity(hostname, cert) } : {}),
        rejectUnauthorized,
        ...(ca ? { ca } : {}),
        ...(alpnProtocols?.length ? { ALPNProtocols: [...alpnProtocols] } : {}),
    }), signal);

    return {
        kind: 'socket',
        protocol: tlsSocket.alpnProtocol === 'h2' ? 'h2' : 'http/1.1',
        socket: tlsSocket,
    };
}
