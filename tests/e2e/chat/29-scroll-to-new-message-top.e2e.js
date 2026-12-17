// #29 — Scroll to start of new messages setting.
//
// Real user flow:
//   1) Non-streaming: default scrolls to bottom of a long reply; enabling
//      #auto_scroll_to_new_message_top in User Settings (with disabled-state
//      coupling to #auto_scroll_chat_to_bottom and persistence across reload)
//      aligns new replies and swipes to the start of the latest message.
//   2) Streaming: while a multi-screen reply streams in, the viewport anchors
//      to the start of the new message once it fills the viewport; if the user
//      manually scrolls down mid-stream, later chunks must not yank them back.

import http from 'node:http';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, reloadAndAwait, selectCharacterByName, selectUserSettingsCategory, sendMessageAndAwaitReply } from '../_lib/page.js';

function buildLongReply(label, paragraphCount = 32) {
    const paragraphs = [];
    for (let i = 1; i <= paragraphCount; i++) {
        paragraphs.push(
            `${label} — Entry ${i}. Seraphina lowers the brass lantern beside the chart table and traces the shoal markers along the northern channel while the harbour bell counts the turn of the tide.`,
        );
    }
    return paragraphs.join('\n\n');
}

async function openUserSettings(page) {
    const drawerClosed = await page.locator('#user-settings-button .drawer-icon.closedIcon').count().then(n => n > 0);
    if (drawerClosed) {
        await page.locator('#user-settings-button .drawer-toggle').click();
    }
    await page.waitForFunction(() => {
        const el = document.getElementById('user-settings-block');
        return el && !el.classList.contains('closedDrawer');
    }, { timeout: 5_000 });
}

async function closeOpenDrawers(page) {
    const openDrawers = page.locator('#top-settings-holder .drawer-content.openDrawer:not(.pinnedOpen)');
    if (await openDrawers.count() > 0) {
        await page.evaluate(() => {
            for (const drawer of document.querySelectorAll('#top-settings-holder .drawer-content.openDrawer:not(.pinnedOpen)')) {
                const toggle = drawer.closest('.drawer')?.querySelector(':scope > .drawer-toggle');
                toggle?.click();
            }
        });
    }
}

async function waitForGenerationIdle(page, timeoutMs = 30_000) {
    await page.waitForFunction(() => {
        const stop = document.querySelector('#mes_stop');
        return !stop || getComputedStyle(stop).display === 'none';
    }, { timeout: timeoutMs });
}

async function readChatScrollGeometry(page) {
    return await page.evaluate(() => {
        const chat = document.getElementById('chat');
        const messages = chat ? chat.querySelectorAll('.mes') : [];
        const lastMes = messages.length > 0 ? messages[messages.length - 1] : null;
        if (!chat || !lastMes) {
            return null;
        }
        const chatRect = chat.getBoundingClientRect();
        const mesRect = lastMes.getBoundingClientRect();
        const maxScrollTop = Math.max(0, chat.scrollHeight - chat.clientHeight);
        return {
            messageCount: messages.length,
            scrollTop: chat.scrollTop,
            scrollHeight: chat.scrollHeight,
            clientHeight: chat.clientHeight,
            maxScrollTop,
            distanceFromBottom: maxScrollTop - chat.scrollTop,
            lastMesTopOffset: mesRect.top - chatRect.top,
            lastMesHeight: mesRect.height,
        };
    });
}

async function startGatedStreamMock({ firstHalfParagraphs, secondHalfParagraphs }) {
    let releaseSecondHalf;
    const secondHalfGate = new Promise((resolve) => {
        releaseSecondHalf = resolve;
    });

    const server = http.createServer(async (req, res) => {
        if (req.url.endsWith('/models') || req.url.endsWith('/v1/models')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ object: 'list', data: [{ id: 'gated-stream', object: 'model' }] }));
            return;
        }
        if (req.url.endsWith('/chat/completions') || req.url.endsWith('/v1/chat/completions')) {
            await new Promise((resolve) => {
                req.on('end', resolve);
                req.resume();
            });
            res.writeHead(200, {
                'content-type': 'text/event-stream',
                'cache-control': 'no-cache',
                'connection': 'keep-alive',
            });
            let closed = false;
            req.on('close', () => {
                closed = true;
                releaseSecondHalf();
            });
            // Space chunks past StreamingProcessor's default 30fps (~33ms) Stopwatch
            // so the final pre-gate paragraph is guaranteed to paint before pausing.
            for (const chunk of firstHalfParagraphs) {
                if (closed) return;
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk }, finish_reason: null }] })}\n\n`);
                await new Promise(r => setTimeout(r, 60));
            }
            if (!closed) {
                await new Promise(r => setTimeout(r, 80));
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '\n' }, finish_reason: null }] })}\n\n`);
            }
            await secondHalfGate;
            for (const chunk of secondHalfParagraphs) {
                if (closed) return;
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk }, finish_reason: null }] })}\n\n`);
                await new Promise(r => setTimeout(r, 50));
            }
            if (closed) return;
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
    return {
        baseURL: `http://127.0.0.1:${port}/v1`,
        releaseSecondHalf,
        stop: () => new Promise((resolve) => {
            releaseSecondHalf();
            server.closeAllConnections?.();
            server.close(() => resolve());
        }),
    };
}

