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

const RECOVERY_CHUNKS = Array.from({ length: 20 }, (_, i) => `chunk${String(i + 1).padStart(2, '0')}`);
const RECOVERY_SCRIPTED_REPLY = RECOVERY_CHUNKS.join(' ');
const RECOVERY_CHUNK_DELAY_MS = 500;

async function startRecoveryStreamAndCloseTab(browser, server, { runBeforeUnload = false } = {}) {
    const contextA = await browser.newContext();
    const pageA = await contextA.newPage();
    await awaitMainUI(pageA, server.baseURL);
    await selectCharacterByName(pageA, 'Seraphina');
    await pageA.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

    await pageA.locator('#send_textarea').fill('Please stream slowly.');
    await pageA.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
    await pageA.evaluate(() => document.querySelector('#send_but').click());

    await pageA.waitForFunction(() => {
        const bubbles = document.querySelectorAll('#chat .mes:not([is_user="true"])');
        for (const b of bubbles) {
            const text = `${b.querySelector('.mes_reasoning')?.textContent || ''} ${b.querySelector('.mes_text')?.textContent || ''}`;
            if (text.includes('chunk01')) return true;
        }
        return false;
    }, { timeout: 20_000 });

    const chatPath = await resolveChatPath(pageA, server.dataRoot);
    const persistTarget = await pageA.evaluate(() => {
        const ctx = window.Luker.getContext();
        const c = ctx.characters[ctx.characterId];
        return { avatar_url: c?.avatar || '', file_name: c?.chat || '' };
    });

    await pageA.close(runBeforeUnload ? { runBeforeUnload: true } : undefined);
    await contextA.close();

    // Give the upstream a few chunks of headless streaming with zero clients.
    await new Promise(r => setTimeout(r, 3000));
    return { chatPath, persistTarget };
}

