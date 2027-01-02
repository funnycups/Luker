/* eslint playwright/expect-expect: ["warn", { "assertFunctionNames": ["expect", "finishAfterPersistence"] }] */
import http from 'node:http';
import fs, { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path, { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    reloadAndAwait,
    selectCharacterByName,
    sendMessageAndAwaitReply,
    editMessageViaUI,
    deleteMessageViaUI,
    continueViaUI,
    regenerateViaUI,
    abortGenerationViaUI,
    swipeLeftOnLatest,
    getChatSnapshot,
    getRenderedChatTexts,
} from '../_lib/page.js';

const LONG_STREAM_REPLY = '*Seraphina watches the dark line of the breakers and speaks slowly, as if drawing each phrase off the tide.* "The reef holds. The lantern holds. The path holds. We walk it again before the night turns."';

async function bootChatScenario(scope, { scenarioId, mockOptions, stream = true }) {
    const mock = await startMockLLM(mockOptions);
    const server = await startServer({ scope, batchKey: 'chat', scenarioId });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL, stream });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    return { server, mock };
}

async function openSeraphinaChat(page, baseURL) {
    await awaitMainUI(page, baseURL);
    await selectCharacterByName(page, 'Seraphina');
    await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});
}

function patchStreamFlag(dataRoot, on) {
    const sp = resolve(dataRoot, 'default-user', 'settings.json');
    const s = JSON.parse(readFileSync(sp, 'utf8'));
    s.oai_settings = s.oai_settings || {};
    s.oai_settings.stream_openai = !!on;
    writeFileSync(sp, JSON.stringify(s, null, 4));
}

async function startSlowStreamMock({ chunkDelayMs = 80 } = {}) {
    const replyText = LONG_STREAM_REPLY;
    const server = http.createServer(async (req, res) => {
        if (req.url.endsWith('/models') || req.url.endsWith('/v1/models')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ object: 'list', data: [{ id: 'slow-stream', object: 'model' }] }));
            return;
        }
        if (req.url.endsWith('/chat/completions') || req.url.endsWith('/v1/chat/completions')) {
            await new Promise((resEnd) => {
                req.on('end', resEnd);
                req.resume();
            });
            res.writeHead(200, {
                'content-type': 'text/event-stream',
                'cache-control': 'no-cache',
                'connection': 'keep-alive',
            });
            const words = replyText.split(/\s+/);
            for (const w of words) {
                const piece = (words.indexOf(w) === 0 ? '' : ' ') + w;
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece }, finish_reason: null }] })}\n\n`);
                await new Promise(r => setTimeout(r, chunkDelayMs));
            }
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    return { port, baseURL: `http://127.0.0.1:${port}/v1`, stop: () => new Promise(r => server.close(() => r())) };
}

async function captureGrowthCurve(page, { samplePeriodMs = 80, maxSamples = 120 } = {}) {
    return page.evaluate(async ({ samplePeriodMs, maxSamples }) => {
        const ctx = window.Luker.getContext();
        const startCount = document.querySelectorAll('#chat .mes').length;
        const samples = [];
        const startTs = performance.now();
        return await new Promise((resSamples) => {
            let done = false;
            const intervalId = setInterval(() => {
                if (done) return;
                const elapsed = performance.now() - startTs;
                const totalNow = document.querySelectorAll('#chat .mes').length;
                const lastMes = document.querySelector('#chat .last_mes');
                const lastMesText = lastMes?.querySelector('.mes_text');
                if (totalNow > startCount && lastMes && !lastMes.matches('.mes[is_user="true"]') && lastMesText) {
                    samples.push({ ts: elapsed, len: (lastMesText.innerText || '').length });
                }
                if (samples.length >= maxSamples) {
                    clearInterval(intervalId);
                    done = true;
                    resSamples(samples);
                }
            }, samplePeriodMs);
            const eventName = ctx.eventTypes.GENERATION_ENDED;
            const off = ctx.eventSource.on(eventName, () => {
                try { ctx.eventSource.removeListener(eventName, off); } catch { /* ignore */ }
                setTimeout(() => {
                    if (done) return;
                    const lastMesText = document.querySelector('#chat .last_mes .mes_text');
                    samples.push({ ts: performance.now() - startTs, len: (lastMesText?.innerText || '').length, final: true });
                    clearInterval(intervalId);
                    done = true;
                    resSamples(samples);
                }, samplePeriodMs * 2);
            });
        });
    }, { samplePeriodMs, maxSamples });
}

async function sendAndSampleViaUI(page, text) {
    const samplerP = captureGrowthCurve(page);
    const textarea = page.locator('#send_textarea');
    await textarea.fill(text);
    await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
    await page.locator('#send_but').click();
    return await samplerP;
}

async function readSwipesCounter(page) {
    const text = await page.locator('#chat .last_mes .swipes-counter').first().innerText().catch(() => '');
    return text.replace(/[\u200b]/g, '');
}

async function waitForSwipeIdle(page, timeoutMs = 30_000) {
    await page.waitForFunction(() => {
        const stop = document.querySelector('#mes_stop');
        const stopHidden = !stop || getComputedStyle(stop).display === 'none';
        const swiping = document.body.dataset.swiping === 'true';
        const generating = document.body.dataset.generating === 'true';
        return stopHidden && !swiping && !generating;
    }, { timeout: timeoutMs });
}

async function swipeRightToVariant(page, targetCounter, marker, { timeoutMs = 30_000 } = {}) {
    await waitForSwipeIdle(page, timeoutMs);
    const lastMes = page.locator('#chat .last_mes');
    await lastMes.hover();
    await lastMes.locator('.swipe_right').first().click();
    await page.waitForFunction(
        ({ targetCounter, marker }) => {
            const stop = document.querySelector('#mes_stop');
            const stopHidden = !stop || getComputedStyle(stop).display === 'none';
            const swiping = document.body.dataset.swiping === 'true';
            const generating = document.body.dataset.generating === 'true';
            const counter = document.querySelector('#chat .last_mes .swipes-counter');
            const mes = document.querySelector('#chat .last_mes .mes_text');
            if (!stopHidden || swiping || generating || !counter || counter.hidden || !mes) return false;
            const counterText = (counter.innerText || '').replace(/[\u200b]/g, '');
            return counterText === targetCounter && (mes.innerText || '').includes(marker);
        },
        { targetCounter, marker },
        { timeout: timeoutMs },
    );
}

