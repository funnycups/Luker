// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { launchLukerDesktop } from '../_lib/desktop.js';
import { awaitMainUI } from '../_lib/page.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

// 1x1 red PNG as a data URL to verify inline image copy and save flows.
const DATA_PNG_URL =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function installMenuCapture(electronApp) {
    await electronApp.evaluate(({ Menu }) => {
        globalThis.__capturedMenus = [];
        globalThis.__capturedMenuCount = 0;
        const originalPopup = Menu.prototype.popup;
        globalThis.__restoreMenuPopup = () => {
            Menu.prototype.popup = originalPopup;
        };
        Menu.prototype.popup = function popupCapture() {
            globalThis.__capturedMenuCount += 1;
            globalThis.__capturedMenus.push(this);
        };
    });
}

async function getLastCapturedMenuSnapshot(electronApp) {
    return electronApp.evaluate(() => {
        const menus = globalThis.__capturedMenus || [];
        const last = menus[menus.length - 1];
        if (!last) {
            return null;
        }
        return {
            count: globalThis.__capturedMenuCount,
            items: last.items.map((item) => ({
                type: item.type,
                label: item.label,
                enabled: item.enabled,
            })),
        };
    });
}

async function invokeLastMenuItem(electronApp, index) {
    await electronApp.evaluate((_electron, itemIndex) => {
        const menus = globalThis.__capturedMenus || [];
        const last = menus[menus.length - 1];
        if (!last) {
            throw new Error('No captured context menu available');
        }
        const item = last.items[itemIndex];
        if (!item) {
            throw new Error(`No context menu item at index ${itemIndex}`);
        }
        if (!item.enabled) {
            throw new Error(`Context menu item "${item.label}" at index ${itemIndex} is disabled`);
        }
        item.click();
    }, index);
}

async function armNextDownload(electronApp, targetPath) {
    await electronApp.evaluate(({ session }, savePath) => {
        globalThis.__downloadOutcome = null;
        session.defaultSession.once('will-download', (_event, item) => {
            item.setSavePath(savePath);
            item.once('done', (_doneEvent, state) => {
                globalThis.__downloadOutcome = {
                    state,
                    savePath: item.getSavePath(),
                    receivedBytes: item.getReceivedBytes(),
                };
            });
        });
    }, targetPath);
}

async function restoreTestState(electronApp, savedClipboardText) {
    if (savedClipboardText === null) {
        return;
    }
    await electronApp.evaluate(({ clipboard }, text) => {
        clipboard.writeText(text);
        globalThis.__restoreMenuPopup?.();
    }, savedClipboardText).catch(() => {});
}

