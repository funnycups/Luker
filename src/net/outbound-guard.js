import { resolve4, resolve6 } from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import { Agent } from 'agent-base';
import ipaddr from 'ipaddr.js';

const PROHIBITED_CIDRS = [
    '0.0.0.0/8',
    '10.0.0.0/8',
    '100.64.0.0/10',
    '127.0.0.0/8',
    '169.254.0.0/16',
    '172.16.0.0/12',
    '192.168.0.0/16',
    '224.0.0.0/4',
    '240.0.0.0/4',
    '255.255.255.255/32',
    '::/128',
    '::1/128',
    '::/96',
    '64:ff9b::/96',
    '64:ff9b:1::/48',
    '2002::/16',
    'fc00::/7',
    'fe80::/10',
    'ff00::/8',
].map(cidr => ipaddr.parseCIDR(cidr));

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

/**
 * Determine whether an IP address string is invalid or falls into a prohibited range.
 *
 * @param {string} address
 * @returns {boolean}
 */
export function isProhibitedAddress(address) {
    if (typeof address !== 'string' || !address) return true;
    if (address.includes('%')) return true;
    // Reject IPv6 forms carrying dotted IPv4 syntax outside canonical ::ffff:<ipv4> mapping
    // so non-standard embeddings fail closed before and after parser normalization.
    if (address.includes(':') && address.includes('.') && !/^::ffff:[^:]+$/i.test(address)) {
        return true;
    }
    if (!net.isIP(address)) return true;
    let parsed = ipaddr.parse(address);
    if (parsed.kind() === 'ipv6') {
        if (parsed.isIPv4MappedAddress()) {
            parsed = parsed.toIPv4Address();
        } else if (address.includes('.')) {
            return true;
        }
    }
    if (parsed.range() !== 'unicast') return true;
    return PROHIBITED_CIDRS.some(([range, bits]) => range.kind() === parsed.kind() && parsed.match(range, bits));
}

async function resolveFamily(hostname, resolve, family) {
    try {
        return (await resolve(hostname)).map(address => ({ address, family }));
    } catch (error) {
        // NXDOMAIN, SERVFAIL and timeouts must not be hidden by another family.
        if (error.code === 'ENODATA') return [];
        throw error;
    }
}

async function defaultResolveAll(hostname) {
    return (await Promise.all([
        resolveFamily(hostname, resolve4, 4),
        resolveFamily(hostname, resolve6, 6),
    ])).flat();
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
    constructor(secure, { allowPrivate, resolveAll, ca, onValidatedDial, createError }) {
        super({ keepAlive: false });
        this.secure = secure;
        this.protocol = secure ? 'https:' : 'http:';
        this.defaultPort = secure ? 443 : 80;
        this.disposed = false;
        this.pendingConnections = new Set();
        this.ownedSockets = new Set();
        this.allowPrivate = allowPrivate;
        this.resolveAll = resolveAll;
        this.ca = ca;
        this.onValidatedDial = onValidatedDial;
        this.createError = createError;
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
        try {
            return await Promise.race([
                this.connectActive(options, checkActive, socket => {
                    producedSocket = socket;
                }),
                cancellation,
            ]);
        } finally {
            this.pendingConnections.delete(cancel);
            req.removeListener('abort', cancel);
            req.removeListener('close', cancel);
        }
    }

    async connectActive(options, checkActive, onSocket) {
        const isDynamicPolicy = typeof this.allowPrivate === 'function';
        const initialPermission = isDynamicPolicy ? await this.allowPrivate() : Boolean(this.allowPrivate);
        checkActive();

        const { hostname, literalFamily, answers } = await resolveHostAnswers(options.host ?? options.hostname, {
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
        const port = Number(options.port ?? this.defaultPort);
        // A separate immutable observation cannot change the selected target.
        this.onValidatedDial?.(Object.freeze({ hostname, address, family, port }));
        checkActive();

        const target = { host: address, port, family };
        const socket = this.secure ? tls.connect({
            ...target,
            ca: this.ca,
            rejectUnauthorized: true,
            servername: literalFamily ? undefined : hostname,
            checkServerIdentity: (_hostname, cert) => tls.checkServerIdentity(hostname, cert),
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
 * Build non-pooled HTTP and HTTPS agents that validate DNS answers and pin the
 * selected IP at every connection boundary.
 *
 * @param {object} [options]
 * @param {boolean | (() => Promise<boolean>)} [options.allowPrivate]
 * @param {(hostname: string) => Promise<Array<{ address: string, family: 4 | 6 }>>} [options.resolveAll]
 * @param {string | Buffer} [options.ca]
 * @param {(observation: { hostname: string, address: string, family: 4 | 6, port: number }) => void} [options.onValidatedDial]
 * @param {(code: string, message: string) => Error} [options.createError]
 * @returns {{ httpAgent: Agent, httpsAgent: Agent, destroy: () => void }}
 */
export function createGuardedHttpAgents({
    allowPrivate = false,
    resolveAll = defaultResolveAll,
    ca,
    onValidatedDial,
    createError = defaultCreateError,
} = {}) {
    const config = { allowPrivate, resolveAll, ca, onValidatedDial, createError };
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
