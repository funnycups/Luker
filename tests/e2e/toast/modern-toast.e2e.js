// Real-browser end-to-end verification for Luker's modern toast engine:
// 1. Card-deck stacking, badge expand/collapse, front-click dismissal, and /echo color override.
// 2. Per-toast independent pointer dragging without accidental tap-to-dismiss or /echo onClick.
// 3. Ongoing-task persistent toast via /loader-show: no close button, minimize to non-overlapping
//    corner capsule, capsule dragging, expand with live Stop button, and /loader-hide cleanup.
// 4. Sticky error persistent toast via /echo severity=error timeout=0 extendedTimeout=0:
//    both minimize and close controls work cleanly.
// 5. Top-layer <dialog> interop across both <dialog class="popup"> and Account Window (dialog.dw-layer),
//    including rescuing active persistent toasts when dialog.dw-layer closes.

import { test, expect } from '../../harness/playwright.js';

import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, closeAnyOpenTopSettingsDrawer, selectCharacterByName } from '../_lib/page.js';
import { accountWindow, openAccountWindow } from '../_lib/account-window.js';

async function sendSlashCommand(page, commandText) {
    const input = page.locator('#send_textarea');
    await input.waitFor({ state: 'visible', timeout: 10_000 });
    await input.click();
    await input.fill(commandText);
    await input.press('Enter');
}

async function dragElementBy(page, locator, dx, dy) {
    const box = await locator.boundingBox();
    expect(box).toBeTruthy();
    const startX = box.x + box.width / 2;
    const startY = box.y + box.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + dx, startY + dy, { steps: 12 });
    await page.mouse.up();
}