async function finishAfterPersistence({ resources, page }, stream) {
    const userMessage = 'Keep the lantern steady until the watch has been recorded.';
    const reply = '*Seraphina lowers the brass lantern.* "The acknowledged reef reply belongs in our watch journal."';
    const mock = await startMockLLM({ scriptedReplies: [reply] });
    const failures = [], handlers = [];
    let release, entered, sending;
    const held = new Promise(resHeld => { entered = resHeld; });
    const released = new Promise(resRel => { release = resRel; });
    const pattern = '**/api/chats/append';
    const intercept = route => {
        const operation = (async () => {
            const request = route.request();
            const body = request.postDataJSON();
            if (body.messages.some(message => !message.is_user && message.mes === reply)) {
                entered(request);
                await released;
            }
            await route.continue();
        })();
        handlers.push(operation);
        return operation;
    };
    try {
        const server = await startServer({ scope: resources, batchKey: 'chat', scenarioId: stream ? 'finish-stream' : 'finish-nonstream' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL, stream });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        const target = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            return { avatar: ctx.characters[ctx.characterId].avatar, chat: ctx.getCurrentChatId() };
        });
        const filename = path.join(server.dataRoot, 'default-user', 'chats', target.avatar.replace(/\.png$/, ''), `${target.chat}.jsonl`);
        const read = () => fs.readFileSync(filename, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        await page.route(pattern, intercept);
        sending = sendMessageAndAwaitReply(page, userMessage).then(value => ({ value }), error => ({ error }));
        const request = await held;
        const before = read();
        expect(before).toHaveLength(3);
        expect(before[2].mes).toBe(userMessage);
        await expect(page.locator('#mes_stop'), 'The completed reply must not release generation before its write is acknowledged').toBeVisible();
        if (stream) {
            await expect(page.locator('#chat .last_mes .swipes-counter'), 'The streaming swipe counter must remain hidden until persistence and generation completion finish').toHaveJSProperty('hidden', true);
        }
        const saved = page.waitForResponse(response => response.request() === request);
        release();
        const response = await saved;
        expect(response.status()).toBe(200);
        await response.finished();
        const result = await sending;
        if ('error' in result) throw result.error;
        expect(result.value.text).toContain('acknowledged reef reply');
        await expect(page.locator('#mes_stop')).toBeHidden();
        await expect(page.locator('#chat .last_mes .swipes-counter')).toHaveJSProperty('hidden', false);
        const after = read();
        expect(after).toHaveLength(4);
        expect(after[2].mes).toBe(userMessage);
        expect(after[3].mes).toBe(reply);
        expect(after[3].is_user).toBe(false);
    } catch (error) {
        failures.push(error);
    } finally {
        release();
        if (sending) {
            const result = await sending;
            if ('error' in result && !failures.includes(result.error)) failures.push(result.error);
        }
        for (const result of await Promise.allSettled(handlers)) if (result.status === 'rejected') failures.push(result.reason);
        for (const result of await Promise.allSettled([page.unroute(pattern, intercept), mock.stop()])) if (result.status === 'rejected') failures.push(result.reason);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Generation persistence observation and cleanup failed');
}

