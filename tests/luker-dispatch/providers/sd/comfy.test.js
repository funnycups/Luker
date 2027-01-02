// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { dispatchSdComfy } from '../../../../src/luker-dispatch/providers/sd/comfy.js';

// Fake WebSocket boundary stub passed via ctx.WebSocket (alongside ctx.fetch).
class FakeWebSocket extends EventEmitter {
    static instances = [];
    static onNew = null;
    constructor(url) {
        super();
        this.url = url;
        this.terminated = false;
        this.closed = false;
        FakeWebSocket.instances.push(this);
        if (FakeWebSocket.onNew) {
            setImmediate(() => FakeWebSocket.onNew(this));
        }
    }
    terminate() { this.terminated = true; }
    close(code = 1000) {
        if (this.closed) return;
        this.closed = true;
        setImmediate(() => this.emit('close', code));
    }
}

function fakeCtx({ body = {}, onFetch, signal } = {}) {
    const emitted = [];
    const ac = new AbortController();
    const handle = `sd-comfy-user-${Math.random().toString(36).slice(2)}`;
    return {
        body: {
            url: 'http://127.0.0.1:8188',
            prompt: JSON.stringify({ '1': { class_type: 'KSampler' } }),
            auth: '',
            ...body,
        },
        user: { handle, directories: {}, profile: { handle } },
        signal: signal || ac.signal,
        fetch: onFetch,
        WebSocket: FakeWebSocket,
        abort: jest.fn(() => ac.abort()),
        secrets: { read: jest.fn(() => '') },
        generation: {
            startJob: jest.fn(() => null),
            appendEvent: jest.fn(),
            hasActiveKeepAliveJob: jest.fn(() => false),
        },
        inspection: {
            start: jest.fn(),
            attach: jest.fn(),
            fail: jest.fn(),
            startImage: jest.fn(),
            completeImage: jest.fn(),
            failImage: jest.fn(),
            abort: jest.fn(),
        },
        emit: {
            head: (h) => emitted.push({ kind: 'head', data: h }),
            chunk: (b) => emitted.push({ kind: 'chunk', data: b }),
            end: () => emitted.push({ kind: 'end' }),
            error: (e) => emitted.push({ kind: 'error', error: e }),
        },
        _emitted: emitted,
        _abortController: ac,
    };
}

const chunkToStr = (c) => Buffer.from(c.data).toString('utf8');

const PROMPT_ID = 'p-test-1';

