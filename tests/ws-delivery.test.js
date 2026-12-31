import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import WebSocket from 'ws';
import {
    createDeliveryServer,
    WS_DELIVERY_MAX_PAYLOAD_BYTES,
} from '../src/ws-delivery.js';
import { getUserDirectories } from '../src/users.js';
import { runLukerDispatch } from '../src/luker-dispatch/runner.js';
import {
    appendDeliveryEvent,
    completeDeliveryTask,
    createDeliveryTask,
    failDeliveryTask,
    markDeliveryTaskExternallyAcked,
    markDeliveryTaskPersisted,
    setDeliveryTaskStatus,
    setTaskExternalAckRequired,
    setTaskSettlePromise,
    subscribeToTask,
} from '../src/ws-delivery/task-store.js';
import {
    attachChatPersistence,
    completePersistedTask,
    getChatPersistenceState,
    persistTaskIfUnacked,
} from '../src/luker-dispatch/chat-persistence.js';

async function startTestServer({ verifyTicket, ...deliveryOptions }) {
    const httpServer = http.createServer((req, res) => res.end('ok'));
    const sockets = new Set();
    const clients = new Set();
    httpServer.on('connection', (socket) => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
    });
    const delivery = createDeliveryServer({ httpServer, verifyTicket, ...deliveryOptions });
    await new Promise(r => httpServer.listen(0, '127.0.0.1', r));
    const port = httpServer.address().port;
    return {
        port,
        connect(ticket) {
            const ws = connectWs(port, ticket);
            clients.add(ws);
            return ws;
        },
        close: async () => {
            const clientClosures = [...clients].map((ws) => {
                if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
                return new Promise((resolve) => {
                    ws.once('close', resolve);
                    if (ws.readyState === WebSocket.CONNECTING) {
                        ws.on('error', () => {});
                        ws.terminate();
                    } else if (ws.readyState !== WebSocket.CLOSING) {
                        ws.close();
                    }
                });
            });
            clients.clear();
            const closedSockets = [...sockets].map(socket => new Promise(resolve => socket.once('close', resolve)));
            await delivery.close();
            httpServer.closeAllConnections();
            await new Promise(r => httpServer.close(r));
            await Promise.all([...clientClosures, ...closedSockets]);
        },
    };
}

function connectWs(port, ticket) {
    return new WebSocket(`ws://127.0.0.1:${port}/api/ws-delivery`, [`luker-ws-ticket.${ticket}`]);
}

function waitOpen(ws) { return new Promise(r => ws.once('open', r)); }
function waitClose(ws) {
    return new Promise(r => {
        ws.on('error', () => {});
        ws.once('close', r);
    });
}

let fenceSeq = 0;

function isFencePong(parsed) {
    return parsed?.type === 'pong' && typeof parsed.ts === 'string' && parsed.ts.startsWith('__fence_');
}

