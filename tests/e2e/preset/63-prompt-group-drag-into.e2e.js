// #63 — Drag a prompt into an existing group via real UI gesture.
//
// Verifies the fix for: "in the preset editor drawer, items cannot be
// dragged INTO existing groups."
//
// Pre-fix behavior: jQuery UI sortable reordered the flat <li> list and
// only rebuilt `prompt_order` from the visual sequence. Group membership
// (`prompt_groups[i].identifiers`) was never re-derived from the DOM
// walk, so on the next re-render the dropped prompt snapped back OUT of
// the group.
//
// The test performs a REAL drag gesture (page.mouse.down + move + up,
// which is what jQuery UI sortable listens for — Playwright's dragTo
// can fall back to HTML5 dragstart/dragend depending on element
// attributes, so we drive the mouse explicitly for determinism) and
// asserts:
//   1. The dropped prompt's identifier is added to the group's
//      `identifiers` list in extension_settings-backed state.
//   2. The DOM re-render places the prompt inside the group's visual
//      span with `data-pm-group-id` matching the target group.
//   3. Membership survives a full page reload.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, reloadAndAwait } from '../_lib/page.js';
import { normalizeIterStudioSettings, ensureOaiDrawerOpen } from './_helpers.js';

// Force a tall viewport so the entire prompt list (~20 rows) fits on
// screen without scrolling — drag gestures need both source and target
// within the visible area for jQuery UI to hit-test correctly. Also
// force full-length video capture so the drag gesture itself is
// reviewable as a webm artifact (post-run ffmpeg can convert to gif
// for review — see tests/artifacts/63-drag-into-group*.gif).
test.use({
    viewport: { width: 1280, height: 1600 },
    video: { mode: 'on', size: { width: 1280, height: 1600 } },
});

let server, mock;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({ scriptedReplies: [
        '*Seraphina studies the tide chart, tracing the reef edge with a slow finger.* We have until dusk, no later.',
    ] });
    server = await startServer({ scope,
        batchKey: 'preset',
        scenarioId: 'prompt-group-drag-into',
        extraConfig: { storage: { mode: 'fs' } },
    });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    normalizeIterStudioSettings(server.dataRoot);
});

test.afterAll(async () => {

    await mock?.stop();
});

/**
 * Seed two contiguous group members, optionally under a collapsed parent.
 */
async function seedGroupWithContiguousPair(page, hiddenByParent) {
    return page.evaluate((hiddenByParent) => {
        const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
        if (!pm) throw new Error('promptManager not reachable via SillyTavern.getContext().openai.promptManager');
        const order = pm.getPromptOrderForCharacter(pm.activeCharacter);
        const minOrderLength = hiddenByParent ? 4 : 3;
        if (!order || order.length < minOrderLength) throw new Error(`unexpected prompt_order length ${order?.length}`);
        // Pick two contiguous middle prompts to group so there is at
        // least one ungrouped prompt both before and after the group in
        // the visual list (needed to have a drag source).
        const midIdx = Math.floor(order.length / 2);
        const identifiers = [order[midIdx].identifier, order[midIdx + 1].identifier];
        pm.ensurePromptGroups().length = 0;
        const parent = hiddenByParent ? pm.createPromptGroup('Persona', [order[midIdx - 1].identifier]) : null;
        const group = pm.createPromptGroup('Persona Tone', identifiers, parent?.id);
        if (!group || (hiddenByParent && !parent)) throw new Error('createPromptGroup returned null');
        group.collapsed = false;
        pm.saveServiceSettings();
        return pm.renderPromptManagerListItems().then(() => {
            pm.makeDraggable();
            return {
                groupId: group.id,
                memberIds: identifiers,
            };
        });
    }, hiddenByParent);
}

/**
 * Return the identifier of the first ungrouped prompt in visual order.
 * We'll drag this one into the seeded group.
 */
