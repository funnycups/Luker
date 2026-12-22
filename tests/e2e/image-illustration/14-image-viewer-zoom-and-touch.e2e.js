// End-to-end verification of:
// 1. Run-panel image clicks opening the fitted in-page zoomable lightbox
//    (instead of an unzoomable oversized popup window) with continuous pinch zoom.
// 2. Chat media attachment (.mes_img) and inline illustration viewers supporting
//    continuous pinch-to-zoom and zoom reset.
// 3. Touch tapping and desktop hovering linked images never applying
//    `filter: brightness(1.25)` overexposure.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, selectCharacterByName } from '../_lib/page.js';
import { startSdWebUiMock } from '../_lib/sdMock.js';

test.describe.configure({ mode: 'serial' });

function crc32(buf) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) {
        crc ^= buf[i];
        for (let j = 0; j < 8; j++) {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xEDB88320 : 0);
        }
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(type, data) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeSolidPngBase64(width, height, r = 68, g = 119, b = 170) {
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    const rowSize = 1 + width * 3;
    const raw = Buffer.alloc(rowSize * height);
    for (let y = 0; y < height; y++) {
        const rowOffset = y * rowSize;
        raw[rowOffset] = 0; // filter None
        for (let x = 0; x < width; x++) {
            const px = rowOffset + 1 + x * 3;
            raw[px] = r;
            raw[px + 1] = g;
            raw[px + 2] = b;
        }
    }
    const idat = deflateSync(raw, { level: 9 });
    return Buffer.concat([
        sig,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', idat),
        pngChunk('IEND', Buffer.alloc(0)),
    ]).toString('base64');
}

const LARGE_PNG_BASE64 = makeSolidPngBase64(1200, 1600);

let server, mock, sdMock;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    sdMock = await startSdWebUiMock({ imageBase64: LARGE_PNG_BASE64 });
    mock = await startMockLLM({
        scriptedReplies: [
            '*Ash checks the compass rose beside the lantern.*',
        ],
    });
    server = await startServer({ scope, batchKey: 'image-illustration', scenarioId: '14-viewer-zoom-touch' });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    const settingsPath = resolve(server.dataRoot, 'default-user', 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    settings.extension_settings = settings.extension_settings || {};
    settings.extension_settings.sd = {
        ...(settings.extension_settings.sd || {}),
        source: 'auto',
        auto_url: sdMock.baseURL,
        auto_auth: '',
        steps: 20,
        scale: 7,
        width: 64,
        height: 64,
        sampler: 'DDIM',
        scheduler: 'normal',
        seed: -1,
        model: 'mock-model',
        vae: '',
        command_visible: true,
        free_extend: false,
        restore_faces: false,
        enable_hr: false,
        adetailer_face: false,
        prompt_prefix: '',
        negative_prompt: '',
    };
    writeFileSync(settingsPath, JSON.stringify(settings, null, 4));
});

test.afterAll(async () => {
    await mock?.stop();
    await sdMock?.stop();
});

async function dispatchPinch(page, selector, startGap, endGap) {
    return page.evaluate(({ sel, gap0, gap1 }) => {
        const el = document.querySelector(sel);
        if (!el) throw new Error(`Missing pinch target: ${sel}`);
        const rect = el.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const makeEv = (type, points, changed = points) => {
            const ev = new Event(type, { bubbles: true, cancelable: true });
            Object.defineProperty(ev, 'touches', { value: points });
            Object.defineProperty(ev, 'changedTouches', { value: changed });
            el.dispatchEvent(ev);
        };
        const p0 = [{ clientX: cx - gap0 / 2, clientY: cy, identifier: 1 }, { clientX: cx + gap0 / 2, clientY: cy, identifier: 2 }];
        const p1 = [{ clientX: cx - gap1 / 2, clientY: cy, identifier: 1 }, { clientX: cx + gap1 / 2, clientY: cy, identifier: 2 }];
        makeEv('touchstart', p0);
        makeEv('touchmove', p1);
        makeEv('touchend', [], p1);
    }, { sel: selector, gap0: startGap, gap1: endGap });
}

