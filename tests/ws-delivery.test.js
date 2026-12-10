import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import WebSocket from 'ws';
import { createDeliveryServer } from '../src/ws-delivery.js';
import { router as chatCompletionsRouter } from '../src/endpoints/backends/chat-completions.js';
import { generationControlRouter } from '../src/endpoints/generation-control.js';
import { runLukerDispatch } from '../src/luker-dispatch/runner.js';
import {
    createGenerationJob,
    appendGenerationEvent,
    accumulateChunkTextIntoJob,
    finalizeJobProtocolStream,
    completeGenerationJobFromText,
    persistGenerationJobIfUnacked,
    acknowledgeGenerationJobsForRequest,
    failGenerationJob,
    getJobDisplayText,
    subscribeToJob,
} from '../src/endpoints/backends/luker-generation.js';
import { initStorage } from '../src/storage/index.js';
import { flushChatBackups } from '../src/chats/backups.js';
import { currentScopeForResources } from './harness/storage-scope.js';

async function startTestServer({ verifyTicket, requestHandler = null }) {
    const httpServer = http.createServer(requestHandler || ((req, res) => res.end('ok')));
    const sockets = new Set();
    const clients = new Set();
    httpServer.on('connection', (socket) => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
    });
    const delivery = createDeliveryServer({ httpServer, verifyTicket });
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
        // Attach an error handler so a 401 upgrade rejection doesn't propagate as
        // an unhandled error before the close event fires.
        ws.on('error', () => {});
        ws.once('close', r);
    });
}

