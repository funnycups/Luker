// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, test } from '@jest/globals';
import http from 'node:http';
import WebSocket from 'ws';

import {
    MAX_BRIDGE_CONTEXT_BYTES,
    attachAiPageBridgeServer,
    createAiPageBridgeHub,
} from '../../src/ai/page-bridge.js';
import { createWsTicketRouter } from '../../src/ws-ticket-router.js';

async function startTestServer(verifyTicket, hub, extraOptions = {}) {
    const httpServer = http.createServer((_req, res) => {
        res.statusCode = 404;
        res.end();
    });
    const bridge = attachAiPageBridgeServer({
        httpServer,
        verifyTicket,
        hub,
        path: '/api/ai/ws-bridge',
        ...extraOptions,
    });
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const { port } = httpServer.address();
    return {
        httpServer,
        bridge,
        port,
        wsUrl: `ws://127.0.0.1:${port}/api/ai/ws-bridge`,
        async close() {
            bridge.close();
            await new Promise((resolve) => httpServer.close(resolve));
        },
    };
}

function connectWs(url, protocols) {
    return new Promise((resolve, reject) => {
        const ws = protocols ? new WebSocket(url, protocols) : new WebSocket(url);
        const onOpen = () => {
            cleanup();
            resolve(ws);
        };
        const onError = (err) => {
            cleanup();
            reject(err);
        };
        const onUnexpected = (_req, res) => {
            cleanup();
            const err = new Error(`Unexpected status ${res.statusCode}`);
            err.statusCode = res.statusCode;
            reject(err);
        };
        function cleanup() {
            ws.off('open', onOpen);
            ws.off('error', onError);
            ws.off('unexpected-response', onUnexpected);
        }
        ws.on('open', onOpen);
        ws.on('error', onError);
        ws.on('unexpected-response', onUnexpected);
    });
}

function waitForJsonFrame(ws, predicate = () => true) {
    return new Promise((resolve) => {
        const onMsg = (data) => {
            const parsed = JSON.parse(String(data));
            if (predicate(parsed)) {
                ws.off('message', onMsg);
                resolve(parsed);
            }
        };
        ws.on('message', onMsg);
    });
}

function waitForCondition(fn, maxTicks = 500) {
    return new Promise((resolve, reject) => {
        let count = 0;
        const step = () => {
            if (fn()) return resolve();
            count += 1;
            if (count >= maxTicks) return reject(new Error('Condition not met'));
            setImmediate(step);
        };
        step();
    });
}

