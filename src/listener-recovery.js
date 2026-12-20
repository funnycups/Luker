import net from 'node:net';

const TCP_PORT_MIN = 1;
// downstream-limit(protocol): RFC 9293 TCP 16-bit unsigned port field ceiling is 65535
const TCP_PORT_MAX = 65535;

/**
 * Maps wildcard bind addresses (`0.0.0.0`, `::`, empty) to local loopback
 * addresses so TCP health probes target the local host interface.
 *
 * @param {string} host
 * @returns {string}
 */
function normalizeProbeHost(host) {
    const clean = String(host || '').trim().replace(/^\[|\]$/g, '');
    if (!clean || clean === '0.0.0.0') {
        return '127.0.0.1';
    }
    if (clean === '::') {
        return '::1';
    }
    return clean;
}

/**
 * Probes whether a local TCP listener is accepting connections.
 *
 * @param {{ host: string, port: number }} target
 * @returns {Promise<boolean>}
 */
export function isTcpListenerReachable({ host, port }) {
    const targetPort = Number(port);
    if (!Number.isInteger(targetPort) || targetPort < TCP_PORT_MIN || targetPort > TCP_PORT_MAX) {
        return Promise.resolve(false);
    }
    const probeHost = normalizeProbeHost(host);
    return new Promise((resolve) => {
        let settled = false;
        const finish = (reachable) => {
            if (settled) {
                return;
            }
            settled = true;
            socket.destroy();
            resolve(reachable);
        };
        const socket = net.connect({ host: probeHost, port: targetPort });
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
    });
}

/**
 * Closes a defunct kernel socket handle and re-listens on the exact same
 * `http.Server` / `https.Server` instance so Express handlers and WebSocket
 * `'upgrade'` listeners survive intact.
 *
 * @param {{
 *   server: import('node:http').Server | import('node:https').Server,
 *   host: string,
 *   port: number,
 *   ipv6Only?: boolean,
 * }} binding
 * @returns {Promise<void>}
 */