function buildStandardFetch({ interruptOnPromptId, finishedOnOpen = false } = {}) {
    let finished = finishedOnOpen;
    return jest.fn(async (url) => {
        const u = String(url);
        if (u.endsWith('/prompt')) {
            return new Response(JSON.stringify({ prompt_id: PROMPT_ID }), {
                status: 200, headers: { 'content-type': 'application/json' },
            });
        }
        if (u.endsWith('/interrupt')) {
            if (interruptOnPromptId) interruptOnPromptId();
            return new Response('{}', { status: 200 });
        }
        if (u.includes(`/history/${PROMPT_ID}`)) {
            if (!finished) {
                // The check on socket open runs while the job is still executing.
                finished = true;
                return new Response('{}', { status: 200 });
            }
            return new Response(JSON.stringify({
                [PROMPT_ID]: {
                    status: { status_str: 'success' },
                    outputs: {
                        '9': { images: [{ filename: 'out.png', subfolder: '', type: 'output' }] },
                    },
                },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/view')) {
            return new Response(Buffer.from([137, 80, 78, 71]), {
                status: 200, headers: { 'content-type': 'image/png' },
            });
        }
        throw new Error(`unexpected fetch: ${u}`);
    });
}

beforeEach(() => {
    FakeWebSocket.instances.length = 0;
    FakeWebSocket.onNew = null;
});

describe('dispatchSdComfy', () => {
    test('main flow: prompt → WS executing done → history → view → emit chunk', async () => {
        FakeWebSocket.onNew = (ws) => {
            ws.emit('open');
            setTimeout(() => {
                ws.emit('message', Buffer.from(JSON.stringify({
                    type: 'executing',
                    data: { prompt_id: PROMPT_ID, node: null },
                })));
            }, 20);
        };
        const ctx = fakeCtx({ onFetch: buildStandardFetch() });
        await dispatchSdComfy(ctx);

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        const payload = JSON.parse(chunkToStr(chunks[0]));
        expect(payload.format).toBe('png');
        // base64 of 0x89 0x50 0x4E 0x47
        expect(Buffer.from(payload.data, 'base64')).toEqual(Buffer.from([137, 80, 78, 71]));
        expect(ctx._emitted[ctx._emitted.length - 1].kind).toBe('end');
        expect(ctx.inspection.completeImage).toHaveBeenCalledWith({
            format: 'png',
            sizeBytes: 4,
            data: payload.data,
        });
    });

    test('a job that finished before the WebSocket opened still returns its image', async () => {
        FakeWebSocket.onNew = (ws) => ws.emit('open');
        const ctx = fakeCtx({ onFetch: buildStandardFetch({ finishedOnOpen: true }) });
        await dispatchSdComfy(ctx);

        expect(ctx._emitted.map(e => e.kind)).toEqual(['head', 'chunk', 'end']);
        expect(FakeWebSocket.instances).toHaveLength(1);
        expect(FakeWebSocket.instances[0].closed).toBe(true);
    });

    test('/interrupt fired on abort mid-generation', async () => {
        let interruptFired = false;
        // WS opens but never sends completion.
        FakeWebSocket.onNew = (ws) => {
            setImmediate(() => ws.emit('open'));
        };
        const ac = new AbortController();
        const ctx = fakeCtx({
            signal: ac.signal,
            onFetch: buildStandardFetch({ interruptOnPromptId: () => { interruptFired = true; } }),
        });
        const p = dispatchSdComfy(ctx);
        // Give the dispatch time to POST /prompt and open the WS.
        await new Promise(r => setTimeout(r, 20));
        ac.abort();
        await p;

        expect(interruptFired).toBe(true);
        expect(ctx.inspection.abort).toHaveBeenCalled();
        expect(ctx._emitted.some(e => e.kind === 'error')).toBe(true);
    });

    test('execution_error message → emit.error', async () => {
        FakeWebSocket.onNew = (ws) => {
            ws.emit('open');
            setTimeout(() => {
                ws.emit('message', Buffer.from(JSON.stringify({
                    type: 'execution_error',
                    data: {
                        prompt_id: PROMPT_ID,
                        node_type: 'KSampler', node_id: '1',
                        exception_type: 'RuntimeError',
                        exception_message: 'OOM',
                    },
                })));
            }, 30);
        };
        const ctx = fakeCtx({ onFetch: buildStandardFetch() });
        await dispatchSdComfy(ctx);

        const errs = ctx._emitted.filter(e => e.kind === 'error');
        expect(errs).toHaveLength(1);
        expect(errs[0].error.message).toContain('KSampler');
        expect(errs[0].error.message).toContain('OOM');
        expect(ctx.inspection.failImage).toHaveBeenCalled();
    });

    test('/prompt HTTP 500 → head+chunk+end with raw error body (no emit.error, no WS opened)', async () => {
        const fetchMock = jest.fn(async (url) => {
            if (String(url).endsWith('/prompt')) {
                return new Response('bad workflow', { status: 500 });
            }
            throw new Error(`unexpected: ${url}`);
        });
        const ctx = fakeCtx({ onFetch: fetchMock });
        await dispatchSdComfy(ctx);

        expect(FakeWebSocket.instances).toHaveLength(0);
        expect(ctx._emitted.filter(e => e.kind === 'error')).toHaveLength(0);

        const heads = ctx._emitted.filter(e => e.kind === 'head');
        expect(heads).toHaveLength(1);
        expect(heads[0].data.status).toBe(500);

        const chunks = ctx._emitted.filter(e => e.kind === 'chunk');
        expect(chunks).toHaveLength(1);
        expect(new TextDecoder().decode(chunks[0].data)).toBe('bad workflow');

        expect(ctx._emitted.filter(e => e.kind === 'end')).toHaveLength(1);
        expect(ctx.inspection.failImage).toHaveBeenCalled();
        expect(ctx.inspection.failImage.mock.calls[0][1]).toBe(500);
    });

    test('all upstream ctx.fetch calls (prompt/history/view) receive ctx.signal', async () => {
        FakeWebSocket.onNew = (ws) => {
            ws.emit('open');
            setTimeout(() => {
                ws.emit('message', Buffer.from(JSON.stringify({
                    type: 'executing',
                    data: { prompt_id: PROMPT_ID, node: null },
                })));
            }, 20);
        };
        const ctx = fakeCtx({ onFetch: buildStandardFetch() });
        await dispatchSdComfy(ctx);

        // Fire-and-forget /interrupt is not expected here (no abort fired),
        // so ctx.fetch calls should be: /prompt, /history/<id> on socket open
        // and again after completion, /view.
        const relevantCalls = ctx.fetch.mock.calls.filter(([u]) => {
            const s = String(u);
            return s.endsWith('/prompt') || s.includes('/history/') || s.includes('/view');
        });
        expect(relevantCalls.length).toBe(4);
        for (const [, init] of relevantCalls) {
            expect(init).toBeDefined();
            expect(init.signal).toBe(ctx.signal);
        }
    });

    test('explicit ctx.signal abort → POST /interrupt + inspection.abort() + emit.error', async () => {
        FakeWebSocket.onNew = (ws) => {
            setImmediate(() => ws.emit('open'));
        };
        let interruptFired = false;
        const ctx = fakeCtx({
            onFetch: buildStandardFetch({ interruptOnPromptId: () => { interruptFired = true; } }),
        });
        const p = dispatchSdComfy(ctx);
        await new Promise(r => setTimeout(r, 20));

        ctx._abortController.abort('user cancelled');
        await p;

        expect(interruptFired).toBe(true);
        expect(ctx.inspection.abort).toHaveBeenCalled();
        expect(ctx._emitted.some(e => e.kind === 'error')).toBe(true);
    });

    test('abort listener is removed on normal success so late signal abort does not POST /interrupt', async () => {
        FakeWebSocket.onNew = (ws) => {
            ws.emit('open');
            setTimeout(() => {
                ws.emit('message', Buffer.from(JSON.stringify({
                    type: 'executing',
                    data: { prompt_id: PROMPT_ID, node: null },
                })));
            }, 20);
        };
        let interruptFired = false;
        const ctx = fakeCtx({
            onFetch: buildStandardFetch({ interruptOnPromptId: () => { interruptFired = true; } }),
        });
        await dispatchSdComfy(ctx);

        ctx._abortController.abort('late abort after completion');
        await new Promise(r => setImmediate(r));
        expect(interruptFired).toBe(false);
    });

    test('forwards Basic auth when set, omits it when empty, and encodes /view query parameters', async () => {
        FakeWebSocket.onNew = (ws) => {
            ws.emit('open');
            setTimeout(() => {
                ws.emit('message', Buffer.from(JSON.stringify({
                    type: 'executing',
                    data: { prompt_id: PROMPT_ID, node: null },
                })));
            }, 20);
        };
        const recorded = [];
        const onFetch = async (url, init) => {
            const s = String(url);
            recorded.push({ url: s, headers: init?.headers || {} });
            if (s.endsWith('/prompt')) {
                return new Response(JSON.stringify({ prompt_id: PROMPT_ID }), { status: 200 });
            }
            if (s.includes(`/history/${PROMPT_ID}`)) {
                if (recorded.filter(r => r.url.includes('/history/')).length === 1) {
                    return new Response('{}', { status: 200 });
                }
                return new Response(JSON.stringify({
                    [PROMPT_ID]: {
                        status: { status_str: 'success' },
                        outputs: {
                            '1': { images: [{ filename: 'out & #1.png', subfolder: 'sub/dir', type: 'output' }] },
                        },
                    },
                }), { status: 200 });
            }
            if (s.includes('/view')) {
                return new Response(Buffer.from('PNG_DATA'), { status: 200 });
            }
            return new Response('', { status: 200 });
        };

        const authCtx = fakeCtx({ body: { auth: 'user:pass' }, onFetch });
        await dispatchSdComfy(authCtx);
        const expectedAuth = `Basic ${Buffer.from('user:pass').toString('base64')}`;
        const viewCall = recorded.find(r => r.url.includes('/view'));
        expect(recorded.find(r => r.url.endsWith('/prompt')).headers.Authorization).toBe(expectedAuth);
        expect(recorded.find(r => r.url.includes('/history/')).headers.Authorization).toBe(expectedAuth);
        expect(viewCall.headers.Authorization).toBe(expectedAuth);
        const parsedView = new URL(viewCall.url);
        expect(parsedView.searchParams.get('filename')).toBe('out & #1.png');
        expect(parsedView.searchParams.get('subfolder')).toBe('sub/dir');
        expect(parsedView.searchParams.get('type')).toBe('output');

        recorded.length = 0;
        let interruptAuth;
        const noAuthCtx = fakeCtx({
            body: { auth: '' },
            onFetch: async (url, init) => {
                if (String(url).endsWith('/interrupt')) {
                    interruptAuth = init?.headers?.Authorization;
                }
                return onFetch(url, init);
            },
        });
        FakeWebSocket.onNew = (ws) => {
            setImmediate(() => ws.emit('open'));
        };
        const p = dispatchSdComfy(noAuthCtx);
        await new Promise(r => setTimeout(r, 20));
        noAuthCtx._abortController.abort('cancel');
        await p;
        expect(interruptAuth).toBeUndefined();
    });
});
