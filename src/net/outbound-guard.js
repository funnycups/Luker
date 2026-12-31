import { lookup } from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import { Agent } from 'agent-base';
import { proxies } from 'proxy-agent';
import { isPrivateIpAddress } from '../private-request-filter.js';
import { evaluateProxyUrlForTarget, resolveProxyForUrl, validateSupportedProxyUrl } from '../request-proxy.js';
import { redactError, redactText, sanitizeUrl } from '../util/redact.js';
import { attachNetAgentDescriptor } from './agent-descriptor.js';

function defaultCreateError(code, message) {
    return Object.assign(new Error(message), { code });
}

function normalizeHostname(hostname) {
    if (typeof hostname !== 'string') return '';
    return hostname.replace(/\.+$/, '').replace(/^\[|\]$/g, '');
}

function isProhibitedHostname(hostname) {
    const lower = hostname.toLowerCase();
    return lower === 'localhost'
        || lower.endsWith('.localhost')
        || lower === 'ip6-localhost'
        || lower === 'ip6-loopback';
}

function isProhibitedLiteralTarget(hostname) {
    if (isProhibitedHostname(hostname)) return true;
    if (net.isIP(hostname)) return isProhibitedAddress(hostname);
    if (hostname.includes(':')) return isProhibitedAddress(hostname);
    try {
        const canonical = normalizeHostname(new URL(`http://${hostname}`).hostname);
        if (canonical && (isProhibitedHostname(canonical) || (net.isIP(canonical) && isProhibitedAddress(canonical)))) {
            return true;
        }
    } catch {
        // Non-URL-parseable raw host falls through to normal validation.
    }
    return false;
}

/**
 * Determine whether an IP address string is invalid or falls into a prohibited range.
 *
 * @param {string} address
 * @returns {boolean}
 */
export function isProhibitedAddress(address) {
    if (typeof address !== 'string' || !address) return true;
    if (address.includes('%')) return true;
    // Reject IPv6 forms carrying dotted IPv4 syntax outside canonical ::ffff:<ipv4>
    // or well-known NAT64 64:ff9b::<ipv4> forms so ambiguous embeddings fail closed.
    if (address.includes(':') && address.includes('.') && !/^(?:::ffff:|64:ff9b::)[^:]+$/i.test(address)) {
        return true;
    }
    if (!net.isIP(address)) return true;
    return isPrivateIpAddress(address);
}

async function defaultResolveAll(hostname) {
    return (await lookup(hostname, { all: true }))
        .map(({ address, family }) => ({ address, family }));
}

async function resolveHostAnswers(rawHostname, { resolveAll, allowPrivate, checkActive, createError }) {
    const hostname = normalizeHostname(rawHostname);
    if (!hostname || /\s/.test(hostname)) {
        throw createError('DNS_ERROR', 'Hostname has no valid address');
    }
    const literalFamily = net.isIP(hostname);
    if (!allowPrivate && (isProhibitedHostname(hostname) || (literalFamily && isProhibitedAddress(hostname)))) {
        throw createError('PRIVATE_ADDRESS', 'Outbound connection to a prohibited address is not permitted');
    }
    const answers = literalFamily
        ? [{ address: hostname, family: literalFamily }]
        : await resolveAll(hostname);
    checkActive?.();
    if (!Array.isArray(answers) || !answers.length || answers.some(answer => (
        !answer
        || typeof answer.address !== 'string'
        || !net.isIP(answer.address)
        || net.isIP(answer.address) !== answer.family
    ))) {
        throw createError('DNS_ERROR', 'Hostname has no valid address');
    }
    return { hostname, literalFamily, answers };
}

/**
 * Resolve a hostname and validate that all returned IP answers are permitted.
 *
 * @param {string} hostname
 * @param {object} [options]
 * @param {(host: string) => Promise<Array<{ address: string, family: 4 | 6 }>>} [options.resolveAll]
 * @param {boolean} [options.allowPrivate]
 * @returns {Promise<Array<{ address: string, family: 4 | 6 }>>}
 */
export async function resolveAndValidatePublicHost(hostname, {
    resolveAll = defaultResolveAll,
    allowPrivate = false,
} = {}) {
    const { answers } = await resolveHostAnswers(hostname, {
        resolveAll,
        allowPrivate,
        createError: defaultCreateError,
    });
    if (!allowPrivate && answers.some(answer => isProhibitedAddress(answer.address))) {
        throw defaultCreateError('PRIVATE_ADDRESS', 'Outbound connection to a prohibited address is not permitted');
    }
    return answers;
}