async function rebindServerInPlace({ server, host, port, ipv6Only = true }) {
    if (server.listening) {
        try {
            if (typeof server.closeAllConnections === 'function') {
                server.closeAllConnections();
            }
            // Detach the defunct listening handle synchronously without waiting
            // on `server.close(cb)`, because `close(cb)` blocks until
            // `server._connections === 0` and `closeAllConnections()` does not
            // tear down detached WebSocket `upgrade` sockets that may still be
            // draining their `ENOTCONN` close tick.
            server.close();
        } catch {
            // Listening handle was already detached.
        }
    }

    await new Promise((resolve, reject) => {
        const onError = (err) => {
            server.removeListener('listening', onListening);
            const detail = err instanceof Error ? err.message : String(err);
            reject(new Error(`[listener-recovery] Failed to rebind listener on ${host}:${port}: ${detail}`, { cause: err }));
        };
        const onListening = () => {
            server.removeListener('error', onError);
            resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        try {
            server.listen({ host, port, ipv6Only });
        } catch (err) {
            server.removeListener('error', onError);
            server.removeListener('listening', onListening);
            const detail = err instanceof Error ? err.message : String(err);
            reject(new Error(`[listener-recovery] Failed to rebind listener on ${host}:${port}: ${detail}`, { cause: err }));
        }
    });
}

/**
 * Tracks bound HTTP/HTTPS servers and rebinds any whose underlying kernel
 * socket became defunct (e.g. after iOS `pid_shutdown_sockets` on suspend)
 * without replacing the `Server` instance or losing attached `upgrade` hooks.
 */
export function createListenerRecovery() {
    /**
     * @type {Array<{
     *   server: import('node:http').Server | import('node:https').Server,
     *   host: string,
     *   port: number,
     *   ipv6Only: boolean,
     * }>}
     */
    const bindings = [];
    /** @type {Promise<{ checked: number, rebound: number }> | null} */
    let inFlight = null;

    /**
     * @param {{
     *   server: import('node:http').Server | import('node:https').Server,
     *   host: string,
     *   port: number,
     *   ipv6Only?: boolean,
     * }} binding
     */
    function register(binding) {
        const port = Number(binding?.port);
        if (!binding?.server || typeof binding.host !== 'string' || !Number.isInteger(port) || port < TCP_PORT_MIN || port > TCP_PORT_MAX) {
            throw new TypeError(`[listener-recovery] Invalid server binding registration: host=${String(binding?.host)} port=${String(binding?.port)}`);
        }
        const existing = bindings.find(item => item.server === binding.server);
        if (existing) {
            existing.host = binding.host;
            existing.port = port;
            existing.ipv6Only = binding.ipv6Only !== false;
            return;
        }
        bindings.push({
            server: binding.server,
            host: binding.host,
            port,
            ipv6Only: binding.ipv6Only !== false,
        });
    }

    function ensureListening() {
        if (inFlight) {
            return inFlight;
        }
        inFlight = (async () => {
            let checked = 0;
            let rebound = 0;
            for (const entry of bindings) {
                checked += 1;
                const reachable = await isTcpListenerReachable({
                    host: entry.host,
                    port: entry.port,
                });
                if (reachable) {
                    continue;
                }
                await rebindServerInPlace(entry);
                rebound += 1;
                console.info(`[listener-recovery] Rebound defunct listener on ${entry.host}:${entry.port}`);
            }
            return { checked, rebound };
        })().finally(() => {
            inFlight = null;
        });
        return inFlight;
    }

    return {
        register,
        ensureListening,
    };
}

/**
 * Listens on a host-provided wakeup stream or file descriptor for `"resume"`
 * notifications and coalesces concurrent recovery runs.
 *
 * @param {object} [options]
 * @param {number} [options.wakeupFd]
 * @param {NodeJS.ReadableStream | null} [options.stream]
 * @param {() => Promise<unknown>} options.onResume
 * @returns {{ dispose: () => void, readonly active: boolean }}
 */
export function installHostWakeupListener(options = {}) {
    const {
        wakeupFd = globalThis.process?.__lukerHostWakeupFd,
        stream = null,
        onResume,
    } = options;

    if (typeof onResume !== 'function') {
        throw new TypeError('[listener-recovery] installHostWakeupListener requires an onResume callback');
    }

    /** @type {net.Socket | null} */
    let ownedSocket = null;
    /** @type {NodeJS.ReadableStream | null} */
    let source = stream || null;

    if (!source && Number.isInteger(wakeupFd) && wakeupFd >= 0) {
        ownedSocket = new net.Socket({
            fd: wakeupFd,
            readable: true,
            writable: false,
        });
        ownedSocket.unref();
        source = ownedSocket;
    }

    if (!source) {
        return {
            get active() {
                return false;
            },
            dispose() {},
        };
    }

    let disposed = false;
    let buffer = '';
    let running = false;
    let rerunPending = false;

    const triggerResume = () => {
        if (disposed) {
            return;
        }
        if (running) {
            rerunPending = true;
            return;
        }
        running = true;
        void (async () => {
            do {
                rerunPending = false;
                try {
                    await onResume();
                } catch (err) {
                    console.error('[listener-recovery] Host wakeup recovery failed:', err);
                }
            } while (rerunPending && !disposed);
            running = false;
        })();
    };

    const onData = (chunk) => {
        if (disposed) {
            return;
        }
        buffer += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        let newlineIndex = buffer.indexOf('\n');
        while (newlineIndex !== -1) {
            const line = buffer.slice(0, newlineIndex).trim();
            buffer = buffer.slice(newlineIndex + 1);
            if (line === 'resume') {
                triggerResume();
            }
            newlineIndex = buffer.indexOf('\n');
        }
    };

    const onError = (err) => {
        if (!disposed) {
            console.error('[listener-recovery] Host wakeup stream error:', err);
        }
    };

    source.on('data', onData);
    source.on('error', onError);

    return {
        get active() {
            return !disposed;
        },
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            rerunPending = false;
            source.off('data', onData);
            source.off('error', onError);
            if (ownedSocket) {
                ownedSocket.destroy();
            }
        },
    };
}
