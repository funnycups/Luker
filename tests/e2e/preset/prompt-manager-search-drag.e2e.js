import { test, expect } from '../../harness/playwright.js';

import { startServer } from '../../harness/server.js';
import { bootstrapCustomBackend, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, reloadAndAwait } from '../_lib/page.js';
import { ensureOaiDrawerOpen } from './_helpers.js';

test.use({ viewport: { width: 1280, height: 1400 } });
test.describe.configure({ mode: 'serial' });

let server;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({
        scope,
        batchKey: 'preset',
        scenarioId: 'pm-search-drag',
        extraConfig: { storage: { mode: 'fs' } },
    });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: 'http://127.0.0.1:1/v1' });
});

async function dragRowOntoTarget(page, sourceId, targetId, position = 'top') {
    const sourceHandle = page.locator(
        `#completion_prompt_manager_list li[data-pm-identifier="${sourceId}"] .prompt-manager-marker-handle`,
    ).first();
    const targetRow = page.locator(
        `#completion_prompt_manager_list li[data-pm-identifier="${targetId}"]`,
    ).first();

    await expect(sourceHandle).toBeVisible();
    await expect(targetRow).toBeVisible();

    await sourceHandle.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'nearest' }));
    await page.waitForTimeout(50);
    await sourceHandle.hover();
    await page.waitForTimeout(30);

    const sourceBox = await sourceHandle.boundingBox();
    if (!sourceBox) throw new Error('missing source bounding box for search drag');

    const startX = sourceBox.x + sourceBox.width / 2;
    const startY = sourceBox.y + sourceBox.height / 2;

    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.waitForTimeout(200);
    await page.mouse.move(startX + 3, startY + 3);
    await page.waitForTimeout(20);
    await page.mouse.move(startX + 8, startY + 4);
    await page.waitForTimeout(20);

    // Measure the target row after lifting the dragged row: replacing the row
    // with the compact placeholder can shift the drawer's bottom scroll clamp.
    const targetBox = await targetRow.boundingBox();
    if (!targetBox) throw new Error('missing target bounding box for search drag');

    const endX = targetBox.x + targetBox.width / 2;
    const endY = position === 'top'
        ? targetBox.y + targetBox.height * 0.25
        : targetBox.y + targetBox.height * 0.75;

    const steps = 25;
    for (let i = 1; i <= steps; i += 1) {
        const t = i / steps;
        await page.mouse.move(startX + (endX - startX) * t, startY + (endY - startY) * t, { steps: 1 });
        await page.waitForTimeout(10);
    }
    await page.waitForTimeout(100);
    await page.mouse.up();
    await page.waitForTimeout(200);
}

async function waitForSettingsPersist(page) {
    return page.waitForResponse((response) => {
        const pathname = new URL(response.url()).pathname;
        return (pathname === '/api/settings/save' || pathname === '/api/settings/patch')
            && response.request().method() === 'POST';
    }, { timeout: 15_000 });
}

async function dissolveAllPromptGroupsViaUI(page) {
    while (await page.locator('#completion_prompt_manager_list .prompt-manager-group .prompt-manager-group-ungroup').count() > 0) {
        const persist = waitForSettingsPersist(page);
        await page.locator('#completion_prompt_manager_list .prompt-manager-group .prompt-manager-group-ungroup').first().click();
        expect((await persist).ok()).toBe(true);
    }
}

async function createPromptGroupViaUI(page, name, identifiers, { expanded = false } = {}) {
    const groupBtn = page.locator('#completion_prompt_manager_group_btn');
    await groupBtn.click();
    const toolbar = page.locator('.prompt-manager-group-edit-toolbar');
    await expect(toolbar).toBeVisible({ timeout: 5_000 });

    for (const id of identifiers) {
        await page.locator(`#completion_prompt_manager_list li.prompt-manager-group-editing[data-pm-identifier="${id}"]`).first().click();
    }

    await toolbar.locator('.prompt-manager-group-create-btn').click();
    const dialog = page.locator('dialog.popup[open]').last();
    await expect(dialog.locator('.popup-input')).toBeVisible({ timeout: 5_000 });
    await dialog.locator('.popup-input').fill(name);
    const persist = waitForSettingsPersist(page);
    await dialog.locator('.popup-button-ok').click();
    await dialog.waitFor({ state: 'detached', timeout: 5_000 });
    expect((await persist).ok()).toBe(true);
    await expect(toolbar).toHaveCount(0, { timeout: 5_000 });

    const groupHeader = page.locator('#completion_prompt_manager_list li.prompt-manager-group').filter({
        has: page.locator('.prompt-manager-group-name', { hasText: name }),
    }).first();
    await expect(groupHeader).toBeVisible({ timeout: 5_000 });
    await expect(groupHeader).toHaveAttribute('data-pm-group-id', /.+/);
    const groupId = await groupHeader.getAttribute('data-pm-group-id');

    if (expanded) {
        const isExpanded = await groupHeader.evaluate(el => el.classList.contains('expanded'));
        if (!isExpanded) {
            await groupHeader.locator('.prompt-manager-group-name').click();
            await expect(groupHeader).toHaveClass(/\bexpanded\b/);
        }
    }

    return groupId;
}