class GuardedHttpAgent extends Agent {
    constructor(secure, { allowPrivate, resolveAll, resolveProxy, ca, onValidatedDial, createError }) {
        super({ keepAlive: false });
        this.secure = secure;
        this.protocol = secure ? 'https:' : 'http:';
        this.defaultPort = secure ? 443 : 80;
        this.disposed = false;
        this.pendingConnections = new Set();
        this.ownedSockets = new Set();
        this.allowPrivate = allowPrivate;
        this.resolveAll = resolveAll;
        this.resolveProxy = resolveProxy;
        this.ca = ca;
        this.onValidatedDial = onValidatedDial;
        this.createError = createError;
        attachNetAgentDescriptor(this, {
            kind: 'guarded',
            guardedAgent: this,
        });
    }

    destroy() {
        this.disposed = true;
        for (const cancel of this.pendingConnections) cancel();
        for (const socket of this.ownedSockets) socket.destroy();
        super.destroy();
    }

    async connect(req, options) {
        const checkActive = () => {
            if (this.disposed) throw this.createError('AGENT_DESTROYED', 'Outbound transport has been destroyed');
            if (req.destroyed || req.aborted) throw this.createError('ABORT_ERR', 'Outbound request was aborted');
        };
        checkActive();
        let producedSocket;
        let rejectCancellation;
        const cancellation = new Promise((_resolve, reject) => {
            rejectCancellation = reject;
        });
        const cancel = () => {
            producedSocket?.destroy();
            rejectCancellation(this.createError(
                this.disposed ? 'AGENT_DESTROYED' : 'ABORT_ERR',
                'Outbound connection was canceled',
            ));
        };
        this.pendingConnections.add(cancel);
        req.once('abort', cancel);
        req.once('close', cancel);
        const activeConnection = this.connectActive(req, options, checkActive, socket => {
            producedSocket = socket;
        });
        activeConnection.catch(() => {});
        try {
            return await Promise.race([
                activeConnection,
                cancellation,
            ]);
        } finally {
            this.pendingConnections.delete(cancel);
            req.removeListener('abort', cancel);
            req.removeListener('close', cancel);
        }
    }

    async resolveProxyUrl(targetUrl) {
        if (typeof this.resolveProxy !== 'function') {
            return '';
        }
        const rawProxyUrl = String((await this.resolveProxy(targetUrl)) || '').trim();
        if (!rawProxyUrl) {
            return '';
        }
        try {
            return await evaluateProxyUrlForTarget(rawProxyUrl, targetUrl);
        } catch (error) {
            const sanitizedProxy = sanitizeUrl(rawProxyUrl);
            const wrapped = this.createError('PROXY_ERROR', error?.message || `Failed to resolve proxy: ${sanitizedProxy}`);
            wrapped.proxyUrl = sanitizedProxy;
            throw wrapped;
        }
    }

