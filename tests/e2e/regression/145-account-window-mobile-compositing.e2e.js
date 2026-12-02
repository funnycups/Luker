// Regression test: mobile Account window compositing stability.
//
// Android Chromium WebView drops paint of the top band inside User Management →
// Server (.dw-seg + first .dw-option) when .dw-win wraps composited scrollers
// (.dw-rail / .dw-main) in a transformed, animated, rounded overflow:hidden
// container while .dw-main is transparent and .dw-body runs an opacity/transform
// keyframe animation on segment switches.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI } from '../_lib/page.js';
import {
    accountWindow,
    closeAccountWindow,
    openAccountTab,
    showAdminSegment,
} from '../_lib/account-window.js';

let server;

test.use({
    launchOptions: {
        args: ['--enable-prefer-compositing-to-lcd-text'],
    },
});

async function didPromoteDwBodyDuring(page, action) {
    const cdp = await page.context().newCDPSession(page);
    const recordedLayers = [];
    const onLayerTreeChange = (ev) => {
        if (ev.layers) recordedLayers.push(ev.layers);
    };

    try {
        cdp.on('LayerTree.layerTreeDidChange', onLayerTreeChange);
        await cdp.send('LayerTree.enable');
        await action();
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

        const seenBackendIds = new Set();
        for (const layers of recordedLayers) {
            for (const layer of layers) {
                if (!layer.backendNodeId || seenBackendIds.has(layer.backendNodeId)) continue;
                seenBackendIds.add(layer.backendNodeId);
                const desc = await cdp.send('DOM.describeNode', { backendNodeId: layer.backendNodeId }).catch(() => null);
                const attrs = desc?.node?.attributes || [];
                const clsIdx = attrs.indexOf('class');
                if (clsIdx >= 0 && String(attrs[clsIdx + 1]).includes('dw-body')) {
                    return true;
                }
            }
        }
        return false;
    } finally {
        cdp.off('LayerTree.layerTreeDidChange', onLayerTreeChange);
        await cdp.send('LayerTree.disable').catch(() => {});
        await cdp.detach().catch(() => {});
    }
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({
        scope,
        batchKey: 'regression',
        scenarioId: 'account-window-mobile-compositing',
    });
    markOnboarded({ dataRoot: server.dataRoot });
});

