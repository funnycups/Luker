import { afterEach, describe, expect, test } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import WebSocket from 'ws';

import {
    createListenerRecovery,
    installHostWakeupListener,
    isTcpListenerReachable,
} from '../src/listener-recovery.js';
import { createDeliveryServer } from '../src/ws-delivery.js';

describe('listener-recovery', () => {
    /** @type {import('http').Server[]} */
    const servers = [];
    /** @type {Set<import('net').Socket>} */
    const upgradedSockets = new Set();

    afterEach(async () => {
        for (const sock of upgradedSockets) {
            sock.destroy();
        }
        upgradedSockets.clear();
        while (servers.length > 0) {
            const srv = servers.pop();
            await new Promise((resolve) => {
                try {
                    if (!srv.listening) {
                        resolve();
                        return;
                    }
                    srv.closeAllConnections?.();
                    srv.close(() => resolve());
                } catch {
                    resolve();
                }
            });
        }
    });

    async function startTestServer() {
        let upgradeCount = 0;
        const server = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('alive');
        });
        server.on('upgrade', (_req, socket) => {
            upgradeCount += 1;
            upgradedSockets.add(socket);
            socket.on('error', () => {});
            socket.on('close', () => upgradedSockets.delete(socket));
            socket.write(
                'HTTP/1.1 101 Switching Protocols\r\n'
                + 'Upgrade: websocket\r\n'
                + 'Connection: Upgrade\r\n\r\n',
            );
        });
        servers.push(server);
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen({ host: '127.0.0.1', port: 0, ipv6Only: true }, resolve);
        });
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        return {
            server,
            port,
            getUpgradeCount: () => upgradeCount,
        };
    }

    test('leaves healthy listeners untouched without rebinding', async () => {
        const { server, port } = await startTestServer();
        const recovery = createListenerRecovery();
        recovery.register({ server, host: '127.0.0.1', port, ipv6Only: true });

        expect(await isTcpListenerReachable({ host: '127.0.0.1', port })).toBe(true);

        const result = await recovery.ensureListening();
        expect(result).toEqual({ checked: 1, rebound: 0 });

        const resp = await fetch(`http://127.0.0.1:${port}/`);
        expect(resp.status).toBe(200);
        expect(await resp.text()).toBe('alive');
    });

    test('rebinds closed/defunct listener in place while preserving HTTP and WebSocket upgrade handlers', async () => {
        const { server, port, getUpgradeCount } = await startTestServer();
        const recovery = createListenerRecovery();
        recovery.register({ server, host: '127.0.0.1', port, ipv6Only: true });

        // Open a live upgraded WebSocket before shutting down sockets so
        // recovery also exercises rebinding while an upgraded connection exists.
        const preSuspendClient = await new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1',
                port,
                headers: { Connection: 'Upgrade', Upgrade: 'websocket' },
            });
            req.on('upgrade', (_res, socket) => {
                socket.on('error', () => {});
                upgradedSockets.add(socket);
                resolve(socket);
            });
            req.on('error', reject);
            req.end();
        });
        expect(getUpgradeCount()).toBe(1);

        const expectedListeningBeforeProbe = process.platform === 'darwin';
        if (expectedListeningBeforeProbe) {
            // Exercise the exact XNU kernel syscall iOS runningboardd invokes
            // on suspended background apps: server.listening stays true in Node
            // while the underlying kernel socket transitions LISTEN -> CLOSED.
            execFileSync('python3', [
                '-c',
                `import ctypes, sys; libc = ctypes.CDLL('/usr/lib/system/libsystem_kernel.dylib', use_errno=True); rc = libc.pid_shutdown_sockets(${process.pid}, 2); sys.exit(0 if rc == 0 else 1)`,
            ]);
        } else {
            server.closeAllConnections?.();
            server.close();
        }
        expect(server.listening).toBe(expectedListeningBeforeProbe);

        expect(await isTcpListenerReachable({ host: '127.0.0.1', port })).toBe(false);

        const result = await recovery.ensureListening();
        expect(result).toEqual({ checked: 1, rebound: 1 });
        expect(await isTcpListenerReachable({ host: '127.0.0.1', port })).toBe(true);
        preSuspendClient.destroy();

        const resp = await fetch(`http://127.0.0.1:${port}/`);
        expect(resp.status).toBe(200);
        expect(await resp.text()).toBe('alive');

        await new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1',
                port,
                headers: { Connection: 'Upgrade', Upgrade: 'websocket' },
            });
            req.on('upgrade', (_res, socket) => {
                socket.destroy();
                resolve();
            });
            req.on('error', reject);
            req.end();
        });
        expect(getUpgradeCount()).toBe(2);
    });

    test('installHostWakeupListener triggers onResume on resume lines and coalesces overlapping wakeups', async () => {
        const stream = new PassThrough();
        let activeCalls = 0;
        let maxConcurrent = 0;
        let totalCalls = 0;
        /** @type {(() => void) | null} */
        let releaseFirstCall = null;
        /** @type {(() => void) | null} */
        let notifyFirstCallEntered = null;
        const firstCallEntered = new Promise((resolve) => {
            notifyFirstCallEntered = resolve;
        });
        /** @type {(() => void) | null} */
        let notifySecondCallSettled = null;
        const secondCallSettled = new Promise((resolve) => {
            notifySecondCallSettled = resolve;
        });

        const handle = installHostWakeupListener({
            stream,
            onResume: async () => {
                totalCalls += 1;
                activeCalls += 1;
                maxConcurrent = Math.max(maxConcurrent, activeCalls);
                if (totalCalls === 1) {
                    notifyFirstCallEntered?.();
                    await new Promise((resolve) => {
                        releaseFirstCall = resolve;
                    });
                }
                activeCalls -= 1;
                if (totalCalls === 2) {
                    notifySecondCallSettled?.();
                }
            },
        });

        expect(handle.active).toBe(true);

        // Emit three rapid resume lines while the first recovery is still running.
        stream.write('resume\nresume\n');
        stream.write('ignore-other\nresume\n');

        await firstCallEntered;
        expect(totalCalls).toBe(1);
        expect(maxConcurrent).toBe(1);

        releaseFirstCall?.();
        await secondCallSettled;
        await new Promise((r) => setImmediate(r));

        // Coalesced trailing run executes once after the in-flight run settles.
        expect(totalCalls).toBe(2);
        expect(maxConcurrent).toBe(1);

        handle.dispose();
        stream.write('resume\n');
        await new Promise((r) => setImmediate(r));
        expect(totalCalls).toBe(2);
    });

    test('createDeliveryServer self-heals defunct listener on ENOTCONN without host wakeup and ignores routine client closes', async () => {
        const httpServer = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('alive');
        });
        servers.push(httpServer);

        /** @type {Set<import('net').Socket>} */
        const serverUpgradeSockets = new Set();
        httpServer.on('upgrade', (_req, socket) => {
            serverUpgradeSockets.add(socket);
            socket.once('close', () => serverUpgradeSockets.delete(socket));
        });

        await new Promise((resolve, reject) => {
            httpServer.once('error', reject);
            httpServer.listen({ host: '127.0.0.1', port: 0, ipv6Only: true }, resolve);
        });
        const addr = httpServer.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;

        const recovery = createListenerRecovery();
        recovery.register({ server: httpServer, host: '127.0.0.1', port, ipv6Only: true });

        let shutdownHookCalls = 0;
        let resolveRecoveryDone;
        const recoveryDone = new Promise((resolve) => {
            resolveRecoveryDone = resolve;
        });
        const delivery = createDeliveryServer({
            httpServer,
            verifyTicket: (ticket) => (ticket === 'valid' ? { user_handle: 'default-user' } : null),
            onKernelSocketShutdown: async () => {
                shutdownHookCalls += 1;
                await recovery.ensureListening();
                resolveRecoveryDone();
            },
        });

        const connectClient = () => new Promise((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws-delivery`, ['luker-ws-ticket.valid']);
            ws.once('open', () => resolve(ws));
            ws.once('error', reject);
        });

        try {
            // Routine client disconnect must NOT invoke onKernelSocketShutdown.
            const transientWs = await connectClient();
            await new Promise((resolve) => {
                transientWs.once('close', resolve);
                transientWs.close();
            });
            await new Promise((r) => setImmediate(r));
            await new Promise((r) => setImmediate(r));
            expect(shutdownHookCalls).toBe(0);

            // Live WebSocket open when kernel shuts down process sockets.
            const activeWs = await connectClient();
            activeWs.on('error', () => {});

            if (process.platform === 'darwin') {
                execFileSync('python3', [
                    '-c',
                    `import ctypes, sys; libc = ctypes.CDLL('/usr/lib/system/libsystem_kernel.dylib', use_errno=True); rc = libc.pid_shutdown_sockets(${process.pid}, 2); sys.exit(0 if rc == 0 else 1)`,
                ]);
            } else {
                httpServer.closeAllConnections?.();
                httpServer.close();
                for (const sock of serverUpgradeSockets) {
                    sock.emit('error', Object.assign(new Error('read ENOTCONN'), { code: 'ENOTCONN' }));
                }
            }

            // Wait deterministically for the ENOTCONN handler to finish rebinding in place
            // WITHOUT any external call to recovery.ensureListening().
            await recoveryDone;

            expect(shutdownHookCalls).toBeGreaterThanOrEqual(1);
            expect(await isTcpListenerReachable({ host: '127.0.0.1', port })).toBe(true);

            const resp = await fetch(`http://127.0.0.1:${port}/`);
            expect(resp.status).toBe(200);
            expect(await resp.text()).toBe('alive');

            const postRecoveryWs = await connectClient();
            await new Promise((resolve) => {
                postRecoveryWs.once('close', resolve);
                postRecoveryWs.close();
            });
            activeWs.terminate();
        } finally {
            for (const sock of serverUpgradeSockets) {
                sock.destroy();
            }
            await delivery.close();
        }
    });
});