async function flushAsync(turns = 3) {
    for (let i = 0; i < turns; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}

function syncWs(ws) {
    const token = `__fence_${++fenceSeq}`;
    return new Promise((resolve, reject) => {
        const onMessage = (data) => {
            const parsed = JSON.parse(String(data));
            if (parsed?.type === 'pong' && parsed.ts === token) {
                cleanup();
                resolve();
            }
        };
        const onClose = () => {
            cleanup();
            reject(new Error('WebSocket closed before syncWs fence completed'));
        };
        const cleanup = () => {
            ws.off('message', onMessage);
            ws.off('close', onClose);
        };
        ws.on('message', onMessage);
        ws.on('close', onClose);
        ws.send(JSON.stringify({ type: 'ping', ts: token }));
    });
}

function trackMessages(ws) {
    const received = [];
    ws.on('message', (raw) => {
        const parsed = JSON.parse(String(raw));
        if (!isFencePong(parsed)) {
            received.push(parsed);
        }
    });
    return received;
}

function makeMsgQueue(ws) {
    const pending = [];
    const waiters = [];
    ws.on('message', (data) => {
        const parsed = JSON.parse(String(data));
        if (isFencePong(parsed)) {
            return;
        }
        if (waiters.length) waiters.shift()(parsed);
        else pending.push(parsed);
    });
    ws.on('error', (err) => {
        while (waiters.length) waiters.shift()(Promise.reject(err));
    });
    const nextMsg = () => new Promise((resolve) => {
        if (pending.length) resolve(pending.shift());
        else waiters.push(resolve);
    });
    nextMsg.peekPending = () => pending.slice();
    return nextMsg;
}

describe('ws-delivery server', () => {
    test('rejects upgrade when ticket invalid', async () => {
        const server = await startTestServer({
            verifyTicket: () => { throw new Error('bad ticket'); },
        });
        try {
            const ws = server.connect('bogus');
            await waitClose(ws);
            expect(ws.readyState).toBe(WebSocket.CLOSED);
        } finally { await server.close(); }
    });

    test('accepts upgrade with valid ticket', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const ws = server.connect('good');
            await waitOpen(ws);
            expect(ws.readyState).toBe(WebSocket.OPEN);
            ws.close();
        } finally { await server.close(); }
    });

    test('subscribe delivers future chunks to owner', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            const task = createDeliveryTask(request, { taskId: 'deliv-1' });
            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'subscribe', request_id: 'deliv-1' }));
            await syncWs(ws);
            appendDeliveryEvent(task, { kind: 'chunk', data: Buffer.from([65, 66, 67]).toString('base64') });
            const msg = await nextMsg();
            expect(msg.type).toBe('chunk');
            expect(msg.request_id).toBe('deliv-1');
            expect(msg.data).toBe(Buffer.from([65, 66, 67]).toString('base64'));
            ws.close();
        } finally { await server.close(); }
    });

    test('subscribe by non-owner rejected with error message', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'mallory' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            createDeliveryTask(request, { taskId: 'deliv-2' });
            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'subscribe', request_id: 'deliv-2' }));
            const msg = await nextMsg();
            expect(msg.type).toBe('error');
            expect(msg.code).toBe('forbidden');
            ws.close();
        } finally { await server.close(); }
    });

    test('encodes Uint8Array chunk data to base64 on wire', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            const task = createDeliveryTask(request, { taskId: 'b64-test-1' });
            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'subscribe', request_id: 'b64-test-1' }));
            await syncWs(ws);
            appendDeliveryEvent(task, { kind: 'chunk', data: new Uint8Array([104, 105]) });
            const msg = await nextMsg();
            expect(msg.type).toBe('chunk');
            expect(msg.data).toBe(Buffer.from([104, 105]).toString('base64'));
            ws.close();
        } finally { await server.close(); }
    });

    test('encoded string chunk data passes through unchanged', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            const task = createDeliveryTask(request, { taskId: 'b64-test-2' });
            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'subscribe', request_id: 'b64-test-2' }));
            await syncWs(ws);
            const preEncoded = Buffer.from([1, 2, 3]).toString('base64');
            appendDeliveryEvent(task, { kind: 'chunk', data: preEncoded });
            const msg = await nextMsg();
            expect(msg.type).toBe('chunk');
            expect(msg.data).toBe(preEncoded);
            ws.close();
        } finally { await server.close(); }
    });

    test('delivers dedicated out-of-band meta frame without altering chunk frames', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            const task = createDeliveryTask(request, { taskId: 'meta-test-1' });
            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'subscribe', request_id: 'meta-test-1' }));
            await syncWs(ws);
            appendDeliveryEvent(task, { kind: 'meta', data: { generation_id: 'meta-test-1', persisted: true, status: 'completed' } });
            const msg = await nextMsg();
            expect(msg.type).toBe('meta');
            expect(msg.request_id).toBe('meta-test-1');
            expect(msg.meta).toEqual({ generation_id: 'meta-test-1', persisted: true, status: 'completed' });
            ws.close();
        } finally { await server.close(); }
    });

    test('resume replays from from_seq', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            const task = createDeliveryTask(request, { taskId: 'deliv-3' });
            appendDeliveryEvent(task, { kind: 'chunk', data: 'AQ==' });
            appendDeliveryEvent(task, { kind: 'chunk', data: 'Ag==' });
            appendDeliveryEvent(task, { kind: 'chunk', data: 'Aw==' });

            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'resume', request_id: 'deliv-3', from_seq: 2 }));

            const msg1 = await nextMsg();
            const msg2 = await nextMsg();
            expect(msg1.type).toBe('chunk');
            expect(msg1.seq).toBe(2);
            expect(msg2.seq).toBe(3);
            ws.close();
        } finally { await server.close(); }
    });

    test('re-subscribe from same user retires the older socket subscription', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            const task = createDeliveryTask(request, { taskId: 'dedup-1' });

            const ws1 = server.connect('good');
            await waitOpen(ws1);
            const nextMsg1 = makeMsgQueue(ws1);
            ws1.send(JSON.stringify({ type: 'subscribe', request_id: 'dedup-1' }));
            await syncWs(ws1);

            const ws2 = server.connect('good');
            await waitOpen(ws2);
            const nextMsg2 = makeMsgQueue(ws2);
            ws2.send(JSON.stringify({ type: 'resume', request_id: 'dedup-1', from_seq: 1 }));
            await syncWs(ws2);

            appendDeliveryEvent(task, { kind: 'chunk', data: Buffer.from([88]).toString('base64') });

            const msg2 = await nextMsg2();
            expect(msg2.type).toBe('chunk');
            expect(msg2.data).toBe(Buffer.from([88]).toString('base64'));

            await syncWs(ws1);
            expect(nextMsg1.peekPending()).toEqual([]);

            ws1.close();
            ws2.close();
        } finally { await server.close(); }
    });

    test('malformed ws frame from client does not surface as uncaughtException', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        const uncaught = [];
        const record = (err) => { uncaught.push(err); };
        process.prependListener('uncaughtException', record);
        try {
            const ws = server.connect('good');
            ws.on('error', () => {});
            await waitOpen(ws);
            const closed = waitClose(ws);
            ws._socket.write(Buffer.from([0xFF, 0x80, 0, 0, 0, 0]));
            await closed;
            await flushAsync();
            expect(uncaught).toEqual([]);
        } finally {
            process.removeListener('uncaughtException', record);
            await server.close();
        }
    });

    test('responds to client-initiated ping with pong', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'ping', ts: 123456 }));
            const reply = await nextMsg();
            expect(reply).toEqual({ type: 'pong', ts: 123456 });
            ws.close();
        } finally { await server.close(); }
    });

    test('foreground retry reusing the same taskId delivers attempt-2 frames without dropping unbound subscribers', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            const task1 = createDeliveryTask(request, { taskId: 'retry-same-id' });
            const sseStatuses = [];
            const unsubSse = subscribeToTask('retry-same-id', (payload) => {
                if (payload?.type === 'status') sseStatuses.push(payload.status);
            });

            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);

            ws.send(JSON.stringify({ type: 'resume', request_id: 'retry-same-id', from_seq: 1 }));
            await syncWs(ws);
            appendDeliveryEvent(task1, { kind: 'head', data: { status: 502, headers: {} } });
            appendDeliveryEvent(task1, { kind: 'chunk', data: Buffer.from('bad gateway').toString('base64') });
            appendDeliveryEvent(task1, { kind: 'end', data: null });
            expect((await nextMsg()).type).toBe('head');
            expect((await nextMsg()).type).toBe('chunk');
            expect((await nextMsg()).type).toBe('end');

            const task2 = createDeliveryTask(request, { taskId: 'retry-same-id' });
            appendDeliveryEvent(task2, { kind: 'head', data: { status: 200, headers: {} } });
            appendDeliveryEvent(task2, { kind: 'chunk', data: Buffer.from('recovered').toString('base64') });
            appendDeliveryEvent(task2, { kind: 'end', data: null });
            completeDeliveryTask(task2);

            expect(sseStatuses).toContain('completed');

            ws.send(JSON.stringify({ type: 'resume', request_id: 'retry-same-id', from_seq: 1 }));
            const m1 = await nextMsg();
            const m2 = await nextMsg();
            const m3 = await nextMsg();
            expect(m1).toMatchObject({ type: 'head', status: 200 });
            expect(m2).toMatchObject({ type: 'chunk', data: Buffer.from('recovered').toString('base64') });
            expect(m3.type).toBe('end');
            unsubSse();
            ws.close();
        } finally { await server.close(); }
    });

    test('superseded attempt-1 WS subscriber never receives frames from recycled attempt-2 taskId', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            const task1 = createDeliveryTask(request, { taskId: 'retry-overlap-id' });
            const ws = server.connect('good');
            await waitOpen(ws);
            const received = trackMessages(ws);

            ws.send(JSON.stringify({ type: 'resume', request_id: 'retry-overlap-id', from_seq: 1 }));
            await syncWs(ws);
            appendDeliveryEvent(task1, { kind: 'head', data: { status: 502, headers: {} } });
            await syncWs(ws);
            expect(received).toHaveLength(1);
            expect(received[0]).toMatchObject({ type: 'head', status: 502 });

            const task2 = createDeliveryTask(request, { taskId: 'retry-overlap-id' });
            appendDeliveryEvent(task2, { kind: 'head', data: { status: 200, headers: {} } });
            appendDeliveryEvent(task2, { kind: 'chunk', data: Buffer.from('fresh').toString('base64') });
            appendDeliveryEvent(task2, { kind: 'end', data: null });

            await syncWs(ws);
            expect(received).toHaveLength(1);

            ws.send(JSON.stringify({ type: 'resume', request_id: 'retry-overlap-id', from_seq: 1 }));
            await syncWs(ws);
            expect(received.slice(1)).toMatchObject([
                { type: 'head', status: 200 },
                { type: 'chunk', data: Buffer.from('fresh').toString('base64') },
                { type: 'end' },
            ]);
            ws.close();
        } finally { await server.close(); }
    });

    test('server-persisted task refreshes meta.persisted on full resume, end-only resume, and released replay buffer (resume + subscribe)', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            const task = createDeliveryTask(request, { taskId: 'persisted-replay-1', endpoint: 'chat-completions' });
            setTaskExternalAckRequired(task, true);
            appendDeliveryEvent(task, { kind: 'head', data: { status: 200, headers: {} } });
            appendDeliveryEvent(task, { kind: 'chunk', data: Buffer.from('final reply', 'utf8') });
            setDeliveryTaskStatus(task, 'awaiting_ack');
            appendDeliveryEvent(task, { kind: 'meta', data: { generation_id: task.id, persisted: false, status: 'awaiting_ack' } });
            appendDeliveryEvent(task, { kind: 'end', data: null });

            markDeliveryTaskPersisted(task);
            completeDeliveryTask(task);

            const ws1 = server.connect('good');
            await waitOpen(ws1);
            const nextMsg1 = makeMsgQueue(ws1);
            ws1.send(JSON.stringify({ type: 'resume', request_id: 'persisted-replay-1', from_seq: 2 }));
            expect((await nextMsg1()).type).toBe('chunk');
            const refreshedMeta = await nextMsg1();
            expect(refreshedMeta.type).toBe('meta');
            expect(refreshedMeta.meta).toMatchObject({ generation_id: 'persisted-replay-1', persisted: true, status: 'completed' });
            expect((await nextMsg1()).type).toBe('end');
            ws1.close();

            const endSeq = Number(task.lastSeq);
            const wsEndOnly = server.connect('good');
            await waitOpen(wsEndOnly);
            const nextMsgEndOnly = makeMsgQueue(wsEndOnly);
            wsEndOnly.send(JSON.stringify({ type: 'resume', request_id: 'persisted-replay-1', from_seq: endSeq }));
            const syntheticMeta = await nextMsgEndOnly();
            const terminalEnd = await nextMsgEndOnly();
            expect(syntheticMeta.type).toBe('meta');
            expect(syntheticMeta.seq).toBeUndefined();
            expect(syntheticMeta.meta).toMatchObject({ generation_id: 'persisted-replay-1', persisted: true, status: 'completed' });
            expect(terminalEnd).toMatchObject({ type: 'end', request_id: 'persisted-replay-1', seq: endSeq });
            wsEndOnly.close();

            task.events.length = 0;
            for (const msg of [
                { type: 'resume', request_id: 'persisted-replay-1', from_seq: 2 },
                { type: 'subscribe', request_id: 'persisted-replay-1' },
            ]) {
                const wsGap = server.connect('good');
                await waitOpen(wsGap);
                const nextMsgGap = makeMsgQueue(wsGap);
                wsGap.send(JSON.stringify(msg));
                const gapMeta = await nextMsgGap();
                const gapErr = await nextMsgGap();
                expect(gapMeta.type).toBe('meta');
                expect(gapMeta.meta.persisted).toBe(true);
                expect(gapErr).toMatchObject({ type: 'error', code: 'replay_persisted', request_id: 'persisted-replay-1' });
                wsGap.close();
            }
        } finally {
            await server.close();
        }
    });

    test('resume and subscribe on released acked or failed terminal tasks terminate cleanly and stop after first terminal event', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };

            const ackedTask = createDeliveryTask(request, { taskId: 'released-acked-1' });
            appendDeliveryEvent(ackedTask, { kind: 'head', data: { status: 200, headers: {} } });
            appendDeliveryEvent(ackedTask, { kind: 'chunk', data: Buffer.from('ok', 'utf8') });
            completeDeliveryTask(ackedTask);
            markDeliveryTaskExternallyAcked(ackedTask);

            const failedTask = createDeliveryTask(request, { taskId: 'failed-no-event-1' });
            failDeliveryTask(failedTask, 'upstream timeout');

            const doubleTermTask = createDeliveryTask(request, { taskId: 'double-terminal-1' });
            appendDeliveryEvent(doubleTermTask, { kind: 'error', data: { code: 'aborted', message: 'stopped' } });
            appendDeliveryEvent(doubleTermTask, { kind: 'end', data: null });

            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);

            ws.send(JSON.stringify({ type: 'resume', request_id: 'released-acked-1', from_seq: 1 }));
            expect(await nextMsg()).toMatchObject({ type: 'error', code: 'replay_unavailable', request_id: 'released-acked-1' });

            ws.send(JSON.stringify({ type: 'subscribe', request_id: 'released-acked-1' }));
            expect(await nextMsg()).toMatchObject({ type: 'error', code: 'replay_unavailable', request_id: 'released-acked-1' });

            ws.send(JSON.stringify({ type: 'resume', request_id: 'failed-no-event-1', from_seq: 1 }));
            expect(await nextMsg()).toMatchObject({ type: 'error', code: 'failed', request_id: 'failed-no-event-1', message: 'upstream timeout' });

            ws.send(JSON.stringify({ type: 'resume', request_id: 'double-terminal-1', from_seq: 1 }));
            expect(await nextMsg()).toMatchObject({ type: 'error', code: 'aborted', request_id: 'double-terminal-1' });
            await syncWs(ws);
            expect(nextMsg.peekPending()).toEqual([]);

            ws.close();
        } finally { await server.close(); }
    });

    test('ws ack releases completed and failed non-persisted task buffers, honors attempt guard, and ignores externalAckRequired tasks', async () => {
        const server = await startTestServer({
            verifyTicket: (ticket) => ({ user_handle: ticket === 'bob' ? 'bob' : 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };

            // 1) Image task completed while client backgrounded: survives until resumed and acked.
            const imageTask = createDeliveryTask(request, { taskId: 'ws-ack-image-1', endpoint: 'sd/comfy' });
            const payload = JSON.stringify({ format: 'png', data: 'QUJD' });
            appendDeliveryEvent(imageTask, { kind: 'head', data: { status: 200, headers: { 'content-type': 'application/json' } } });
            appendDeliveryEvent(imageTask, { kind: 'chunk', data: Buffer.from(payload, 'utf8') });
            appendDeliveryEvent(imageTask, { kind: 'meta', data: { generation_id: imageTask.id, persisted: false, status: 'completed' } });
            appendDeliveryEvent(imageTask, { kind: 'end', data: null });
            completeDeliveryTask(imageTask);

            // Non-owner ack is ignored.
            const bobWs = server.connect('bob');
            await waitOpen(bobWs);
            bobWs.send(JSON.stringify({ type: 'ack', request_id: 'ws-ack-image-1', seq: 4, attempt: 1 }));
            await syncWs(bobWs);
            expect(imageTask.events).toHaveLength(4);
            bobWs.close();

            const ws = server.connect('alice');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);

            // Stale seq or mismatched attempt ack does not release buffer.
            ws.send(JSON.stringify({ type: 'ack', request_id: 'ws-ack-image-1', seq: 3, attempt: 1 }));
            ws.send(JSON.stringify({ type: 'ack', request_id: 'ws-ack-image-1', seq: 4, attempt: 2 }));
            await syncWs(ws);
            expect(imageTask.events).toHaveLength(4);

            // Client resumes from seq 2, gets chunk + meta + end, then sends matching ack.
            ws.send(JSON.stringify({ type: 'resume', request_id: 'ws-ack-image-1', from_seq: 2 }));
            const chunkFrame = await nextMsg();
            const metaFrame = await nextMsg();
            const endFrame = await nextMsg();
            expect(chunkFrame.type).toBe('chunk');
            expect(Buffer.from(chunkFrame.data, 'base64').toString('utf8')).toBe(payload);
            expect(metaFrame.type).toBe('meta');
            expect(endFrame).toMatchObject({ type: 'end', seq: 4 });

            ws.send(JSON.stringify({ type: 'ack', request_id: 'ws-ack-image-1', seq: 4, attempt: 1 }));
            await syncWs(ws);
            expect(imageTask.acked).toBe(true);
            expect(imageTask.events).toHaveLength(0);
            expect(imageTask._payloadBytes).toBe(0);

            // 2) Upstream 5xx failed task whose error body + end reached client is also freed on ws ack.
            const failedTask = createDeliveryTask(request, { taskId: 'ws-ack-failed-1', endpoint: 'sd/comfy' });
            appendDeliveryEvent(failedTask, { kind: 'head', data: { status: 500, headers: {} } });
            appendDeliveryEvent(failedTask, { kind: 'chunk', data: Buffer.from('upstream error') });
            appendDeliveryEvent(failedTask, { kind: 'end', data: null });
            failDeliveryTask(failedTask, 'Upstream returned HTTP 500');
            ws.send(JSON.stringify({ type: 'ack', request_id: 'ws-ack-failed-1', seq: 3, attempt: 1 }));
            await syncWs(ws);
            expect(failedTask.events).toHaveLength(0);

            // 3) Persisted main-chat task (`externalAckRequired: true`) ignores ws ack.
            const persistedTask = createDeliveryTask(request, { taskId: 'ws-ack-persisted-1', endpoint: 'chat-completions' });
            setTaskExternalAckRequired(persistedTask, true);
            appendDeliveryEvent(persistedTask, { kind: 'head', data: { status: 200, headers: {} } });
            appendDeliveryEvent(persistedTask, { kind: 'chunk', data: Buffer.from('chat reply') });
            appendDeliveryEvent(persistedTask, { kind: 'end', data: null });
            setDeliveryTaskStatus(persistedTask, 'awaiting_ack');

            ws.send(JSON.stringify({ type: 'ack', request_id: 'ws-ack-persisted-1', seq: 3, attempt: 1 }));
            await syncWs(ws);
            expect(persistedTask.acked).toBe(false);
            expect(persistedTask.events).toHaveLength(3);

            // 4) Explicit attempt: null is treated as omitted (not coerced to 0).
            const nullAttemptTask = createDeliveryTask(request, { taskId: 'ws-ack-null-attempt-1', endpoint: 'sd/comfy' });
            appendDeliveryEvent(nullAttemptTask, { kind: 'head', data: { status: 200, headers: {} } });
            appendDeliveryEvent(nullAttemptTask, { kind: 'chunk', data: Buffer.from('ok') });
            appendDeliveryEvent(nullAttemptTask, { kind: 'end', data: null });
            completeDeliveryTask(nullAttemptTask);

            ws.send(JSON.stringify({ type: 'ack', request_id: 'ws-ack-null-attempt-1', seq: 3, attempt: null }));
            await syncWs(ws);
            expect(nullAttemptTask.acked).toBe(true);
            expect(nullAttemptTask.events).toHaveLength(0);

            ws.close();
        } finally { await server.close(); }
    });

    test('ws defer_persist pauses fallback timer and socket close restores fallback timer', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: { model: 'gpt-4o' } };
            const task = createDeliveryTask(request, { taskId: 'ws-defer-1', endpoint: 'chat-completions' });
            attachChatPersistence(task, { request, persistTarget: { kind: 'group', id: 'ws-defer-grp' } });
            await completePersistedTask(task, { text: 'round 1' });
            const state = getChatPersistenceState(task);
            expect(state.persistenceTimer).not.toBeNull();

            const ws = server.connect('good');
            await waitOpen(ws);
            ws.send(JSON.stringify({ type: 'defer_persist', request_id: 'ws-defer-1', attempt: 1 }));
            await syncWs(ws);
            expect(state.persistenceTimer).toBeNull();

            // Socket disconnect must re-arm fallback persistence timer.
            ws.close();
            await waitClose(ws);
            await flushAsync(4);
            expect(state.persistenceTimer).not.toBeNull();
            clearTimeout(state.persistenceTimer);
            state.persistenceTimer = null;
        } finally { await server.close(); }
    });

    test('ws ack_persist settles awaiting_ack task, clears fallback timer across resume_persist, and prevents fallback disk write', async () => {
        const server = await startTestServer({
            verifyTicket: (ticket) => ({ user_handle: ticket === 'bob' ? 'bob' : 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: { model: 'gpt-4o' } };
            const task = createDeliveryTask(request, { taskId: 'ws-ack-persist-1', endpoint: 'chat-completions' });
            attachChatPersistence(task, { request, persistTarget: { kind: 'group', id: 'ws-ack-persist-grp' } });
            appendDeliveryEvent(task, { kind: 'chunk', data: Buffer.from('...') });
            await completePersistedTask(task, { text: '...' });
            const state = getChatPersistenceState(task);
            expect(task.status).toBe('awaiting_ack');

            // Non-owner ack_persist is ignored.
            const bobWs = server.connect('bob');
            await waitOpen(bobWs);
            bobWs.send(JSON.stringify({ type: 'ack_persist', request_id: 'ws-ack-persist-1', attempt: 1 }));
            await syncWs(bobWs);
            expect(task.status).toBe('awaiting_ack');
            expect(task.acked).toBe(false);
            bobWs.close();

            const ws = server.connect('alice');
            await waitOpen(ws);

            // Stale attempt ack_persist is ignored.
            ws.send(JSON.stringify({ type: 'ack_persist', request_id: 'ws-ack-persist-1', attempt: 2 }));
            await syncWs(ws);
            expect(task.status).toBe('awaiting_ack');

            // Real tool-stop sequence: defer_persist -> ack_persist -> resume_persist.
            ws.send(JSON.stringify({ type: 'defer_persist', request_id: 'ws-ack-persist-1', attempt: 1 }));
            ws.send(JSON.stringify({ type: 'ack_persist', request_id: 'ws-ack-persist-1', attempt: 1 }));
            ws.send(JSON.stringify({ type: 'resume_persist', request_id: 'ws-ack-persist-1', attempt: 1 }));
            await syncWs(ws);

            expect(task.acked).toBe(true);
            expect(task.status).toBe('completed');
            expect(task.persisted).toBe(false);
            expect(task.events).toHaveLength(0);
            expect(state.persistenceTimer).toBeNull();
            expect(await persistTaskIfUnacked(task)).toBe(false);

            ws.close();
        } finally { await server.close(); }
    });

    test('resume during persisting waits for settle promise before sending terminal meta and end', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            const task = createDeliveryTask(request, { taskId: 'persisting-race-1', endpoint: 'chat-completions' });
            setTaskExternalAckRequired(task, true);
            appendDeliveryEvent(task, { kind: 'head', data: { status: 200, headers: {} } });
            appendDeliveryEvent(task, { kind: 'chunk', data: Buffer.from('final text', 'utf8') });
            setDeliveryTaskStatus(task, 'awaiting_ack');
            appendDeliveryEvent(task, { kind: 'meta', data: { generation_id: task.id, persisted: false, status: 'awaiting_ack' } });
            appendDeliveryEvent(task, { kind: 'end', data: null });

            // Enter persisting state with an in-flight settle promise.
            setDeliveryTaskStatus(task, 'persisting');
            let resolvePersist;
            const persistPromise = new Promise((resolve) => { resolvePersist = resolve; });
            setTaskSettlePromise(task, persistPromise);

            const ws = server.connect('good');
            await waitOpen(ws);
            const received = trackMessages(ws);

            ws.send(JSON.stringify({ type: 'resume', request_id: 'persisting-race-1', from_seq: 1 }));
            await syncWs(ws);
            // Must NOT emit stale awaiting_ack / persisted:false while disk write is in flight.
            expect(received).toEqual([]);

            markDeliveryTaskPersisted(task);
            completeDeliveryTask(task);
            resolvePersist();
            await flushAsync();
            await syncWs(ws);

            const metaFrame = received.find(f => f.type === 'meta');
            const endFrame = received.find(f => f.type === 'end');
            expect(metaFrame?.meta).toMatchObject({
                generation_id: 'persisting-race-1',
                persisted: true,
                status: 'completed',
            });
            expect(endFrame?.type).toBe('end');
            ws.close();
        } finally { await server.close(); }
    });

    test('wire frames carry attempt and server ignores stale-attempt subscribe, resume, unsubscribe, and ack frames', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            const task1 = createDeliveryTask(request, { taskId: 'attempt-fence-1', endpoint: 'sd/comfy' });
            expect(task1.attempt).toBe(1);
            appendDeliveryEvent(task1, { kind: 'head', data: { status: 502, headers: {} } });
            appendDeliveryEvent(task1, { kind: 'end', data: null });

            // Retry recycles taskId -> attempt 2.
            const task2 = createDeliveryTask(request, { taskId: 'attempt-fence-1', endpoint: 'sd/comfy' });
            expect(task2.attempt).toBe(2);

            const ws = server.connect('good');
            await waitOpen(ws);
            const received = trackMessages(ws);

            // Subscribe on attempt 2.
            ws.send(JSON.stringify({ type: 'resume', request_id: 'attempt-fence-1', from_seq: 1, attempt: 2 }));
            await syncWs(ws);

            // Stale attempt-1 resume & unsubscribe must NOT evict or cancel the active attempt-2 subscription.
            ws.send(JSON.stringify({ type: 'resume', request_id: 'attempt-fence-1', from_seq: 1, attempt: 1 }));
            ws.send(JSON.stringify({ type: 'unsubscribe', request_id: 'attempt-fence-1', attempt: 1 }));
            await syncWs(ws);

            appendDeliveryEvent(task2, { kind: 'head', data: { status: 200, headers: {} } });
            appendDeliveryEvent(task2, { kind: 'chunk', data: Buffer.from('attempt2-ok', 'utf8') });
            appendDeliveryEvent(task2, { kind: 'meta', data: { generation_id: 'attempt-fence-1', persisted: false, status: 'completed' } });
            appendDeliveryEvent(task2, { kind: 'end', data: null });
            completeDeliveryTask(task2);
            await syncWs(ws);

            expect(received).toMatchObject([
                { type: 'head', request_id: 'attempt-fence-1', seq: 1, attempt: 2, status: 200 },
                { type: 'chunk', request_id: 'attempt-fence-1', seq: 2, attempt: 2 },
                { type: 'meta', request_id: 'attempt-fence-1', seq: 3, attempt: 2 },
                { type: 'end', request_id: 'attempt-fence-1', seq: 4, attempt: 2 },
            ]);

            // Stale attempt-1 ack must NOT release attempt-2's buffer; matching attempt-2 ack DOES.
            ws.send(JSON.stringify({ type: 'ack', request_id: 'attempt-fence-1', seq: 4, attempt: 1 }));
            await syncWs(ws);
            expect(task2.events).toHaveLength(4);

            ws.send(JSON.stringify({ type: 'ack', request_id: 'attempt-fence-1', seq: 4, attempt: 2 }));
            await syncWs(ws);
            expect(task2.events).toHaveLength(0);

            // Missing task echoes requested attempt on not_found error frame so attempt-bound client matches it.
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'resume', request_id: 'missing-attempt-task', from_seq: 1, attempt: 3 }));
            const notFoundFrame = await nextMsg();
            expect(notFoundFrame).toMatchObject({
                type: 'error',
                request_id: 'missing-attempt-task',
                code: 'not_found',
                attempt: 3,
            });
            ws.close();
        } finally { await server.close(); }
    });

    test('unsubscribe cancels a subscribe waiting on waitForTaskSettle without ghost replay', async () => {
        const server = await startTestServer({
            verifyTicket: (t) => (t === 'good' ? { user_handle: 'alice' } : null),
        });
        try {
            const request = { user: { profile: { handle: 'alice' } } };
            const task = createDeliveryTask(request, { taskId: 'settle-unsub-1', endpoint: 'chat' });
            appendDeliveryEvent(task, { kind: 'head', data: { status: 200, headers: {} } });
            appendDeliveryEvent(task, { kind: 'chunk', data: Buffer.from('should-not-replay', 'utf8') });
            appendDeliveryEvent(task, { kind: 'end', data: null });
            setDeliveryTaskStatus(task, 'persisting');

            let releaseSettle;
            setTaskSettlePromise(task, new Promise((resolve) => {
                releaseSettle = resolve;
            }));

            const ws = server.connect('good');
            await waitOpen(ws);
            const received = trackMessages(ws);

            // Start resume while task is still settling, then unsubscribe before settle finishes.
            ws.send(JSON.stringify({ type: 'resume', request_id: 'settle-unsub-1', from_seq: 1, attempt: 1 }));
            await syncWs(ws);

            // Stale attempt unsubscribe must not cancel the pending attempt-1 wait,
            // while matching attempt-1 unsubscribe cancels it cleanly.
            ws.send(JSON.stringify({ type: 'unsubscribe', request_id: 'settle-unsub-1', attempt: 99 }));
            await syncWs(ws);
            ws.send(JSON.stringify({ type: 'unsubscribe', request_id: 'settle-unsub-1', attempt: 1 }));
            await syncWs(ws);

            completeDeliveryTask(task);
            releaseSettle();
            await flushAsync();
            await syncWs(ws);

            expect(received).toEqual([]);
            ws.close();
        } finally { await server.close(); }
    });

    test('closes connection with 1009 when an incoming frame exceeds maxPayload without crashing server', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        const uncaught = [];
        const record = (err) => { uncaught.push(err); };
        process.prependListener('uncaughtException', record);
        try {
            const ws = server.connect('good');
            ws.on('error', () => {});
            await waitOpen(ws);

            const closed = new Promise((resolve) => {
                ws.once('close', (code) => resolve(code));
            });
            ws.send('x'.repeat(WS_DELIVERY_MAX_PAYLOAD_BYTES + 1024));
            const closeCode = await closed;
            expect(closeCode).toBe(1009);
            expect(uncaught).toEqual([]);
        } finally {
            process.removeListener('uncaughtException', record);
            await server.close();
        }
    });

    test('opens concurrent transient media sessions without arbitrary caps and cleans up _sandbox_tmp on socket close', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-ws-transient-sessions-'));
        const savedDataRoot = globalThis.DATA_ROOT;
        globalThis.DATA_ROOT = tmpRoot;
        const userA = `ws-session-a-${crypto.randomUUID()}`;

        const waitForDirectoryEmpty = (dirPath) => new Promise((resolve) => {
            if (!fs.existsSync(dirPath) || fs.readdirSync(dirPath).length === 0) {
                resolve();
                return;
            }
            const watcher = fs.watch(dirPath, () => {
                if (!fs.existsSync(dirPath) || fs.readdirSync(dirPath).length === 0) {
                    watcher.close();
                    resolve();
                }
            });
            watcher.on('error', () => {
                watcher.close();
                resolve();
            });
            if (!fs.existsSync(dirPath) || fs.readdirSync(dirPath).length === 0) {
                watcher.close();
                resolve();
            }
        });

        try {
            const server = await startTestServer({
                verifyTicket: (ticket) => ({ user_handle: ticket }),
            });
            try {
                const ws = server.connect(userA);
                await waitOpen(ws);
                const nextMsg = makeMsgQueue(ws);

                const sessionCount = 20;
                for (let i = 0; i < sessionCount; i += 1) {
                    ws.send(JSON.stringify({ type: 'session_open' }));
                }

                const frames = [];
                for (let i = 0; i < sessionCount; i += 1) {
                    frames.push(await nextMsg());
                }
                expect(frames.every(f => f.type === 'session_opened' && typeof f.session_id === 'string')).toBe(true);

                const sandboxDir = path.join(getUserDirectories(userA).userImages, '_sandbox_tmp');
                expect(fs.readdirSync(sandboxDir)).toHaveLength(sessionCount);

                const emptyAfterFirstClose = waitForDirectoryEmpty(sandboxDir);
                const closed = waitClose(ws);
                ws.close();
                await Promise.all([closed, emptyAfterFirstClose]);
                expect(fs.readdirSync(sandboxDir)).toHaveLength(0);

                // Reopening after disconnect succeeds cleanly and also cleans up on close.
                const ws2 = server.connect(userA);
                await waitOpen(ws2);
                const nextMsg2 = makeMsgQueue(ws2);
                ws2.send(JSON.stringify({ type: 'session_open' }));
                const reopened = await nextMsg2();
                expect(reopened.type).toBe('session_opened');

                const emptyAfterSecondClose = waitForDirectoryEmpty(sandboxDir);
                const closed2 = waitClose(ws2);
                ws2.close();
                await Promise.all([closed2, emptyAfterSecondClose]);
                expect(fs.readdirSync(sandboxDir)).toHaveLength(0);
            } finally {
                await server.close();
            }
        } finally {
            globalThis.DATA_ROOT = savedDataRoot;
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});