test('mobile touch: run panel opens fitted zoomable lightbox without hover brightness, and chat media supports pinch zoom', async ({ browser }) => {
    const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 3,
        hasTouch: true,
        isMobile: true,
    });
    const page = await context.newPage();

    try {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');

        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });

        const chatLenBefore = await page.evaluate(() => window.Luker.getContext().chat.length);

        await page.locator('#send_textarea').fill('/imagine quiet=false you');
        await page.locator('#send_but').tap();

        await page.waitForFunction((targetLen) => {
            const ctx = window.Luker.getContext();
            return ctx.chat.length > targetLen;
        }, chatLenBefore, { timeout: 60_000 });

        // Open Image Generation run panel via wand menu
        await page.locator('#extensionsMenuButton').tap();
        await page.locator('#sd_activity_panel').tap();
        const panel = page.locator('#luker-sd-run-panel');
        await expect(panel).toHaveAttribute('data-state', 'open');

        const link = panel.locator('a.section-image-link').first();
        const runImg = panel.locator('img.section-image').first();
        await expect(runImg).toBeVisible({ timeout: 15_000 });

        // Tap run-panel image: opens in-page lightbox (no new tab) and never applies brightness filter
        const pagesBefore = context.pages().length;
        await runImg.tap();

        const linkFilterAfterTap = await link.evaluate((el) => getComputedStyle(el).filter);
        expect(linkFilterAfterTap).toBe('none');
        expect(context.pages()).toHaveLength(pagesBefore);

        const lightbox = page.locator('dialog.luker-image-lightbox[open]');
        await expect(lightbox).toBeVisible({ timeout: 5_000 });

        // Initial 1200x1600 image fits inside the 390x844 mobile lightbox stage rather than overflowing at raw pixel dimensions
        await expect.poll(async () => lightbox.locator('.luker-img-lb-img').evaluate((img) => img.naturalWidth)).toBe(1200);
        const fitCheck = await lightbox.evaluate((dlg) => {
            const stage = dlg.querySelector('.luker-img-lb-stage');
            const img = dlg.querySelector('.luker-img-lb-img');
            const sr = stage.getBoundingClientRect();
            const ir = img.getBoundingClientRect();
            return {
                stageW: sr.width,
                stageH: sr.height,
                imgW: ir.width,
                imgH: ir.height,
                scale: Number(img.dataset.zoomScale),
            };
        });
        expect(fitCheck.scale).toBe(1);
        expect(fitCheck.imgW).toBeGreaterThan(200);
        expect(fitCheck.imgW).toBeLessThanOrEqual(fitCheck.stageW + 1);
        expect(fitCheck.imgH).toBeLessThanOrEqual(fitCheck.stageH + 1);

        // Two-finger pinch zooms continuously to ~1.8x and visually enlarges the rendered rect
        await dispatchPinch(page, 'dialog.luker-image-lightbox .luker-img-lb-stage', 80, 144);
        const lbAfterPinch = await lightbox.locator('.luker-img-lb-img').evaluate((img) => ({
            scale: Number(img.dataset.zoomScale),
            width: img.getBoundingClientRect().width,
        }));
        expect(lbAfterPinch.scale).toBeGreaterThan(1.5);
        expect(lbAfterPinch.scale).toBeLessThan(2.1);
        expect(lbAfterPinch.width).toBeGreaterThan(fitCheck.imgW * 1.5);
        await expect(lightbox.locator('[data-action="zoom-reset"]')).toHaveText(`${Math.round(lbAfterPinch.scale * 100)}%`);

        // Reset button returns to 100% and close dismisses the lightbox
        await lightbox.locator('[data-action="zoom-reset"]').tap();
        await expect(lightbox.locator('[data-action="zoom-reset"]')).toHaveText('100%');
        await lightbox.locator('.luker-img-lb-close').tap();
        await expect(lightbox).toHaveCount(0);

        await panel.locator('[data-action="close"]').tap();

        // Scroll chat to the bottom so the generated attachment is above the mobile composer
        await page.evaluate(() => {
            const chatEl = document.getElementById('chat');
            if (chatEl) chatEl.scrollTop = chatEl.scrollHeight;
        });

        // Chat message attached image (.mes_img) opens enlarged viewer and supports continuous pinch zoom
        const chatImg = page.locator('.mes .mes_img').last();
        await expect(chatImg).toBeVisible({ timeout: 10_000 });
        await chatImg.tap();

        const enlargedImg = page.locator('dialog.popup[open] img.img_enlarged');
        await expect(enlargedImg).toBeVisible({ timeout: 5_000 });
        expect(await enlargedImg.evaluate((img) => Number(img.dataset.zoomScale))).toBe(1);

        await dispatchPinch(page, 'dialog.popup[open] .img_enlarged_holder', 80, 144);
        const chatScaleAfterPinch = await enlargedImg.evaluate((img) => Number(img.dataset.zoomScale));
        expect(chatScaleAfterPinch).toBeGreaterThan(1.5);
        expect(chatScaleAfterPinch).toBeLessThan(2.1);

        // Zoom reset badge resets zoom without closing the dialog
        const resetBadge = page.locator('dialog.popup[open] .img_enlarged_holder .luker-img-zoom-badge');
        await expect(resetBadge).toBeVisible();
        await resetBadge.tap();
        await expect(enlargedImg).toBeVisible();
        expect(await enlargedImg.evaluate((img) => Number(img.dataset.zoomScale))).toBe(1);
    } finally {
        await context.close().catch(() => {});
    }
});

test('desktop hover: linked images do not brighten on hover while plain text links keep hover feedback', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    await selectCharacterByName(page, 'Seraphina');
    await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });

    const chatLenBefore = await page.evaluate(() => window.Luker.getContext().chat.length);
    await page.locator('#send_textarea').fill('/imagine quiet=false you');
    await page.locator('#send_but').click();
    await page.waitForFunction((targetLen) => window.Luker.getContext().chat.length > targetLen, chatLenBefore, { timeout: 60_000 });

    await page.locator('#send_textarea').fill('/sendas name="Ash" Harbor note: [Chart link](https://example.com)');
    await page.locator('#send_but').click();
    const textLink = page.locator('.mes .mes_text a[href="https://example.com"]').last();
    await expect(textLink).toBeVisible({ timeout: 10_000 });

    await page.locator('#extensionsMenuButton').click();
    await page.locator('#sd_activity_panel').click();
    const panel = page.locator('#luker-sd-run-panel');
    await expect(panel).toHaveAttribute('data-state', 'open');
    const imgLink = panel.locator('a.section-image-link').first();
    await expect(imgLink).toBeVisible({ timeout: 15_000 });

    await imgLink.hover();
    const imgLinkFilter = await imgLink.evaluate((el) => getComputedStyle(el).filter);
    expect(imgLinkFilter).toBe('none');

    await panel.locator('[data-action="close"]').click();

    await textLink.scrollIntoViewIfNeeded();
    await textLink.hover();
    const textLinkFilter = await textLink.evaluate((el) => getComputedStyle(el).filter);
    expect(textLinkFilter).toContain('brightness(1.25)');
});