    async connectViaProxy(req, proxyUrl, { hostname, literalFamily, port, alpnProtocols, checkActive, onSocket }) {
        const sanitizedProxy = sanitizeUrl(proxyUrl);
        let parsedProxy;
        try {
            parsedProxy = new URL(proxyUrl);
        } catch {
            const error = this.createError('PROXY_ERROR', `Invalid proxy URL: ${sanitizedProxy}`);
            error.proxyUrl = sanitizedProxy;
            throw error;
        }
        const proxyProto = parsedProxy.protocol.replace(/:$/, '').toLowerCase();
        if (!Object.hasOwn(proxies, proxyProto) || proxyProto.startsWith('pac+')) {
            const error = this.createError('PROXY_ERROR', `Unsupported proxy protocol: ${parsedProxy.protocol}`);
            error.proxyUrl = sanitizedProxy;
            throw error;
        }
        if (!validateSupportedProxyUrl(proxyUrl)) {
            const error = this.createError('PROXY_ERROR', `Invalid proxy URL: ${sanitizedProxy}`);
            error.proxyUrl = sanitizedProxy;
            throw error;
        }

        const ProxyAgentCtor = await proxies[proxyProto][this.secure ? 1 : 0]();
        checkActive();

        // Pass original hostname (and unbracketed IPv6 literals, which HttpsProxyAgent
        // brackets in CONNECT headers while avoiding invalid IP-literal TLS SNI).
        // `src/request-proxy.js` wraps `proxies.http`/`proxies.https` with
        // `NormalizedHttpProxyAgent`, which normalizes `req.path` and proxy headers.
        const proxyAgent = new ProxyAgentCtor(proxyUrl, { keepAlive: false });
        const connectOpts = {
            host: hostname,
            port,
            secureEndpoint: this.secure,
            ...(this.secure ? {
                ca: this.ca,
                rejectUnauthorized: true,
                servername: literalFamily ? undefined : hostname,
                checkServerIdentity: (_hostname, cert) => tls.checkServerIdentity(hostname, cert),
                ...(Array.isArray(alpnProtocols) && alpnProtocols.length > 0 ? { ALPNProtocols: alpnProtocols } : {}),
            } : {}),
        };

        let socket;
        let proxyConnectRejectedStatus = null;
        const onProxyConnect = (res) => {
            if (res && Number(res.statusCode) !== 200) {
                proxyConnectRejectedStatus = Number(res.statusCode);
            }
        };
        req?.once?.('proxyConnect', onProxyConnect);
        try {
            socket = await proxyAgent.connect(req, connectOpts);
            if (this.secure && (proxyConnectRejectedStatus !== null || !(socket instanceof tls.TLSSocket))) {
                try { socket?.destroy?.(); } catch { /* ignore */ }
                const statusMsg = proxyConnectRejectedStatus !== null
                    ? `Proxy CONNECT rejected with HTTP ${proxyConnectRejectedStatus}: ${sanitizedProxy}`
                    : `Proxy failed to establish TLS tunnel: ${sanitizedProxy}`;
                throw this.createError('PROXY_ERROR', statusMsg);
            }
        } catch (error) {
            proxyAgent.destroy();
            if ((typeof Error.isError === 'function' && Error.isError(error)) || error instanceof Error) {
                const safeError = /** @type {Error & { proxyUrl?: string }} */ (redactError(error));
                safeError.proxyUrl = sanitizedProxy;
                throw safeError;
            }
            const wrapped = new Error(redactText(typeof error?.message === 'string' ? error.message : String(error)));
            if (typeof error?.code === 'string') wrapped.code = error.code;
            if (typeof error?.syscall === 'string') wrapped.syscall = error.syscall;
            if (typeof error?.errno === 'number') wrapped.errno = error.errno;
            if (typeof error?.address === 'string') wrapped.address = error.address;
            if (error?.port !== undefined) wrapped.port = error.port;
            if (typeof error?.hostname === 'string') wrapped.hostname = error.hostname;
            wrapped.proxyUrl = sanitizedProxy;
            throw wrapped;
        } finally {
            req?.removeListener?.('proxyConnect', onProxyConnect);
        }

        this.ownedSockets.add(socket);
        onSocket(socket);
        socket.once('close', () => {
            this.ownedSockets.delete(socket);
            proxyAgent.destroy();
        });
        try {
            checkActive();
        } catch (error) {
            socket.destroy();
            proxyAgent.destroy();
            throw error;
        }
        return socket;
    }