test.describe('#29 — scroll to start of new messages setting', () => {
    test('aligns long non-streaming replies and swipes to the message start and persists the setting', async ({ resources, page }) => {
        const mock = await startMockLLM({
            scriptedReplies: [
                buildLongReply('First Tide Log', 34),
                buildLongReply('Second Tide Log', 34),
                buildLongReply('Alternate Swipe Log', 34),
            ],
        });
        const server = await startServer({ scope: resources, batchKey: 'chat', scenarioId: 'scroll-top-non-stream' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL, stream: false });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 });

            // Default behaviour: scrolls to the bottom of a long reply, pushing its start off-screen above.
            await sendMessageAndAwaitReply(page, 'Read the full tide log from the harbour book.');
            await waitForGenerationIdle(page);
            await expect.poll(async () => {
                const geo = await readChatScrollGeometry(page);
                return geo && geo.distanceFromBottom <= 10 && geo.lastMesTopOffset < -200;
            }, { timeout: 5_000 }).toBe(true);

            // Open User Settings, verify coupling with Auto-scroll Chat, enable the new option, and reload.
            await openUserSettings(page);
            await selectUserSettingsCategory(page, 'chat');
            const autoScroll = page.locator('#auto_scroll_chat_to_bottom');
            const scrollToTop = page.locator('#auto_scroll_to_new_message_top');
            await expect(autoScroll).toBeChecked();
            await expect(scrollToTop).not.toBeChecked();
            await expect(scrollToTop).toBeEnabled();

            await autoScroll.uncheck();
            await expect(scrollToTop).toBeDisabled();

            await autoScroll.check();
            await expect(scrollToTop).toBeEnabled();
            const settingsSaved = page.waitForResponse(
                res => (res.url().includes('/api/settings/patch') || res.url().includes('/api/settings/save')) && res.ok(),
                { timeout: 10_000 },
            );
            await scrollToTop.check();
            await expect(scrollToTop).toBeChecked();
            await closeOpenDrawers(page);

            // Wait for the debounced settings save to complete, then reload to confirm persistence.
            await settingsSaved;
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 3, { timeout: 15_000 });
            await openUserSettings(page);
            await selectUserSettingsCategory(page, 'chat');
            await expect(page.locator('#auto_scroll_to_new_message_top')).toBeChecked();
            await closeOpenDrawers(page);

            // New long non-streaming reply must align to its own top edge, well above the bottom.
            await sendMessageAndAwaitReply(page, 'Now read the second watch entry in full.');
            await waitForGenerationIdle(page);
            await expect.poll(async () => {
                const geo = await readChatScrollGeometry(page);
                return geo && Math.abs(geo.lastMesTopOffset) <= 8 && geo.distanceFromBottom > 200;
            }, { timeout: 5_000 }).toBe(true);

            // Swiping right to generate an alternate long reply aligns to the new swipe's top.
            await page.locator('#chat .last_mes .swipe_right').click();
            await waitForGenerationIdle(page);
            await expect.poll(async () => {
                const text = await page.locator('#chat .last_mes .mes_text').innerText();
                const geo = await readChatScrollGeometry(page);
                return text.includes('Alternate Swipe Log')
                    && geo
                    && Math.abs(geo.lastMesTopOffset) <= 8
                    && geo.distanceFromBottom > 200;
            }, { timeout: 15_000 }).toBe(true);

            // Scroll down to the bottom, then swipe left back to the previous long reply.
            // expandNewMessage must not yank the scroll position to the bottom.
            const chatBox = await page.locator('#chat').boundingBox();
            await page.mouse.move(chatBox.x + chatBox.width / 2, chatBox.y + chatBox.height / 2);
            await page.mouse.wheel(0, 5000);
            await expect.poll(async () => (await readChatScrollGeometry(page))?.distanceFromBottom <= 10, { timeout: 5_000 }).toBe(true);

            await page.locator('#chat .last_mes .swipe_left').click();
            await expect.poll(async () => {
                const text = await page.locator('#chat .last_mes .mes_text').innerText();
                const geo = await readChatScrollGeometry(page);
                return text.includes('Second Tide Log')
                    && geo
                    && Math.abs(geo.lastMesTopOffset) <= 8
                    && geo.distanceFromBottom > 200;
            }, { timeout: 10_000 }).toBe(true);
        } finally {
            await mock.stop();
        }
    });

    test('anchors streaming replies to message start and stops auto-scrolling once the user scrolls manually', async ({ resources, page }) => {
        const firstHalf = [];
        for (let i = 1; i <= 18; i++) {
            firstHalf.push(`First half paragraph ${i}. Seraphina charts the outer shoals under steady lamplight as the tide rises along the sea wall.\n\n`);
        }
        const secondHalf = [];
        for (let i = 19; i <= 36; i++) {
            secondHalf.push(`Second half paragraph ${i}. The lighthouse beam sweeps across the breakwater while the watch log records each sounding in order.\n\n`);
        }

        const gated = await startGatedStreamMock({
            firstHalfParagraphs: firstHalf,
            secondHalfParagraphs: secondHalf,
        });
        const server = await startServer({ scope: resources, batchKey: 'chat', scenarioId: 'scroll-top-stream' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: gated.baseURL, stream: true });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: gated.baseURL });

        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 });

            await openUserSettings(page);
            await selectUserSettingsCategory(page, 'chat');
            await page.locator('#auto_scroll_to_new_message_top').check();
            await closeOpenDrawers(page);

            await page.locator('#send_textarea').fill('Stream the complete night watch chronicle.');
            await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 15_000 });
            await page.locator('#send_but').click();

            // Wait until the first half finishes streaming (exceeding one viewport) and verify top alignment.
            await expect.poll(async () => {
                const text = await page.locator('#chat .last_mes .mes_text').innerText().catch(() => '');
                return text.includes('First half paragraph 18');
            }, { timeout: 20_000 }).toBe(true);

            await expect.poll(async () => {
                const geo = await readChatScrollGeometry(page);
                return {
                    topAligned: Boolean(geo && Math.abs(geo.lastMesTopOffset) <= 8),
                    hasContentBelow: Boolean(geo && geo.distanceFromBottom > 100),
                    geo,
                };
            }, { timeout: 5_000 }).toMatchObject({
                topAligned: true,
                hasContentBelow: true,
            });

            const anchoredGeo = await readChatScrollGeometry(page);

            // User scrolls down mid-stream to read ahead.
            const chatBox = await page.locator('#chat').boundingBox();
            await page.mouse.move(chatBox.x + chatBox.width / 2, chatBox.y + chatBox.height / 2);
            await page.mouse.wheel(0, 450);

            await expect.poll(async () => {
                const geo = await readChatScrollGeometry(page);
                return geo && geo.scrollTop > anchoredGeo.scrollTop + 150;
            }, { timeout: 5_000 }).toBe(true);
            const manualScrollTop = (await readChatScrollGeometry(page)).scrollTop;

            // Release the rest of the stream and wait for completion.
            gated.releaseSecondHalf();
            await expect.poll(async () => {
                const text = await page.locator('#chat .last_mes .mes_text').innerText().catch(() => '');
                return text.includes('Second half paragraph 36');
            }, { timeout: 20_000 }).toBe(true);
            await waitForGenerationIdle(page);

            // Streaming continuation must NOT yank the user back to the message start or down to the bottom.
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            const finalGeo = await readChatScrollGeometry(page);
            expect(Math.abs(finalGeo.scrollTop - manualScrollTop)).toBeLessThanOrEqual(20);
            expect(finalGeo.distanceFromBottom).toBeGreaterThan(200);
        } finally {
            gated.releaseSecondHalf();
            await gated.stop();
        }
    });
});