test.describe('Account window mobile compositing', () => {
    test('mobile shell avoids nested rounded/animated compositing hazards and preserves scroll nodes on segment switch', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await awaitMainUI(page, server.baseURL);

        await openAccountTab(page, 'users');
        const win = accountWindow(page);

        // Verify initial Users segment shows the New User button in pagehead.
        await expect(win.locator('.dw-pagehead [data-view="adminNew"]')).toBeVisible();

        // Mark existing .dw-rail and .dw-main DOM nodes so we can prove adm-seg
        // rerenders the page body without tearing down the scroll containers.
        await page.evaluate(() => {
            const layer = document.querySelector('dialog.dw-layer[open]');
            layer.querySelector('.dw-rail').dataset.testKeep = 'rail';
            layer.querySelector('.dw-main').dataset.testKeep = 'main';
        });

        // Monitor CDP LayerTree during Users → Server switch to ensure no transient
        // animated .dw-body layer is promoted inside .dw-main.
        const sawBodyCompositedLayer = await didPromoteDwBodyDuring(page, () => showAdminSegment(page, 'server'));

        expect(sawBodyCompositedLayer).toBe(false);

        // Switching to Server updates headExtra (hiding New User) while keeping
        // .dw-rail and .dw-main DOM nodes intact.
        await expect(win.locator('.dw-pagehead [data-view="adminNew"]')).toHaveCount(0);
        const keptNodes = await page.evaluate(() => {
            const layer = document.querySelector('dialog.dw-layer[open]');
            return {
                rail: layer.querySelector('.dw-rail')?.dataset.testKeep,
                main: layer.querySelector('.dw-main')?.dataset.testKeep,
            };
        });
        expect(keptNodes).toEqual({ rail: 'rail', main: 'main' });

        // Top controls (.dw-seg + System Overview + Security Status) sit in viewport bounds
        // and the shell satisfies the mobile compositing invariants.
        const metrics = await page.evaluate(() => {
            const layer = document.querySelector('dialog.dw-layer[open]');
            const winEl = layer.querySelector('.dw-win');
            const titlebar = layer.querySelector('.dw-titlebar');
            const shell = layer.querySelector('.dw-shell');
            const rail = layer.querySelector('.dw-rail');
            const main = layer.querySelector('.dw-main');
            const body = layer.querySelector('.dw-body');
            const seg = layer.querySelector('.dw-seg');
            const overview = layer.querySelector('[data-act="adm-push"][data-view="adminOverview"]');
            const security = layer.querySelector('[data-act="adm-push"][data-view="adminSecurity"]');

            const winCs = getComputedStyle(winEl);
            const titleCs = getComputedStyle(titlebar);
            const shellCs = getComputedStyle(shell);
            const railCs = getComputedStyle(rail);
            const mainCs = getComputedStyle(main);
            const bodyCs = getComputedStyle(body);

            const rectOf = el => {
                const r = el.getBoundingClientRect();
                return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), height: Math.round(r.height) };
            };

            return {
                win: {
                    overflow: winCs.overflow,
                    transform: winCs.transform,
                    borderRadius: winCs.borderRadius,
                    animationName: winCs.animationName,
                    backgroundColor: winCs.backgroundColor,
                },
                titlebar: {
                    borderTopLeftRadius: titleCs.borderTopLeftRadius,
                },
                shell: {
                    flexDirection: shellCs.flexDirection,
                    backgroundColor: shellCs.backgroundColor,
                    borderBottomLeftRadius: shellCs.borderBottomLeftRadius,
                    overflow: shellCs.overflow,
                },
                rail: {
                    backgroundColor: railCs.backgroundColor,
                },
                main: {
                    backgroundColor: mainCs.backgroundColor,
                    overflowX: mainCs.overflowX,
                    overflowY: mainCs.overflowY,
                    minHeight: mainCs.minHeight,
                    clientWidth: main.clientWidth,
                    scrollWidth: main.scrollWidth,
                },
                body: {
                    animationName: bodyCs.animationName,
                },
                segRect: rectOf(seg),
                overviewRect: rectOf(overview),
                securityRect: rectOf(security),
            };
        });

        expect(metrics.win.overflow).toBe('visible');
        expect(metrics.win.transform).toBe('none');
        expect(metrics.win.borderRadius).toBe('0px');
        expect(metrics.win.animationName).toBe('none');
        expect(metrics.win.backgroundColor).toBe('rgba(0, 0, 0, 0)');

        expect(metrics.titlebar.borderTopLeftRadius).toBe('16px');
        expect(metrics.shell.flexDirection).toBe('column');
        expect(metrics.shell.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
        expect(metrics.shell.borderBottomLeftRadius).toBe('16px');
        expect(['clip', 'hidden']).toContain(metrics.shell.overflow);

        expect(metrics.rail.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
        expect(metrics.main.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
        expect(metrics.main.overflowX).toBe('hidden');
        expect(metrics.main.overflowY).toBe('auto');
        expect(metrics.main.minHeight).toBe('0px');
        expect(metrics.main.scrollWidth).toBeLessThanOrEqual(metrics.main.clientWidth);
        expect(metrics.body.animationName).toBe('none');

        expect(metrics.segRect.height).toBeGreaterThan(30);
        expect(metrics.segRect.left).toBeGreaterThanOrEqual(0);
        expect(metrics.segRect.right).toBeLessThanOrEqual(390);
        expect(metrics.overviewRect.height).toBeGreaterThan(40);
        expect(metrics.overviewRect.top).toBeGreaterThan(metrics.segRect.top);
        expect(metrics.securityRect.top).toBeGreaterThan(metrics.overviewRect.top);

        // Switching back to Users resets scroll position and restores New User button.
        await page.evaluate(() => {
            document.querySelector('dialog.dw-layer[open] .dw-main').scrollTop = 120;
        });
        await showAdminSegment(page, 'users');
        await expect(win.locator('.dw-pagehead [data-view="adminNew"]')).toBeVisible();
        const scrollTopAfterSwitch = await page.evaluate(() => document.querySelector('dialog.dw-layer[open] .dw-main').scrollTop);
        expect(scrollTopAfterSwitch).toBe(0);

        await closeAccountWindow(page);
    });

    test('desktop viewport preserves side-rail layout and centered window', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await awaitMainUI(page, server.baseURL);

        await openAccountTab(page, 'users');
        await showAdminSegment(page, 'server');

        const desktop = await page.evaluate(() => {
            const layer = document.querySelector('dialog.dw-layer[open]');
            const winEl = layer.querySelector('.dw-win');
            const shell = layer.querySelector('.dw-shell');
            const main = layer.querySelector('.dw-main');
            const r = winEl.getBoundingClientRect();
            return {
                shellDir: getComputedStyle(shell).flexDirection,
                winWidth: Math.round(r.width),
                centered: Math.abs((r.left + r.right) / 2 - 640) <= 2,
                mainBg: getComputedStyle(main).backgroundColor,
            };
        });

        expect(desktop.shellDir).toBe('row');
        expect(desktop.winWidth).toBe(820);
        expect(desktop.centered).toBe(true);
        expect(desktop.mainBg).not.toBe('rgba(0, 0, 0, 0)');

        await closeAccountWindow(page);
    });
});