test('context menu supports images, audio, video, links, inputs, and selections while staying hidden on blank areas', async ({ resources }) => {
    const downloadDir = await resources.directory('context-menu-downloads');
    const desktop = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'context-menu',
        extraEnv: { LUKER_DESKTOP_SKIP_OPEN_EXTERNAL: '1' },
    });
    let savedClipboardText = null;

    try {
        await awaitMainUI(desktop.page, desktop.baseURL);
        savedClipboardText = await desktop.electronApp.evaluate(({ clipboard }) => clipboard.readText());
        await installMenuCapture(desktop.electronApp);

        // Mount real media, link, text, blank-area, and custom-contextmenu targets
        // on top of the live app page so real right-clicks exercise Chromium's
        // hit-testing and Electron's webContents context-menu pipeline end-to-end.
        await desktop.page.evaluate((dataPngUrl) => {
            const container = document.createElement('div');
            container.id = 'e2e-context-menu-stage';
            container.style.cssText = [
                'position: fixed',
                'top: 16px',
                'left: 16px',
                'z-index: 2147483647',
                'background: #202020',
                'color: #ffffff',
                'padding: 16px',
                'display: flex',
                'flex-direction: column',
                'gap: 12px',
                'width: 420px',
            ].join(';');

            const img = document.createElement('img');
            img.id = 'e2e-ctx-http-img';
            img.src = '/img/apple-icon-114x114.png';
            img.width = 64;
            img.height = 64;

            const dataImg = document.createElement('img');
            dataImg.id = 'e2e-ctx-data-img';
            dataImg.src = dataPngUrl;
            dataImg.width = 40;
            dataImg.height = 40;

            const blobImg = document.createElement('img');
            blobImg.id = 'e2e-ctx-blob-img';
            blobImg.width = 40;
            blobImg.height = 40;
            fetch('/img/apple-icon-114x114.png')
                .then((response) => response.blob())
                .then((blob) => {
                    blobImg.src = URL.createObjectURL(blob);
                });

            const audio = document.createElement('audio');
            audio.id = 'e2e-ctx-audio';
            audio.controls = true;
            audio.preload = 'auto';
            audio.src = '/sounds/message.mp3';
            audio.style.cssText = 'width: 300px; height: 48px; display: block;';

            const video = document.createElement('video');
            video.id = 'e2e-ctx-video';
            video.controls = true;
            video.preload = 'auto';
            video.muted = true;
            video.src = '/sounds/silent.mp4';
            video.style.cssText = 'width: 200px; height: 120px; display: block; background: black;';

            const link = document.createElement('a');
            link.id = 'e2e-ctx-link';
            link.href = 'https://example.com/luker-context-menu';
            link.textContent = 'External Docs Link';
            link.style.cssText = 'color: #8cf; display: inline-block; padding: 4px;';

            const selectable = document.createElement('p');
            selectable.id = 'e2e-ctx-selectable';
            selectable.textContent = 'Luker selectable phrase';
            selectable.style.cssText = 'margin: 0; padding: 4px; user-select: text;';

            const blank = document.createElement('div');
            blank.id = 'e2e-ctx-blank';
            blank.style.cssText = 'width: 120px; height: 40px; background: #333;';

            const custom = document.createElement('div');
            custom.id = 'e2e-ctx-custom';
            custom.textContent = 'Custom menu host';
            custom.style.cssText = 'padding: 4px; background: #444;';
            window.__e2eCustomContextMenuCount = 0;
            custom.addEventListener('contextmenu', (event) => {
                event.preventDefault();
                window.__e2eCustomContextMenuCount += 1;
            });

            container.append(img, dataImg, blobImg, audio, video, link, selectable, blank, custom);
            document.body.append(container);
        }, DATA_PNG_URL);

        // Wait for the images and media elements to finish loading metadata/contents.
        await desktop.page.waitForFunction(() => {
            const httpImg = document.getElementById('e2e-ctx-http-img');
            const dataImg = document.getElementById('e2e-ctx-data-img');
            const blobImg = document.getElementById('e2e-ctx-blob-img');
            const audio = document.getElementById('e2e-ctx-audio');
            const video = document.getElementById('e2e-ctx-video');
            return Boolean(
                httpImg?.complete && httpImg.naturalWidth > 0
                && dataImg?.complete && dataImg.naturalWidth > 0
                && blobImg?.src?.startsWith('blob:') && blobImg.complete && blobImg.naturalWidth > 0
                && audio?.readyState >= 1
                && video?.readyState >= 1,
            );
        });

        let expectedMenuCount = 0;

        // 1. HTTP image: Copy Image, Save Image As…, Copy Image Address
        await desktop.page.locator('#e2e-ctx-http-img').click({ button: 'right' });
        expectedMenuCount += 1;
        await expect.poll(async () => (await getLastCapturedMenuSnapshot(desktop.electronApp))?.count ?? 0)
            .toBe(expectedMenuCount);

        const httpImgMenu = await getLastCapturedMenuSnapshot(desktop.electronApp);
        expect(httpImgMenu.items).toHaveLength(3);
        expect(httpImgMenu.items.every((item) => item.enabled)).toBe(true);

        await desktop.electronApp.evaluate(({ clipboard }) => clipboard.clear());
        await invokeLastMenuItem(desktop.electronApp, 0);
        await expect.poll(() => desktop.electronApp.evaluate(({ clipboard }) => {
            const image = clipboard.readImage();
            return image.isEmpty() ? null : image.getSize();
        })).toEqual({ width: 114, height: 114 });

        await invokeLastMenuItem(desktop.electronApp, 2);
        await expect.poll(() => desktop.electronApp.evaluate(({ clipboard }) => clipboard.readText()))
            .toBe(`${desktop.baseURL}/img/apple-icon-114x114.png`);

        const savedImagePath = join(downloadDir.path, 'apple-icon-114x114.png');
        await armNextDownload(desktop.electronApp, savedImagePath);
        await invokeLastMenuItem(desktop.electronApp, 1);
        await expect.poll(() => desktop.electronApp.evaluate(() => globalThis.__downloadOutcome))
            .toEqual(expect.objectContaining({ state: 'completed', savePath: savedImagePath }));
        const savedImageBytes = readFileSync(savedImagePath);
        const expectedImageBytes = readFileSync(join(REPO_ROOT, 'public', 'img', 'apple-icon-114x114.png'));
        expect(savedImageBytes.equals(expectedImageBytes)).toBe(true);

        // 2. Data-URL image: Copy Image + Save Image As…
        await desktop.page.locator('#e2e-ctx-data-img').click({ button: 'right' });
        expectedMenuCount += 1;
        await expect.poll(async () => (await getLastCapturedMenuSnapshot(desktop.electronApp))?.count ?? 0)
            .toBe(expectedMenuCount);

        await desktop.electronApp.evaluate(({ clipboard }) => clipboard.clear());
        await invokeLastMenuItem(desktop.electronApp, 0);
        await expect.poll(() => desktop.electronApp.evaluate(({ clipboard }) => {
            const image = clipboard.readImage();
            return image.isEmpty() ? null : image.getSize();
        })).toEqual({ width: 1, height: 1 });

        const savedDataImagePath = join(downloadDir.path, 'inline.png');
        await armNextDownload(desktop.electronApp, savedDataImagePath);
        await invokeLastMenuItem(desktop.electronApp, 1);
        await expect.poll(() => desktop.electronApp.evaluate(() => globalThis.__downloadOutcome))
            .toEqual(expect.objectContaining({ state: 'completed', savePath: savedDataImagePath }));
        expect(readFileSync(savedDataImagePath).subarray(0, 4).toString('hex')).toBe('89504e47');

        // 2b. Blob-URL image: Copy Image + Save Image As…
        await desktop.page.locator('#e2e-ctx-blob-img').click({ button: 'right' });
        expectedMenuCount += 1;
        await expect.poll(async () => (await getLastCapturedMenuSnapshot(desktop.electronApp))?.count ?? 0)
            .toBe(expectedMenuCount);

        await desktop.electronApp.evaluate(({ clipboard }) => clipboard.clear());
        await invokeLastMenuItem(desktop.electronApp, 0);
        await expect.poll(() => desktop.electronApp.evaluate(({ clipboard }) => {
            const image = clipboard.readImage();
            return image.isEmpty() ? null : image.getSize();
        })).toEqual({ width: 114, height: 114 });

        const savedBlobImagePath = join(downloadDir.path, 'blob-image.png');
        await armNextDownload(desktop.electronApp, savedBlobImagePath);
        await invokeLastMenuItem(desktop.electronApp, 1);
        await expect.poll(() => desktop.electronApp.evaluate(() => globalThis.__downloadOutcome))
            .toEqual(expect.objectContaining({ state: 'completed', savePath: savedBlobImagePath }));
        expect(readFileSync(savedBlobImagePath).equals(expectedImageBytes)).toBe(true);

        // 3. Audio: Save Audio As… + Copy Audio Address
        await desktop.page.locator('#e2e-ctx-audio').click({ button: 'right' });
        expectedMenuCount += 1;
        await expect.poll(async () => (await getLastCapturedMenuSnapshot(desktop.electronApp))?.count ?? 0)
            .toBe(expectedMenuCount);

        const audioMenu = await getLastCapturedMenuSnapshot(desktop.electronApp);
        expect(audioMenu.items).toHaveLength(2);
        expect(audioMenu.items.every((item) => item.enabled)).toBe(true);

        await invokeLastMenuItem(desktop.electronApp, 1);
        await expect.poll(() => desktop.electronApp.evaluate(({ clipboard }) => clipboard.readText()))
            .toBe(`${desktop.baseURL}/sounds/message.mp3`);

        const savedAudioPath = join(downloadDir.path, 'message.mp3');
        await armNextDownload(desktop.electronApp, savedAudioPath);
        await invokeLastMenuItem(desktop.electronApp, 0);
        await expect.poll(() => desktop.electronApp.evaluate(() => globalThis.__downloadOutcome))
            .toEqual(expect.objectContaining({ state: 'completed', savePath: savedAudioPath }));
        expect(statSync(savedAudioPath).size).toBe(statSync(join(REPO_ROOT, 'public', 'sounds', 'message.mp3')).size);

        // 4. Video: Save Video As… + Copy Video Address
        await desktop.page.locator('#e2e-ctx-video').click({ button: 'right' });
        expectedMenuCount += 1;
        await expect.poll(async () => (await getLastCapturedMenuSnapshot(desktop.electronApp))?.count ?? 0)
            .toBe(expectedMenuCount);

        const videoMenu = await getLastCapturedMenuSnapshot(desktop.electronApp);
        expect(videoMenu.items).toHaveLength(2);
        expect(videoMenu.items.every((item) => item.enabled)).toBe(true);

        await invokeLastMenuItem(desktop.electronApp, 1);
        await expect.poll(() => desktop.electronApp.evaluate(({ clipboard }) => clipboard.readText()))
            .toBe(`${desktop.baseURL}/sounds/silent.mp4`);

        const savedVideoPath = join(downloadDir.path, 'silent.mp4');
        await armNextDownload(desktop.electronApp, savedVideoPath);
        await invokeLastMenuItem(desktop.electronApp, 0);
        await expect.poll(() => desktop.electronApp.evaluate(() => globalThis.__downloadOutcome))
            .toEqual(expect.objectContaining({ state: 'completed', savePath: savedVideoPath }));
        expect(statSync(savedVideoPath).size).toBe(statSync(join(REPO_ROOT, 'public', 'sounds', 'silent.mp4')).size);

        // 5. Link: Open Link in Browser + Copy Link Address
        await desktop.page.locator('#e2e-ctx-link').click({ button: 'right' });
        expectedMenuCount += 1;
        await expect.poll(async () => (await getLastCapturedMenuSnapshot(desktop.electronApp))?.count ?? 0)
            .toBe(expectedMenuCount);

        const linkMenu = await getLastCapturedMenuSnapshot(desktop.electronApp);
        expect(linkMenu.items).toHaveLength(2);

        await invokeLastMenuItem(desktop.electronApp, 0);
        await expect.poll(() => desktop.electronApp.evaluate(() => globalThis.__lukerExternalOpens ?? []))
            .toEqual(['https://example.com/luker-context-menu']);

        await invokeLastMenuItem(desktop.electronApp, 1);
        await expect.poll(() => desktop.electronApp.evaluate(({ clipboard }) => clipboard.readText()))
            .toBe('https://example.com/luker-context-menu');

        // 6. Selected non-editable text: Copy
        await desktop.page.evaluate(() => {
            const target = document.getElementById('e2e-ctx-selectable');
            const range = document.createRange();
            range.selectNodeContents(target);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
        });
        await desktop.page.locator('#e2e-ctx-selectable').click({ button: 'right' });
        expectedMenuCount += 1;
        await expect.poll(async () => (await getLastCapturedMenuSnapshot(desktop.electronApp))?.count ?? 0)
            .toBe(expectedMenuCount);

        const selectionMenu = await getLastCapturedMenuSnapshot(desktop.electronApp);
        expect(selectionMenu.items).toHaveLength(1);
        await invokeLastMenuItem(desktop.electronApp, 0);
        await expect.poll(() => desktop.electronApp.evaluate(({ clipboard }) => clipboard.readText()))
            .toBe('Luker selectable phrase');

        // 7. Blank area: no context menu should appear
        await desktop.page.evaluate(() => {
            window.getSelection()?.removeAllRanges();
            window.__e2eBlankContextMenuFired = false;
            document.getElementById('e2e-ctx-blank').addEventListener('contextmenu', () => {
                window.__e2eBlankContextMenuFired = true;
            }, { once: true });
        });
        await desktop.page.locator('#e2e-ctx-blank').click({ button: 'right' });
        await expect.poll(() => desktop.page.evaluate(() => window.__e2eBlankContextMenuFired)).toBe(true);

        // 8. Custom DOM contextmenu with preventDefault(): native shell menu stays suppressed
        await desktop.page.locator('#e2e-ctx-custom').click({ button: 'right' });
        await expect.poll(() => desktop.page.evaluate(() => window.__e2eCustomContextMenuCount)).toBe(1);

        // Remove the test overlay and exercise the real #send_textarea input.
        await desktop.page.evaluate(() => {
            document.getElementById('e2e-context-menu-stage')?.remove();
        });

        // Confirm neither blank area nor preventDefault() opened a menu before the next real menu.
        expect(await desktop.electronApp.evaluate(() => globalThis.__capturedMenuCount)).toBe(expectedMenuCount);

        // 9. Editable #send_textarea: Copy and Paste through the real context menu
        const textarea = desktop.page.locator('#send_textarea');
        await textarea.fill('hello from textarea');
        await desktop.page.evaluate(() => {
            const el = document.getElementById('send_textarea');
            el.focus();
            el.select();
        });
        await textarea.click({ button: 'right' });
        expectedMenuCount += 1;
        await expect.poll(async () => (await getLastCapturedMenuSnapshot(desktop.electronApp))?.count ?? 0)
            .toBe(expectedMenuCount);

        const editMenu = await getLastCapturedMenuSnapshot(desktop.electronApp);
        // Undo, Redo, sep, Cut, Copy, Paste, sep, Select All
        expect(editMenu.items.map((item) => item.type)).toEqual([
            'normal', 'normal', 'separator',
            'normal', 'normal', 'normal', 'separator',
            'normal',
        ]);
        expect(editMenu.items[4].enabled).toBe(true);

        await invokeLastMenuItem(desktop.electronApp, 4);
        await expect.poll(() => desktop.electronApp.evaluate(({ clipboard }) => clipboard.readText()))
            .toBe('hello from textarea');

        await desktop.electronApp.evaluate(({ clipboard }) => clipboard.writeText('pasted via menu'));
        await invokeLastMenuItem(desktop.electronApp, 5);
        await expect(textarea).toHaveValue('pasted via menu');
    } finally {
        await restoreTestState(desktop.electronApp, savedClipboardText);
        await desktop.close();
    }
});