test('dragging a filtered prompt in search mode preserves unmatched entries, enabled states, and collapsed groups', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    await ensureOaiDrawerOpen(page);

    await page.waitForFunction(() => {
        const list = document.getElementById('completion_prompt_manager_list');
        return Boolean(list && list.querySelectorAll('li.completion_prompt_manager_prompt_draggable').length >= 10);
    }, null, { timeout: 15_000 });

    // Wait for drawer open animation so pointer coordinates are stable.
    await page.evaluate(async () => {
        const panel = document.getElementById('left-nav-panel');
        if (!panel || typeof panel.getAnimations !== 'function') return;
        await Promise.all(panel.getAnimations({ subtree: false }).map(animation => animation.finished.catch(() => {})));
    });

    await dissolveAllPromptGroupsViaUI(page);
    const initialOrder = await page.evaluate(() => {
        const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
        if (!pm) throw new Error('promptManager unavailable');
        return pm.getPromptOrderForCharacter(pm.activeCharacter).map(entry => ({
            identifier: entry.identifier,
            enabled: Boolean(entry.enabled),
        }));
    });
    const hiddenGroupId = await createPromptGroupViaUI(page, 'Character Details', ['charDescription', 'charPersonality'], { expanded: false });
    const initialState = { order: initialOrder, hiddenGroupId };

    expect(initialState.order.length).toBeGreaterThanOrEqual(10);
    const beforeIdx = initialState.order.findIndex(e => e.identifier === 'worldInfoBefore');
    const afterIdx = initialState.order.findIndex(e => e.identifier === 'worldInfoAfter');
    expect(beforeIdx).toBeGreaterThanOrEqual(0);
    expect(afterIdx).toBeGreaterThan(beforeIdx + 1);

    // Filter the list via the real search input so only the two World Info markers appear.
    const searchInput = page.locator('#completion_prompt_manager_search');
    await searchInput.fill('World Info');

    await expect.poll(() => page.evaluate(() =>
        Array.from(document.querySelectorAll('#completion_prompt_manager_list li[data-pm-identifier]'))
            .map(el => el.getAttribute('data-pm-identifier')),
    ), { timeout: 5_000 }).toEqual(['worldInfoBefore', 'worldInfoAfter']);

    // Drag `worldInfoAfter` upward above `worldInfoBefore` and wait for the real settings write triggered by drop.
    const dragPersist = waitForSettingsPersist(page);
    await dragRowOntoTarget(page, 'worldInfoAfter', 'worldInfoBefore', 'top');
    expect((await dragPersist).ok()).toBe(true);

    // Filtered list shows the reordered pair.
    await expect.poll(() => page.evaluate(() =>
        Array.from(document.querySelectorAll('#completion_prompt_manager_list li[data-pm-identifier]'))
            .map(el => el.getAttribute('data-pm-identifier')),
    ), { timeout: 5_000 }).toEqual(['worldInfoAfter', 'worldInfoBefore']);

    // Expected full order: only `worldInfoAfter` moved immediately before `worldInfoBefore`.
    const expectedOrder = initialState.order.filter(e => e.identifier !== 'worldInfoAfter');
    const movedEntry = initialState.order.find(e => e.identifier === 'worldInfoAfter');
    expectedOrder.splice(expectedOrder.findIndex(e => e.identifier === 'worldInfoBefore'), 0, movedEntry);

    const afterDragState = await page.evaluate((hiddenGroupId) => {
        const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
        const order = pm.getPromptOrderForCharacter(pm.activeCharacter).map(entry => ({
            identifier: entry.identifier,
            enabled: Boolean(entry.enabled),
        }));
        const hiddenGroup = pm.getPromptGroups().find(g => g.id === hiddenGroupId) || null;
        return {
            order,
            hiddenGroup: hiddenGroup ? {
                id: hiddenGroup.id,
                collapsed: Boolean(hiddenGroup.collapsed),
                identifiers: [...hiddenGroup.identifiers],
            } : null,
        };
    }, initialState.hiddenGroupId);

    expect(afterDragState.order).toEqual(expectedOrder);
    expect(afterDragState.hiddenGroup).toEqual({
        id: initialState.hiddenGroupId,
        collapsed: true,
        identifiers: ['charDescription', 'charPersonality'],
    });

    // Clear the search query and confirm all entries and the collapsed group render intact.
    await searchInput.fill('');
    await expect.poll(() => page.evaluate(() =>
        Array.from(document.querySelectorAll('#completion_prompt_manager_list li[data-pm-identifier]'))
            .map(el => el.getAttribute('data-pm-identifier')),
    ), { timeout: 5_000 }).toEqual(expectedOrder.map(e => e.identifier));

    await reloadAndAwait(page, server.baseURL);
    await ensureOaiDrawerOpen(page);

    await expect.poll(() => page.evaluate(() => {
        const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
        return pm?.getPromptOrderForCharacter(pm.activeCharacter).map(entry => ({
            identifier: entry.identifier,
            enabled: Boolean(entry.enabled),
        }));
    }), { timeout: 10_000 }).toEqual(expectedOrder);

    const persistedGroup = await page.evaluate((hiddenGroupId) => {
        const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
        const g = pm?.getPromptGroups().find(x => x.id === hiddenGroupId);
        return g ? { collapsed: Boolean(g.collapsed), identifiers: [...g.identifiers] } : null;
    }, initialState.hiddenGroupId);
    expect(persistedGroup).toEqual({
        collapsed: true,
        identifiers: ['charDescription', 'charPersonality'],
    });
});