test.describe('generation-basic: close-tab, beforeunload, and completion-event recovery', () => {
    test('closed tab mid-stream → complete reply lands in chat.jsonl with no client ever acking', async ({ resources, browser }) => {
        const { server, mock } = await bootGenerationScenario(resources, {
            scenarioId: 'close-tab-silent-persist',
            mockOptions: {
                scriptedReplies: [RECOVERY_SCRIPTED_REPLY],
                streamChunkDelayMs: RECOVERY_CHUNK_DELAY_MS,
            },
        });
        try {
            const { chatPath } = await startRecoveryStreamAndCloseTab(browser, server);
            expect(existsSync(chatPath), `chat file expected at ${chatPath}`).toBe(true);

            let asstLine = null;
            let lastLines = [];
            const deadline = Date.now() + 45_000;
            while (Date.now() < deadline) {
                try {
                    lastLines = readFileSync(chatPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
                    asstLine = lastLines.find(o => !o.is_user && String(o.mes || '').includes('chunk20'));
                    if (asstLine) break;
                } catch { /* file may not exist yet */ }
                await new Promise(r => setTimeout(r, 500));
            }

            expect(asstLine, `server-side auto-persist must write the assistant turn; lines=${JSON.stringify(lastLines.map(l => ({ is_user: l.is_user, mes: String(l.mes || '').slice(0, 60) })))}`).toBeTruthy();
            expect(asstLine.mes, 'persisted mes must equal the full streamed reply verbatim').toBe(RECOVERY_SCRIPTED_REPLY);
            expect(asstLine.extra?.luker_pending_client_finalize, 'assistant turn must carry the pending-client-finalize marker').toBe(true);
            expect(asstLine.is_user).toBe(false);
        } finally {
            await mock.stop();
        }
    });

    test('fresh tab shows the recovery preview streaming, then the persisted message', async ({ resources, browser }) => {
        const { server, mock } = await bootGenerationScenario(resources, {
            scenarioId: 'close-tab-ui-resume',
            mockOptions: {
                scriptedReplies: [RECOVERY_SCRIPTED_REPLY],
                streamChunkDelayMs: RECOVERY_CHUNK_DELAY_MS,
            },
        });
        try {
            await startRecoveryStreamAndCloseTab(browser, server);

            const contextB = await browser.newContext();
            const pageB = await contextB.newPage();
            try {
                await awaitMainUI(pageB, server.baseURL);
                await selectCharacterByName(pageB, 'Seraphina');

                await pageB.waitForFunction(() => Boolean(document.querySelector('#luker_generation_recovery_preview')), { timeout: 20_000 });

                let prevLen = -1;
                let grew = false;
                const growthDeadline = Date.now() + 20_000;
                while (Date.now() < growthDeadline) {
                    const len = await pageB.evaluate(() =>
                        (document.querySelector('#luker_generation_recovery_preview .luker_preview_text')?.innerText || '').length,
                    ).catch(() => -1);
                    if (len < 0) break;
                    if (prevLen >= 0 && len > prevLen) { grew = true; break; }
                    prevLen = len;
                    await new Promise(r => setTimeout(r, 400));
                }
                expect(grew, `preview text must grow live during the recovered stream; last sampled length=${prevLen}`).toBe(true);

                await pageB.waitForFunction(() => {
                    const t = document.querySelector('#luker_generation_recovery_preview .luker_preview_text')?.innerText || '';
                    return t.includes('chunk20');
                }, { timeout: 30_000 });

                await pageB.waitForFunction(() => !document.querySelector('#luker_generation_recovery_preview'), { timeout: 45_000 });
                await pageB.waitForFunction(() => {
                    const bubbles = document.querySelectorAll('#chat .mes:not([is_user="true"])');
                    for (const b of bubbles) {
                        if ((b.querySelector('.mes_text')?.innerText || '').includes('chunk20')) return true;
                    }
                    return false;
                }, { timeout: 20_000 });

                const chatPath = await resolveChatPath(pageB, server.dataRoot);
                let asstLine = null;
                const deadline = Date.now() + 30_000;
                while (Date.now() < deadline) {
                    try {
                        const lines = readFileSync(chatPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
                        asstLine = lines.find(o => !o.is_user && String(o.mes || '') === RECOVERY_SCRIPTED_REPLY);
                        if (asstLine) break;
                    } catch { /* not written yet */ }
                    await new Promise(r => setTimeout(r, 500));
                }
                expect(asstLine, 'persisted chat.jsonl must contain the verbatim streamed reply').toBeTruthy();
            } finally {
                await contextB.close();
            }
        } finally {
            await mock.stop();
        }
    });

    test('real beforeunload close leaves job running; reopened tab recovers the full reply', async ({ resources, browser }) => {
        const { server, mock } = await bootGenerationScenario(resources, {
            scenarioId: 'beforeunload-recovery',
            mockOptions: {
                scriptedReplies: [RECOVERY_SCRIPTED_REPLY],
                streamChunkDelayMs: RECOVERY_CHUNK_DELAY_MS,
            },
        });
        try {
            const { chatPath, persistTarget } = await startRecoveryStreamAndCloseTab(browser, server, { runBeforeUnload: true });

            const contextB = await browser.newContext();
            const pageB = await contextB.newPage();
            try {
                await awaitMainUI(pageB, server.baseURL);

                const activeResult = await pageB.evaluate(async ({ avatar_url, file_name }) => {
                    const qs = new URLSearchParams({ avatar_url, file_name }).toString();
                    const resp = await fetch(`/api/generation/active?${qs}`, { method: 'GET', credentials: 'same-origin' });
                    return { status: resp.status, body: await resp.json() };
                }, persistTarget);
                expect(activeResult.status).toBe(200);
                expect(Array.isArray(activeResult.body?.jobs), `jobs array expected; body=${JSON.stringify(activeResult.body).slice(0, 300)}`).toBe(true);
                expect(activeResult.body.jobs.length, `job must survive a beforeunload tab close; got ${JSON.stringify(activeResult.body.jobs.map(j => ({ id: j.id, status: j.status })))}`).toBeGreaterThan(0);
                const job = activeResult.body.jobs[0];
                expect(['running', 'queued', 'awaiting_ack', 'persisting'], `job status must be non-terminal; got ${job.status}`).toContain(String(job.status));
                expect(String(job.text || ''), 'accumulated job.text must hold the streamed prefix').toContain('chunk');

                await selectCharacterByName(pageB, 'Seraphina');
                await pageB.waitForFunction(() => Boolean(document.querySelector('#luker_generation_recovery_preview')), { timeout: 20_000 });

                await pageB.waitForFunction(() => !document.querySelector('#luker_generation_recovery_preview'), { timeout: 45_000 });
                await pageB.waitForFunction(() => {
                    const bubbles = document.querySelectorAll('#chat .mes:not([is_user="true"])');
                    for (const b of bubbles) {
                        if ((b.querySelector('.mes_text')?.innerText || '').includes('chunk20')) return true;
                    }
                    return false;
                }, { timeout: 20_000 });

                let asstLine = null;
                const deadline = Date.now() + 30_000;
                while (Date.now() < deadline) {
                    try {
                        const lines = readFileSync(chatPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
                        asstLine = lines.find(o => !o.is_user && String(o.mes || '') === RECOVERY_SCRIPTED_REPLY);
                        if (asstLine) break;
                    } catch { /* not written yet */ }
                    await new Promise(r => setTimeout(r, 500));
                }
                expect(asstLine, 'persisted chat.jsonl must contain the verbatim streamed reply after beforeunload recovery').toBeTruthy();
            } finally {
                await contextB.close();
            }
        } finally {
            await mock.stop();
        }
    });

    test('recovered reply fires GENERATION_ENDED → MESSAGE_RECEIVED → CHARACTER_MESSAGE_RENDERED', async ({ resources, browser }) => {
        const replyWithMacro = `${RECOVERY_SCRIPTED_REPLY} {{setvar::reef_mood::restless}}`;
        const { server, mock } = await bootGenerationScenario(resources, {
            scenarioId: 'close-tab-events',
            mockOptions: {
                scriptedReplies: [replyWithMacro],
                streamChunkDelayMs: RECOVERY_CHUNK_DELAY_MS,
            },
        });
        try {
            await startRecoveryStreamAndCloseTab(browser, server);

            const contextB = await browser.newContext();
            const pageB = await contextB.newPage();
            try {
                await awaitMainUI(pageB, server.baseURL);
                await selectCharacterByName(pageB, 'Seraphina');

                await pageB.waitForFunction(() => Boolean(document.querySelector('#luker_generation_recovery_preview')), { timeout: 20_000 });

                await pageB.evaluate(() => {
                    const ctx = window.Luker.getContext();
                    window.__recoveryEvents = [];
                    const record = (name) => (...args) => {
                        window.__recoveryEvents.push({ name, args: JSON.parse(JSON.stringify(args)) });
                    };
                    ctx.eventSource.on(ctx.eventTypes.GENERATION_ENDED, record('generation_ended'));
                    ctx.eventSource.on(ctx.eventTypes.MESSAGE_RECEIVED, record('message_received'));
                    ctx.eventSource.on(ctx.eventTypes.CHARACTER_MESSAGE_RENDERED, record('character_message_rendered'));
                });

                await pageB.waitForFunction(() => {
                    const evts = window.__recoveryEvents || [];
                    return evts.some(e => e.name === 'character_message_rendered');
                }, { timeout: 60_000 });

                const state = await pageB.evaluate(() => {
                    const ctx = window.Luker.getContext();
                    return {
                        events: window.__recoveryEvents,
                        chatLength: ctx.chat.length,
                        chat: ctx.chat.map(m => ({
                            is_user: !!m.is_user,
                            mes: String(m.mes || ''),
                            varOps: Array.isArray(m.extra?.var_ops) ? m.extra.var_ops : null,
                        })),
                        variables: ctx.chatMetadata?.variables || {},
                    };
                });

                const genEnded = state.events.find(e => e.name === 'generation_ended');
                const msgReceived = state.events.find(e => e.name === 'message_received');
                const charRendered = state.events.find(e => e.name === 'character_message_rendered');
                expect(genEnded, 'GENERATION_ENDED must fire for the recovered reply').toBeTruthy();
                expect(msgReceived, 'MESSAGE_RECEIVED must fire for the recovered reply').toBeTruthy();
                expect(charRendered, 'CHARACTER_MESSAGE_RENDERED must fire for the recovered reply').toBeTruthy();

                const idxGen = state.events.indexOf(genEnded);
                const idxMsg = state.events.indexOf(msgReceived);
                const idxChar = state.events.indexOf(charRendered);
                expect(idxGen).toBeLessThan(idxMsg);
                expect(idxMsg).toBeLessThan(idxChar);

                const replyId = msgReceived.args[0];
                expect(replyId).toBe(state.chatLength - 1);
                expect(genEnded.args[0]).toBe(state.chatLength);
                expect(msgReceived.args[1]).toBe('normal');
                expect(charRendered.args[0]).toBe(replyId);

                const reply = state.chat[replyId];
                expect(reply.mes).toContain('chunk20');
                expect(reply.mes, 'side-effect macro must be stripped from the recovered reply').not.toContain('{{setvar');
                expect(reply.varOps?.some(op => op.op === 'setvar' && op.key === 'reef_mood' && op.value === 'restless'),
                    'extracted var_ops must record the setvar op').toBe(true);
                expect(state.variables.reef_mood).toBe('restless');

                const rendered = await pageB.locator(`.mes[mesid="${replyId}"] .mes_text`).first().innerText({ timeout: 10_000 });
                expect(rendered).toContain('chunk20');
                expect(rendered).not.toContain('{{setvar');
            } finally {
                await contextB.close();
            }
        } finally {
            await mock.stop();
        }
    });

    test('delayed chat open after server auto-persist parses custom reasoning, extracts macros, clears pending flag, and fires events once', async ({ resources, browser }) => {
        test.setTimeout(90_000);
        const delayedReasoning = `${RECOVERY_CHUNKS.slice(0, 12).join(' ')} Charting the hidden shoal while client is away.`;
        const delayedBody = 'Safe channel opens at dawn.';
        const delayedReply = ` <thought>${delayedReasoning}</thought> ${delayedBody}{{setvar::channel_status::open}}`;
        const { server, mock } = await bootGenerationScenario(resources, {
            scenarioId: 'delayed-client-finalize',
            mockOptions: {
                scriptedReplies: [delayedReply],
                streamChunkDelayMs: 300,
            },
        });
        try {
            const settingsPath = resolve(server.dataRoot, 'default-user/settings.json');
            const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
            settings.power_user = settings.power_user || {};
            settings.power_user.reasoning = {
                ...(settings.power_user.reasoning || {}),
                name: 'Custom Thought',
                prefix: '<thought>',
                suffix: '</thought>',
                separator: '\n',
                auto_parse: true,
            };
            writeFileSync(settingsPath, JSON.stringify(settings, null, 4));

            const { chatPath, persistTarget } = await startRecoveryStreamAndCloseTab(browser, server);

            // Wait until the server auto-persists the raw reply with luker_pending_client_finalize: true
            // and the job leaves the active list (simulating a user returning after the grace window).
            let rawPersistedLine = null;
            const persistDeadline = Date.now() + 45_000;
            while (Date.now() < persistDeadline) {
                try {
                    const lines = readFileSync(chatPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
                    rawPersistedLine = lines.find(o => !o.is_user && String(o.mes || '').includes('Safe channel opens at dawn.'));
                    if (rawPersistedLine) break;
                } catch { /* file not flushed yet */ }
                await new Promise(r => setTimeout(r, 400));
            }
            expect(rawPersistedLine, 'server auto-persist must write raw reply to chat.jsonl').toBeTruthy();
            expect(rawPersistedLine.extra?.luker_pending_client_finalize).toBe(true);
            expect(rawPersistedLine.mes).toBe(delayedReply);

            const contextB = await browser.newContext();
            const pageB = await contextB.newPage();
            try {
                await awaitMainUI(pageB, server.baseURL);

                // Verify the server job is no longer in /api/generation/active before opening the chat.
                const activeCheck = await pageB.evaluate(async ({ avatar_url, file_name }) => {
                    const qs = new URLSearchParams({ avatar_url, file_name }).toString();
                    const resp = await fetch(`/api/generation/active?${qs}`, { credentials: 'same-origin' });
                    return await resp.json();
                }, persistTarget);
                expect(activeCheck.jobs).toEqual([]);

                // Register read-only event observers before selecting Seraphina.
                await pageB.evaluate(() => {
                    const ctx = window.Luker.getContext();
                    window.__delayedEvents = [];
                    const record = (name) => (...args) => {
                        window.__delayedEvents.push({ name, args: JSON.parse(JSON.stringify(args)) });
                    };
                    ctx.eventSource.on(ctx.eventTypes.GENERATION_ENDED, record('generation_ended'));
                    ctx.eventSource.on(ctx.eventTypes.MESSAGE_RECEIVED, record('message_received'));
                    ctx.eventSource.on(ctx.eventTypes.CHARACTER_MESSAGE_RENDERED, record('character_message_rendered'));
                });

                await selectCharacterByName(pageB, 'Seraphina');

                await pageB.waitForFunction(() => {
                    const evts = window.__delayedEvents || [];
                    return evts.some(e => e.name === 'character_message_rendered');
                }, null, { timeout: 20_000 });

                const replyId = await pageB.evaluate(() => window.Luker.getContext().chat.length - 1);
                await pageB.locator(`.mes[mesid="${replyId}"] .mes_reasoning_header`).click();

                const finalized = await pageB.evaluate((id) => {
                    const ctx = window.Luker.getContext();
                    const msg = ctx.chat[id];
                    const bubble = document.querySelector(`.mes[mesid="${id}"]`);
                    return {
                        events: window.__delayedEvents,
                        replyId: id,
                        chatLength: ctx.chat.length,
                        mes: msg?.mes,
                        reasoning: msg?.extra?.reasoning,
                        pendingFlag: msg?.extra?.luker_pending_client_finalize,
                        varOps: msg?.extra?.var_ops || null,
                        variables: ctx.chatMetadata?.variables || {},
                        domText: bubble?.querySelector('.mes_text')?.innerText || '',
                        domReasoning: bubble?.querySelector('.mes_reasoning')?.innerText || '',
                    };
                }, replyId);

                const idxGen = finalized.events.findIndex(e => e.name === 'generation_ended');
                const idxMsg = finalized.events.findIndex(e => e.name === 'message_received');
                const idxChar = finalized.events.findIndex(e => e.name === 'character_message_rendered');
                expect(idxGen).toBeGreaterThanOrEqual(0);
                expect(idxGen).toBeLessThan(idxMsg);
                expect(idxMsg).toBeLessThan(idxChar);
                expect(finalized.events.filter(e => e.name === 'message_received')).toHaveLength(1);

                expect(finalized.mes).toBe(delayedBody);
                expect(finalized.reasoning).toBe(delayedReasoning);
                expect(finalized.pendingFlag).toBeUndefined();
                expect(finalized.variables.channel_status).toBe('open');
                expect(finalized.varOps?.some(op => op.op === 'setvar' && op.key === 'channel_status' && op.value === 'open')).toBe(true);
                expect(finalized.domText).toContain(delayedBody);
                expect(finalized.domText).not.toContain('<thought>');
                expect(finalized.domText).not.toContain('{{setvar');
                expect(finalized.domReasoning).toContain('Charting the hidden shoal while client is away.');

                // Verify the finalized clean state was written back to disk without the pending flag.
                const diskLinesAfter = readFileSync(chatPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
                const diskFinal = diskLinesAfter.at(-1);
                expect(diskFinal.mes).toBe(delayedBody);
                expect(diskFinal.extra?.reasoning).toBe(delayedReasoning);
                expect(diskFinal.extra?.luker_pending_client_finalize).toBeUndefined();
                expect(diskFinal.extra?.var_ops?.some(op => op.op === 'setvar' && op.key === 'channel_status' && op.value === 'open')).toBe(true);

                // Reopening the chat in a fresh tab must NOT re-emit delayed finalization events.
                const contextC = await browser.newContext();
                const pageC = await contextC.newPage();
                try {
                    await awaitMainUI(pageC, server.baseURL);
                    await pageC.evaluate(() => {
                        const ctx = window.Luker.getContext();
                        window.__reopenEvents = [];
                        ctx.eventSource.on(ctx.eventTypes.MESSAGE_RECEIVED, (...args) => {
                            window.__reopenEvents.push(args);
                        });
                    });
                    await selectCharacterByName(pageC, 'Seraphina');
                    await pageC.waitForFunction(() => {
                        const bubbles = document.querySelectorAll('#chat .mes:not([is_user="true"])');
                        return Array.from(bubbles).some(b => (b.querySelector('.mes_text')?.innerText || '').includes('Safe channel opens at dawn.'));
                    }, null, { timeout: 15_000 });
                    await pageC.waitForTimeout(1000);
                    const reopenEvents = await pageC.evaluate(() => window.__reopenEvents);
                    expect(reopenEvents).toEqual([]);
                } finally {
                    await contextC.close();
                }
            } finally {
                await contextB.close();
            }
        } finally {
            await mock.stop();
        }
    });
});