describe('src/ai/page-bridge', () => {
    const cleanups = [];

    afterEach(async () => {
        while (cleanups.length > 0) {
            const fn = cleanups.pop();
            await fn();
        }
    });

    test('rejects upgrade without valid ws-ticket with 401 and accepts valid ticket', async () => {
        const hub = createAiPageBridgeHub();
        const verifyTicket = (ticket) => {
            if (ticket === 'valid-alice') return { user_handle: 'alice' };
            throw new Error('invalid ticket');
        };
        const srv = await startTestServer(verifyTicket, hub);
        cleanups.push(() => srv.close());

        await expect(connectWs(srv.wsUrl)).rejects.toMatchObject({ statusCode: 401 });
        await expect(connectWs(srv.wsUrl, ['luker-ws-ticket.bad-token'])).rejects.toMatchObject({ statusCode: 401 });

        const ws = await connectWs(srv.wsUrl, ['luker-ws-ticket.valid-alice']);
        cleanups.push(async () => { ws.close(); });
        expect(ws.readyState).toBe(WebSocket.OPEN);
    });

    test('tracks multi-tab contexts, picks explicit tabId or most recently focused tab, and isolates users', async () => {
        const hub = createAiPageBridgeHub();
        const tickets = new Map([
            ['t-a1', 'alice'],
            ['t-a2', 'alice'],
            ['t-b1', 'bob'],
        ]);
        const srv = await startTestServer((t) => {
            const h = tickets.get(t);
            if (!h) throw new Error('invalid');
            return { user_handle: h };
        }, hub);
        cleanups.push(() => srv.close());

        const wsA1 = await connectWs(srv.wsUrl, ['luker-ws-ticket.t-a1']);
        const wsA2 = await connectWs(srv.wsUrl, ['luker-ws-ticket.t-a2']);
        const wsB1 = await connectWs(srv.wsUrl, ['luker-ws-ticket.t-b1']);
        cleanups.push(async () => {
            wsA1.close();
            wsA2.close();
            wsB1.close();
        });

        wsA1.send(JSON.stringify({
            type: 'hello',
            tabId: 'tab-a1',
            context: { characterAvatar: 'Alice.png', chatId: 'chat-1', focusedAt: 1000 },
        }));
        wsA2.send(JSON.stringify({
            type: 'hello',
            tabId: 'tab-a2',
            context: { characterAvatar: 'Seraphina.png', chatId: 'chat-2', focusedAt: 2000 },
        }));
        wsB1.send(JSON.stringify({
            type: 'hello',
            tabId: 'tab-b1',
            context: { characterAvatar: 'BobCard.png', chatId: 'chat-b', focusedAt: 9999 },
        }));

        await waitForCondition(() => hub.getTabContext('alice', 'tab-a2') !== null && hub.getTabContext('bob', 'tab-b1') !== null);

        // Most recently focused tab for alice is tab-a2
        expect(hub.getTabContext('alice')).toMatchObject({
            tabId: 'tab-a2',
            characterAvatar: 'Seraphina.png',
            chatId: 'chat-2',
            focusedAt: 2000,
        });

        // Explicit tabId returns tab-a1
        expect(hub.getTabContext('alice', 'tab-a1')).toMatchObject({
            tabId: 'tab-a1',
            characterAvatar: 'Alice.png',
            chatId: 'chat-1',
        });

        // context_update shifts focus back to tab-a1
        wsA1.send(JSON.stringify({
            type: 'context_update',
            tabId: 'tab-a1',
            context: { characterAvatar: 'Alice.png', chatId: 'chat-1-updated', focusedAt: 5000 },
        }));
        await waitForCondition(() => hub.getTabContext('alice')?.chatId === 'chat-1-updated');
        expect(hub.getTabContext('alice')).toMatchObject({
            tabId: 'tab-a1',
            chatId: 'chat-1-updated',
            focusedAt: 5000,
        });

        // Cross-user isolation
        expect(hub.getTabContext('alice', 'tab-b1')).toBeNull();
        expect(hub.getTabContext('bob')).toMatchObject({ tabId: 'tab-b1', characterAvatar: 'BobCard.png' });
    });

    test('requestPageAction round-trip, rpc_cancel on AbortSignal, offline no_active_page, and mid-RPC disconnect', async () => {
        const hub = createAiPageBridgeHub();
        const { verifyWsTicket } = createWsTicketRouter();
        const srv = await startTestServer((t) => {
            if (t === 'alice-rpc') return { user_handle: 'alice' };
            return verifyWsTicket(t);
        }, hub);
        cleanups.push(() => srv.close());

        // Offline returns no_active_page
        const offline = await hub.requestPageAction('alice', { action: 'app_snapshot', params: {} });
        expect(offline).toMatchObject({ ok: false, code: 'no_active_page' });

        const ws = await connectWs(srv.wsUrl, ['luker-ws-ticket.alice-rpc']);
        cleanups.push(async () => { ws.close(); });

        ws.send(JSON.stringify({
            type: 'hello',
            tabId: 'tab-rpc',
            context: { characterAvatar: 'Alice.png', focusedAt: 100 },
        }));
        await waitForCondition(() => hub.getTabContext('alice', 'tab-rpc') !== null);

        // 1. Successful RPC round-trip
        const reqPromise1 = waitForJsonFrame(ws, (f) => f.type === 'rpc_request' && f.action === 'app_snapshot');
        const rpcCall1 = hub.requestPageAction('alice', {
            tabId: 'tab-rpc',
            action: 'app_snapshot',
            params: { depth: 3 },
        });
        const frame1 = await reqPromise1;
        expect(frame1).toMatchObject({
            type: 'rpc_request',
            action: 'app_snapshot',
            params: { depth: 3 },
        });
        ws.send(JSON.stringify({
            type: 'rpc_response',
            callId: frame1.callId,
            ok: true,
            result: { ok: true, nodes: [{ ref: 'e1' }] },
        }));
        await expect(rpcCall1).resolves.toEqual({ ok: true, nodes: [{ ref: 'e1' }] });

        // 2. Failed RPC response
        const reqPromise2 = waitForJsonFrame(ws, (f) => f.type === 'rpc_request' && f.action === 'app_evaluate');
        const rpcCall2 = hub.requestPageAction('alice', {
            tabId: 'tab-rpc',
            action: 'app_evaluate',
            params: { code: 'throw new Error("boom")' },
        });
        const frame2 = await reqPromise2;
        ws.send(JSON.stringify({
            type: 'rpc_response',
            callId: frame2.callId,
            ok: false,
            code: 'eval_failed',
            error: 'boom',
        }));
        await expect(rpcCall2).resolves.toEqual({ ok: false, code: 'eval_failed', error: 'boom' });

        // 3. AbortSignal sends rpc_cancel and resolves immediately
        const ac = new AbortController();
        const reqPromise3 = waitForJsonFrame(ws, (f) => f.type === 'rpc_request' && f.action === 'prompt_simulate');
        const cancelPromise = waitForJsonFrame(ws, (f) => f.type === 'rpc_cancel');
        const rpcCall3 = hub.requestPageAction('alice', {
            tabId: 'tab-rpc',
            action: 'prompt_simulate',
            params: {},
            signal: ac.signal,
        });
        const frame3 = await reqPromise3;
        ac.abort();
        const cancelFrame = await cancelPromise;
        expect(cancelFrame).toEqual({ type: 'rpc_cancel', callId: frame3.callId });
        await expect(rpcCall3).resolves.toMatchObject({ ok: false, code: 'aborted' });

        // 4. Mid-RPC socket close resolves with page_disconnected
        const reqPromise4 = waitForJsonFrame(ws, (f) => f.type === 'rpc_request' && f.action === 'app_capture');
        const rpcCall4 = hub.requestPageAction('alice', {
            tabId: 'tab-rpc',
            action: 'app_capture',
            params: {},
        });
        await reqPromise4;
        ws.close();
        await expect(rpcCall4).resolves.toMatchObject({ ok: false, code: 'page_disconnected' });
        await waitForCondition(() => hub.getTabContext('alice', 'tab-rpc') === null);
    });

    test('broadcastMutations fans out only to the owning user tabs', async () => {
        const hub = createAiPageBridgeHub();
        const srv = await startTestServer((t) => ({ user_handle: t }), hub);
        cleanups.push(() => srv.close());

        const wsAlice1 = await connectWs(srv.wsUrl, ['luker-ws-ticket.alice']);
        const wsAlice2 = await connectWs(srv.wsUrl, ['luker-ws-ticket.alice']);
        const wsBob = await connectWs(srv.wsUrl, ['luker-ws-ticket.bob']);
        cleanups.push(async () => {
            wsAlice1.close();
            wsAlice2.close();
            wsBob.close();
        });

        wsAlice1.send(JSON.stringify({ type: 'hello', tabId: 'a1', context: { focusedAt: 1 } }));
        wsAlice2.send(JSON.stringify({ type: 'hello', tabId: 'a2', context: { focusedAt: 2 } }));
        wsBob.send(JSON.stringify({ type: 'hello', tabId: 'b1', context: { focusedAt: 3 } }));
        await waitForCondition(() => hub.getTabContext('alice', 'a1') !== null && hub.getTabContext('alice', 'a2') !== null && hub.getTabContext('bob', 'b1') !== null);

        const bobFrames = [];
        wsBob.on('message', (data) => bobFrames.push(JSON.parse(String(data))));

        const p1 = waitForJsonFrame(wsAlice1, (f) => f.type === 'ai_vfs_mutated');
        const p2 = waitForJsonFrame(wsAlice2, (f) => f.type === 'ai_vfs_mutated');

        const mutations = [{ domain: 'settings', target: 'global_variables', action: 'write' }];
        hub.broadcastMutations('alice', { sourceTabId: 'a1', mutations });

        const [f1, f2] = await Promise.all([p1, p2]);
        expect(f1).toEqual({ type: 'ai_vfs_mutated', sourceTabId: 'a1', mutations });
        expect(f2).toEqual({ type: 'ai_vfs_mutated', sourceTabId: 'a1', mutations });

        // Send a barrier context_update on wsBob and wait for hub to process it, confirming zero ai_vfs_mutated arrived for Bob.
        wsBob.send(JSON.stringify({ type: 'context_update', tabId: 'b1', context: { focusedAt: 99 } }));
        await waitForCondition(() => hub.getTabContext('bob', 'b1')?.focusedAt === 99);
        expect(bobFrames).toEqual([]);
    });

    test('reconnecting with the same tabId settles pending RPCs on the superseded half-open socket immediately', async () => {
        const hub = createAiPageBridgeHub();
        const srv = await startTestServer((t) => ({ user_handle: t }), hub);
        cleanups.push(() => srv.close());

        const wsOld = await connectWs(srv.wsUrl, ['luker-ws-ticket.alice']);
        cleanups.push(async () => { wsOld.close(); });

        wsOld.send(JSON.stringify({
            type: 'hello',
            tabId: 'tab-reconn',
            context: { characterAvatar: 'Alice.png', focusedAt: 100 },
        }));
        await waitForCondition(() => hub.getTabContext('alice', 'tab-reconn') !== null);

        // Start an RPC on the old socket and intentionally never answer it (half-open)
        const oldReqFrame = waitForJsonFrame(wsOld, (f) => f.type === 'rpc_request');
        const oldRpcPromise = hub.requestPageAction('alice', {
            tabId: 'tab-reconn',
            action: 'app_snapshot',
            params: {},
        });
        await oldReqFrame;

        // Reconnect with a new socket claiming the same tabId while wsOld is still open
        const wsNew = await connectWs(srv.wsUrl, ['luker-ws-ticket.alice']);
        cleanups.push(async () => { wsNew.close(); });
        wsNew.send(JSON.stringify({
            type: 'hello',
            tabId: 'tab-reconn',
            context: { characterAvatar: 'Alice.png', focusedAt: 200 },
        }));

        // Pending RPC on the superseded socket must settle promptly without hanging
        const oldResult = await oldRpcPromise;
        expect(oldResult).toMatchObject({
            ok: false,
            code: 'page_disconnected',
        });

        // New socket immediately serves subsequent RPCs cleanly
        await waitForCondition(() => hub.getTabContext('alice', 'tab-reconn')?.focusedAt === 200);
        const newReqFrame = waitForJsonFrame(wsNew, (f) => f.type === 'rpc_request');
        const newRpcPromise = hub.requestPageAction('alice', {
            tabId: 'tab-reconn',
            action: 'app_snapshot',
            params: { depth: 1 },
        });
        const frame = await newReqFrame;
        wsNew.send(JSON.stringify({
            type: 'rpc_response',
            callId: frame.callId,
            ok: true,
            result: { ok: true, nodes: [] },
        }));
        await expect(newRpcPromise).resolves.toEqual({ ok: true, nodes: [] });
    });

    test('heartbeat ping/pong keeps active long RPCs alive and reaps silent dead sockets immediately', async () => {
        const hub = createAiPageBridgeHub();
        const httpServer = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
        const bridge = attachAiPageBridgeServer({
            httpServer,
            verifyTicket: (t) => ({ user_handle: t }),
            hub,
            pingIntervalMs: 30,
            pongTimeoutMs: 80,
        });
        await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
        const { port } = httpServer.address();
        const wsUrl = `ws://127.0.0.1:${port}/api/ai/ws-bridge`;
        cleanups.push(async () => {
            bridge.close();
            await new Promise((resolve) => httpServer.close(resolve));
        });

        // 1. Live socket replying pong keeps long RPC open beyond pongTimeoutMs
        const wsAlive = await connectWs(wsUrl, ['luker-ws-ticket.alive_user']);
        cleanups.push(async () => { wsAlive.close(); });
        let pingsSeen = 0;
        let pendingRpcFrame = null;
        let resolveEnoughPings;
        const enoughPings = new Promise((resolve) => { resolveEnoughPings = resolve; });
        wsAlive.on('message', (data) => {
            const msg = JSON.parse(String(data));
            if (msg.type === 'ping') {
                pingsSeen += 1;
                wsAlive.send(JSON.stringify({ type: 'pong', ts: msg.ts }));
                if (pingsSeen >= 3 && pendingRpcFrame) {
                    resolveEnoughPings();
                }
            } else if (msg.type === 'rpc_request') {
                pendingRpcFrame = msg;
                if (pingsSeen >= 3) {
                    resolveEnoughPings();
                }
            }
        });
        wsAlive.send(JSON.stringify({ type: 'hello', tabId: 'tab-alive', context: { focusedAt: 1 } }));
        await waitForCondition(() => hub.getTabContext('alive_user', 'tab-alive') !== null);

        const longRpc = hub.requestPageAction('alive_user', { tabId: 'tab-alive', action: 'slow_op', params: {} });
        await enoughPings;
        expect(pingsSeen).toBeGreaterThanOrEqual(3);
        expect(pendingRpcFrame).not.toBeNull();
        wsAlive.send(JSON.stringify({ type: 'rpc_response', callId: pendingRpcFrame.callId, ok: true, result: { ok: true, done: true } }));
        await expect(longRpc).resolves.toEqual({ ok: true, done: true });

        // 2. Silent zombie socket stops answering pong -> server terminates and settles RPC as page_disconnected
        const wsDead = await connectWs(wsUrl, ['luker-ws-ticket.dead_user']);
        cleanups.push(async () => { wsDead.close(); });
        wsDead.send(JSON.stringify({ type: 'hello', tabId: 'tab-dead', context: { focusedAt: 2 } }));
        await waitForCondition(() => hub.getTabContext('dead_user', 'tab-dead') !== null);

        const deadRpc = hub.requestPageAction('dead_user', { tabId: 'tab-dead', action: 'slow_op', params: {} });
        const deadResult = await deadRpc;
        expect(deadResult).toMatchObject({ ok: false, code: 'page_disconnected' });
    });

    test('binds at most one tabId per socket, replaces prior tabId on re-hello, and rejects mismatched context_update', async () => {
        const hub = createAiPageBridgeHub();
        const disconnected = [];
        hub.addDisconnectListener((info) => disconnected.push(info));
        const srv = await startTestServer((t) => ({ user_handle: t }), hub);
        cleanups.push(() => srv.close());

        const ws = await connectWs(srv.wsUrl, ['luker-ws-ticket.alice']);
        cleanups.push(async () => { ws.close(); });

        ws.send(JSON.stringify({ type: 'hello', tabId: 'tab-1', context: { chatId: 'c1', focusedAt: 100 } }));
        await waitForCondition(() => hub.getTabContext('alice', 'tab-1') !== null);

        // Sending context_update for a different tabId on the same socket is rejected without adding a key.
        const mismatchFramePromise = waitForJsonFrame(ws, (f) => f.type === 'error' && f.code === 'tab_id_mismatch');
        ws.send(JSON.stringify({ type: 'context_update', tabId: 'tab-spoof', context: { chatId: 'c-spoof', focusedAt: 200 } }));
        await expect(mismatchFramePromise).resolves.toMatchObject({ type: 'error', code: 'tab_id_mismatch' });
        expect(hub.getTabContext('alice', 'tab-spoof')).toBeNull();
        expect(hub.getTabContext('alice', 'tab-1')).toMatchObject({ tabId: 'tab-1', chatId: 'c1' });

        // Sending a new hello with a different tabId replaces and unregisters the prior tabId instead of accumulating keys.
        ws.send(JSON.stringify({ type: 'hello', tabId: 'tab-2', context: { chatId: 'c2', focusedAt: 300 } }));
        await waitForCondition(() => hub.getTabContext('alice', 'tab-2') !== null);
        expect(hub.getTabContext('alice', 'tab-1')).toBeNull();
        expect(hub.getTabContext('alice')).toMatchObject({ tabId: 'tab-2', chatId: 'c2' });
        expect(disconnected).toContainEqual({ handle: 'alice', tabId: 'tab-1' });
    });

    test('rejects oversized context payloads and strips unknown context fields while preserving protocol fields', async () => {
        const hub = createAiPageBridgeHub();
        const srv = await startTestServer((t) => ({ user_handle: t }), hub);
        cleanups.push(() => srv.close());

        const ws = await connectWs(srv.wsUrl, ['luker-ws-ticket.alice']);
        cleanups.push(async () => { ws.close(); });

        // Oversized context > 64 KiB is rejected and never stored in tabsByHandle.
        const errPromise = waitForJsonFrame(ws, (f) => f.type === 'error' && f.code === 'context_too_large');
        ws.send(JSON.stringify({
            type: 'hello',
            tabId: 'tab-huge',
            context: {
                characterAvatar: 'Alice.png',
                junk: 'X'.repeat(MAX_BRIDGE_CONTEXT_BYTES + 1024),
            },
        }));
        await expect(errPromise).resolves.toMatchObject({ type: 'error', code: 'context_too_large' });
        expect(hub.getTabContext('alice', 'tab-huge')).toBeNull();

        // Valid context keeps all known protocol fields and drops unrecognized fields.
        ws.send(JSON.stringify({
            type: 'hello',
            tabId: 'tab-clean',
            context: {
                characterAvatar: 'Alice.png',
                groupId: null,
                chatId: 'chat-9',
                isGroup: false,
                presetRef: {
                    apiId: 'openai',
                    name: 'StoryPreset',
                    origin: { kind: 'character', avatar: 'Alice.png', extraNested: 'drop-me' },
                    extraRef: 'drop-me',
                },
                focusedAt: 4242,
                acceptsImages: true,
                locale: 'zh-cn',
                untrustedGarbage: 'should-not-persist',
            },
        }));
        await waitForCondition(() => hub.getTabContext('alice', 'tab-clean') !== null);
        expect(hub.getTabContext('alice', 'tab-clean')).toEqual({
            tabId: 'tab-clean',
            characterAvatar: 'Alice.png',
            groupId: null,
            chatId: 'chat-9',
            isGroup: false,
            presetRef: {
                apiId: 'openai',
                name: 'StoryPreset',
                origin: { kind: 'character', avatar: 'Alice.png' },
            },
            focusedAt: 4242,
            acceptsImages: true,
            locale: 'zh-cn',
        });
    });

    test('enforces frame maxPayload, permits large captures within maxPayload, and terminates pre-hello sockets on disconnectUser', async () => {
        const hub = createAiPageBridgeHub();
        const srv = await startTestServer((t) => ({ user_handle: t }), hub, {
            maxPayload: 2 * 1024 * 1024,
        });
        cleanups.push(() => srv.close());

        const wsRegistered = await connectWs(srv.wsUrl, ['luker-ws-ticket.alice']);
        const wsPreHello = await connectWs(srv.wsUrl, ['luker-ws-ticket.alice']);
        const wsFailedHello = await connectWs(srv.wsUrl, ['luker-ws-ticket.alice']);
        cleanups.push(async () => {
            wsRegistered.close();
            wsPreHello.close();
            wsFailedHello.close();
        });

        // Large screenshot-sized rpc_response within maxPayload succeeds.
        wsRegistered.send(JSON.stringify({ type: 'hello', tabId: 'tab-cap', context: { focusedAt: 100 } }));
        await waitForCondition(() => hub.getTabContext('alice', 'tab-cap') !== null);

        // Failed hello socket never enters tabsByHandle, yet remains tracked under socketsByHandle.
        const errFrame = waitForJsonFrame(wsFailedHello, (f) => f.type === 'error' && f.code === 'invalid_context');
        wsFailedHello.send(JSON.stringify({ type: 'hello', tabId: 'tab-bad', context: ['not-an-object'] }));
        await expect(errFrame).resolves.toMatchObject({ type: 'error', code: 'invalid_context' });
        expect(hub.getTabContext('alice', 'tab-bad')).toBeNull();

        const reqFramePromise = waitForJsonFrame(wsRegistered, (f) => f.type === 'rpc_request');
        const rpcPromise = hub.requestPageAction('alice', { tabId: 'tab-cap', action: 'app_capture', params: {} });
        const reqFrame = await reqFramePromise;
        const largeCapturePayload = 'A'.repeat(1024 * 1024);
        wsRegistered.send(JSON.stringify({
            type: 'rpc_response',
            callId: reqFrame.callId,
            ok: true,
            result: { ok: true, dataBase64: largeCapturePayload },
        }));
        const captureRes = await rpcPromise;
        expect(captureRes.dataBase64.length).toBe(largeCapturePayload.length);

        // disconnectUser terminates all three sockets (registered, pre-hello, and failed-hello).
        const allClosed = Promise.all([
            new Promise((resolve) => wsRegistered.once('close', resolve)),
            new Promise((resolve) => wsPreHello.once('close', resolve)),
            new Promise((resolve) => wsFailedHello.once('close', resolve)),
        ]);
        expect(hub.disconnectUser('alice')).toBe(3);
        await allClosed;

        // Oversized frame above maxPayload closes the socket with 1009.
        const wsOversize = await connectWs(srv.wsUrl, ['luker-ws-ticket.bob']);
        cleanups.push(async () => { wsOversize.close(); });
        wsOversize.on('error', () => {});
        const closed = new Promise((resolve) => wsOversize.once('close', (code) => resolve(code)));
        wsOversize.send('B'.repeat(2 * 1024 * 1024 + 1024));
        expect(await closed).toBe(1009);
    });
});