    async connectActive(req, options, checkActive, onSocket) {
        const isDynamicPolicy = typeof this.allowPrivate === 'function';
        const initialPermission = isDynamicPolicy ? await this.allowPrivate() : Boolean(this.allowPrivate);
        checkActive();

        const rawHost = options.host ?? options.hostname;
        const hostname = normalizeHostname(rawHost);
        if (!hostname || /\s/.test(hostname)) {
            throw this.createError('DNS_ERROR', 'Hostname has no valid address');
        }
        const literalFamily = net.isIP(hostname);
        const isLiteralProhibited = isProhibitedLiteralTarget(hostname);
        const rawPort = options.port;
        const port = (rawPort === undefined || rawPort === null || rawPort === '')
            ? this.defaultPort
            : Number(rawPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw this.createError('INVALID_PORT', 'Outbound target port is out of range');
        }
        if (!initialPermission && isLiteralProhibited) {
            throw this.createError('PRIVATE_ADDRESS', 'Outbound connection to a prohibited address is not permitted');
        }

        const formattedHost = (literalFamily === 6 || (!literalFamily && hostname.includes(':')))
            ? `[${hostname}]`
            : hostname;
        const portSuffix = Number.isFinite(port) && port !== this.defaultPort ? `:${port}` : '';
        const reqPath = typeof req.path === 'string' && req.path.startsWith('/') ? req.path : '/';
        const targetUrl = `${this.protocol}//${formattedHost}${portSuffix}${reqPath}`;

        const proxyUrl = await this.resolveProxyUrl(targetUrl);
        checkActive();
        if (proxyUrl) {
            if (isDynamicPolicy) {
                const permitted = await this.allowPrivate();
                checkActive();
                if (!permitted && isLiteralProhibited) {
                    throw this.createError('PRIVATE_ADDRESS', 'Outbound connection to a prohibited address is not permitted');
                }
            }
            return this.connectViaProxy(req, proxyUrl, {
                hostname,
                literalFamily,
                port,
                alpnProtocols: options?.ALPNProtocols,
                checkActive,
                onSocket,
            });
        }

        const { answers } = await resolveHostAnswers(hostname, {
            resolveAll: this.resolveAll,
            allowPrivate: initialPermission,
            checkActive,
            createError: this.createError,
        });

        const containsPrivate = isProhibitedHostname(hostname) || answers.some(answer => isProhibitedAddress(answer.address));
        const permitted = isDynamicPolicy ? await this.allowPrivate() : initialPermission;
        checkActive();
        if (containsPrivate && !permitted) {
            throw this.createError('PRIVATE_ADDRESS', 'Outbound connection to a prohibited address is not permitted');
        }

        const { address, family } = answers[0];
        // A separate immutable observation cannot change the selected target.
        this.onValidatedDial?.(Object.freeze({ hostname, address, family, port }));
        checkActive();

        const pinnedAnswers = answers.map(entry => ({ address: entry.address, family: entry.family }));
        const target = pinnedAnswers.length > 1 ? {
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
        } : { host: address, port, family };
        const socket = this.secure ? tls.connect({
            ...target,
            ca: this.ca,
            rejectUnauthorized: true,
            servername: literalFamily ? undefined : hostname,
            checkServerIdentity: (_hostname, cert) => tls.checkServerIdentity(hostname, cert),
            ...(Array.isArray(options?.ALPNProtocols) && options.ALPNProtocols.length > 0
                ? { ALPNProtocols: options.ALPNProtocols }
                : {}),
        }) : net.connect(target);

        // Own the socket before agent-base's asynchronous registration, so
        // teardown cannot miss a socket in the connect-to-registration gap.
        this.ownedSockets.add(socket);
        onSocket(socket);
        socket.once('close', () => this.ownedSockets.delete(socket));
        try {
            checkActive();
        } catch (error) {
            socket.destroy();
            throw error;
        }
        return socket;
    }
}

/**
 * Build non-pooled HTTP and HTTPS agents that validate DNS answers, honor
 * configured outbound proxies, and pin the selected IP on direct connections.
 *
 * @param {object} [options]
 * @param {boolean | (() => Promise<boolean>)} [options.allowPrivate]
 * @param {(hostname: string) => Promise<Array<{ address: string, family: 4 | 6 }>>} [options.resolveAll]
 * @param {(url: string) => string | Promise<string>} [options.resolveProxy]
 * @param {string | Buffer} [options.ca]
 * @param {(observation: { hostname: string, address: string, family: 4 | 6, port: number }) => void} [options.onValidatedDial]
 * @param {(code: string, message: string) => Error} [options.createError]
 * @returns {{ httpAgent: Agent, httpsAgent: Agent, destroy: () => void }}
 */
export function createGuardedHttpAgents({
    allowPrivate = false,
    resolveAll = defaultResolveAll,
    resolveProxy = resolveProxyForUrl,
    ca,
    onValidatedDial,
    createError = defaultCreateError,
} = {}) {
    const config = { allowPrivate, resolveAll, resolveProxy, ca, onValidatedDial, createError };
    const httpAgent = new GuardedHttpAgent(false, config);
    const httpsAgent = new GuardedHttpAgent(true, config);
    return {
        httpAgent,
        httpsAgent,
        destroy: () => {
            httpAgent.destroy();
            httpsAgent.destroy();
        },
    };
}