test.describe('modern toast system', () => {
    test.describe.configure({ mode: 'serial' });
    let server;

    test.beforeAll(async ({ workerResources }, testInfo) => {
        const scope = await workerResources.scenario(testInfo.file);
        server = await startServer({ scope, batchKey: 'regression', scenarioId: 'modern-toast' });
        markOnboarded({ dataRoot: server.dataRoot });
    });

    test.afterAll(async () => {
        if (server) {
            server = null;
        }
    });

    test('stacks multiple docked toasts into a compact deck, honors /echo color, and dismisses front toast on click', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');

        // Trigger 4 real toasts via /echo slash command (including custom color on the newest).
        await sendSlashCommand(page, '/echo timeout=60000 Reef lantern fuel checked');
        await sendSlashCommand(page, '/echo timeout=60000 Tidal chart synced');
        await sendSlashCommand(page, '/echo timeout=60000 Spyglass lens wiped');
        await sendSlashCommand(page, '/echo timeout=60000 color=rebeccapurple Signal flare ready');

        const container = page.locator('#toast-container');
        const toasts = container.locator('.toast');
        await expect(toasts).toHaveCount(4, { timeout: 10_000 });
        await expect(container).toHaveAttribute('data-deck-expanded', 'false');

        const badge = container.locator('.luker-toast-stack-badge');
        await expect(badge).toBeVisible();
        await expect(badge).toHaveText('+3');

        // Custom inline background-color from /echo color=... must remain visible on the front card.
        const frontToast = container.locator('.toast[data-stack-index="0"]');
        await expect(frontToast).toContainText('Signal flare ready');
        const frontBg = await frontToast.evaluate(el => ({
            toastBg: getComputedStyle(el).backgroundColor,
            surfaceBgImg: getComputedStyle(el.querySelector('.luker-toast-surface')).backgroundImage,
        }));
        expect(frontBg.toastBg).toBe('rgb(102, 51, 153)');
        expect(frontBg.surfaceBgImg).toBe('none');

        // Collapsed deck vertical span must stay compact (< 2x front card height).
        const collapsedMetrics = await page.evaluate(() => {
            const cards = Array.from(document.querySelectorAll('#toast-container .toast[data-toast-state="docked"]'));
            const rects = cards.map(c => c.getBoundingClientRect());
            const frontHeight = rects[0].height;
            const visibleRects = rects.filter((_, i) => i < 3);
            const minTop = Math.min(...visibleRects.map(r => r.top));
            const maxBottom = Math.max(...visibleRects.map(r => r.bottom));
            return { frontHeight, collapsedSpan: maxBottom - minTop };
        });
        expect(collapsedMetrics.collapsedSpan).toBeLessThan(collapsedMetrics.frontHeight * 2);

        // Clicking badge pins expanded mode and separates all 4 cards vertically without overlap.
        await badge.click();
        await expect(container).toHaveAttribute('data-deck-expanded', 'true');
        await expect.poll(async () => {
            const expandedTops = await page.evaluate(() => {
                const cards = Array.from(document.querySelectorAll('#toast-container .toast[data-toast-state="docked"]'))
                    .sort((a, b) => Number(a.dataset.stackIndex) - Number(b.dataset.stackIndex));
                return cards.map(c => {
                    const r = c.getBoundingClientRect();
                    return { top: r.top, bottom: r.bottom };
                });
            });
            for (let i = 1; i < expandedTops.length; i++) {
                if (expandedTops[i].top < expandedTops[i - 1].bottom - 1) return false;
            }
            return expandedTops.length === 4;
        }, { timeout: 5_000 }).toBe(true);

        // Collapse via badge, move mouse away so hover doesn't keep it open, then click front card directly.
        await badge.click();
        await page.mouse.move(10, 750);
        await expect(container).toHaveAttribute('data-deck-expanded', 'false', { timeout: 5_000 });
        await frontToast.click();
        await expect(toasts).toHaveCount(3, { timeout: 5_000 });
        // Move mouse off the deck so hover-expand collapses back to compact badge count.
        await page.mouse.move(10, 750);
        await expect(container).toHaveAttribute('data-deck-expanded', 'false', { timeout: 5_000 });
        await expect(badge).toHaveText('+2');
    });

    test('drags an individual toast freely without triggering tapToDismiss or onclick', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');

        await sendSlashCommand(page, '/echo timeout=60000 title="Watchpost" Background dock notice');
        await sendSlashCommand(page, '/echo timeout=60000 title="Watchpost" onClick={: /echo timeout=60000 "Watchpost clicked" :} Drag me out of the way');

        const dragToast = page.locator('#toast-container .toast', { hasText: 'Drag me out of the way' });
        const stayToast = page.locator('#toast-container .toast', { hasText: 'Background dock notice' });
        const clickedNotice = page.locator('#toast-container .toast', { hasText: 'Watchpost clicked' });
        await expect(dragToast).toBeVisible();

        const beforeBox = await dragToast.boundingBox();
        await dragElementBy(page, dragToast, -260, 220);

        await expect(dragToast).toHaveAttribute('data-toast-state', 'detached');
        await expect(dragToast).toBeVisible();
        await expect(stayToast).toHaveAttribute('data-toast-state', 'docked');

        const afterBox = await dragToast.boundingBox();
        expect(Math.abs((afterBox.x - beforeBox.x) - (-260))).toBeLessThan(20);
        expect(Math.abs((afterBox.y - beforeBox.y) - 220)).toBeLessThan(20);
        expect(afterBox.x).toBeGreaterThanOrEqual(8);
        expect(afterBox.y + afterBox.height).toBeLessThanOrEqual(800 - 8);

        // Dragging must NOT have triggered onClick or dismissed the toast.
        await expect(clickedNotice).toHaveCount(0);

        // Now a normal click without dragging fires onClick and dismisses.
        await dragToast.click();
        await expect(dragToast).toHaveCount(0, { timeout: 5_000 });
        await expect(clickedNotice).toHaveCount(1, { timeout: 5_000 });
    });

    test('supports ongoing-task persistent toast capsule minimize, drag, expand with live Stop button, and loader-hide cleanup', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');

        await sendSlashCommand(
            page,
            '/loader-show blocking=false message="Extracting memories 1/3" onStop={: /echo timeout=60000 "Extraction stopped" :}',
        );

        const taskToast = page.locator('#toast-container .toast', { hasText: 'Extracting memories 1/3' });
        await expect(taskToast).toBeVisible({ timeout: 10_000 });
        await expect(taskToast.locator('.toast-close-button')).toHaveCount(0);
        await expect(taskToast.locator('.luker-toast-minimize-button')).toHaveCount(1);

        // Clicking body must NOT dismiss an ongoing task toast.
        await taskToast.locator('.action-loader-message').click();
        await expect(taskToast).toBeVisible();

        // Minimize -> shrinks into compact capsule parked in top-right corner clear of center dock.
        await taskToast.locator('.luker-toast-minimize-button').click();
        await expect(taskToast).toHaveAttribute('data-toast-state', 'minimized');
        await expect(taskToast).toHaveClass(/luker-toast-minimized/);

        const capsule = taskToast.locator('.luker-toast-capsule');
        await expect(capsule).toBeVisible();
        await expect(capsule.locator('.luker-toast-capsule-label')).toHaveText('Extracting memories 1/3');
        const parkedBox = await capsule.boundingBox();
        expect(parkedBox.x + parkedBox.width).toBeGreaterThan(1200);
        expect(parkedBox.height).toBeLessThanOrEqual(36);

        // Drag capsule to custom coordinates -> stays minimized, does not expand on drop.
        await dragElementBy(page, capsule, -500, 260);
        await expect(taskToast).toHaveAttribute('data-toast-state', 'minimized');
        const draggedCapBox = await capsule.boundingBox();
        expect(draggedCapBox.x).toBeLessThan(parkedBox.x - 400);

        // Clicking dragged capsule expands in place as detached, preserving Stop button handler.
        await capsule.click();
        await expect(taskToast).toHaveAttribute('data-toast-state', 'detached');
        await expect(taskToast.locator('.action-loader-stop')).toBeVisible();
        await taskToast.locator('.action-loader-stop').click();
        await expect(taskToast).toHaveCount(0, { timeout: 5_000 });
        const stoppedNotice = page.locator('#toast-container .toast', { hasText: 'Extraction stopped' });
        await expect(stoppedNotice).toBeVisible({ timeout: 5_000 });
        await stoppedNotice.click();
        await expect(stoppedNotice).toHaveCount(0, { timeout: 5_000 });

        // Minimize a second ongoing loader and verify /loader-hide removes the minimized capsule cleanly.
        await sendSlashCommand(page, '/loader-show blocking=false message="Night watch sweep"');
        const sweepToast = page.locator('#toast-container .toast', { hasText: 'Night watch sweep' });
        await expect(sweepToast).toBeVisible({ timeout: 10_000 });
        await sweepToast.locator('.luker-toast-minimize-button').click();
        await expect(sweepToast).toHaveAttribute('data-toast-state', 'minimized');
        await sendSlashCommand(page, '/loader-hide');
        await expect(sweepToast).toHaveCount(0, { timeout: 5_000 });
    });

    test('sticky error persistent toast exposes both minimize and close controls', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');

        await sendSlashCommand(
            page,
            '/echo severity=error timeout=0 extendedTimeout=0 title="Image Generation" Upstream chart endpoint returned 503',
        );

        const errToast = page.locator('#toast-container .toast-error').first();
        await expect(errToast).toBeVisible({ timeout: 10_000 });
        await expect(errToast.locator('.luker-toast-minimize-button')).toHaveCount(1);
        await expect(errToast.locator('.toast-close-button')).toHaveCount(1);

        // Minimize -> expand round-trip
        await errToast.locator('.luker-toast-minimize-button').click();
        await expect(errToast).toHaveAttribute('data-toast-state', 'minimized');
        await errToast.locator('.luker-toast-capsule').click();
        await expect(errToast).toHaveAttribute('data-toast-state', 'docked');

        // Close button removes sticky error cleanly
        await errToast.locator('.toast-close-button').click();
        await expect(errToast).toHaveCount(0, { timeout: 5_000 });
    });

    test('keeps detached cards and minimized capsules above <dialog class="popup"> and Account Window (dialog.dw-layer), rescuing them on close', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');

        // Create two persistent toasts via /loader-show: detach the first and minimize the second.
        await sendSlashCommand(page, '/loader-show blocking=false title="Compass" message="Detached compass monitor"');
        await sendSlashCommand(page, '/loader-show blocking=false title="Beacon" message="Minimized beacon task"');

        const detachedCard = page.locator('#toast-container .toast', { hasText: 'Detached compass monitor' });
        const capsuleToast = page.locator('#toast-container .toast', { hasText: 'Minimized beacon task' });
        await expect(detachedCard).toBeVisible({ timeout: 10_000 });
        await expect(capsuleToast).toBeVisible({ timeout: 10_000 });

        // Minimize the frontmost toast first (newestOnTop), then drag the newly promoted front card.
        await capsuleToast.locator('.luker-toast-minimize-button').click();
        await expect(capsuleToast).toHaveAttribute('data-toast-state', 'minimized');
        await dragElementBy(page, detachedCard, -320, 220);
        await expect(detachedCard).toHaveAttribute('data-toast-state', 'detached');

        // 1. Open a real <dialog class="popup"> via /popup slash command and wait for opening animation to finish.
        await sendSlashCommand(page, '/popup Tide watch briefing ready.');
        const popup = page.locator('dialog.popup[open]:not([opening])');
        await expect(popup).toBeVisible({ timeout: 10_000 });

        const hitsAbovePopup = await page.evaluate(() => {
            const det = document.querySelector('#toast-container .toast[data-toast-state="detached"]');
            const cap = document.querySelector('#toast-container .toast[data-toast-state="minimized"] .luker-toast-capsule');
            const dr = det.getBoundingClientRect();
            const cr = cap.getBoundingClientRect();
            const hitDet = document.elementFromPoint(dr.left + dr.width / 2, dr.top + dr.height / 2);
            const hitCap = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
            return {
                hitsDetached: Boolean(hitDet && hitDet.closest('#toast-container')),
                hitsCapsule: Boolean(hitCap && hitCap.closest('#toast-container')),
            };
        });
        expect(hitsAbovePopup).toEqual({ hitsDetached: true, hitsCapsule: true });
        await popup.locator('.popup-button-ok').click();
        await expect(popup).toHaveCount(0, { timeout: 5_000 });

        // 2. Open the real Account Window (<dialog class="dw-layer">).
        await openAccountWindow(page);
        await expect(accountWindow(page)).toBeVisible();

        const hitsAboveAccount = await page.evaluate(() => {
            const dlg = document.querySelector('dialog.dw-layer[open]');
            const tc = document.getElementById('toast-container');
            const det = tc.querySelector('.toast[data-toast-state="detached"]');
            const cap = tc.querySelector('.toast[data-toast-state="minimized"] .luker-toast-capsule');
            const dr = det.getBoundingClientRect();
            const cr = cap.getBoundingClientRect();
            const hitDet = document.elementFromPoint(dr.left + dr.width / 2, dr.top + dr.height / 2);
            const hitCap = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
            return {
                insideDialog: Boolean(dlg && dlg.contains(tc)),
                hitsDetached: Boolean(hitDet && hitDet.closest('#toast-container')),
                hitsCapsule: Boolean(hitCap && hitCap.closest('#toast-container')),
            };
        });
        expect(hitsAboveAccount).toEqual({
            insideDialog: true,
            hitsDetached: true,
            hitsCapsule: true,
        });

        // Clicking capsule while Account Window is open expands it cleanly.
        await capsuleToast.locator('.luker-toast-capsule').click();
        await expect(capsuleToast).toHaveAttribute('data-toast-state', 'docked');
        await capsuleToast.locator('.luker-toast-minimize-button').click();
        await expect(capsuleToast).toHaveAttribute('data-toast-state', 'minimized');

        // Close Account Window via its real close button -> must rescue #toast-container back to document.body.
        await accountWindow(page).locator('[data-act="close"]').click();
        await expect(accountWindow(page)).toHaveCount(0, { timeout: 5_000 });

        await expect(detachedCard).toBeVisible();
        await expect(capsuleToast.locator('.luker-toast-capsule')).toBeVisible();
        const rescuedToBody = await page.evaluate(() => document.getElementById('toast-container')?.parentElement === document.body);
        expect(rescuedToBody).toBe(true);

        await closeAnyOpenTopSettingsDrawer(page);
        await sendSlashCommand(page, '/loader-hide');
    });
});
