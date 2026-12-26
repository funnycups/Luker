import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    selectCharacterByName,
    sendMessageAndAwaitReply,
    getRenderedChatTexts,
    abortGenerationViaUI,
} from '../_lib/page.js';

async function bootGenerationScenario(scope, { scenarioId, mockOptions, stream = true }) {
    const mock = await startMockLLM(mockOptions);
    const server = await startServer({ scope, batchKey: 'generation', scenarioId });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    if (!stream) {
        const settingsPath = resolve(server.dataRoot, 'default-user/settings.json');
        const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
        settings.oai_settings = settings.oai_settings || {};
        settings.oai_settings.stream_openai = false;
        writeFileSync(settingsPath, JSON.stringify(settings, null, 4));
    }
    return { server, mock };
}

async function resolveChatPath(page, dataRoot) {
    const avatarFolder = await page.evaluate(() => {
        const ctx = window.Luker.getContext();
        const c = ctx.characters[ctx.characterId];
        return (c?.avatar || '').replace(/\.png$/, '');
    });
    const chatId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
    return resolve(dataRoot, 'default-user', 'chats', avatarFolder, `${chatId}.jsonl`);
}

test.describe('generation-basic: ws-delivery streaming, abort, reconnect, and persistence', () => {
    test('HTTP 200 + x-luker-generation-id + ws-delivery stream + persisted chat.jsonl', async ({ resources, page }) => {
        const { server, mock } = await bootGenerationScenario(resources, {
            scenarioId: 'basic',
            mockOptions: { scriptedReplies: ['Hello from mock LLM. This is a test reply.'] },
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
                        url,
                    });
                }
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            const userText = 'Please respond with the test greeting.';
            const { replyId, text: replyText } = await sendMessageAndAwaitReply(page, userText);

            expect(replyText).toContain('Hello from mock LLM');
            const rendered = await getRenderedChatTexts(page);
            expect(rendered[replyId]).toBe(replyText);

            expect(generateResponses.length, 'a POST to /api/backends/chat-completions/generate should have fired').toBeGreaterThan(0);
            const genResp = generateResponses.at(-1);
            expect(genResp.status).toBe(200);
            expect(genResp.generationId, 'x-luker-generation-id must be present on the /generate response').toMatch(/^[0-9a-f-]{8,}/i);

            const deliveryWs = wsOpens.find(u => u.includes('/api/ws-delivery'));
            expect(deliveryWs, `expected a ws to /api/ws-delivery; observed: ${JSON.stringify(wsOpens)}`).toBeTruthy();

            const jsonlPath = await resolveChatPath(page, server.dataRoot);
            expect(existsSync(jsonlPath), `expected chat file at ${jsonlPath}`).toBe(true);
            const lines = readFileSync(jsonlPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
            const userLine = lines.find(o => o.is_user && String(o.mes || '').includes('test greeting'));
            const asstLine = lines.find(o => !o.is_user && String(o.mes || '').includes('Hello from mock LLM'));
            expect(userLine, 'user turn should be persisted').toBeTruthy();
            expect(asstLine, 'assistant reply should be persisted').toBeTruthy();
        } finally {
            await mock.stop();
        }
    });

    test('#mes_stop fires POST /api/generation/:id/abort, keeps partial reply, and shows no error toast', async ({ resources, page }) => {
        const chunks = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
        const { server, mock } = await bootGenerationScenario(resources, {
            scenarioId: 'abort',
            mockOptions: {
                scriptedReplies: [chunks.join(' ')],
                streamChunkDelayMs: 300,
            },
        });
        try {
            const abortRequests = [];
            const abortResponses = [];
            page.on('request', (req) => {
                const url = req.url();
                if (url.includes('/api/generation/') && url.endsWith('/abort') && req.method() === 'POST') {
                    abortRequests.push({ url, method: req.method() });
                }
            });
            page.on('response', async (resp) => {
                const url = resp.url();
                if (url.includes('/api/generation/') && url.endsWith('/abort')) {
                    abortResponses.push({ url, status: resp.status() });
                }
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            await page.locator('#send_textarea').fill('Please stream the reply slowly for me.');
            await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
            await page.evaluate(() => document.querySelector('#send_but').click());

            await page.waitForFunction(() => {
                const bubbles = document.querySelectorAll('#chat .mes:not([is_user="true"])');
                for (const b of bubbles) {
                    const t = b.querySelector('.mes_text')?.innerText || '';
                    if (t.includes('first')) return true;
                }
                return false;
            }, { timeout: 20_000 });

            const partialText = await page.evaluate(() => {
                const bubbles = document.querySelectorAll('#chat .mes:not([is_user="true"])');
                const last = bubbles[bubbles.length - 1];
                return last?.querySelector('.mes_text')?.innerText || '';
            });
            expect(partialText).toContain('first');
            expect(partialText.length).toBeGreaterThan(0);

            await abortGenerationViaUI(page);

            await page.waitForFunction(() => {
                const stop = document.querySelector('#mes_stop');
                return !stop || getComputedStyle(stop).display === 'none';
            }, { timeout: 10_000 });

            const sendReenabled = await page.evaluate(() => {
                const el = document.querySelector('#send_but');
                return !!el && !el.classList.contains('displayNone');
            });
            expect(sendReenabled, '#send_but should be re-enabled after abort').toBe(true);

            await page.waitForTimeout(500);

            expect(abortRequests.length, `expected POST /api/generation/:id/abort to fire; observed=${JSON.stringify(abortRequests)}`).toBeGreaterThanOrEqual(1);
            expect(abortRequests[0].url).toMatch(/\/api\/generation\/[0-9a-f-]{8,}\/abort$/i);
            expect(abortResponses.length, 'server must respond to abort notification').toBeGreaterThanOrEqual(1);
            expect(abortResponses[0].status, `abort should return 2xx; got status=${abortResponses[0].status}`).toBeGreaterThanOrEqual(200);
            expect(abortResponses[0].status).toBeLessThan(300);

            const postAbortText = await page.evaluate(() => {
                const bubbles = document.querySelectorAll('#chat .mes:not([is_user="true"])');
                const last = bubbles[bubbles.length - 1];
                return last?.querySelector('.mes_text')?.innerText || '';
            });
            expect(postAbortText, 'partial reply text should survive the abort').toContain('first');

            const errorToasts = await page.evaluate(() => {
                const container = document.querySelector('#toast-container');
                if (!container) return [];
                return Array.from(container.querySelectorAll('.toast-error')).map(el => el.innerText.slice(0, 200));
            });
            expect(errorToasts, `expected no error toast after abort; got: ${JSON.stringify(errorToasts)}`).toEqual([]);
        } finally {
            await mock.stop();
        }
    });

    test('request-inspector abort button stops the stream, marks the row aborted, and does not retry', async ({ resources, page }) => {
        const chunks = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
        const { server, mock } = await bootGenerationScenario(resources, {
            scenarioId: 'inspector-abort',
            mockOptions: {
                scriptedReplies: [chunks.join(' ')],
                streamChunkDelayMs: 400,
            },
        });
        try {
            const abortRequests = [];
            page.on('request', (req) => {
                const url = req.url();
                if (url.includes('/api/generation/') && url.endsWith('/abort') && req.method() === 'POST') {
                    abortRequests.push(url);
                }
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            await page.locator('#send_textarea').fill('Please stream the reply slowly for me.');
            await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
            await page.evaluate(() => document.querySelector('#send_but').click());

            await page.waitForFunction(() => {
                const bubbles = document.querySelectorAll('#chat .mes:not([is_user="true"])');
                for (const b of bubbles) {
                    if ((b.querySelector('.mes_text')?.innerText || '').includes('first')) return true;
                }
                return false;
            }, { timeout: 20_000 });

            await page.locator('#user-settings-button .drawer-toggle').click();
            await page.waitForFunction(() => {
                const el = document.getElementById('user-settings-block');
                return el && !el.classList.contains('closedDrawer');
            }, { timeout: 5000 });
            await page.locator('#request_inspector_button').click();
            const abortButton = page.locator('.ri-container .ri-abort-btn').first();
            await abortButton.waitFor({ state: 'visible', timeout: 10_000 });
            await abortButton.click();

            await page.waitForFunction(() => {
                const stop = document.querySelector('#mes_stop');
                return !stop || getComputedStyle(stop).display === 'none';
            }, { timeout: 10_000 });
            const sendReenabled = await page.evaluate(() => {
                const el = document.querySelector('#send_but');
                return !!el && !el.classList.contains('displayNone');
            });
            expect(sendReenabled, '#send_but should be re-enabled after inspector abort').toBe(true);

            await expect(page.locator('.ri-container .ri-row').first().locator('.ri-aborted')).toBeVisible({ timeout: 10_000 });

            const chatRequests = mock.requests.filter(r => (r.url || '').includes('/chat/completions'));
            expect(chatRequests).toHaveLength(1);
            expect(abortRequests.length, 'expected POST /api/generation/:id/abort').toBeGreaterThanOrEqual(1);

            const errorToasts = await page.evaluate(() => {
                const container = document.querySelector('#toast-container');
                if (!container) return [];
                return Array.from(container.querySelectorAll('.toast-error')).map(el => el.innerText.slice(0, 200));
            });
            expect(errorToasts, `expected no error toast after inspector abort; got: ${JSON.stringify(errorToasts)}`).toEqual([]);
        } finally {
            await mock.stop();
        }
    });

    test('ws-delivery replays every chunk across a mid-stream offline blip', async ({ resources, page, context }) => {
        const chunks = ['chunk1', 'chunk2', 'chunk3', 'chunk4', 'chunk5', 'chunk6', 'chunk7', 'chunk8', 'chunk9', 'chunk10'];
        const { server, mock } = await bootGenerationScenario(resources, {
            scenarioId: 'reconnect',
            mockOptions: {
                scriptedReplies: [chunks.join(' ')],
                streamChunkDelayMs: 300,
            },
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
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            const doneP = page.evaluate((to) => new Promise((resDone, reject) => {
                const ctx = window.Luker.getContext();
                const t = setTimeout(() => reject(new Error('generation timeout')), to);
                const off = ctx.eventSource.on(ctx.eventTypes.GENERATION_ENDED, (chatLength) => {
                    clearTimeout(t);
                    try { ctx.eventSource.removeListener(ctx.eventTypes.GENERATION_ENDED, off); } catch { /* ignore */ }
                    resDone(Math.max(0, Number(chatLength) - 1));
                });
            }), 60_000);

            await page.locator('#send_textarea').fill('Please stream the reply slowly for me.');
            await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
            await page.evaluate(() => document.querySelector('#send_but').click());

            await page.waitForFunction(() => {
                const bubbles = document.querySelectorAll('#chat .mes:not([is_user="true"])');
                for (const b of bubbles) {
                    const t = b.querySelector('.mes_text')?.innerText || '';
                    if (t.includes('chunk1')) return true;
                }
                return false;
            }, { timeout: 20_000 });

            await context.setOffline(true);
            await page.evaluate(() => {
                (window.__lukerObservedSockets || []).forEach(s => {
                    try { s.close(); } catch { /* ignore */ }
                });
            });
            await page.waitForTimeout(800);
            await context.setOffline(false);

            const replyId = await doneP;
            const replyText = await page.locator(`.mes[mesid="${replyId}"] .mes_text`).first().innerText({ timeout: 30_000 });
            for (const chunk of chunks) {
                expect(replyText, `chunk "${chunk}" missing from rendered reply: ${JSON.stringify(replyText)}`).toContain(chunk);
            }

            const opens = wsEvents.filter(e => e.event === 'open').length;
            const closes = wsEvents.filter(e => e.event === 'close').length;
            expect(opens + closes, `ws-delivery lifetime should have registered at least one close/reopen; events=${JSON.stringify(wsEvents)}`).toBeGreaterThan(1);
        } finally {
            await mock.stop();
        }
    });

    test('non-stream: chat.jsonl assistant mes equals the scripted reply verbatim', async ({ resources, page }) => {
        const nonStreamReply = 'Persisted reply from mock. Punctuation: "quoted" and \'apostrophe\' and ampersand&.';
        const { server, mock } = await bootGenerationScenario(resources, {
            scenarioId: 'persist-nonstream',
            mockOptions: { scriptedReplies: [nonStreamReply] },
            stream: false,
        });
        try {
            const t0 = Date.now();
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            const { text: replyText } = await sendMessageAndAwaitReply(page, 'Trigger the non-stream persistence path.');
            expect(replyText, `rendered reply must include scripted body; got: ${JSON.stringify(replyText)}`).toContain('Persisted reply from mock.');

            const chatPath = await resolveChatPath(page, server.dataRoot);
            expect(existsSync(chatPath), `expected chat file at ${chatPath}`).toBe(true);

            let lines = [];
            let asstLine = null;
            const deadline = Date.now() + 15_000;
            while (Date.now() < deadline) {
                lines = readFileSync(chatPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
                asstLine = lines.find(o => !o.is_user && String(o.mes || '').includes('Persisted reply from mock.'));
                if (asstLine) break;
                await new Promise(r => setTimeout(r, 200));
            }
            expect(asstLine, `assistant turn should be persisted; last read ${lines.length} lines`).toBeTruthy();
            expect(asstLine.mes, 'persisted mes must equal scripted reply verbatim').toBe(nonStreamReply);
            expect(asstLine.is_user, 'assistant turn must have is_user=false').toBe(false);

            const sendDateMs = Date.parse(asstLine.send_date);
            expect(Number.isFinite(sendDateMs), `send_date must parse; got ${JSON.stringify(asstLine.send_date)}`).toBe(true);
            expect(sendDateMs, 'send_date must be within a plausible window').toBeGreaterThan(t0 - 60_000);
            expect(sendDateMs, 'send_date must not be in the future').toBeLessThan(Date.now() + 60_000);
        } finally {
            await mock.stop();
        }
    });

    test('stream: SSE frames assemble into an exact mes at persist time', async ({ resources, page }) => {
        const streamReply = 'This is chunk one. This is chunk two. End of stream reply.';
        const { server, mock } = await bootGenerationScenario(resources, {
            scenarioId: 'persist-stream',
            mockOptions: {
                scriptedReplies: [streamReply],
                streamChunkDelayMs: 50,
            },
            stream: true,
        });
        try {
            const t0 = Date.now();
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            const { text: replyText } = await sendMessageAndAwaitReply(page, 'Trigger the streaming persistence path.');
            expect(replyText).toContain('This is chunk one.');

            const chatPath = await resolveChatPath(page, server.dataRoot);
            expect(existsSync(chatPath), `expected chat file at ${chatPath}`).toBe(true);

            let lines = [];
            let asstLine = null;
            const deadline = Date.now() + 15_000;
            while (Date.now() < deadline) {
                lines = readFileSync(chatPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
                asstLine = lines.find(o => !o.is_user && String(o.mes || '').includes('End of stream reply'));
                if (asstLine) break;
                await new Promise(r => setTimeout(r, 200));
            }
            expect(asstLine, `stream assistant turn should be persisted; last read ${lines.length} lines`).toBeTruthy();
            expect(asstLine.mes, 'streamed mes must equal scripted reply verbatim after SSE reassembly').toBe(streamReply);
            expect(asstLine.is_user).toBe(false);
            expect(asstLine.mes.startsWith('data:'), 'persisted mes must not carry the SSE `data:` prefix').toBe(false);

            const sendDateMs = Date.parse(asstLine.send_date);
            expect(Number.isFinite(sendDateMs)).toBe(true);
            expect(sendDateMs).toBeGreaterThan(t0 - 60_000);
            expect(sendDateMs).toBeLessThan(Date.now() + 60_000);
        } finally {
            await mock.stop();
        }
    });
});