test.describe('core chat turns, swipes, edits, deletes, and generation controls', () => {
    test('first turn survives server restart and reload in DOM, memory, and disk', async ({ resources, page }) => {
        const { server, mock } = await bootChatScenario(resources, {
            scenarioId: 'first-turn-persistence',
            mockOptions: {
                scriptedReplies: [
                    '*Seraphina lays her hand on the rail beside yours, eyes still on the dark water.* "The reef has been restless tonight, but the lantern still holds. We can keep moving."',
                ],
            },
        });
        try {
            await openSeraphinaChat(page, server.baseURL);

            const userText = 'I walked the cliff path. The wind is cold but the lantern holds and the path is clear.';
            const { replyId, text: replyText } = await sendMessageAndAwaitReply(page, userText);

            expect(replyText).toMatch(/lantern|reef|moving/);
            const renderedBefore = await getRenderedChatTexts(page);
            expect(renderedBefore.some(t => t.includes('cliff path'))).toBe(true);
            expect(renderedBefore.some(t => /lantern|reef|moving/.test(t))).toBe(true);
            expect(renderedBefore[replyId]).toBe(replyText);

            const before = await getChatSnapshot(page);
            expect(before.length).toBeGreaterThanOrEqual(2);
            const chatId = before.chatId;
            expect(chatId).toBeTruthy();

            const avatarFolder = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                const c = ctx.characters[ctx.characterId];
                return (c?.avatar || '').replace(/\.png$/, '');
            });
            expect(avatarFolder).toBeTruthy();

            const charChatsDir = resolve(server.dataRoot, 'default-user', 'chats', avatarFolder);
            const filesPreRestart = readdirSync(charChatsDir).filter(f => f.endsWith('.jsonl'));
            expect(filesPreRestart.length).toBeGreaterThanOrEqual(1);

            const jsonlPath = resolve(charChatsDir, `${chatId}.jsonl`);
            expect(existsSync(jsonlPath)).toBe(true);
            const preLines = readFileSync(jsonlPath, 'utf8').trim().split('\n');
            expect(preLines.length).toBeGreaterThanOrEqual(4);
            const preLastUser = preLines.map(l => JSON.parse(l)).filter(o => o.is_user).pop();
            expect(preLastUser?.mes).toContain('cliff path');

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 2, { timeout: 15_000 });

            const renderedAfter = await getRenderedChatTexts(page);
            expect(renderedAfter.some(t => /cliff path/.test(t))).toBe(true);
            expect(renderedAfter.some(t => /lantern|reef|moving/.test(t))).toBe(true);

            const after = await getChatSnapshot(page);
            expect(after.chatId).toBe(chatId);
            expect(after.length).toBeGreaterThanOrEqual(before.length);
            const userMsg = after.messages.find(m => m.is_user && /cliff path/.test(m.mes || ''));
            const asstMsg = after.messages.find(m => !m.is_user && /lantern|reef|moving/.test(m.mes || ''));
            expect(userMsg, 'user message should be restored after restart').toBeTruthy();
            expect(asstMsg, 'assistant message should be restored after restart').toBeTruthy();
        } finally {
            await mock.stop();
        }
    });

    test('character stats count a message and a reply that overlap', async ({ resources, page }) => {
        const { server, mock } = await bootChatScenario(resources, { scenarioId: 'stats-overlap', mockOptions: { scriptedReplies: ['Two words.'] }, stream: false });
        // The message reads its stats before the reply is counted and gets them after.
        let replyDone;
        const replied = new Promise(resolveReplied => { replyDone = resolveReplied; });
        const holdRead = async route => {
            const response = await route.fetch();
            await replied;
            await route.fulfill({ response });
        };
        try {
            await openSeraphinaChat(page, server.baseURL);
            const callStats = (action, body = {}) => page.evaluate(async ({ action, body }) => {
                const response = await fetch(`/api/stats/${action}`, { method: 'POST', headers: window.Luker.getContext().getRequestHeaders(), body: JSON.stringify(body) });
                return action === 'get' ? response.json() : response.ok;
            }, { action, body });
            const drawerIcon = page.locator('#rightNavDrawerIcon');
            const openStats = async () => {
                await drawerIcon.click();
                await page.locator('.rm_stats_button').click();
                const popup = page.locator('dialog.popup[open]').filter({ has: page.locator('.rm_stat_block') });
                const text = await popup.innerText();
                await popup.locator('.popup-button-ok').click();
                await expect(popup).toHaveCount(0);
                await drawerIcon.click();
                await expect(drawerIcon).toHaveClass(/closedIcon/);
                return text;
            };

            // Counters rebuilt by the server for a character without chats, next to an old avatar entry.
            await callStats('update', {
                default_Seraphina: {
                    total_gen_time: 0,
                    user_msg_count: 7,
                    non_user_msg_count: 0,
                    user_word_count: 0,
                    non_user_word_count: 0,
                    total_swipe_count: 0,
                    date_first_chat: 0,
                    date_last_chat: 0,
                },
                'default_Seraphina.png': { user_msg_count: 0 },
            });
            expect(await openStats()).toMatch(/First Interaction:\s+Never\s+Chat Time:[^]*User Messages:\s+7\s/);

            await page.route('**/api/stats/get', holdRead, { times: 1 });
            await sendMessageAndAwaitReply(page, 'Hello there');
            replyDone();

            await expect.poll(() => callStats('get')).toEqual({
                timestamp: expect.any(Number),
                default_Seraphina: expect.objectContaining({ user_msg_count: 8, user_word_count: 2, non_user_msg_count: 1, non_user_word_count: 2, date_first_chat: expect.any(Number) }),
            });
            expect(await openStats()).toMatch(/First Interaction:\s+a few seconds ago\s/);
        } finally {
            replyDone();
            try {
                await page.unroute('**/api/stats/get', holdRead);
            } finally {
                await mock.stop();
            }
        }
    });

    test('streaming reply grows incrementally over multiple ticks', async ({ resources, page }) => {
        const slow = await startSlowStreamMock({ chunkDelayMs: 80 });
        const server = await startServer({ scope: resources, batchKey: 'chat', scenarioId: 'stream-on' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: slow.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: slow.baseURL });
        patchStreamFlag(server.dataRoot, true);

        try {
            await openSeraphinaChat(page, server.baseURL);

            const samples = await sendAndSampleViaUI(page, 'The wind is gathering. Tell me what to watch for.');
            const finalLen = samples[samples.length - 1].len;
            expect(finalLen).toBeGreaterThan(50);
            const distinctIntermediate = new Set(samples.filter(s => s.len > 0 && s.len < finalLen).map(s => s.len));
            expect(
                distinctIntermediate.size,
                `streaming should yield 2+ distinct partial lengths; samples=${JSON.stringify(samples.map(s => s.len))}`,
            ).toBeGreaterThanOrEqual(2);
            for (let i = 1; i < samples.length; i++) {
                expect(samples[i].len, `growth not monotonic at i=${i}: ${samples[i - 1].len} -> ${samples[i].len}`)
                    .toBeGreaterThanOrEqual(samples[i - 1].len);
            }
        } finally {
            await slow.stop();
        }
    });

    test('non-streaming reply lands in a single observable tick', async ({ resources, page }) => {
        const mock = await startMockLLM({ scriptedReplies: [LONG_STREAM_REPLY] });
        const server = await startServer({ scope: resources, batchKey: 'chat', scenarioId: 'stream-off' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        patchStreamFlag(server.dataRoot, false);

        try {
            await openSeraphinaChat(page, server.baseURL);

            const samples = await sendAndSampleViaUI(page, 'No streaming this time — speak plain.');
            const finalLen = samples[samples.length - 1].len;
            expect(finalLen).toBeGreaterThan(50);
            const nonzero = samples.filter(s => s.len > 0);
            expect(nonzero.length).toBeGreaterThan(0);
            for (const s of nonzero) {
                expect(s.len, `non-streaming partial detected at ts=${s.ts}: len=${s.len}, final=${finalLen}`)
                    .toBe(finalLen);
            }
        } finally {
            await mock.stop();
        }
    });

    test('three swipe variants and selected swipe index survive restart', async ({ resources, page }) => {
        const { server, mock } = await bootChatScenario(resources, {
            scenarioId: 'multi-swipe',
            mockOptions: {
                scriptedReplies: [
                    '*Seraphina looks out across the black water and sighs softly.* "First variant — the wind is steady tonight, and the chart held its shape."',
                    '*Seraphina sets the spyglass down and meets your eye.* "Second variant — the wind is steady tonight, but I do not trust the chart."',
                    '*Seraphina tilts her head, listening.* "Third variant — the wind is steady tonight; something in the silence does not match the chart."',
                ],
            },
        });
        try {
            await openSeraphinaChat(page, server.baseURL);

            const first = await sendMessageAndAwaitReply(page, 'What do you read in the reef tonight?');
            expect(first.text).toContain('First variant');

            await swipeRightToVariant(page, '2/2', 'Second variant');
            await swipeRightToVariant(page, '3/3', 'Third variant');

            await waitForSwipeIdle(page);
            await swipeLeftOnLatest(page);
            await page.waitForFunction(() => {
                const counter = document.querySelector('#chat .last_mes .swipes-counter');
                const mes = document.querySelector('#chat .last_mes .mes_text');
                const counterText = counter ? (counter.innerText || '').replace(/[\u200b]/g, '') : '';
                return counterText === '2/3' && (mes?.innerText || '').includes('Second variant');
            }, { timeout: 15_000 });

            await waitForSwipeIdle(page, 15_000);

            expect(await readSwipesCounter(page)).toBe('2/3');
            const renderedLast = (await getRenderedChatTexts(page)).at(-1);
            expect(renderedLast).toContain('Second variant');

            const before = await getChatSnapshot(page);
            const lastBefore = before.messages[before.messages.length - 1];
            expect(lastBefore.swipes).toBeTruthy();
            expect(lastBefore.swipes).toHaveLength(3);
            expect(lastBefore.swipe_id).toBe(1);
            expect(lastBefore.swipes[0]).toContain('First variant');
            expect(lastBefore.swipes[1]).toContain('Second variant');
            expect(lastBefore.swipes[2]).toContain('Third variant');

            const avatarFolder = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return (ctx.characters[ctx.characterId]?.avatar || '').replace(/\.png$/, '');
            });
            const jsonlPath = resolve(server.dataRoot, 'default-user', 'chats', avatarFolder, `${before.chatId}.jsonl`);
            await expect.poll(() => {
                if (!existsSync(jsonlPath)) return null;
                const lines = readFileSync(jsonlPath, 'utf8').trim().split('\n');
                const lastRecord = JSON.parse(lines[lines.length - 1]);
                return lastRecord?.swipe_id ?? null;
            }, { timeout: 15_000 }).toBe(1);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 2, { timeout: 15_000 });

            expect(await readSwipesCounter(page)).toBe('2/3');
            const renderedLastAfter = (await getRenderedChatTexts(page)).at(-1);
            expect(renderedLastAfter).toContain('Second variant');

            const after = await getChatSnapshot(page);
            const lastAfter = after.messages[after.messages.length - 1];
            expect(lastAfter.swipes).toBeTruthy();
            expect(lastAfter.swipes, 'swipes count should survive restart').toHaveLength(3);
            expect(lastAfter.swipe_id, 'selected swipe index should survive restart').toBe(1);
            expect(lastAfter.swipes[0]).toContain('First variant');
            expect(lastAfter.swipes[1]).toContain('Second variant');
            expect(lastAfter.swipes[2]).toContain('Third variant');
        } finally {
            await mock.stop();
        }
    });

    test('edited user text persists across restart', async ({ resources, page }) => {
        const { server, mock } = await bootChatScenario(resources, {
            scenarioId: 'edit-user',
            mockOptions: {
                scriptedReplies: [
                    '*Seraphina sets the chart aside and looks at you.* "The wind has shifted. We will walk the outer line in an hour."',
                ],
            },
        });
        try {
            await openSeraphinaChat(page, server.baseURL);
            await sendMessageAndAwaitReply(page, 'I will take the outer line at dawn.');

            const renderedBefore = await getRenderedChatTexts(page);
            const userIdx = renderedBefore.findIndex(t => /outer line/.test(t || ''));
            expect(userIdx).toBeGreaterThanOrEqual(0);

            const newText = 'I will take the inner line at dawn — the outer one is gutted by the slow swallow.';
            await editMessageViaUI(page, userIdx, newText);

            await page.waitForFunction(({ id, want }) => {
                const el = document.querySelector(`.mes[mesid="${id}"] .mes_text`);
                return el && (el.innerText || '').includes(want);
            }, { id: userIdx, want: 'inner line' }, { timeout: 10_000 });
            const editedRendered = await page.locator(`.mes[mesid="${userIdx}"] .mes_text`).innerText();
            expect(editedRendered).toContain('inner line');
            expect(editedRendered).not.toContain('outer line at dawn');

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 2, { timeout: 15_000 });

            const renderedAfter = await getRenderedChatTexts(page);
            expect(renderedAfter.some(t => /inner line/.test(t))).toBe(true);
            expect(renderedAfter.some(t => /outer line at dawn/.test(t) && !/inner line/.test(t))).toBe(false);

            const after = await getChatSnapshot(page);
            const edited = after.messages.find(m => m.is_user && /inner line/.test(m.mes || ''));
            expect(edited, `edited text should be restored after restart; got ${JSON.stringify(after.messages)}`).toBeTruthy();
            expect(edited.mes).toBe(newText);
            const orig = after.messages.find(m => m.is_user && /outer line at dawn/.test(m.mes || '') && !/inner line/.test(m.mes || ''));
            expect(orig).toBeFalsy();
        } finally {
            await mock.stop();
        }
    });

    test('edited assistant text persists across restart', async ({ resources, page }) => {
        const { server, mock } = await bootChatScenario(resources, {
            scenarioId: 'edit-asst',
            mockOptions: {
                scriptedReplies: [
                    '*Seraphina speaks before you have finished the question.* "The reef has moved since last night — I do not trust the old chart any more."',
                ],
            },
        });
        try {
            await openSeraphinaChat(page, server.baseURL);

            const { replyId } = await sendMessageAndAwaitReply(page, 'How fresh is the chart you are working from?');
            expect(typeof replyId === 'number').toBe(true);

            const newText = '*Seraphina sets the brass spyglass down quietly.* "Edited reply: I no longer trust any chart older than four days on this stretch of coast."';
            await editMessageViaUI(page, replyId, newText);

            await page.waitForFunction(({ id, want }) => {
                const el = document.querySelector(`.mes[mesid="${id}"] .mes_text`);
                return el && (el.innerText || '').includes(want);
            }, { id: replyId, want: 'Edited reply' }, { timeout: 10_000 });
            const editedRendered = await page.locator(`.mes[mesid="${replyId}"] .mes_text`).innerText();
            expect(editedRendered).toContain('Edited reply');
            expect(editedRendered).not.toContain('reef has moved');

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 2, { timeout: 15_000 });

            const renderedAfter = await getRenderedChatTexts(page);
            expect(renderedAfter.some(t => /Edited reply/.test(t))).toBe(true);
            expect(renderedAfter.some(t => /reef has moved/.test(t) && !/Edited reply/.test(t))).toBe(false);

            const after = await getChatSnapshot(page);
            const edited = after.messages.find(m => !m.is_user && /Edited reply/.test(m.mes || ''));
            expect(edited, `edited assistant text should survive restart; got ${JSON.stringify(after.messages.map(m => m.mes?.slice(0, 60)))}`).toBeTruthy();
            expect(edited.mes).toBe(newText);
            const stale = after.messages.find(m => !m.is_user && /reef has moved/.test(m.mes || '') && !/Edited reply/.test(m.mes || ''));
            expect(stale).toBeFalsy();
        } finally {
            await mock.stop();
        }
    });

    test('deleting a middle assistant message leaves surrounding turns intact across restart', async ({ resources, page }) => {
        const { server, mock } = await bootChatScenario(resources, {
            scenarioId: 'delete-single',
            mockOptions: {
                scriptedReplies: [
                    '*Seraphina draws an X on the chart with a thumbnail.* "Reply 1: that line is gone since the spring tide."',
                    '*Seraphina circles a small atoll.* "Reply 2: the rocks here are new, two days old at most."',
                    '*Seraphina shrugs and smiles.* "Reply 3: the lantern will see us through the rest of the night."',
                ],
            },
        });
        try {
            await openSeraphinaChat(page, server.baseURL);

            await sendMessageAndAwaitReply(page, 'Turn one: what is gone from the chart?');
            await sendMessageAndAwaitReply(page, 'Turn two: any new rocks?');
            await sendMessageAndAwaitReply(page, 'Turn three: how long will the lantern hold?');

            const renderedBefore = await getRenderedChatTexts(page);
            const targetIdx = renderedBefore.findIndex(t => /Reply 2/.test(t || ''));
            expect(targetIdx).toBeGreaterThanOrEqual(0);
            const lenBefore = renderedBefore.length;

            await deleteMessageViaUI(page, targetIdx);
            await page.waitForFunction(({ wantLen }) => {
                return document.querySelectorAll('#chat .mes').length === wantLen;
            }, { wantLen: lenBefore - 1 }, { timeout: 10_000 });

            const renderedAfterDelete = await getRenderedChatTexts(page);
            expect(renderedAfterDelete).toHaveLength(lenBefore - 1);
            expect(renderedAfterDelete.some(t => /Reply 2/.test(t))).toBe(false);
            expect(renderedAfterDelete.some(t => /Reply 1/.test(t))).toBe(true);
            expect(renderedAfterDelete.some(t => /Reply 3/.test(t))).toBe(true);

            await page.evaluate(() => window.Luker.getContext().saveChat?.());

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 2, { timeout: 15_000 });

            const renderedRestored = await getRenderedChatTexts(page);
            expect(renderedRestored).toHaveLength(lenBefore - 1);
            expect(renderedRestored.some(t => /Reply 2/.test(t))).toBe(false);
            expect(renderedRestored.some(t => /Reply 1/.test(t))).toBe(true);
            expect(renderedRestored.some(t => /Reply 3/.test(t))).toBe(true);

            const after = await getChatSnapshot(page);
            expect(after).toHaveLength(lenBefore - 1);
            expect(after.messages.some(m => !m.is_user && /Reply 2/.test(m.mes || ''))).toBe(false);
            expect(after.messages.some(m => !m.is_user && /Reply 1/.test(m.mes || ''))).toBe(true);
            expect(after.messages.some(m => !m.is_user && /Reply 3/.test(m.mes || ''))).toBe(true);
        } finally {
            await mock.stop();
        }
    });

    test('deleting turn-2 onward via pencil truncates tail and persists across restart', async ({ resources, page }) => {
        const { server, mock } = await bootChatScenario(resources, {
            scenarioId: 'truncate-from-here',
            mockOptions: {
                scriptedReplies: [
                    '*Seraphina nods.* "Reply A — keep going."',
                    '*Seraphina taps the chart.* "Reply B — and now the second line."',
                    '*Seraphina exhales.* "Reply C — the third question is the right one."',
                    '*Seraphina smiles wryly.* "Reply D — we have run out of charts."',
                ],
            },
        });
        try {
            await openSeraphinaChat(page, server.baseURL);

            await sendMessageAndAwaitReply(page, 'Turn 1 user: walk me through the eastern stretch.');
            await sendMessageAndAwaitReply(page, 'Turn 2 user: now the western.');
            await sendMessageAndAwaitReply(page, 'Turn 3 user: and the deeps.');
            await sendMessageAndAwaitReply(page, 'Turn 4 user: anything else worth noting?');

            const renderedBefore = await getRenderedChatTexts(page);
            const truncateStart = renderedBefore.findIndex(t => /Turn 2 user/.test(t || ''));
            expect(truncateStart).toBeGreaterThanOrEqual(0);
            const lenBefore = renderedBefore.length;

            for (let id = lenBefore - 1; id >= truncateStart; id--) {
                await deleteMessageViaUI(page, id);
                await page.waitForFunction(({ wantLen }) => {
                    return document.querySelectorAll('#chat .mes').length === wantLen;
                }, { wantLen: id }, { timeout: 10_000 });
            }

            const renderedAfter = await getRenderedChatTexts(page);
            expect(renderedAfter).toHaveLength(truncateStart);
            expect(renderedAfter.some(t => /Turn 1 user/.test(t))).toBe(true);
            expect(renderedAfter.some(t => /Reply A/.test(t))).toBe(true);
            for (const tag of ['Turn 2 user', 'Turn 3 user', 'Turn 4 user', 'Reply B', 'Reply C', 'Reply D']) {
                expect(renderedAfter.some(t => t.includes(tag)), `${tag} should be gone`).toBe(false);
            }

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 15_000 });

            const renderedRestored = await getRenderedChatTexts(page);
            expect(renderedRestored, `expected only greeting + turn 1 to remain; got ${JSON.stringify(renderedRestored.map(t => t?.slice(0, 40)))}`)
                .toHaveLength(truncateStart);
            expect(renderedRestored.some(t => /Turn 1 user/.test(t))).toBe(true);
            expect(renderedRestored.some(t => /Reply A/.test(t))).toBe(true);

            const after = await getChatSnapshot(page);
            expect(after).toHaveLength(truncateStart);
            for (const tag of ['Turn 2 user', 'Turn 3 user', 'Turn 4 user', 'Reply B', 'Reply C', 'Reply D']) {
                expect(after.messages.some(m => (m.mes || '').includes(tag)), `${tag} should be gone from ctx.chat`).toBe(false);
            }
        } finally {
            await mock.stop();
        }
    });

    test('Continue from options dropdown appends to last assistant message in place', async ({ resources, page }) => {
        const { server, mock } = await bootChatScenario(resources, {
            scenarioId: 'continue',
            mockOptions: {
                scriptedReplies: [
                    '*Seraphina starts to answer.* "The path bends —"',
                    ' — and then opens onto the headland."',
                ],
            },
        });
        try {
            await openSeraphinaChat(page, server.baseURL);

            const { replyId } = await sendMessageAndAwaitReply(page, 'Trace the path for me, slowly.');
            const beforeCount = await page.locator('#chat .mes').count();
            const beforeRendered = await page.locator(`.mes[mesid="${replyId}"] .mes_text`).innerText();
            expect(beforeRendered.length).toBeGreaterThan(0);
            expect(beforeRendered).toContain('path bends');

            await continueViaUI(page);
            await expect.poll(
                () => page.locator(`.mes[mesid="${replyId}"] .mes_text`).innerText(),
                { timeout: 15_000 },
            ).toContain('headland');

            const afterCount = page.locator('#chat .mes');
            await expect(afterCount, `chat length should NOT grow on Continue; before=${beforeCount}`).toHaveCount(beforeCount);
            const afterRendered = await page.locator(`.mes[mesid="${replyId}"] .mes_text`).innerText();
            expect(afterRendered.length, 'last assistant message should grow on Continue').toBeGreaterThan(beforeRendered.length);
            expect(afterRendered).toContain('path bends');
            expect(afterRendered).toContain('headland');

            const afterSnap = await getChatSnapshot(page);
            expect(afterSnap.messages[replyId].mes).toContain('path bends');
            expect(afterSnap.messages[replyId].mes).toContain('headland');
        } finally {
            await mock.stop();
        }
    });

    test('Regenerate replaces last assistant message at current swipe in place', async ({ resources, page }) => {
        const { server, mock } = await bootChatScenario(resources, {
            scenarioId: 'regenerate',
            mockOptions: {
                scriptedReplies: [
                    '*Seraphina answers calmly.* "Variant A: the watch is steady."',
                    '*Seraphina answers more sharply.* "Variant B: the watch is wrong."',
                    '*Seraphina speaks barely above a whisper.* "Variant C: regenerated answer — the watch is quiet."',
                ],
            },
        });
        try {
            await openSeraphinaChat(page, server.baseURL);

            const first = await sendMessageAndAwaitReply(page, 'Watch report?');
            expect(first.text).toContain('Variant A');
            await swipeRightToVariant(page, '2/2', 'Variant B');

            const beforeCount = await page.locator('#chat .mes').count();

            const { text } = await regenerateViaUI(page);
            expect(text, `regenerated message should be Variant C; got=${text?.slice(0, 120)}`).toContain('Variant C');

            const afterCount = page.locator('#chat .mes');
            await expect(afterCount, 'chat length should be unchanged by Regenerate').toHaveCount(beforeCount);

            const lastBody = await page.locator('#chat .last_mes .mes_text').innerText();
            expect(lastBody).toContain('Variant C');

            const after = await getChatSnapshot(page);
            const cCount = after.messages.filter(m => !m.is_user && /Variant C/.test(m.mes || '')).length;
            expect(cCount).toBe(1);
        } finally {
            await mock.stop();
        }
    });

    test('clicking #mes_stop kills in-flight gen before first token and next send succeeds', async ({ resources, page }) => {
        const firstPrompt = 'The wind is cold; please tell me everything you saw on the path.';
        const followUpPrompt = 'Continue: now what?';
        let chatCalls = 0;
        const { server, mock } = await bootChatScenario(resources, {
            scenarioId: 'abort',
            mockOptions: {
                scriptedReplies: [
                    '*Seraphina lights a fresh wick.* "Now — second turn — the lantern is burning steady again."',
                ],
                latencyMs: (req) => {
                    if (!(req.url || '').includes('/chat/completions')) return 0;
                    chatCalls += 1;
                    return chatCalls === 1 ? 600_000 : 0;
                },
            },
        });
        const chatRequests = () => mock.requests.filter((r) => (r.url || '').includes('/chat/completions'));
        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await expect(page.locator('#chat .mes').first()).toBeVisible({ timeout: 10_000 });

            await page.locator('#send_textarea').fill(firstPrompt);
            await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
            await page.locator('#send_but').click();

            await expect.poll(() => chatRequests().length, { timeout: 30_000 }).toBe(1);
            await expect(page.locator('#mes_stop'), '#mes_stop should be visible mid-stream').toBeVisible();

            await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                window.__e2eStopped = false;
                const handler = () => {
                    ctx.eventSource.removeListener(ctx.eventTypes.GENERATION_STOPPED, handler);
                    window.__e2eStopped = true;
                };
                window.__e2eStopProbeCleanup = () => ctx.eventSource.removeListener(ctx.eventTypes.GENERATION_STOPPED, handler);
                ctx.eventSource.on(ctx.eventTypes.GENERATION_STOPPED, handler);
            });
            try {
                await abortGenerationViaUI(page);
                await expect.poll(() => page.evaluate(() => window.__e2eStopped), { timeout: 10_000 }).toBe(true);
            } finally {
                await page.evaluate(() => { window.__e2eStopProbeCleanup?.(); delete window.__e2eStopProbeCleanup; });
            }

            const [aborted] = chatRequests();
            await expect.poll(() => aborted.closedAt ?? null, { timeout: 10_000 }).not.toBeNull();
            expect(aborted.firstByteAt).toBeNull();
            expect(aborted.responseCompleted).toBe(false);

            await expect(page.locator('#mes_stop')).toBeHidden({ timeout: 10_000 });
            await expect(page.locator('#send_but'), '#send_but should not be permanently hidden after abort')
                .not.toHaveClass(/displayNone/, { timeout: 10_000 });

            const { text } = await sendMessageAndAwaitReply(page, followUpPrompt, { timeoutMs: 30_000 });
            expect(text).toMatch(/second turn|lantern is burning|steady/i);

            const requests = chatRequests();
            expect(requests).toHaveLength(2);
            expect(requests[1].body.messages.at(-1).content).toContain(followUpPrompt);
        } finally {
            await mock.stop();
        }
    });

    test('streaming completion waits for the acknowledged final message', async ({ resources, page }) => {
        await finishAfterPersistence({ resources, page }, true);
    });

    test('non-streaming completion waits for the acknowledged final message', async ({ resources, page }) => {
        await finishAfterPersistence({ resources, page }, false);
    });
});

