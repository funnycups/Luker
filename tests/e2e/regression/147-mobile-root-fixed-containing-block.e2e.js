// Regression test: mobile root element height for fixed-position overlays.
//
// `public/style.css` sets `-webkit-transform: translateZ(0)` and
// `-webkit-perspective: 1000` on `<html>`, making `<html>` the containing block
// for descendant `position: fixed` elements. Under `@media (max-width: 1000px)`,
// `public/css/mobile-styles.css` switches `<body>` to `position: fixed`. Without
// an explicit height on `<html>`, taking `<body>` out of normal flow collapses
// `<html>` to 0px height, which in turn collapses `position: fixed; inset: 0`
// overlays (and nested `backdrop-filter` modals sized with `height: 100%`) to
// 0px and pushes `bottom`-anchored fixed elements above the top of the viewport.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI } from '../_lib/page.js';

let server;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({
        scope,
        batchKey: 'regression',
        scenarioId: 'mobile-root-fixed-containing-block',
    });
    markOnboarded({ dataRoot: server.dataRoot });
});

async function measureFixedOverlayLayout(page) {
    return page.evaluate(() => {
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:stretch;backdrop-filter:blur(8px);';

        const backdrop = document.createElement('div');
        backdrop.style.cssText = 'position:fixed;inset:0;z-index:10;display:flex;align-items:stretch;';

        const modal = document.createElement('section');
        modal.style.cssText = 'width:100%;height:100%;overflow:hidden;display:flex;flex-direction:column;';
        modal.textContent = 'Modal body';

        const bottomAnchor = document.createElement('div');
        bottomAnchor.style.cssText = 'position:fixed;right:12px;bottom:12px;width:80px;height:32px;z-index:2147483001;';

        backdrop.appendChild(modal);
        overlay.appendChild(backdrop);
        document.body.append(overlay, bottomAnchor);

        try {
            const rectOf = (el) => {
                const r = el.getBoundingClientRect();
                return {
                    top: Math.round(r.top),
                    bottom: Math.round(r.bottom),
                    left: Math.round(r.left),
                    right: Math.round(r.right),
                    width: Math.round(r.width),
                    height: Math.round(r.height),
                };
            };
            const sheld = document.getElementById('sheld');
            const topBar = document.getElementById('top-bar');
            const sendForm = document.getElementById('send_form');
            return {
                vw: window.innerWidth,
                vh: window.innerHeight,
                htmlRect: rectOf(document.documentElement),
                bodyPos: getComputedStyle(document.body).position,
                bodyRect: rectOf(document.body),
                overlayRect: rectOf(overlay),
                backdropRect: rectOf(backdrop),
                modalRect: rectOf(modal),
                bottomAnchorRect: rectOf(bottomAnchor),
                sheldRect: sheld ? rectOf(sheld) : null,
                topBarRect: topBar ? rectOf(topBar) : null,
                sendFormRect: sendForm ? rectOf(sendForm) : null,
            };
        } finally {
            overlay.remove();
            bottomAnchor.remove();
        }
    });
}

test.describe('Mobile root fixed containing block', () => {
    test('preserves full viewport height on html and fixed overlays across mobile, tablet, resize, and desktop viewports', async ({ page }) => {
        // 1. Mobile phone viewport (<= 760px)
        await page.setViewportSize({ width: 390, height: 844 });
        await awaitMainUI(page, server.baseURL);

        const mobile = await measureFixedOverlayLayout(page);
        expect(mobile.bodyPos).toBe('fixed');
        expect(mobile.htmlRect.height).toBe(mobile.vh);
        expect(mobile.overlayRect.height).toBe(mobile.vh);
        expect(mobile.backdropRect.height).toBe(mobile.vh);
        expect(mobile.modalRect.height).toBe(mobile.vh);
        expect(mobile.bottomAnchorRect.bottom).toBe(mobile.vh - 12);
        expect(mobile.bottomAnchorRect.top).toBeGreaterThan(mobile.vh - 60);
        expect(mobile.sheldRect.top).toBeGreaterThanOrEqual(0);
        expect(mobile.sheldRect.bottom).toBeLessThanOrEqual(mobile.vh + 1);
        expect(mobile.sendFormRect.bottom).toBeLessThanOrEqual(mobile.vh + 1);

        // 2. Mobile viewport shrink (simulating software keyboard resize on Android)
        await page.setViewportSize({ width: 390, height: 520 });
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

        const shrunk = await measureFixedOverlayLayout(page);
        expect(shrunk.htmlRect.height).toBe(shrunk.vh);
        expect(shrunk.overlayRect.height).toBe(shrunk.vh);
        expect(shrunk.modalRect.height).toBe(shrunk.vh);
        expect(shrunk.bottomAnchorRect.bottom).toBe(shrunk.vh - 12);

        // 3. Narrow tablet / landscape width (761px..1000px) still inside mobile-styles.css media query
        await page.setViewportSize({ width: 820, height: 1000 });
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

        const tablet = await measureFixedOverlayLayout(page);
        expect(tablet.bodyPos).toBe('fixed');
        expect(tablet.htmlRect.height).toBe(tablet.vh);
        expect(tablet.overlayRect.height).toBe(tablet.vh);
        expect(tablet.modalRect.height).toBe(tablet.vh);
        expect(tablet.bottomAnchorRect.bottom).toBe(tablet.vh - 12);

        // 4. Desktop viewport (> 1000px) keeps body in normal flow and full-height fixed overlays
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

        const desktop = await measureFixedOverlayLayout(page);
        expect(desktop.bodyPos).toBe('static');
        expect(desktop.htmlRect.height).toBe(desktop.vh);
        expect(desktop.overlayRect.height).toBe(desktop.vh);
        expect(desktop.modalRect.height).toBe(desktop.vh);
        expect(desktop.bottomAnchorRect.bottom).toBe(desktop.vh - 12);
    });
});