// Buffer messages so callers can request them sequentially without racing the
// socket. Without a buffer, back-to-back replay frames from the server may be
// delivered before a second `once('message')` listener attaches.
function makeMsgQueue(ws) {
    const pending = [];
    const waiters = [];
    ws.on('message', (data) => {
        const parsed = JSON.parse(String(data));
        if (waiters.length) waiters.shift()(parsed);
        else pending.push(parsed);
    });
    ws.on('error', (err) => {
        while (waiters.length) waiters.shift()(Promise.reject(err));
    });
    return () => new Promise((resolve) => {
        if (pending.length) resolve(pending.shift());
        else waiters.push(resolve);
    });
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
            const job = createGenerationJob(request, { job_id: 'deliv-1', persist_target: null });
            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'subscribe', request_id: 'deliv-1' }));
            // Give server tick to register subscription
            await new Promise(r => setTimeout(r, 20));
            appendGenerationEvent(job, { kind: 'chunk', data: Buffer.from([65, 66, 67]).toString('base64') });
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
            createGenerationJob(request, { job_id: 'deliv-2', persist_target: null });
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
            const job = createGenerationJob(request, { job_id: 'b64-test-1', persist_target: null });
            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'subscribe', request_id: 'b64-test-1' }));
            await new Promise(r => setTimeout(r, 20));
            // Emit via ctx.emit.chunk pattern: raw Uint8Array bytes
            appendGenerationEvent(job, { kind: 'chunk', data: new Uint8Array([104, 105]) });
            const msg = await nextMsg();
            expect(msg.type).toBe('chunk');
            expect(msg.data).toBe(Buffer.from([104, 105]).toString('base64')); // 'aGk='
            ws.close();
        } finally { await server.close(); }
    });

    test('encoded string chunk data passes through unchanged', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            const job = createGenerationJob(request, { job_id: 'b64-test-2', persist_target: null });
            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'subscribe', request_id: 'b64-test-2' }));
            await new Promise(r => setTimeout(r, 20));
            const preEncoded = Buffer.from([1, 2, 3]).toString('base64');
            appendGenerationEvent(job, { kind: 'chunk', data: preEncoded });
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
            const job = createGenerationJob(request, { job_id: 'meta-test-1', persist_target: null });
            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'subscribe', request_id: 'meta-test-1' }));
            await new Promise(r => setTimeout(r, 20));
            appendGenerationEvent(job, { kind: 'meta', data: { generation_id: 'meta-test-1', persisted: true, status: 'completed' } });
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
            const job = createGenerationJob(request, { job_id: 'deliv-3', persist_target: null });
            // Pre-populate events
            appendGenerationEvent(job, { kind: 'chunk', data: 'AQ==' });
            appendGenerationEvent(job, { kind: 'chunk', data: 'Ag==' });
            appendGenerationEvent(job, { kind: 'chunk', data: 'Aw==' });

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

    // Zombie-subscription dedup: after a network flap the client opens a
    // fresh WS (ws2) and re-subscribes to an in-flight job. Server hasn't
    // detected ws1's death yet (pong timeout is 70s). Without cross-socket
    // dedup, ws1 and ws2 both hold live subscribers for the same job, and
    // every future event is delivered on both — cheap when ws1's TCP is
    // truly dead, but a duplication vector when ws1 is only degraded /
    // partially reachable. Fix: when a same-user subscribe/resume arrives
    // for a request_id that already has a subscriber from an OLDER socket,
    // the older socket's subscription is torn down first.
    test('re-subscribe from same user retires the older socket subscription', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            const job = createGenerationJob(request, { job_id: 'dedup-1', persist_target: null });

            const ws1 = server.connect('good');
            await waitOpen(ws1);
            const nextMsg1 = makeMsgQueue(ws1);
            ws1.send(JSON.stringify({ type: 'subscribe', request_id: 'dedup-1' }));
            await new Promise(r => setTimeout(r, 20));

            // Second connection from same user, subscribes to same job (the
            // client thinks ws1 is dead and is reconnecting).
            const ws2 = server.connect('good');
            await waitOpen(ws2);
            const nextMsg2 = makeMsgQueue(ws2);
            ws2.send(JSON.stringify({ type: 'resume', request_id: 'dedup-1', from_seq: 1 }));
            await new Promise(r => setTimeout(r, 20));

            // A fresh event now: only ws2 should receive it. ws1's zombie
            // subscription must have been retired by the server when ws2
            // subscribed.
            appendGenerationEvent(job, { kind: 'chunk', data: Buffer.from([88]).toString('base64') });

            const msg2 = await nextMsg2();
            expect(msg2.type).toBe('chunk');
            expect(msg2.data).toBe(Buffer.from([88]).toString('base64'));

            // ws1 should NOT receive it. Race a short window against the
            // possibility of an unwanted duplicate delivery.
            const raced = await Promise.race([
                nextMsg1().then(m => ({ got: m })),
                new Promise(r => setTimeout(() => r({ got: null }), 100)),
            ]);
            expect(raced.got).toBeNull();

            ws1.close();
            ws2.close();
        } finally { await server.close(); }
    });

    // Malformed ws frame from client does not surface as uncaughtException
    // (or a raw socket error mid-handshake) causes the ws Receiver on the
    // server-side WebSocket instance to emit 'error'. Prior to the fix in
    // ws-delivery.js, neither the wss connection ws nor the pre-upgrade raw
    // net.Socket had an 'error' listener, so the error bubbled to
    // process.uncaughtException — which server-main.js handles by exiting
    // the entire server process. The receiver-error path is exercised here;
    // the raw-socket handler in onUpgrade is defensive coverage for the same
    // class of client-side network failures during handshake.
    test('malformed ws frame from client does not surface as uncaughtException', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        const uncaught = [];
        const record = (err) => { uncaught.push(err); };
        // prependListener beats jest-installed handlers so we observe whether
        // the ws-delivery path really let an error through.
        process.prependListener('uncaughtException', record);
        try {
            const ws = server.connect('good');
            // Client-side noop error handler — unrelated wiring shouldn't
            // pollute the process-level probe.
            ws.on('error', () => {});
            await waitOpen(ws);
            // Bypass ws.send() masking + framing and write raw bytes.
            // 0xFF sets RSV2 and RSV3 (RFC 6455 §5.2); the server-side ws
            // Receiver parses the frame, fails validation, and — critically —
            // emits the RangeError as an 'error' on the WebSocket instance.
            // The stack matches the production crash trace users hit:
            // `TCP.onStreamRead (node:internal/stream_base_commons)`.
            ws._socket.write(Buffer.from([0xFF, 0x80, 0, 0, 0, 0]));
            // Give the server-side receiver time to parse and emit.
            await new Promise(r => setTimeout(r, 200));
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

    test('foreground retry reusing the same job_id delivers all new frames without hanging', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            const job1 = createGenerationJob(request, { job_id: 'retry-same-id', persist_target: null });
            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);

            // Attempt 1 completes with an upstream 502 error response and end frame.
            ws.send(JSON.stringify({ type: 'resume', request_id: 'retry-same-id', from_seq: 1 }));
            await new Promise(r => setTimeout(r, 20));
            appendGenerationEvent(job1, { kind: 'head', data: { status: 502, headers: {} } });
            appendGenerationEvent(job1, { kind: 'chunk', data: Buffer.from('bad gateway').toString('base64') });
            appendGenerationEvent(job1, { kind: 'end', data: null });
            expect((await nextMsg()).type).toBe('head');
            expect((await nextMsg()).type).toBe('chunk');
            expect((await nextMsg()).type).toBe('end');

            // Attempt 2 recycles the same job_id and emits head/chunk/end BEFORE
            // the client sends its second resume (mirroring runner setImmediate).
            const job2 = createGenerationJob(request, { job_id: 'retry-same-id', persist_target: null });
            appendGenerationEvent(job2, { kind: 'head', data: { status: 200, headers: {} } });
            appendGenerationEvent(job2, { kind: 'chunk', data: Buffer.from('recovered').toString('base64') });
            appendGenerationEvent(job2, { kind: 'end', data: null });

            // Client now subscribes for Attempt 2 on the same live WS.
            ws.send(JSON.stringify({ type: 'resume', request_id: 'retry-same-id', from_seq: 1 }));
            const m1 = await nextMsg();
            const m2 = await nextMsg();
            const m3 = await nextMsg();
            expect(m1).toMatchObject({ type: 'head', status: 200 });
            expect(m2).toMatchObject({ type: 'chunk', data: Buffer.from('recovered').toString('base64') });
            expect(m3.type).toBe('end');
            ws.close();
        } finally { await server.close(); }
    });

    test('tool-call reply retains replay events past unacked grace period so reconnecting client resumes cleanly', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = {
                user: { profile: { handle: 'alice' }, directories: {} },
                body: { model: 'gpt-4o', chat_completion_source: 'openai', stream: true },
            };
            const job = createGenerationJob(request, {
                job_id: 'tool-reply-unacked-1',
                endpoint: 'chat-completions',
                persist_target: { kind: 'character', avatar_url: 'Hero.png', file_name: 'chat.jsonl' },
            });
            const ssePart1 = 'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"reply","arguments":"{\\"body\\":\\"Hello"}}]}}]}\n\n';
            const ssePart2 = 'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":" world\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n';
            appendGenerationEvent(job, { kind: 'head', data: { status: 200, headers: { 'content-type': 'text/event-stream' } } });
            appendGenerationEvent(job, { kind: 'chunk', data: Buffer.from(ssePart1, 'utf8') });
            accumulateChunkTextIntoJob(job, Buffer.from(ssePart1, 'utf8'));
            appendGenerationEvent(job, { kind: 'chunk', data: Buffer.from(ssePart2, 'utf8') });
            accumulateChunkTextIntoJob(job, Buffer.from(ssePart2, 'utf8'));
            finalizeJobProtocolStream(job);
            await completeGenerationJobFromText(request, job, job.text || '');
            appendGenerationEvent(job, { kind: 'meta', data: { generation_id: job.id, persisted: false, status: job.status } });
            appendGenerationEvent(job, { kind: 'end', data: null });

            // Grace timer expires while client is backgrounded/disconnected.
            const persisted = await persistGenerationJobIfUnacked(job);
            expect(persisted).toBe(false);
            expect(job.status).toBe('completed');
            expect(job.events.length).toBeGreaterThan(0);

            // Client reconnects and resumes from seq 3 (missed chunk 2 + meta + end).
            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'resume', request_id: 'tool-reply-unacked-1', from_seq: 3 }));
            const mChunk = await nextMsg();
            const mMeta = await nextMsg();
            const mEnd = await nextMsg();
            expect(mChunk.type).toBe('chunk');
            expect(Buffer.from(mChunk.data, 'base64').toString('utf8')).toBe(ssePart2);
            expect(mMeta.type).toBe('meta');
            expect(mMeta.meta.status).toBe('completed');
            expect(mEnd.type).toBe('end');
            ws.close();
        } finally { await server.close(); }
    });

    test('extension chat job without persistTarget stays completed and replayable after unacked grace period', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = {
                user: { profile: { handle: 'alice' }, directories: {} },
                body: { model: 'deepseek-chat', chat_completion_source: 'custom', stream: true },
            };
            const job = createGenerationJob(request, {
                job_id: 'ext-no-persist-target-1',
                endpoint: 'chat-completions',
                persist_target: null,
            });
            appendGenerationEvent(job, { kind: 'head', data: { status: 200, headers: {} } });
            appendGenerationEvent(job, { kind: 'chunk', data: Buffer.from('data: {"choices":[{"index":0,"delta":{"content":"search result"}}]}\n\n', 'utf8') });
            appendGenerationEvent(job, { kind: 'meta', data: { generation_id: job.id, persisted: false, status: 'awaiting_ack' } });
            appendGenerationEvent(job, { kind: 'end', data: null });
            await completeGenerationJobFromText(request, job, 'search result');

            const persisted = await persistGenerationJobIfUnacked(job);
            expect(persisted).toBe(false);
            expect(job.status).toBe('completed');
            expect(job.error).toBe('');

            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'resume', request_id: 'ext-no-persist-target-1', from_seq: 2 }));
            expect((await nextMsg()).type).toBe('chunk');
            expect((await nextMsg()).type).toBe('meta');
            expect((await nextMsg()).type).toBe('end');
            ws.close();
        } finally { await server.close(); }
    });

    test('server-persisted job updates replayed meta.persisted=true and handles released replay buffer without hanging', async () => {
        const tempRoot = (await currentScopeForResources().directory('ws-delivery-persisted-replay')).path;
        const groupChatsDir = path.join(tempRoot, 'group_chats');
        const backupsDir = path.join(tempRoot, 'backups');
        await fs.mkdir(groupChatsDir, { recursive: true });
        await fs.mkdir(backupsDir, { recursive: true });
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => ({ root: tempRoot, chats: tempRoot, groupChats: groupChatsDir, backups: backupsDir }),
        });
        const groupId = 'group-ws-replay';
        await fs.writeFile(path.join(groupChatsDir, `${groupId}.jsonl`), `${JSON.stringify({ chat_metadata: {} })}\n`, 'utf8');

        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = {
                user: {
                    profile: { handle: 'alice' },
                    directories: { root: tempRoot, chats: tempRoot, groupChats: groupChatsDir, backups: backupsDir },
                },
                body: { model: 'gpt-4o', chat_completion_source: 'openai', stream: true },
            };
            const job = createGenerationJob(request, {
                job_id: 'persisted-replay-1',
                endpoint: 'chat-completions',
                persist_target: { kind: 'group', id: groupId, char_name: 'Iris' },
            });
            appendGenerationEvent(job, { kind: 'head', data: { status: 200, headers: {} } });
            appendGenerationEvent(job, { kind: 'chunk', data: Buffer.from('final reply', 'utf8') });
            await completeGenerationJobFromText(request, job, 'final reply');
            // Meta was emitted BEFORE fallback persistence ran, so its recorded persisted flag is false.
            appendGenerationEvent(job, { kind: 'meta', data: { generation_id: job.id, persisted: false, status: 'awaiting_ack' } });
            appendGenerationEvent(job, { kind: 'end', data: null });

            const persisted = await persistGenerationJobIfUnacked(job);
            expect(persisted).toBe(true);

            // 1) Normal resume while buffer is still retained refreshes meta.persisted -> true.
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

            // 2) Resume starting right at the terminal `end` frame (client already
            //    received the pre-persistence `meta` and only missed `end`) must
            //    still emit a seq-less `meta.persisted: true` refresh before `end`.
            const endSeq = Number(job.lastSeq);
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

            // 3) If events were later evicted/released, resume must NOT hang: it emits meta + replay_persisted.
            job.events.length = 0;
            const ws2 = server.connect('good');
            await waitOpen(ws2);
            const nextMsg2 = makeMsgQueue(ws2);
            ws2.send(JSON.stringify({ type: 'resume', request_id: 'persisted-replay-1', from_seq: 2 }));
            const gapMeta = await nextMsg2();
            const gapErr = await nextMsg2();
            expect(gapMeta.type).toBe('meta');
            expect(gapMeta.meta.persisted).toBe(true);
            expect(gapErr).toMatchObject({ type: 'error', code: 'replay_persisted', request_id: 'persisted-replay-1' });
            ws2.close();
        } finally {
            flushChatBackups(backupsDir);
            await server.close();
        }
    });

    test('resume on released non-persisted or failed terminal jobs terminates cleanly instead of hanging', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };

            // Case A: completed + acked (events released) -> replay_unavailable
            const ackedJob = createGenerationJob(request, { job_id: 'released-acked-1', persist_target: null });
            appendGenerationEvent(ackedJob, { kind: 'head', data: { status: 200, headers: {} } });
            appendGenerationEvent(ackedJob, { kind: 'chunk', data: Buffer.from('ok', 'utf8') });
            await completeGenerationJobFromText(request, ackedJob, 'ok');
            acknowledgeGenerationJobsForRequest(request, ['released-acked-1']);

            // Case B: failed job without an error event in job.events -> failed error frame
            const failedJob = createGenerationJob(request, { job_id: 'failed-no-event-1', persist_target: null });
            failGenerationJob(failedJob, 'upstream timeout');

            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);

            ws.send(JSON.stringify({ type: 'resume', request_id: 'released-acked-1', from_seq: 1 }));
            const ackedReply = await nextMsg();
            expect(ackedReply).toMatchObject({ type: 'error', code: 'replay_unavailable', request_id: 'released-acked-1' });

            ws.send(JSON.stringify({ type: 'resume', request_id: 'failed-no-event-1', from_seq: 1 }));
            const failedReply = await nextMsg();
            expect(failedReply).toMatchObject({ type: 'error', code: 'failed', request_id: 'failed-no-event-1', message: 'upstream timeout' });
            ws.close();
        } finally { await server.close(); }
    });

    test('retry reusing job_id evicts stale WS subscription without stranding active /jobs/events-stream SSE listener', async () => {
        const app = express();
        app.use((req, _res, next) => {
            req.user = { profile: { handle: 'alice' }, directories: {} };
            next();
        });
        app.use('/api/backends/chat-completions', chatCompletionsRouter);

        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
            requestHandler: app,
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            const jobId = 'retry-sse-survives-1';
            const job1 = createGenerationJob(request, { job_id: jobId, persist_target: null });
            appendGenerationEvent(job1, { kind: 'head', data: { status: 502, headers: {} } });

            // Attempt 1 WS client subscribes and receives head (not yet terminal).
            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'resume', request_id: jobId, from_seq: 1 }));
            expect(await nextMsg()).toMatchObject({ type: 'head', status: 502 });

            // Another tab opens GET /jobs/events-stream SSE recovery stream while Attempt 1 is active.
            let sseReadyResolve;
            const sseReady = new Promise((resolve) => { sseReadyResolve = resolve; });
            const sseCompleted = new Promise((resolve, reject) => {
                const req = http.get(
                    `http://127.0.0.1:${server.port}/api/backends/chat-completions/jobs/events-stream?id=${encodeURIComponent(jobId)}&after_seq=0`,
                    { agent: false },
                    (res) => {
                        let body = '';
                        res.setEncoding('utf8');
                        res.on('data', (chunk) => {
                            body += chunk;
                            if (body.includes('"status":"running"')) {
                                sseReadyResolve();
                            }
                        });
                        res.on('end', () => resolve({ statusCode: res.statusCode, body }));
                        res.on('error', reject);
                    },
                );
                req.on('error', reject);
            });
            await sseReady;

            // Attempt 2 recycles the same job_id and emits frames BEFORE WS client re-subscribes.
            const job2 = createGenerationJob(request, { job_id: jobId, persist_target: null });
            appendGenerationEvent(job2, { kind: 'head', data: { status: 200, headers: {} } });
            appendGenerationEvent(job2, { kind: 'chunk', data: Buffer.from('retry-ok', 'utf8') });
            await completeGenerationJobFromText(request, job2, 'retry-ok');
            acknowledgeGenerationJobsForRequest(request, [jobId]);
            appendGenerationEvent(job2, { kind: 'end', data: null });

            // Stale Attempt 1 WS subscription must NOT have received early Attempt 2 frames unsolicited.
            const unsolicited = await Promise.race([
                nextMsg().then((m) => ({ got: m })),
                new Promise((r) => setTimeout(() => r({ got: null }), 40)),
            ]);
            expect(unsolicited.got).toBeNull();

            // Active SSE recovery stream must NOT be stranded: it receives retry events + terminal status and ends cleanly.
            const sseResult = await sseCompleted;
            expect(sseResult.statusCode).toBe(200);
            expect(sseResult.body).toContain('"status":"completed"');
            expect(sseResult.body).toContain('"text":"retry-ok"');

            ws.close();
        } finally {
            await server.close();
        }
    });

    test('synchronous replay stops after the first terminal frame when job.events holds a trailing error after aborted', async () => {
        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
        });
        try {
            const request = { user: { profile: { handle: 'alice' }, directories: {} }, body: {} };
            const job = createGenerationJob(request, { job_id: 'double-terminal-replay', persist_target: null });
            appendGenerationEvent(job, { kind: 'head', data: { status: 200, headers: {} } });
            appendGenerationEvent(job, { kind: 'error', data: { code: 'aborted', message: 'Aborted by inspector' } });
            appendGenerationEvent(job, { kind: 'error', data: { code: 'failed', message: 'Trailing AbortError catch' } });

            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'resume', request_id: 'double-terminal-replay', from_seq: 1 }));

            expect(await nextMsg()).toMatchObject({ type: 'head', status: 200 });
            expect(await nextMsg()).toMatchObject({ type: 'error', code: 'aborted', message: 'Aborted by inspector' });

            const trailing = await Promise.race([
                nextMsg().then((m) => ({ got: m })),
                new Promise((r) => setTimeout(() => r({ got: null }), 50)),
            ]);
            expect(trailing.got).toBeNull();
            ws.close();
        } finally {
            await server.close();
        }
    });

    test('acknowledging a completed streaming_tool_reply job keeps terminal SSE status text empty instead of leaking _toolCallPreview', async () => {
        const request = {
            user: { profile: { handle: 'alice' }, directories: {} },
            body: { chat_completion_source: 'openai', model: 'gpt-4o', stream: true },
        };
        const jobId = 'tool-preview-ack-sse-1';
        const job = createGenerationJob(request, {
            job_id: jobId,
            streaming_tool_reply: { name: 'reply', argument: 'body', path: ['body'] },
        });
        const statusPayloads = [];
        const unsub = subscribeToJob(jobId, (payload) => {
            if (payload?.type === 'status') {
                statusPayloads.push(payload);
            }
        });
        try {
            const sseFrames = [
                'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"reply","arguments":"{\\"body\\":\\"Preview text"}}]}}]}\n\n',
                'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":" done\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
            ].join('');
            accumulateChunkTextIntoJob(job, Buffer.from(sseFrames, 'utf8'));
            finalizeJobProtocolStream(job);
            expect(job._toolCallPreview).toBe('Preview text done');
            expect(job.parsedTurn?.toolCalls).toHaveLength(1);
            expect(getJobDisplayText(job)).toBe('');

            await completeGenerationJobFromText(request, job, '');
            expect(statusPayloads.at(-1)).toMatchObject({ status: 'awaiting_ack', text: '' });

            acknowledgeGenerationJobsForRequest(request, [jobId]);
            expect(job._toolCallPreview).toBe('');
            expect(getJobDisplayText(job)).toBe('');
            expect(statusPayloads.at(-1)).toMatchObject({ status: 'completed', text: '' });
        } finally {
            unsub();
        }
    });

    test('runLukerDispatch retry reusing job_id isolates superseded Attempt 1 async abort unwind from Attempt 2 WS and SSE streams', async () => {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = { profile: { handle: 'alice' }, directories: {} };
            next();
        });
        let attemptCount = 0;
        app.post('/test-generate', (req, res) => {
            attemptCount += 1;
            const myAttempt = attemptCount;
            void runLukerDispatch(req, res, {
                endpoint: 'chat-completions',
                select: () => async (ctx) => {
                    if (myAttempt === 1) {
                        ctx.emit.head({ status: 503, headers: { 'content-type': 'application/json' } });
                        await new Promise((_, reject) => {
                            const failOnAbort = () => {
                                setImmediate(() => {
                                    const err = new Error('superseded by retry');
                                    err.name = 'AbortError';
                                    reject(err);
                                });
                            };
                            if (ctx.signal.aborted) {
                                failOnAbort();
                            } else {
                                ctx.signal.addEventListener('abort', failOnAbort, { once: true });
                            }
                        });
                        return;
                    }
                    // Let Attempt 1's setImmediate abort unwind run BEFORE Attempt 2 emits frames.
                    await new Promise((r) => setTimeout(r, 25));
                    ctx.emit.head({ status: 200, headers: { 'content-type': 'text/event-stream' } });
                    ctx.emit.chunk(Buffer.from(
                        'data: {"choices":[{"index":0,"delta":{"content":"Recovered reply"}}]}\n\ndata: [DONE]\n\n',
                        'utf8',
                    ));
                    ctx.emit.end();
                },
            });
        });
        app.use('/api/backends/chat-completions', chatCompletionsRouter);
        app.use('/api/generation', generationControlRouter);

        const server = await startTestServer({
            verifyTicket: () => ({ user_handle: 'alice' }),
            requestHandler: app,
        });
        const postJson = (urlPath, body, extraHeaders = {}) => new Promise((resolve, reject) => {
            const payload = JSON.stringify(body);
            const req = http.request({
                hostname: '127.0.0.1',
                port: server.port,
                path: urlPath,
                method: 'POST',
                agent: false,
                headers: {
                    'content-type': 'application/json',
                    'content-length': Buffer.byteLength(payload),
                    ...extraHeaders,
                },
            }, (res) => {
                let raw = '';
                res.setEncoding('utf8');
                res.on('data', (c) => { raw += c; });
                res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: raw ? JSON.parse(raw) : {} }));
            });
            req.on('error', reject);
            req.end(payload);
        });

        try {
            const jobId = `runner-retry-epoch-${Date.now()}`;
            const genBody = {
                chat_completion_source: 'openai',
                model: 'gpt-4o',
                stream: true,
                messages: [{ role: 'user', content: 'hello' }],
                luker_generation: { job_id: jobId },
            };

            // 1) Start Attempt 1 via real runLukerDispatch.
            const resp1 = await postJson('/test-generate', genBody);
            expect(resp1.status).toBe(200);
            expect(resp1.headers['x-luker-generation-attempt']).toBe('1');

            const ws = server.connect('good');
            await waitOpen(ws);
            const nextMsg = makeMsgQueue(ws);
            ws.send(JSON.stringify({ type: 'resume', request_id: jobId, from_seq: 1 }));
            expect(await nextMsg()).toMatchObject({ type: 'head', status: 503 });

            // Open shared `/jobs/events-stream` SSE recovery listener while Attempt 1 is still open.
            let sseReadyResolve;
            const sseReady = new Promise((resolve) => { sseReadyResolve = resolve; });
            const sseCompleted = new Promise((resolve, reject) => {
                const req = http.get(
                    `http://127.0.0.1:${server.port}/api/backends/chat-completions/jobs/events-stream?id=${encodeURIComponent(jobId)}&after_seq=0`,
                    { agent: false },
                    (res) => {
                        let body = '';
                        res.setEncoding('utf8');
                        res.on('data', (chunk) => {
                            body += chunk;
                            if (body.includes('"status":"running"')) {
                                sseReadyResolve();
                            }
                        });
                        res.on('end', () => resolve({ statusCode: res.statusCode, body }));
                        res.on('error', reject);
                    },
                );
                req.on('error', reject);
            });
            await sseReady;

            // 2) Client immediately retries with the same job_id before Attempt 1 unwinds.
            const resp2 = await postJson('/test-generate', genBody);
            expect(resp2.status).toBe(200);
            expect(resp2.headers['x-luker-generation-attempt']).toBe('2');

            // A delayed client abort notification tagged with Attempt 1 must NOT abort Attempt 2.
            const staleAbortResp = await postJson(`/api/generation/${encodeURIComponent(jobId)}/abort`, {}, {
                'x-luker-generation-attempt': '1',
            });
            expect(staleAbortResp.body).toEqual({ aborted: false });

            // 3) Client subscribes for Attempt 2: must receive Attempt 2's 200 head/chunk/meta/end,
            //    never Attempt 1's `superseded by retry` error frame.
            ws.send(JSON.stringify({ type: 'resume', request_id: jobId, from_seq: 1 }));
            const fHead = await nextMsg();
            const fChunk = await nextMsg();
            const fMeta = await nextMsg();
            const fEnd = await nextMsg();
            expect(fHead).toMatchObject({ type: 'head', status: 200 });
            expect(fChunk.type).toBe('chunk');
            expect(Buffer.from(fChunk.data, 'base64').toString('utf8')).toContain('Recovered reply');
            expect(fMeta).toMatchObject({ type: 'meta', meta: { generation_id: jobId, status: 'awaiting_ack' } });
            expect(fEnd.type).toBe('end');

            // 4) Acknowledge Attempt 2 and confirm SSE recovery stream received completed (never failed).
            acknowledgeGenerationJobsForRequest({ user: { profile: { handle: 'alice' }, directories: {} } }, [jobId]);
            const sseResult = await sseCompleted;
            expect(sseResult.statusCode).toBe(200);
            expect(sseResult.body).not.toContain('"status":"failed"');
            expect(sseResult.body).toContain('"status":"completed"');
            expect(sseResult.body).toContain('"text":"Recovered reply"');

            ws.close();
        } finally {
            await server.close();
        }
    });
});
