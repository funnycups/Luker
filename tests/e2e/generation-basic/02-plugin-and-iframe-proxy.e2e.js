import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI } from '../_lib/page.js';

const IFRAME_REPLY = 'This reply arrived at an iframe fetch caller.';

async function bootProxyScenario(scope, scenarioId, mockOptions) {
    const mock = await startMockLLM(mockOptions);
    const server = await startServer({ scope, batchKey: 'generation', scenarioId });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    return { server, mock };
}

test.describe('generation-basic: plugin requests and iframe fetch proxy', () => {
    test('iframe-scoped fetch to /generate is proxied through ws-delivery', async ({ resources, page }) => {
        const { server, mock } = await bootProxyScenario(resources, 'iframe-fetch-proxy', {
            scriptedReplies: [IFRAME_REPLY],
        });
        try {
            const wsOpens = [];
            page.on('websocket', (ws) => { wsOpens.push(ws.url()); });

            const generateResponses = [];
            page.on('response', (resp) => {
                const url = resp.url();
                if (url.includes('/api/backends/chat-completions/generate')) {
                    generateResponses.push({
                        status: resp.status(),
                        generationId: resp.headers()['x-luker-generation-id'] || '',
                    });
                }
            });

            await awaitMainUI(page, server.baseURL);

            const iframeResult = await page.evaluate(async ({ customUrl, model }) => {
                const iframe = document.createElement('iframe');
                iframe.style.display = 'none';
                document.body.appendChild(iframe);

                for (let i = 0; i < 50; i++) {
                    if (iframe.contentWindow?.__lukerFetchProxyDisposer) break;
                    await new Promise(r => setTimeout(r, 20));
                }
                const patchWaitMs = 20 * 50;
                const wasPatched = Boolean(iframe.contentWindow?.__lukerFetchProxyDisposer);

                const body = JSON.stringify({
                    messages: [{ role: 'user', content: 'iframe ping' }],
                    model,
                    max_tokens: 200,
                    temperature: 1.0,
                    top_p: 0.95,
                    stream: false,
                    chat_completion_source: 'custom',
                    custom_url: customUrl,
                    reverse_proxy: customUrl,
                    custom_include_headers: '',
                    custom_include_body: '',
                    custom_exclude_body: '',
                });

                const { getRequestHeaders } = await import('/script.js');
                const headers = { ...getRequestHeaders(), 'Content-Type': 'application/json' };

                let httpStatus, generationId, parsed, isIframeResponse, error;
                try {
                    const response = await iframe.contentWindow.fetch(
                        '/api/backends/chat-completions/generate',
                        { method: 'POST', headers, body },
                    );
                    httpStatus = response.status;
                    generationId = response.headers.get('x-luker-generation-id') || '';
                    isIframeResponse = response instanceof iframe.contentWindow.Response;
                    parsed = await response.json();
                } catch (err) {
                    error = String(err?.message || err);
                }

                return { wasPatched, patchWaitMs, httpStatus, generationId, isIframeResponse, parsed, error };
            }, { customUrl: mock.baseURL, model: 'mock-gpt-4o' });

            expect(iframeResult.error, `iframe fetch must not throw: ${iframeResult.error}`).toBeUndefined();
            expect(iframeResult.wasPatched, `iframe.contentWindow was not patched within ${iframeResult.patchWaitMs}ms`).toBe(true);
            expect(iframeResult.httpStatus).toBe(200);
            expect(iframeResult.generationId, 'x-luker-generation-id must be echoed on the /generate response').toMatch(/^[0-9a-f-]{8,}/i);
            expect(iframeResult.isIframeResponse, 'Response must be constructed in the iframe realm').toBe(true);

            const contentPath = iframeResult.parsed?.choices?.[0]?.message?.content;
            expect(contentPath, `iframe-fetched body must carry upstream content, got: ${JSON.stringify(iframeResult.parsed)}`).toBe(IFRAME_REPLY);

            const deliveryWs = wsOpens.find(u => u.includes('/api/ws-delivery'));
            expect(deliveryWs, `expected a ws to /api/ws-delivery; observed: ${JSON.stringify(wsOpens)}`).toBeTruthy();

            const chatCalls = mock.requests.filter(r => (r.url || '').includes('/chat/completions'));
            expect(chatCalls, `mock LLM should have received 1 iframe-triggered chat call; got ${chatCalls.length}`).toHaveLength(1);

            expect(generateResponses.length, `expected at least one /generate response; observed ${generateResponses.length}`).toBeGreaterThanOrEqual(1);
            for (const resp of generateResponses) {
                expect(resp.status, `every /generate response must be 200; got ${resp.status}`).toBe(200);
                expect(resp.generationId, 'every /generate response must carry x-luker-generation-id').toMatch(/^[0-9a-f-]{8,}/i);
            }
        } finally {
            await mock.stop();
        }
    });

    test('synchronous iframe contentWindow.fetch capture stays proxied when top fetch is evicted', async ({ resources, page }) => {
        const { server, mock } = await bootProxyScenario(resources, 'iframe-sync-capture', {
            scriptedReplies: [IFRAME_REPLY],
        });
        try {
            await awaitMainUI(page, server.baseURL);

            const result = await page.evaluate(async ({ customUrl, model }) => {
                let baseFetch = window.fetch;
                const guardedWrapper = function (...args) {
                    return baseFetch.apply(this, args);
                };
                Object.defineProperty(window, 'fetch', {
                    configurable: true,
                    enumerable: true,
                    get() { return guardedWrapper; },
                    set(next) { baseFetch = next; },
                });

                let captured = null;
                const secondWrapper = function (...args) {
                    return captured(...args);
                };
                window.fetch = secondWrapper;
                const evicted = window.fetch !== secondWrapper;

                const frame = document.createElement('iframe');
                frame.style.display = 'none';
                document.body.appendChild(frame);
                const fwin = frame.contentWindow;
                const raw = fwin.fetch;
                const patchedSynchronously = Boolean(fwin.__lukerFetchProxyDisposer);
                captured = raw.bind(fwin);

                const body = JSON.stringify({
                    messages: [{ role: 'user', content: 'sync iframe ping' }],
                    model,
                    max_tokens: 200,
                    temperature: 1.0,
                    top_p: 0.95,
                    stream: false,
                    chat_completion_source: 'custom',
                    custom_url: customUrl,
                    reverse_proxy: customUrl,
                    custom_include_headers: '',
                    custom_include_body: '',
                    custom_exclude_body: '',
                });

                const { getRequestHeaders } = await import('/script.js');
                const headers = { ...getRequestHeaders(), 'Content-Type': 'application/json' };

                const response = await window.fetch('/api/backends/chat-completions/generate', {
                    method: 'POST',
                    headers,
                    body,
                });
                const parsed = await response.json();
                return {
                    evicted,
                    patchedSynchronously,
                    status: response.status,
                    content: parsed?.choices?.[0]?.message?.content || '',
                    hasEarlyBridge: Boolean(window.__lukerEarlyFetchBridge),
                };
            }, { customUrl: mock.baseURL, model: 'mock-gpt-4o' });

            expect(result.hasEarlyBridge).toBe(true);
            expect(result.evicted).toBe(true);
            expect(result.patchedSynchronously).toBe(true);
            expect(result.status).toBe(200);
            expect(result.content).toBe(IFRAME_REPLY);
        } finally {
            await mock.stop();
        }
    });

    test('plugin ChatCompletionService.sendRequest routes non-stream and stream via ws-delivery', async ({ resources, page }) => {
        const nonStreamReply = 'This is a plugin-triggered non-stream reply.';
        const streamChunks = ['plugin', 'stream', 'chunk', 'one', 'two', 'three'];
        const streamReply = streamChunks.join(' ');

        const { server, mock } = await bootProxyScenario(resources, 'plugin-request', {
            scriptedReplies: [nonStreamReply, streamReply],
            streamChunkDelayMs: 30,
        });
        try {
            const wsOpens = [];
            page.on('websocket', (ws) => { wsOpens.push(ws.url()); });

            const generateResponses = [];
            page.on('response', (resp) => {
                const url = resp.url();
                if (url.includes('/api/backends/chat-completions/generate')) {
                    generateResponses.push({
                        status: resp.status(),
                        generationId: resp.headers()['x-luker-generation-id'] || '',
                    });
                }
            });

            await awaitMainUI(page, server.baseURL);

            const nonStreamResult = await page.evaluate(async ({ customUrl, model }) => {
                const { ChatCompletionService } = await import('/scripts/custom-request.js');
                try {
                    const result = await ChatCompletionService.sendRequest({
                        chat_completion_source: 'custom',
                        custom_url: customUrl,
                        model,
                        messages: [{ role: 'user', content: 'Ping.' }],
                        stream: false,
                        max_tokens: 200,
                    }, true, new AbortController().signal);
                    return { ok: true, result };
                } catch (err) {
                    return { ok: false, error: String(err?.message || err) };
                }
            }, { customUrl: mock.baseURL, model: 'mock-gpt-4o' });

            expect(nonStreamResult.ok, `non-stream plugin call must not throw: ${nonStreamResult.error}`).toBe(true);
            expect(nonStreamResult.result?.content, `non-stream plugin reply must include scripted text; got: ${JSON.stringify(nonStreamResult.result)}`).toContain(nonStreamReply);

            const streamResult = await page.evaluate(async ({ customUrl, model }) => {
                const { ChatCompletionService } = await import('/scripts/custom-request.js');
                try {
                    const generatorFactory = await ChatCompletionService.sendRequest({
                        chat_completion_source: 'custom',
                        custom_url: customUrl,
                        model,
                        messages: [{ role: 'user', content: 'Stream please.' }],
                        stream: true,
                        max_tokens: 200,
                    }, true, new AbortController().signal);
                    if (typeof generatorFactory !== 'function') {
                        return { ok: false, error: 'expected async-generator factory for stream:true' };
                    }
                    let finalText = '';
                    for await (const snapshot of generatorFactory()) {
                        finalText = String(snapshot?.text || '');
                    }
                    return { ok: true, text: finalText };
                } catch (err) {
                    return { ok: false, error: String(err?.message || err) };
                }
            }, { customUrl: mock.baseURL, model: 'mock-gpt-4o' });

            expect(streamResult.ok, `stream plugin call must not throw: ${streamResult.error}`).toBe(true);
            for (const chunk of streamChunks) {
                expect(streamResult.text, `stream plugin reply missing chunk "${chunk}"; got: ${JSON.stringify(streamResult.text)}`).toContain(chunk);
            }

            expect(generateResponses.length, `expected at least 2 /generate responses; observed ${generateResponses.length}`).toBeGreaterThanOrEqual(2);
            for (const resp of generateResponses) {
                expect(resp.status, `every /generate response must be 200; got ${resp.status}`).toBe(200);
                expect(resp.generationId, 'every /generate response must carry x-luker-generation-id').toMatch(/^[0-9a-f-]{8,}/i);
            }

            const deliveryWs = wsOpens.find(u => u.includes('/api/ws-delivery'));
            expect(deliveryWs, `expected a ws to /api/ws-delivery; observed: ${JSON.stringify(wsOpens)}`).toBeTruthy();

            const chatCalls = mock.requests.filter(r => (r.url || '').includes('/chat/completions'));
            expect(chatCalls, `mock LLM should have received 2 plugin-triggered chat calls; got ${chatCalls.length}: ${JSON.stringify(chatCalls.map(c => c.url))}`).toHaveLength(2);
        } finally {
            await mock.stop();
        }
    });

    test('plugin stream call replays every chunk across a mid-stream ws-delivery reconnect', async ({ resources, page, context }) => {
        const chunks = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9', 'c10'];
        const { server, mock } = await bootProxyScenario(resources, 'plugin-reconnect', {
            scriptedReplies: [chunks.join(' ')],
            streamChunkDelayMs: 400,
        });
        try {
            await context.addInitScript(() => {
                window.__lukerObservedSockets = [];
                const OrigWS = window.WebSocket;
                window.WebSocket = function PatchedWebSocket(...args) {
                    const s = new OrigWS(...args);
                    try { window.__lukerObservedSockets.push(s); } catch { /* ignore */ }
                    return s;
                };
                Object.setPrototypeOf(window.WebSocket, OrigWS);
                window.WebSocket.prototype = OrigWS.prototype;
                window.WebSocket.CONNECTING = OrigWS.CONNECTING;
                window.WebSocket.OPEN = OrigWS.OPEN;
                window.WebSocket.CLOSING = OrigWS.CLOSING;
                window.WebSocket.CLOSED = OrigWS.CLOSED;
            });

            const wsEvents = [];
            page.on('websocket', (ws) => {
                if (!ws.url().includes('/api/ws-delivery')) return;
                wsEvents.push({ event: 'open', at: Date.now() });
                ws.on('close', () => wsEvents.push({ event: 'close', at: Date.now() }));
            });

            await awaitMainUI(page, server.baseURL);

            await page.evaluate(({ customUrl, model }) => {
                window.__pluginStreamResult = null;
                window.__pluginStreamError = null;
                window.__pluginStreamCount = 0;
                window.__pluginStreamLastText = '';
                (async () => {
                    try {
                        const { ChatCompletionService } = await import('/scripts/custom-request.js');
                        const generatorFactory = await ChatCompletionService.sendRequest({
                            chat_completion_source: 'custom',
                            custom_url: customUrl,
                            model,
                            messages: [{ role: 'user', content: 'Stream slowly, please.' }],
                            stream: true,
                            max_tokens: 200,
                        }, true, new AbortController().signal);
                        if (typeof generatorFactory !== 'function') {
                            window.__pluginStreamError = 'expected async-generator factory';
                            return;
                        }
                        let text = '';
                        for await (const snapshot of generatorFactory()) {
                            text = String(snapshot?.text || '');
                            window.__pluginStreamCount += 1;
                            window.__pluginStreamLastText = text;
                        }
                        window.__pluginStreamResult = { text };
                    } catch (err) {
                        window.__pluginStreamError = String(err?.message || err);
                    }
                })();
            }, { customUrl: mock.baseURL, model: 'mock-gpt-4o' });

            await page.waitForFunction(() => window.__pluginStreamCount > 0, { timeout: 15_000 });
            const preOfflineCount = await page.evaluate(() => window.__pluginStreamCount);
            const preOfflineText = await page.evaluate(() => window.__pluginStreamLastText);
            expect(preOfflineText, `should have some chunk text before we cut the WS; count=${preOfflineCount}`).toMatch(/c\d/);

            await context.setOffline(true);
            await page.evaluate(() => {
                (window.__lukerObservedSockets || []).forEach(s => {
                    try { s.close(); } catch { /* ignore */ }
                });
            });
            await page.waitForTimeout(900);
            await context.setOffline(false);

            await page.waitForFunction(() => window.__pluginStreamResult !== null || window.__pluginStreamError !== null, { timeout: 60_000 });

            const result = await page.evaluate(() => ({
                result: window.__pluginStreamResult,
                error: window.__pluginStreamError,
                finalCount: window.__pluginStreamCount,
            }));
            expect(result.error, `plugin stream must not error: ${result.error}`).toBeFalsy();
            expect(result.result, `plugin stream must produce a final result; count=${result.finalCount}`).toBeTruthy();

            for (const chunk of chunks) {
                expect(result.result.text, `chunk "${chunk}" missing from plugin-consumed reply: ${JSON.stringify(result.result.text)}`).toContain(chunk);
            }

            const opens = wsEvents.filter(e => e.event === 'open').length;
            const closes = wsEvents.filter(e => e.event === 'close').length;
            expect(opens + closes, `ws-delivery lifetime should show at least one close/reopen; events=${JSON.stringify(wsEvents)}`).toBeGreaterThan(1);
        } finally {
            await mock.stop();
        }
    });
});