test('dragging downward in search mode across a grouped prompt preserves unrelated entries and keeps group contiguity', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    await ensureOaiDrawerOpen(page);

    await page.waitForFunction(() => {
        const list = document.getElementById('completion_prompt_manager_list');
        return Boolean(list && list.querySelectorAll('li.completion_prompt_manager_prompt_draggable').length >= 10);
    }, null, { timeout: 15_000 });

    await page.evaluate(async () => {
        const panel = document.getElementById('left-nav-panel');
        if (!panel || typeof panel.getAnimations !== 'function') return;
        await Promise.all(panel.getAnimations({ subtree: false }).map(animation => animation.finished.catch(() => {})));
    });

    await dissolveAllPromptGroupsViaUI(page);
    const initialOrder = await page.evaluate(() => {
        const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
        if (!pm) throw new Error('promptManager unavailable');
        const order = pm.getPromptOrderForCharacter(pm.activeCharacter);
        const nsfwIdx = order.findIndex(e => e.identifier === 'nsfw');
        if (nsfwIdx === -1 || nsfwIdx + 1 >= order.length) {
            throw new Error('unexpected nsfw prompt position');
        }
        return {
            order: order.map(entry => ({ identifier: entry.identifier, enabled: Boolean(entry.enabled) })),
            siblingAfterNsfw: order[nsfwIdx + 1].identifier,
        };
    });
    const targetGroupId = await createPromptGroupViaUI(page, 'Auxiliary Group', ['nsfw', initialOrder.siblingAfterNsfw], { expanded: true });
    const untouchedGroupId = await createPromptGroupViaUI(page, 'Character Group', ['charDescription', 'charPersonality'], { expanded: false });
    const seeded = {
        order: initialOrder.order,
        siblingAfterNsfw: initialOrder.siblingAfterNsfw,
        targetGroupId,
        untouchedGroupId,
    };

    const searchInput = page.locator('#completion_prompt_manager_search');
    await searchInput.fill('Prompt');

    await expect.poll(() => page.evaluate(() =>
        Array.from(document.querySelectorAll('#completion_prompt_manager_list li[data-pm-identifier]'))
            .map(el => el.getAttribute('data-pm-identifier')),
    ), { timeout: 5_000 }).toEqual(['main', 'nsfw']);

    // Drag `main` downward below `nsfw` (which belongs to `targetGroup`).
    await dragRowOntoTarget(page, 'main', 'nsfw', 'bottom');

    await expect.poll(() => page.evaluate(() =>
        Array.from(document.querySelectorAll('#completion_prompt_manager_list li[data-pm-identifier]'))
            .map(el => el.getAttribute('data-pm-identifier')),
    ), { timeout: 5_000 }).toEqual(['nsfw', 'main']);

    const expectedOrder = seeded.order.filter(e => e.identifier !== 'main');
    const movedEntry = seeded.order.find(e => e.identifier === 'main');
    expectedOrder.splice(expectedOrder.findIndex(e => e.identifier === 'nsfw') + 1, 0, movedEntry);

    const afterState = await page.evaluate(({ targetGroupId, untouchedGroupId }) => {
        const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
        const order = pm.getPromptOrderForCharacter(pm.activeCharacter).map(entry => ({
            identifier: entry.identifier,
            enabled: Boolean(entry.enabled),
        }));
        const targetGroup = pm.getPromptGroups().find(g => g.id === targetGroupId) || null;
        const untouchedGroup = pm.getPromptGroups().find(g => g.id === untouchedGroupId) || null;
        return {
            order,
            targetIdentifiers: targetGroup ? [...targetGroup.identifiers] : null,
            untouched: untouchedGroup ? {
                collapsed: Boolean(untouchedGroup.collapsed),
                identifiers: [...untouchedGroup.identifiers],
            } : null,
        };
    }, { targetGroupId: seeded.targetGroupId, untouchedGroupId: seeded.untouchedGroupId });

    expect(afterState.order).toEqual(expectedOrder);
    expect(afterState.targetIdentifiers).toEqual(['nsfw', 'main', seeded.siblingAfterNsfw]);
    expect(afterState.untouched).toEqual({
        collapsed: true,
        identifiers: ['charDescription', 'charPersonality'],
    });

    // Clear search and verify rendered DOM order matches prompt_order 1:1 (contiguity preserved).
    await searchInput.fill('');
    await expect.poll(() => page.evaluate(() =>
        Array.from(document.querySelectorAll('#completion_prompt_manager_list li[data-pm-identifier]'))
            .map(el => el.getAttribute('data-pm-identifier')),
    ), { timeout: 5_000 }).toEqual(expectedOrder.map(e => e.identifier));
});