describe('ws-delivery HTTP-to-WS end-to-end', () => {
    async function startDispatchServer() {
        const app = express();
        app.use(express.json());
        app.use((req, res, next) => {
            req.user = { profile: { handle: 'alice' }, directories: {} };
            next();
        });
        app.post('/api/backends/chat-completions/generate', (req, res) =>
            runLukerDispatch(req, res, {
                endpoint: 'chat-completions',
                select: () => async (ctx) => {
                    ctx.emit.chunk(new Uint8Array([104, 105])); // 'hi'
                    ctx.emit.end();
                },
            }));
        const httpServer = http.createServer(app);
        const sockets = new Set();
        httpServer.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
        const delivery = createDeliveryServer({ httpServer, verifyTicket: () => ({ user_handle: 'alice' }) });
        await new Promise(r => httpServer.listen(0, '127.0.0.1', r));
        return {
            port: httpServer.address().port,
            close: async () => {
                const closed = [...sockets].map(socket => new Promise(resolve => socket.once('close', resolve)));
                delivery.close();
                httpServer.closeAllConnections();
                await new Promise(resolve => httpServer.close(resolve));
                await Promise.all(closed);
            },
        };
    }

    test('end-to-end: HTTP POST -> task created -> WS subscribe -> chunk delivered', async () => {
        const server = await startDispatchServer();
        let ws = null;
        try {
            const requestId = 'e2e-1';
            const httpResp = await fetch(`http://127.0.0.1:${server.port}/api/backends/chat-completions/generate`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-luker-request-id': requestId },
                body: '{}',
            });
            expect(httpResp.status).toBe(200);
            expect(httpResp.headers.get('x-luker-generation-id')).toBe(requestId);
            await httpResp.json();

            ws = new WebSocket(`ws://127.0.0.1:${server.port}/api/ws-delivery`, ['luker-ws-ticket.dummy']);
            await new Promise((resolve, reject) => {
                ws.once('open', resolve);
                ws.once('error', reject);
            });
            const messages = [];
            const done = new Promise((resolve, reject) => {
                ws.on('message', (raw) => {
                    const msg = JSON.parse(String(raw));
                    messages.push(msg);
                    if (msg.type === 'end') resolve();
                });
                ws.once('error', reject);
            });
            ws.send(JSON.stringify({ type: 'resume', request_id: requestId, from_seq: 1 }));
            await done;
            const chunkMsg = messages.find(m => m.type === 'chunk');
            expect(chunkMsg.data).toBe(Buffer.from([104, 105]).toString('base64'));
            const metaIdx = messages.findIndex(m => m.type === 'meta');
            const endIdx = messages.findIndex(m => m.type === 'end');
            expect(metaIdx).toBeGreaterThan(-1);
            expect(endIdx).toBeGreaterThan(metaIdx);
            expect(messages[metaIdx].meta).toEqual(expect.objectContaining({
                generation_id: requestId,
                persisted: expect.any(Boolean),
                status: expect.any(String),
            }));
        } finally {
            if (ws && ws.readyState !== WebSocket.CLOSED) {
                const closed = new Promise(resolve => ws.once('close', resolve));
                ws.close();
                await closed;
            }
            await server.close();
        }
    });
});