test.describe('Mobile chat IME scroll stability', () => {
    test.use({
        viewport: { width: 390, height: 844 },
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
        hasTouch: true,
        isMobile: true,
    });

    test('mobile IME open and close preserves chat bottom scroll position', async ({ resources, page }) => {
        const server = await startServer({ scope: resources, batchKey: 'chat', scenarioId: 'mobile-ime-scroll' });
        markOnboarded({ dataRoot: server.dataRoot });

        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await expect(page.locator('#chat > .mes')).toHaveCount(1, { timeout: 10_000 });

        const target = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            return { avatar: ctx.characters[ctx.characterId].avatar, chat: ctx.getCurrentChatId() };
        });
        const chatFile = resolve(server.dataRoot, 'default-user', 'chats', target.avatar.replace(/\.png$/, ''), `${target.chat}.jsonl`);
        const existingLines = readFileSync(chatFile, 'utf8').trim().split('\n');
        const headerLine = existingLines[0];
        const paragraph = 'Seraphina studies the harbor beacon sweeping across the dark tide and checks the ledger for the night watch.';
        const seededLines = [
            headerLine,
            ...Array.from({ length: 10 }, (_, idx) => JSON.stringify({
                name: idx % 2 === 0 ? 'Seraphina' : 'User',
                is_user: idx % 2 === 1,
                is_system: false,
                send_date: 'December 28, 2026 12:00am',
                mes: idx === 9
                    ? `Final turn #${idx}: ${paragraph}\n\n${paragraph}\n\n${paragraph}\n\n${paragraph}\n\n${paragraph}\n\n${paragraph}`
                    : `Turn #${idx}: ${paragraph}\n\n${paragraph}\n\n${paragraph}`,
                extra: {},
            })),
        ];
        writeFileSync(chatFile, `${seededLines.join('\n')}\n`, 'utf8');

        await reloadAndAwait(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');

        await expect(page.locator('#chat > .mes')).toHaveCount(10, { timeout: 15_000 });
        const lastMes = page.locator('#chat > .mes.last_mes');
        await expect(lastMes).toBeInViewport({ timeout: 10_000 });
        await expect.poll(() => page.evaluate(() => {
            const chatEl = document.getElementById('chat');
            return Math.round(chatEl.scrollHeight - chatEl.clientHeight - chatEl.scrollTop);
        }), { timeout: 10_000 }).toBeLessThanOrEqual(5);

        await page.evaluate(() => {
            window.__minRootWidthDuringIme = Math.round(document.documentElement.getBoundingClientRect().width);
            const observer = new MutationObserver(() => {
                const width = Math.round(document.documentElement.getBoundingClientRect().width);
                if (width < window.__minRootWidthDuringIme) {
                    window.__minRootWidthDuringIme = width;
                }
            });
            observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
            window.__stopRootWidthObserver = () => observer.disconnect();
        });

        const waitForViewportResizeToSettle = async (expectedHeight) => {
            await page.waitForFunction(
                (h) => {
                    const chatEl = document.getElementById('chat');
                    if (!chatEl) return false;
                    const rootRect = document.documentElement.getBoundingClientRect();
                    const chatRect = chatEl.getBoundingClientRect();
                    return Math.abs(window.innerHeight - h) <= 1
                        && Math.abs(rootRect.height - h) <= 2
                        && chatRect.height > 0
                        && chatRect.bottom <= h + 2;
                },
                expectedHeight,
                { timeout: 5_000 },
            );
            await page.evaluate(() => new Promise((done) => {
                requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)));
            }));
        };

        await page.locator('#send_textarea').click();
        await page.setViewportSize({ width: 390, height: 480 });
        await waitForViewportResizeToSettle(480);

        await page.locator('#send_textarea').blur();
        await page.setViewportSize({ width: 390, height: 844 });
        await waitForViewportResizeToSettle(844);

        const after = await page.evaluate(() => {
            window.__stopRootWidthObserver?.();
            delete window.__stopRootWidthObserver;
            const chatEl = document.getElementById('chat');
            return {
                scrollTop: Math.round(chatEl.scrollTop),
                distFromBottom: Math.round(chatEl.scrollHeight - chatEl.clientHeight - chatEl.scrollTop),
                minRootWidth: window.__minRootWidthDuringIme,
            };
        });
        await expect(lastMes).toBeInViewport();
        expect(after.scrollTop).toBeGreaterThan(0);
        expect(after.distFromBottom).toBeLessThanOrEqual(5);
        expect(after.minRootWidth).toBeGreaterThan(0);

        // Fractional scaling (simulating HiDPI / browser zoom where offsetHeight
        // includes the mobile bottom border) must also keep bottom pinned across IME cycles.
        await page.evaluate(() => {
            document.documentElement.style.zoom = '1.05';
            const chatEl = document.getElementById('chat');
            chatEl.scrollTop = chatEl.scrollHeight;
        });
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

        await page.locator('#send_textarea').click();
        await page.setViewportSize({ width: 390, height: 480 });
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))));

        await page.locator('#send_textarea').blur();
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))));

        const afterZoomedIme = await page.evaluate(() => {
            const chatEl = document.getElementById('chat');
            const distFromBottom = Math.round(chatEl.scrollHeight - chatEl.clientHeight - chatEl.scrollTop);
            document.documentElement.style.zoom = '';
            return { scrollTop: Math.round(chatEl.scrollTop), distFromBottom };
        });
        expect(afterZoomedIme.scrollTop).toBeGreaterThan(0);
        expect(afterZoomedIme.distFromBottom).toBeLessThanOrEqual(5);

        // A scrolled-up reading position must stay stable across repeated viewport
        // height wobbles (IME / mobile browser toolbar hide-show).
        const targetMidScroll = await page.evaluate(() => {
            const chatEl = document.getElementById('chat');
            const mid = Math.max(100, Math.round((chatEl.scrollHeight - chatEl.clientHeight) * 0.5));
            chatEl.scrollTop = mid;
            return Math.round(chatEl.scrollTop);
        });
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

        for (const h of [780, 844, 480, 844, 780, 844]) {
            await page.setViewportSize({ width: 390, height: h });
            await waitForViewportResizeToSettle(h);
        }

        const afterMidWobble = await page.evaluate(() => Math.round(document.getElementById('chat').scrollTop));
        expect(Math.abs(afterMidWobble - targetMidScroll)).toBeLessThanOrEqual(5);

        // Changing --doc-height in the same frame as an off-screen message above
        // the viewport grows must not suppress CSS scroll anchoring or overlap
        // the composer below #chat.
        await page.evaluate(() => {
            const chatEl = document.getElementById('chat');
            chatEl.scrollTop = chatEl.scrollHeight;
        });
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

        const anchorCheck = await page.evaluate(async () => {
            const chatEl = document.getElementById('chat');
            const formEl = document.getElementById('form_sheld');
            const earlyMes = chatEl.querySelector('.mes[mesid="1"]');
            const spacer = document.createElement('div');
            spacer.style.height = '500px';
            document.documentElement.style.setProperty('--doc-height', '780px');
            earlyMes.appendChild(spacer);
            await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done))));
            const chatRect = chatEl.getBoundingClientRect();
            const formRect = formEl.getBoundingClientRect();
            const result = {
                distFromBottom: Math.round(chatEl.scrollHeight - chatEl.clientHeight - chatEl.scrollTop),
                chatBottom: Math.round(chatRect.bottom),
                formTop: Math.round(formRect.top),
                formBottom: Math.round(formRect.bottom),
            };
            spacer.remove();
            document.documentElement.style.setProperty('--doc-height', '844px');
            await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
            return result;
        });
        expect(anchorCheck.distFromBottom).toBeLessThanOrEqual(5);
        expect(anchorCheck.chatBottom).toBeLessThanOrEqual(anchorCheck.formTop + 1);
        expect(anchorCheck.formBottom).toBeLessThanOrEqual(845);

        // Returning to the foreground and triggering settings sync rehydration
        // with auto_scroll_to_new_message_top enabled must keep a bottom-pinned
        // reader at the bottom instead of jumping to the start of the last message.
        await page.evaluate(() => {
            const chatEl = document.getElementById('chat');
            chatEl.scrollTop = chatEl.scrollHeight;
        });
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

        const settingsPath = resolve(server.dataRoot, 'default-user', 'settings.json');
        const persistedSettings = JSON.parse(readFileSync(settingsPath, 'utf8'));
        persistedSettings.power_user = persistedSettings.power_user || {};
        persistedSettings.power_user.auto_scroll_chat_to_bottom = true;
        persistedSettings.power_user.auto_scroll_to_new_message_top = true;
        writeFileSync(settingsPath, JSON.stringify(persistedSettings, null, 4), 'utf8');

        await expect.poll(() => page.evaluate(() => Number(document.body.dataset.syncStatusChecks || '0')), {
            timeout: 10_000,
        }).toBeGreaterThanOrEqual(1);

        const checksBefore = await page.evaluate(() => Number(document.body.dataset.syncStatusChecks || '0'));

        const statusRouteHandler = async (route) => {
            const response = await route.fetch();
            const body = await response.json();
            body.liveReconcileSeq = Number(body.liveReconcileSeq ?? 0) + 1;
            body.lastReconcileCategories = ['settings'];
            await route.fulfill({ response, json: body });
        };
        await page.route('**/api/sync/v1/status', statusRouteHandler, { times: 1 });

        try {
            await page.evaluate(() => {
                Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
                Object.defineProperty(document, 'hidden', { value: false, configurable: true });
                document.dispatchEvent(new Event('visibilitychange'));
            });
            await expect.poll(() => page.evaluate(() => Number(document.body.dataset.syncStatusChecks || '0')), {
                timeout: 15_000,
            }).toBeGreaterThan(checksBefore);
            await expect(page.locator('#auto_scroll_to_new_message_top')).toBeChecked({ timeout: 10_000 });
        } finally {
            await page.unroute('**/api/sync/v1/status', statusRouteHandler);
        }
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

        const afterForegroundRehydrate = await page.evaluate(() => {
            const chatEl = document.getElementById('chat');
            const lastEl = chatEl.querySelector('.mes.last_mes');
            return {
                lastHeight: Math.round(lastEl.getBoundingClientRect().height),
                clientHeight: Math.round(chatEl.clientHeight),
                distFromBottom: Math.round(chatEl.scrollHeight - chatEl.clientHeight - chatEl.scrollTop),
            };
        });
        expect(afterForegroundRehydrate.lastHeight).toBeGreaterThan(afterForegroundRehydrate.clientHeight);
        expect(afterForegroundRehydrate.distFromBottom).toBeLessThanOrEqual(5);
    });

    test('progressive history prepend emits MORE_MESSAGES_LOADED and keeps scroll anchored when listeners collapse earlier blocks', async ({ resources, page }) => {
        const server = await startServer({ scope: resources, batchKey: 'chat', scenarioId: 'progressive-prepend-events' });
        markOnboarded({ dataRoot: server.dataRoot });

        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await expect(page.locator('#chat > .mes')).toHaveCount(1, { timeout: 10_000 });

        const target = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            return { avatar: ctx.characters[ctx.characterId].avatar, chat: ctx.getCurrentChatId() };
        });
        const chatFile = resolve(server.dataRoot, 'default-user', 'chats', target.avatar.replace(/\.png$/, ''), `${target.chat}.jsonl`);
        const headerLine = readFileSync(chatFile, 'utf8').trim().split('\n')[0];
        const totalMessages = 48;
        const codeBlock = [
            '```html',
            '<!DOCTYPE html><html><head><style>',
            ...Array.from({ length: 160 }, (_, lineIdx) => `.panel-rule-${lineIdx} { display: block; padding: 4px 8px; }`),
            '</style></head><body><div>Harbor ledger view</div></body></html>',
            '```',
        ].join('\n');
        const seededLines = [
            headerLine,
            ...Array.from({ length: totalMessages }, (_, idx) => JSON.stringify({
                name: idx % 2 === 0 ? 'Seraphina' : 'User',
                is_user: idx % 2 === 1,
                is_system: false,
                send_date: 'December 28, 2026 12:00am',
                mes: idx % 2 === 0
                    ? `Ledger turn #${idx}: Seraphina marks the harbor tide.\n\n${codeBlock}`
                    : `Watch turn #${idx}: Report the lantern status.`,
                extra: idx === 0
                    ? { var_ops: [{ op: 'setvar', scope: 'local', key: 'harbor_watch', value: 'lit' }] }
                    : {},
            })),
        ];
        writeFileSync(chatFile, `${seededLines.join('\n')}\n`, 'utf8');

        await reloadAndAwait(page, server.baseURL);

        // Register a public extension-style listener before opening the long chat.
        await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            const state = {
                chatLoadedCount: null,
                moreLoadedCalls: 0,
                earliestSeenOnMoreLoaded: null,
            };
            const collapseFrontendBlocks = () => {
                for (const pre of document.querySelectorAll('#chat > .mes pre')) {
                    if (pre.dataset.collapsedByTest === '1') {
                        continue;
                    }
                    pre.dataset.collapsedByTest = '1';
                    pre.style.display = 'none';
                }
            };
            ctx.eventSource.on(ctx.event_types.CHAT_LOADED, () => {
                state.chatLoadedCount = document.querySelectorAll('#chat > .mes').length;
                collapseFrontendBlocks();
            });
            ctx.eventSource.on(ctx.event_types.MORE_MESSAGES_LOADED, () => {
                state.moreLoadedCalls += 1;
                const firstMesId = Number(document.querySelector('#chat > .mes')?.getAttribute('mesid'));
                if (Number.isFinite(firstMesId)) {
                    state.earliestSeenOnMoreLoaded = state.earliestSeenOnMoreLoaded === null
                        ? firstMesId
                        : Math.min(state.earliestSeenOnMoreLoaded, firstMesId);
                }
                collapseFrontendBlocks();
            });
            window.__progressiveEventProbe = state;
        });

        await selectCharacterByName(page, 'Seraphina');
        await expect(page.locator('#chat > .mes')).toHaveCount(totalMessages, { timeout: 15_000 });
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

        const result = await page.evaluate(() => {
            const chatEl = document.getElementById('chat');
            const allPres = Array.from(document.querySelectorAll('#chat > .mes pre'));
            const uncollapsedMesIds = allPres
                .filter((pre) => pre.dataset.collapsedByTest !== '1')
                .map((pre) => Number(pre.closest('.mes')?.getAttribute('mesid')));
            const firstVarOpsBtn = document.querySelector('#chat > .mes[mesid="0"] .mes_var_ops');
            return {
                probe: window.__progressiveEventProbe,
                totalPres: allPres.length,
                uncollapsedMesIds,
                firstVarOpsDisplay: firstVarOpsBtn ? getComputedStyle(firstVarOpsBtn).display : null,
                distFromBottom: Math.round(chatEl.scrollHeight - chatEl.clientHeight - chatEl.scrollTop),
            };
        });

        expect(result.probe.chatLoadedCount).toBeLessThan(totalMessages);
        expect(result.probe.moreLoadedCalls).toBeGreaterThanOrEqual(1);
        expect(result.probe.earliestSeenOnMoreLoaded).toBe(0);
        expect(result.totalPres).toBe(totalMessages / 2);
        expect(result.uncollapsedMesIds).toEqual([]);
        expect(result.firstVarOpsDisplay).not.toBe('none');
        expect(result.distFromBottom).toBeLessThanOrEqual(5);
        await expect(page.locator('#chat > .mes.last_mes')).toBeInViewport({ timeout: 5_000 });
    });

    test('opening a long progressive chat lands on the latest message even when auto_scroll_chat_to_bottom is disabled', async ({ resources, page }) => {
        const slow = await startSlowStreamMock({ chunkDelayMs: 60 });
        const server = await startServer({ scope: resources, batchKey: 'chat', scenarioId: 'open-scroll-disabled' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: slow.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: slow.baseURL });
        patchStreamFlag(server.dataRoot, true);

        try {
            await openSeraphinaChat(page, server.baseURL);

            const target = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return { avatar: ctx.characters[ctx.characterId].avatar, chat: ctx.getCurrentChatId() };
            });
            const chatFile = resolve(server.dataRoot, 'default-user', 'chats', target.avatar.replace(/\.png$/, ''), `${target.chat}.jsonl`);
            const headerLine = readFileSync(chatFile, 'utf8').trim().split('\n')[0];
            const totalMessages = 40;
            const seededLines = [
                headerLine,
                ...Array.from({ length: totalMessages }, (_, idx) => JSON.stringify({
                    name: idx % 2 === 0 ? 'Seraphina' : 'User',
                    is_user: idx % 2 === 1,
                    is_system: false,
                    send_date: 'December 28, 2026 12:00am',
                    mes: `${idx % 2 === 0 ? 'Seraphina' : 'User'} log entry #${idx}: ${'Harbor beacon check along the outer breakwater. '.repeat(6)}`,
                    extra: {},
                })),
            ];
            writeFileSync(chatFile, `${seededLines.join('\n')}\n`, 'utf8');

            const settingsPath = resolve(server.dataRoot, 'default-user', 'settings.json');
            const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
            settings.power_user = {
                ...(settings.power_user || {}),
                auto_scroll_chat_to_bottom: false,
                auto_scroll_to_new_message_top: true,
            };
            writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');

            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await expect(page.locator('#chat > .mes')).toHaveCount(totalMessages, { timeout: 15_000 });
            await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

            const landed = await page.evaluate(() => {
                const chatEl = document.getElementById('chat');
                return {
                    scrollHeight: chatEl.scrollHeight,
                    clientHeight: chatEl.clientHeight,
                    scrollTop: chatEl.scrollTop,
                    distFromBottom: Math.round(chatEl.scrollHeight - chatEl.clientHeight - chatEl.scrollTop),
                };
            });
            expect(landed.scrollHeight).toBeGreaterThan(landed.clientHeight * 2);
            expect(landed.distFromBottom).toBeLessThanOrEqual(5);
            await expect(page.locator('#chat > .mes.last_mes')).toBeInViewport({ timeout: 5_000 });

            // Scroll away from bottom and send a streamed turn: disabled auto-scroll must NOT pull viewport down.
            await page.evaluate(() => {
                document.getElementById('chat').scrollTop = 120;
            });
            await sendMessageAndAwaitReply(page, 'Keep watch on the northern jetty.');
            const afterTurnScrollTop = await page.evaluate(() => document.getElementById('chat').scrollTop);
            expect(afterTurnScrollTop).toBeLessThan(300);
        } finally {
            await slow.stop();
        }
    });
});