async function pickUngroupedSource(page) {
    return page.evaluate(() => {
        const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
        const order = pm.getPromptOrderForCharacter(pm.activeCharacter);
        for (const entry of order) {
            // Skip system-only prompts that don't render a draggable row
            // (marker prompts). The DOM is the source of truth.
            const li = document.querySelector(`#completion_prompt_manager_list li[data-pm-identifier="${entry.identifier}"]`);
            if (li?.classList.contains('completion_prompt_manager_prompt_draggable') && !li.hasAttribute('data-pm-group-id')) return entry.identifier;
        }
        throw new Error('no ungrouped draggable source prompt found');
    });
}

test.describe('#63 — drag a prompt INTO an existing group (real gesture)', () => {
    for (const hiddenByParent of [false, true]) {
        const groupState = hiddenByParent ? 'hidden by its parent' : 'already visible';

        test(`dropped prompt joins a group (${groupState}) and persists across reload`, async ({ page }) => {
            await awaitMainUI(page, server.baseURL);
            await ensureOaiDrawerOpen(page);

            // Wait for the prompt manager list to be populated.
            await page.waitForFunction(() => {
                const list = document.getElementById('completion_prompt_manager_list');
                return list && list.querySelectorAll('li.completion_prompt_manager_prompt_draggable').length >= 3;
            }, null, { timeout: 15_000 });

            // Seed the target group.
            const seeded = await seedGroupWithContiguousPair(page, hiddenByParent);
            const sourceId = await pickUngroupedSource(page);

            // Confirm precondition: sourceId is NOT yet in the group.
            const before = await page.evaluate((gid) => {
                const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
                const g = pm?.getPromptGroups().find(x => x.id === gid);
                return g ? [...g.identifiers] : null;
            }, seeded.groupId);
            expect(before).not.toContain(sourceId);
            expect(before?.length).toBe(2);

            // Wait for the left drawer's CSS open transition to finish before
            // measuring drag coordinates so bounding boxes do not shift mid-gesture.
            await page.evaluate(async () => {
                const panel = document.getElementById('left-nav-panel');
                if (!panel || typeof panel.getAnimations !== 'function') return;
                await Promise.all(panel.getAnimations({ subtree: false }).map(animation => animation.finished.catch(() => {})));
            });

            // Locate the drag source row and handle.
            const sourceRow = page.locator(
                `#completion_prompt_manager_list li[data-pm-identifier="${sourceId}"]`,
            ).first();
            const sourceHandle = sourceRow.locator('.prompt-manager-marker-handle').first();
            await expect(sourceHandle).toBeVisible();

            // Target: the LAST member row of the seeded group. Dropping
            // just after the last member places the dragged prompt at the
            // end of the group's visual span → walk assigns it to the group.
            const lastMemberId = seeded.memberIds[seeded.memberIds.length - 1];
            const targetRow = page.locator(
                `#completion_prompt_manager_list li[data-pm-identifier="${lastMemberId}"]`,
            ).first();
            await expect.poll(() => targetRow.isVisible()).toBe(!hiddenByParent);

            // Perform the real drag with explicit mouse events so jQuery UI
            // sortable (which listens for mousedown/mousemove/mouseup on the
            // handle) sees a natural drag gesture. Playwright's dragTo can
            // fall back to HTML5 dragstart/dragend depending on element
            // attributes; explicit mouse steps sidestep that ambiguity.

            // Ensure the source handle is visible in the viewport. The
            // prompt-manager list lives inside a scrollable popup pane;
            // Playwright's own scrollIntoViewIfNeeded/hover don't reliably
            // bubble scrolling all the way up to the viewport for this
            // nested layout, so scroll both container and window manually.
            await sourceHandle.evaluate((el) => {
                el.scrollIntoView({ block: 'center', inline: 'nearest' });
            });
            await page.waitForTimeout(50);
            await sourceHandle.hover();
            await page.waitForTimeout(30);

            // Re-measure after scroll — bounding boxes shift.
            const sourceBox = await sourceHandle.boundingBox();
            if (!sourceBox) throw new Error('missing bounding box for drag source');
            const startX = sourceBox.x + sourceBox.width / 2;
            const startY = sourceBox.y + sourceBox.height / 2;

            await page.mouse.move(startX, startY);
            await page.mouse.down();
            // Sortable's `delay` option (getSortableDelay() → 50ms desktop)
            // requires a dwell before drag is recognized; over-shoot so the
            // timer definitely elapses under Playwright timing jitter.
            await page.waitForTimeout(200);
            // Nudge to satisfy the `distance` threshold before the main move.
            await page.mouse.move(startX + 3, startY + 3);
            await page.waitForTimeout(20);
            await page.mouse.move(startX + 8, startY + 4);
            await page.waitForTimeout(20);
            await expect(targetRow).toBeVisible();
            expect(await targetRow.evaluate(el => {
                const sortable = window.jQuery(el.parentElement).sortable('instance');
                return sortable.items.some(item => item.item[0] === el && item.height > 0);
            })).toBe(true);
            const targetBox = await targetRow.boundingBox();
            expect(targetBox).not.toBeNull();
            // The drag has already lifted the original row. Aim at the lower part
            // of the last member, immediately before the group's end marker.
            const endX = targetBox.x + targetBox.width / 2;
            const endY = targetBox.y + targetBox.height - 12;
            // Multi-step move so jQuery UI's mousemove threshold triggers
            // and intermediate over/change callbacks have a chance to fire.
            const steps = 25;
            for (let i = 1; i <= steps; i++) {
                const t = i / steps;
                await page.mouse.move(startX + (endX - startX) * t, startY + (endY - startY) * t, { steps: 1 });
                await page.waitForTimeout(10);
            }
            await page.waitForTimeout(100);
            await page.mouse.up();
            await page.waitForTimeout(200);

            // Assert: source is now a member of the group.
            await expect.poll(async () => {
                return page.evaluate((gid) => {
                    const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
                    const g = pm?.getPromptGroups().find(x => x.id === gid);
                    return g ? [...g.identifiers] : null;
                }, seeded.groupId);
            }, { timeout: 10_000 }).toEqual(expect.arrayContaining([...seeded.memberIds, sourceId]));

            // Assert: DOM re-render places the source row inside the
            // group's visual span (data-pm-group-id matches) and keeps
            // the target group (including any auto-expanded ancestor) open.
            await expect.poll(async () => {
                return page.evaluate((sid) => {
                    const li = document.querySelector(`#completion_prompt_manager_list li[data-pm-identifier="${sid}"]`);
                    return li ? li.getAttribute('data-pm-group-id') : null;
                }, sourceId);
            }, { timeout: 5_000 }).toBe(seeded.groupId);
            await expect(sourceRow).toBeVisible();
            await expect(targetRow).toBeVisible();

            // Flush the debounced saveSettings pipeline so the drag-updated
            // group membership actually hits disk before we reload. The
            // canonical trigger is a manual saveSettings() call; wait for
            // the SETTINGS_UPDATED event to confirm the write completed.
            await page.evaluate(() => new Promise((resolve, reject) => {
                const ctx = window.SillyTavern?.getContext?.();
                if (!ctx) return reject(new Error('no ST context'));
                const timer = setTimeout(() => reject(new Error('SETTINGS_UPDATED timeout')), 10_000);
                ctx.eventSource.once(ctx.eventTypes.SETTINGS_UPDATED, () => { clearTimeout(timer); resolve(); });
                ctx.saveSettings();
            }));

            // Persistence: reload the page, ensure membership stays.
            await reloadAndAwait(page, server.baseURL);
            await ensureOaiDrawerOpen(page);
            await page.waitForFunction(() => {
                const list = document.getElementById('completion_prompt_manager_list');
                return list && list.querySelectorAll('li.completion_prompt_manager_prompt_draggable').length >= 3;
            }, null, { timeout: 15_000 });

            const after = await page.evaluate((gid) => {
                const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
                const g = pm?.getPromptGroups?.().find(x => x.id === gid);
                return g ? [...g.identifiers] : null;
            }, seeded.groupId);
            expect(after).toContain(sourceId);
            expect(after?.length).toBe(3);
        });
    }
});
