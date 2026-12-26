// Consolidated E2E suite for Prompt Manager interactions:
// dragging a prompt into an existing group (#63), custom third-party list
// renderer compatibility, search-mode batch edit selection/pruning, and
// search-mode drag-reorder with group contiguity preservation.

import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { appendConnectionProfile, bootstrapCustomBackend, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, openUserSettingsDrawer, reloadAndAwait, selectUserSettingsCategory } from '../_lib/page.js';
import { ensureOaiDrawerOpen, normalizeIterStudioSettings, savePresetAsViaButton, selectPresetByName } from './_helpers.js';

test.use({
    viewport: { width: 1280, height: 1600 },
    video: { mode: 'on', size: { width: 1280, height: 1600 } },
});

test.describe.serial('#63 — drag a prompt INTO an existing group (real gesture)', () => {

    let scope;
    let server;
    let mock;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'preset/prompt-group-drag-into' });
        mock = await startMockLLM({
            scriptedReplies: [
                '*Seraphina studies the tide chart, tracing the reef edge with a slow finger.* We have until dusk, no later.',
            ],
        });
        server = await startServer({
            scope,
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
        await scope?.dispose();
    });

    async function seedGroupWithContiguousPair(page, hiddenByParent) {
        return page.evaluate((isHiddenByParent) => {
            const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
            if (!pm) throw new Error('promptManager not reachable via SillyTavern.getContext().openai.promptManager');
            const order = pm.getPromptOrderForCharacter(pm.activeCharacter);
            const minOrderLength = isHiddenByParent ? 4 : 3;
            if (!order || order.length < minOrderLength) throw new Error(`unexpected prompt_order length ${order?.length}`);
            const midIdx = Math.floor(order.length / 2);
            const identifiers = [order[midIdx].identifier, order[midIdx + 1].identifier];
            pm.ensurePromptGroups().length = 0;
            const parent = isHiddenByParent ? pm.createPromptGroup('Persona', [order[midIdx - 1].identifier]) : null;
            const group = pm.createPromptGroup('Persona Tone', identifiers, parent?.id);
            if (!group || (isHiddenByParent && !parent)) throw new Error('createPromptGroup returned null');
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

    async function pickUngroupedSource(page) {
        return page.evaluate(() => {
            const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
            const order = pm.getPromptOrderForCharacter(pm.activeCharacter);
            for (const entry of order) {
                const li = document.querySelector(`#completion_prompt_manager_list li[data-pm-identifier="${entry.identifier}"]`);
                if (li?.classList.contains('completion_prompt_manager_prompt_draggable') && !li.hasAttribute('data-pm-group-id')) return entry.identifier;
            }
            throw new Error('no ungrouped draggable source prompt found');
        });
    }

    for (const hiddenByParent of [false, true]) {
        const groupState = hiddenByParent ? 'hidden by its parent' : 'already visible';

        test(`dropped prompt joins a group (${groupState}) and persists across reload`, async ({ page }) => {
            await awaitMainUI(page, server.baseURL);
            await ensureOaiDrawerOpen(page);

            await page.waitForFunction(() => {
                const list = document.getElementById('completion_prompt_manager_list');
                return list && list.querySelectorAll('li.completion_prompt_manager_prompt_draggable').length >= 3;
            }, null, { timeout: 15_000 });

            const seeded = await seedGroupWithContiguousPair(page, hiddenByParent);
            const sourceId = await pickUngroupedSource(page);

            const before = await page.evaluate((gid) => {
                const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
                const g = pm?.getPromptGroups().find(x => x.id === gid);
                return g ? [...g.identifiers] : null;
            }, seeded.groupId);
            expect(before).not.toContain(sourceId);
            expect(before?.length).toBe(2);

            await page.evaluate(async () => {
                const panel = document.getElementById('left-nav-panel');
                if (!panel || typeof panel.getAnimations !== 'function') return;
                await Promise.all(panel.getAnimations({ subtree: false }).map(animation => animation.finished.catch(() => {})));
            });

            const sourceRow = page.locator(
                `#completion_prompt_manager_list li[data-pm-identifier="${sourceId}"]`,
            ).first();
            const sourceHandle = sourceRow.locator('.prompt-manager-marker-handle').first();
            await expect(sourceHandle).toBeVisible();

            const lastMemberId = seeded.memberIds[seeded.memberIds.length - 1];
            const targetRow = page.locator(
                `#completion_prompt_manager_list li[data-pm-identifier="${lastMemberId}"]`,
            ).first();
            await expect.poll(() => targetRow.isVisible()).toBe(!hiddenByParent);

            await sourceHandle.evaluate((el) => {
                el.scrollIntoView({ block: 'center', inline: 'nearest' });
            });
            await page.waitForTimeout(50);
            await sourceHandle.hover();
            await page.waitForTimeout(30);

            const sourceBox = await sourceHandle.boundingBox();
            if (!sourceBox) throw new Error('missing bounding box for drag source');
            const startX = sourceBox.x + sourceBox.width / 2;
            const startY = sourceBox.y + sourceBox.height / 2;

            await page.mouse.move(startX, startY);
            await page.mouse.down();
            await page.waitForTimeout(200);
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
            const endX = targetBox.x + targetBox.width / 2;
            const endY = targetBox.y + targetBox.height - 12;
            const steps = 25;
            for (let i = 1; i <= steps; i++) {
                const t = i / steps;
                await page.mouse.move(startX + (endX - startX) * t, startY + (endY - startY) * t, { steps: 1 });
                await page.waitForTimeout(10);
            }
            await page.waitForTimeout(100);
            await page.mouse.up();
            await page.waitForTimeout(200);

            await expect.poll(async () => {
                return page.evaluate((gid) => {
                    const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
                    const g = pm?.getPromptGroups().find(x => x.id === gid);
                    return g ? [...g.identifiers] : null;
                }, seeded.groupId);
            }, { timeout: 10_000 }).toEqual(expect.arrayContaining([...seeded.memberIds, sourceId]));

            await expect.poll(async () => {
                return page.evaluate((sid) => {
                    const li = document.querySelector(`#completion_prompt_manager_list li[data-pm-identifier="${sid}"]`);
                    return li ? li.getAttribute('data-pm-group-id') : null;
                }, sourceId);
            }, { timeout: 5_000 }).toBe(seeded.groupId);
            await expect(sourceRow).toBeVisible();
            await expect(targetRow).toBeVisible();

            await page.evaluate(() => new Promise((resolvePromise, reject) => {
                const ctx = window.SillyTavern?.getContext?.();
                if (!ctx) return reject(new Error('no ST context'));
                const timer = setTimeout(() => reject(new Error('SETTINGS_UPDATED timeout')), 10_000);
                ctx.eventSource.once(ctx.eventTypes.SETTINGS_UPDATED, () => { clearTimeout(timer); resolvePromise(); });
                ctx.saveSettings();
            }));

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

test.describe('Prompt Manager custom list renderer compatibility', () => {
    test.use({ viewport: { width: 1280, height: 1400 } });

    const TEST_EXTENSION_DIR_NAME = 'custom-prompt-list-host';

    const TEST_EXTENSION_MANIFEST = {
        display_name: 'Custom Prompt List Host',
        loading_order: -1000,
        requires: [],
        optional: [],
        js: 'index.js',
        author: 'Luker E2E',
        version: '1.0.0',
        auto_update: false,
    };

    const TEST_EXTENSION_JS = `
import { promptManager } from '../../../openai.js';

const state = (globalThis.__customPromptListHostState = {
    renderCalls: 0,
    mountCount: 0,
    host: null,
    root: null,
    originalRenderListItems: null,
});

function renderCustomRows(list) {
    const order = promptManager.getPromptOrderForCharacter?.(promptManager.activeCharacter) ?? [];
    const prompts = Array.isArray(promptManager.serviceSettings?.prompts) ? promptManager.serviceSettings.prompts : [];
    const byId = new Map(prompts.filter(Boolean).map(p => [p.identifier, p]));
    list.replaceChildren();
    for (const entry of order) {
        const prompt = byId.get(entry?.identifier);
        if (!prompt?.identifier) continue;
        const li = document.createElement('li');
        li.className = 'completion_prompt_manager_prompt completion_prompt_manager_prompt_draggable custom-prompt-row';
        li.dataset.pmIdentifier = prompt.identifier;
        li.dataset.customRendered = '1';
        const name = document.createElement('span');
        name.className = 'completion_prompt_manager_prompt_name';
        name.textContent = prompt.name || prompt.identifier;
        li.append(name);
        list.append(li);
    }
}

function mountOrSyncCustomList() {
    if (!promptManager?.serviceSettings) return;
    if (state.host?.isConnected && state.root?.isConnected) {
        promptManager.listElement = state.root;
        renderCustomRows(state.root);
        return;
    }
    const existingList = document.getElementById('completion_prompt_manager_list');
    if (!(existingList instanceof HTMLElement)) return;
    const host = document.createElement('div');
    host.className = 'custom-prompt-list-host';
    const root = document.createElement('ul');
    root.id = 'completion_prompt_manager_list';
    root.className = 'text_pole custom-prompt-list';
    host.append(root);
    existingList.replaceWith(host);
    state.host = host;
    state.root = root;
    state.mountCount += 1;
    promptManager.listElement = root;
    renderCustomRows(root);
}

function installPatch() {
    if (!promptManager || typeof promptManager.renderPromptManagerListItems !== 'function') {
        setTimeout(installPatch, 50);
        return;
    }
    if (!state.originalRenderListItems) {
        state.originalRenderListItems = promptManager.renderPromptManagerListItems;
        promptManager.renderPromptManagerListItems = async function () {
            state.renderCalls += 1;
            mountOrSyncCustomList();
        };
    }
    mountOrSyncCustomList();
}

installPatch();
`;

    async function assertCustomHostMounted(page) {
        await expect.poll(() => page.evaluate(() => {
            const container = document.getElementById('completion_prompt_manager');
            const host = container?.querySelector('.custom-prompt-list-host');
            const list = host?.querySelector('#completion_prompt_manager_list.custom-prompt-list');
            const rows = list?.querySelectorAll('li.custom-prompt-row[data-custom-rendered="1"]').length ?? 0;
            return {
                hasHost: Boolean(host?.isConnected),
                hasCustomList: Boolean(list?.isConnected),
                hasCustomRows: rows > 0,
            };
        }), { timeout: 10_000 }).toEqual({
            hasHost: true,
            hasCustomList: true,
            hasCustomRows: true,
        });
    }

    test('keeps overridden renderPromptManagerListItems active across chat load, preset switch, reload with auto-load, and prompt save', async ({ page, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'preset',
            scenarioId: 'pm-custom-list-renderer',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: 'http://127.0.0.1:1/v1' });

        const extDir = path.join(server.dataRoot, 'default-user', 'extensions', TEST_EXTENSION_DIR_NAME);
        fs.mkdirSync(extDir, { recursive: true });
        fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(TEST_EXTENSION_MANIFEST, null, 4));
        fs.writeFileSync(path.join(extDir, 'index.js'), TEST_EXTENSION_JS);

        await awaitMainUI(page, server.baseURL);
        await ensureOaiDrawerOpen(page);
        await assertCustomHostMounted(page);

        await page.locator('#rightNavDrawerIcon').click();
        await page.locator('#rm_print_characters_block .character_select').first().click();
        await page.waitForFunction(() => Boolean(window.Luker?.getContext?.()?.characterId !== undefined), null, { timeout: 10_000 });

        await expect.poll(() => page.evaluate(() => globalThis.__customPromptListHostState?.renderCalls ?? 0), { timeout: 10_000 }).toBeGreaterThan(0);
        await assertCustomHostMounted(page);

        const callsBeforeSwitch = await page.evaluate(() => globalThis.__customPromptListHostState.renderCalls);
        await ensureOaiDrawerOpen(page);
        await savePresetAsViaButton(page, 'CustomListRoundtrip');
        await selectPresetByName(page, 'Default');
        await selectPresetByName(page, 'CustomListRoundtrip');
        await expect.poll(() => page.evaluate(() => globalThis.__customPromptListHostState.renderCalls), { timeout: 10_000 }).toBeGreaterThan(callsBeforeSwitch);
        await assertCustomHostMounted(page);

        const callsBeforeEditSave = await page.evaluate(() => globalThis.__customPromptListHostState.renderCalls);
        await page.evaluate(async () => {
            const { promptManager } = await import('/scripts/openai.js');
            const mainPrompt = promptManager.getPromptById('main');
            promptManager.loadPromptIntoEditForm(mainPrompt);
            promptManager.showPopup();
        });
        const promptTextarea = page.locator('#completion_prompt_manager_popup_entry_form_prompt');
        await expect(promptTextarea).toBeVisible();
        await promptTextarea.fill('Updated prompt body under custom list host.');
        await page.locator('#completion_prompt_manager_popup_entry_form_save').click();
        await expect.poll(() => page.evaluate(() => globalThis.__customPromptListHostState.renderCalls), { timeout: 10_000 }).toBeGreaterThan(callsBeforeEditSave);
        await assertCustomHostMounted(page);

        await openUserSettingsDrawer(page);
        await selectUserSettingsCategory(page, 'chat');
        const autoLoadCheckbox = page.locator('#auto-load-chat-checkbox');
        await expect(autoLoadCheckbox).toBeVisible();
        await autoLoadCheckbox.check();
        await page.evaluate(() => new Promise((resolvePromise, reject) => {
            const ctx = window.SillyTavern?.getContext?.();
            if (!ctx) return reject(new Error('missing context'));
            const timer = setTimeout(() => reject(new Error('SETTINGS_UPDATED timeout')), 10_000);
            ctx.eventSource.once(ctx.eventTypes.SETTINGS_UPDATED, () => { clearTimeout(timer); resolvePromise(); });
            ctx.saveSettings();
        }));

        await reloadAndAwait(page, server.baseURL);
        await ensureOaiDrawerOpen(page);
        await expect.poll(() => page.evaluate(() => globalThis.__customPromptListHostState?.renderCalls ?? 0), { timeout: 10_000 }).toBeGreaterThan(0);
        await assertCustomHostMounted(page);
    });
});

test.describe('Prompt Manager search-mode batch edit', () => {
    test.use({ viewport: { width: 1280, height: 1400 } });

    test('batch edit keeps search bar visible, selects only clicked matches, and prunes hidden selections when filter changes', async ({ page, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'preset',
            scenarioId: 'pm-search-batch-edit',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: 'http://127.0.0.1:1/v1' });

        await awaitMainUI(page, server.baseURL);
        await ensureOaiDrawerOpen(page);

        await page.waitForFunction(() => {
            const list = document.getElementById('completion_prompt_manager_list');
            return Boolean(list && list.querySelectorAll('li.completion_prompt_manager_prompt_draggable').length >= 10);
        }, null, { timeout: 15_000 });

        const initialOrder = await page.evaluate(() => {
            const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
            return pm.getPromptOrderForCharacter(pm.activeCharacter).map(entry => ({
                identifier: entry.identifier,
                enabled: Boolean(entry.enabled),
            }));
        });

        const searchInput = page.locator('#completion_prompt_manager_search');
        await searchInput.fill('World Info');

        await expect.poll(() => page.evaluate(() =>
            Array.from(document.querySelectorAll('#completion_prompt_manager_list li[data-pm-identifier]'))
                .map(el => el.getAttribute('data-pm-identifier')),
        ), { timeout: 5_000 }).toEqual(['worldInfoBefore', 'worldInfoAfter']);

        await page.locator('#completion_prompt_manager_group_btn').click();

        await expect(searchInput).toBeVisible();
        await expect(searchInput).toHaveValue('World Info');

        const beforeRow = page.locator('#completion_prompt_manager_list li.prompt-manager-group-editing[data-pm-identifier="worldInfoBefore"]');
        const afterRow = page.locator('#completion_prompt_manager_list li.prompt-manager-group-editing[data-pm-identifier="worldInfoAfter"]');
        await expect(beforeRow).toBeVisible();
        await expect(afterRow).toBeVisible();

        await beforeRow.click();
        await afterRow.click();

        await expect(page.locator('.prompt-manager-group-edit-selected-count')).toContainText('2');
        await expect(page.locator('.prompt-manager-group-create-btn')).toHaveCSS('pointer-events', 'none');

        await page.locator('.prompt-manager-group-toggle-btn').click();

        const expectedAfterFirstToggle = initialOrder.map(entry => (
            entry.identifier === 'worldInfoBefore' || entry.identifier === 'worldInfoAfter'
                ? { ...entry, enabled: false }
                : entry
        ));

        await expect.poll(() => page.evaluate(() => {
            const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
            return pm.getPromptOrderForCharacter(pm.activeCharacter).map(entry => ({
                identifier: entry.identifier,
                enabled: Boolean(entry.enabled),
            }));
        }), { timeout: 5_000 }).toEqual(expectedAfterFirstToggle);

        await searchInput.fill('Prompt');

        await expect.poll(() => page.evaluate(() =>
            Array.from(document.querySelectorAll('#completion_prompt_manager_list li[data-pm-identifier]'))
                .map(el => el.getAttribute('data-pm-identifier')),
        ), { timeout: 5_000 }).toEqual(['main', 'nsfw']);

        await expect(page.locator('.prompt-manager-group-edit-selected-count')).toHaveText('');

        await page.locator('#completion_prompt_manager_list li.prompt-manager-group-editing[data-pm-identifier="nsfw"]').click();
        await expect(page.locator('.prompt-manager-group-edit-selected-count')).toContainText('1');
        await page.locator('.prompt-manager-group-toggle-btn').click();

        const expectedAfterSecondToggle = expectedAfterFirstToggle.map(entry => (
            entry.identifier === 'nsfw'
                ? { ...entry, enabled: false }
                : entry
        ));

        await expect.poll(() => page.evaluate(() => {
            const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
            return pm.getPromptOrderForCharacter(pm.activeCharacter).map(entry => ({
                identifier: entry.identifier,
                enabled: Boolean(entry.enabled),
            }));
        }), { timeout: 5_000 }).toEqual(expectedAfterSecondToggle);
    });
});

test.describe.serial('Prompt Manager search-mode drag reorder', () => {
    test.use({ viewport: { width: 1280, height: 1400 } });

    let scope;
    let server;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'preset/pm-search-drag' });
        server = await startServer({
            scope,
            batchKey: 'preset',
            scenarioId: 'pm-search-drag',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: 'http://127.0.0.1:1/v1' });
    });

    test.afterAll(async () => {
        await scope?.dispose();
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

    async function waitForSettingsPersist(page, matchBody = null) {
        return page.waitForResponse((response) => {
            const pathname = new URL(response.url()).pathname;
            if ((pathname !== '/api/settings/save' && pathname !== '/api/settings/patch')
                || response.request().method() !== 'POST') {
                return false;
            }
            if (!matchBody) return true;
            return matchBody(response.request().postData() || '');
        }, { timeout: 15_000 });
    }

    async function dissolveAllPromptGroupsViaUI(page) {
        while (await page.locator('#completion_prompt_manager_list .prompt-manager-group .prompt-manager-group-ungroup').count() > 0) {
            const persist = waitForSettingsPersist(page, body => body.includes('prompt_groups'));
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
        const persist = waitForSettingsPersist(page, body => body.includes(name));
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

        const searchInput = page.locator('#completion_prompt_manager_search');
        await searchInput.fill('World Info');

        await expect.poll(() => page.evaluate(() =>
            Array.from(document.querySelectorAll('#completion_prompt_manager_list li[data-pm-identifier]'))
                .map(el => el.getAttribute('data-pm-identifier')),
        ), { timeout: 5_000 }).toEqual(['worldInfoBefore', 'worldInfoAfter']);

        const dragPersist = waitForSettingsPersist(page, body => body.includes('prompt_order'));
        await dragRowOntoTarget(page, 'worldInfoAfter', 'worldInfoBefore', 'top');
        expect((await dragPersist).ok()).toBe(true);

        await expect.poll(() => page.evaluate(() =>
            Array.from(document.querySelectorAll('#completion_prompt_manager_list li[data-pm-identifier]'))
                .map(el => el.getAttribute('data-pm-identifier')),
        ), { timeout: 5_000 }).toEqual(['worldInfoAfter', 'worldInfoBefore']);

        const expectedOrder = initialState.order.filter(e => e.identifier !== 'worldInfoAfter');
        const movedEntry = initialState.order.find(e => e.identifier === 'worldInfoAfter');
        expectedOrder.splice(expectedOrder.findIndex(e => e.identifier === 'worldInfoBefore'), 0, movedEntry);

        const afterDragState = await page.evaluate((targetHiddenGroupId) => {
            const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
            const order = pm.getPromptOrderForCharacter(pm.activeCharacter).map(entry => ({
                identifier: entry.identifier,
                enabled: Boolean(entry.enabled),
            }));
            const hiddenGroup = pm.getPromptGroups().find(g => g.id === targetHiddenGroupId) || null;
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

        const persistedGroup = await page.evaluate((targetHiddenGroupId) => {
            const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
            const g = pm?.getPromptGroups().find(x => x.id === targetHiddenGroupId);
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

        await dragRowOntoTarget(page, 'main', 'nsfw', 'bottom');

        await expect.poll(() => page.evaluate(() =>
            Array.from(document.querySelectorAll('#completion_prompt_manager_list li[data-pm-identifier]'))
                .map(el => el.getAttribute('data-pm-identifier')),
        ), { timeout: 5_000 }).toEqual(['nsfw', 'main']);

        const expectedOrder = seeded.order.filter(e => e.identifier !== 'main');
        const movedEntry = seeded.order.find(e => e.identifier === 'main');
        expectedOrder.splice(expectedOrder.findIndex(e => e.identifier === 'nsfw') + 1, 0, movedEntry);

        const afterState = await page.evaluate(({ targetId, untouchedId }) => {
            const pm = window.SillyTavern?.getContext?.().openai?.promptManager;
            const order = pm.getPromptOrderForCharacter(pm.activeCharacter).map(entry => ({
                identifier: entry.identifier,
                enabled: Boolean(entry.enabled),
            }));
            const targetGroup = pm.getPromptGroups().find(g => g.id === targetId) || null;
            const untouchedGroup = pm.getPromptGroups().find(g => g.id === untouchedId) || null;
            return {
                order,
                targetIdentifiers: targetGroup ? [...targetGroup.identifiers] : null,
                untouched: untouchedGroup ? {
                    collapsed: Boolean(untouchedGroup.collapsed),
                    identifiers: [...untouchedGroup.identifiers],
                } : null,
            };
        }, { targetId: seeded.targetGroupId, untouchedId: seeded.untouchedGroupId });

        expect(afterState.order).toEqual(expectedOrder);
        expect(afterState.targetIdentifiers).toEqual(['nsfw', 'main', seeded.siblingAfterNsfw]);
        expect(afterState.untouched).toEqual({
            collapsed: true,
            identifiers: ['charDescription', 'charPersonality'],
        });

        await searchInput.fill('');
        await expect.poll(() => page.evaluate(() =>
            Array.from(document.querySelectorAll('#completion_prompt_manager_list li[data-pm-identifier]'))
                .map(el => el.getAttribute('data-pm-identifier')),
        ), { timeout: 5_000 }).toEqual(expectedOrder.map(e => e.identifier));
    });
});
