// Real-UI helpers for the unified Workbench (.wbench) shell, embedded Memory
// Lens (.mlens), embedded Orchestra Lens (.olens.ol-lens), and the shared
// floating Run Dock (.rpdock.rp-dock).
//
// Every helper drives genuine DOM events (clicks, fills, selectOption, keys) —
// never calling Luker.* internals or mutating extensionSettings directly.

import { expect } from '@playwright/test';
import { closeAnyOpenTopSettingsDrawer, selectLukerOption } from './page.js';

const TAB_LABELS = {
    simple: /^(Simple Home|Quick Setup|快速配置|奶人版主页|簡易主頁|极简主页|極簡主頁)$/i,
    home: /^(Overview|总览|總覽)$/i,
    overview: /^(Overview|总览|總覽)$/i,
    ask: /^(AI Assistant|AI 助手|AI 问问|AI 問問|Q&A|问问|問問)$/i,
    hist: /^(Change history|改动记录|改動記錄)$/i,
    history: /^(Change history|改动记录|改動記錄)$/i,
    api: /^(API & Presets|API 与预设|API 與預設|API 设置|API 設定)$/i,
    plugins: /^(Extensions|扩展设置|擴充功能設定|扩展|擴充功能|擴充套件)$/i,
    settings: /^(Settings|设置|設定)$/i,
    'ws:memory': /^(Memory graph|记忆图|記憶圖)$/i,
    memory: /^(Memory graph|记忆图|記憶圖)$/i,
    'ws:orch': /^(Orchestration|编排|編排)$/i,
    orch: /^(Orchestration|编排|編排)$/i,
    'ws:sd': /^(Image Generation|图像生成|圖像生成|画室|畫室)$/i,
    sd: /^(Image Generation|图像生成|圖像生成|画室|畫室)$/i,
};

const WORKSPACE_SETTINGS_IDS = {
    'ws:memory': 'memory-graph',
    memory: 'memory-graph',
    'ws:orch': 'orchestrator',
    orch: 'orchestrator',
    'ws:sd': 'stable-diffusion',
    sd: 'stable-diffusion',
};

const MG_VIEW_MATCHERS = {
    graph: /^(Graph|图谱|圖譜)$/i,
    timeline: /^(Timeline|时间线|時間線)$/i,
    table: /^(Data table|数据表|資料表)$/i,
    schema: /^(Memory structure|记忆结构|記憶結構)$/i,
    settings: /^(Settings|设置|設定)$/i,
};

const ORCH_VIEW_MATCHERS = {
    flow: /^(Flow|流程)$/i,
    run: /^(Run|运行|執行)$/i,
    history: /^(History|历史|歷史)$/i,
    stats: /^(Stats|统计|統計)$/i,
    setup: /^(Setup|准备阶段|準備階段|配置)$/i,
    settings: /^(Settings|设置|設定)$/i,
    notes: /^(Notes|笔记|筆記)$/i,
};

const ORCH_MODE_MATCHERS = {
    spec: /^(Pipeline|流水线|流水線)$/i,
    single: /^(Single assistant|单助手|單助手)$/i,
    agenda: /^(Dispatch|调度|調度)$/i,
    loop: /^(Research loop|循环|循環|循环研究|循環研究)$/i,
    director: /^(Director team|导演|導演|导演团队|導演團隊)$/i,
};

export function workbenchLayer(page) {
    return page.locator('.wbench').first();
}

export function workbenchWindow(page) {
    return page.locator('.wbench .wb-win').first();
}

/**
 * Set a native `<input type="checkbox">` or ARIA switch/checkbox (`aria-checked`)
 * to `desired` via a real click only when needed.
 */
export async function setToggleState(locator, desired) {
    const target = locator.first();
    await expect(target).toBeVisible({ timeout: 10_000 });
    const want = Boolean(desired);
    const isNative = await target.evaluate((el) => el.tagName === 'INPUT' && el.type === 'checkbox');
    if (isNative) {
        const cur = await target.isChecked();
        if (cur !== want) await target.click();
        await expect.poll(() => target.isChecked(), { timeout: 5_000 }).toBe(want);
        return;
    }
    const cur = (await target.getAttribute('aria-checked')) === 'true';
    if (cur !== want) await target.click();
    await expect(target).toHaveAttribute('aria-checked', String(want), { timeout: 5_000 });
}

/**
 * Click an item inside Luker's `#extensionsMenu` wand menu, opening `#extensionsMenuButton` first if needed.
 */
export async function clickWandMenuItem(page, itemSelector) {
    await closeAnyOpenTopSettingsDrawer(page).catch(() => {});
    const item = page.locator(itemSelector).first();
    if (!(await item.isVisible().catch(() => false))) {
        const wandBtn = page.locator('#extensionsMenuButton').first();
        await expect(wandBtn).toBeVisible({ timeout: 10_000 });
        await wandBtn.click();
    }
    await expect(item).toBeVisible({ timeout: 10_000 });
    await item.click();
}

/**
 * Switch Workbench between `'simple'` and `'advanced'` mode via the titlebar
 * `.wb-mode-seg` toggle buttons.
 */
export async function ensureWorkbenchUiMode(page, mode = 'advanced', { timeoutMs = 15_000 } = {}) {
    const want = mode === 'simple' ? 'simple' : 'advanced';
    const win = workbenchWindow(page);
    if (!(await win.isVisible().catch(() => false))) {
        await openWorkbench(page, { timeoutMs });
    }
    const layer = workbenchLayer(page);
    if ((await layer.getAttribute('data-ui-mode')) === want) {
        return win;
    }
    const modeBtns = win.locator('.wb-titlebar .wb-mode-seg .wb-mode-btn');
    const targetBtn = want === 'simple' ? modeBtns.nth(0) : modeBtns.nth(1);
    await targetBtn.waitFor({ state: 'visible', timeout: timeoutMs });
    await targetBtn.click();
    await expect(layer).toHaveAttribute('data-ui-mode', want, { timeout: timeoutMs });
    return win;
}

/**
 * If Workbench is currently in focused chrome (left rail hidden), click the
 * titlebar "Expand workbench" button so the full left rail becomes visible.
 */
export async function ensureWorkbenchExpandedChrome(page, { timeoutMs = 10_000 } = {}) {
    const win = workbenchWindow(page);
    const rail = win.locator('.wb-rail').first();
    if (await rail.isVisible().catch(() => false)) {
        return win;
    }
    await ensureWorkbenchUiMode(page, 'advanced', { timeoutMs });
    if (await rail.isVisible().catch(() => false)) {
        return win;
    }
    const expandBtn = win.locator('.wb-titlebar .wb-focused-acts button.wb-focused-btn').last();
    if (await expandBtn.isVisible().catch(() => false)) {
        // A top-center host toast (e.g. "World/Lorebook imported") can sit directly over
        // `.wb-titlebar`. Close visible toasts via their close button (or front card) so
        // we never click a peeking behind-card and pin the expanded toast deck open.
        for (let attempt = 0; attempt < 20; attempt++) {
            const closeBtn = page.locator('#toast-container .toast:visible .toast-close-button:visible').first();
            if (await closeBtn.isVisible().catch(() => false)) {
                await closeBtn.click({ timeout: 2_000 }).catch(() => {});
                continue;
            }
            const frontToast = page.locator('#toast-container .toast[data-stack-index="0"]:visible').first();
            if (await frontToast.isVisible().catch(() => false)) {
                await frontToast.click({ timeout: 2_000 }).catch(() => {});
                continue;
            }
            break;
        }
        await expandBtn.click();
    }
    await rail.waitFor({ state: 'visible', timeout: timeoutMs });
    return win;
}

/**
 * Open the unified Workbench window via the topbar icon (default entryMode),
 * floating pill, wand menu item, Alt+W shortcut, or native AI toolbar buttons.
 */
export async function openWorkbench(page, { via = 'auto', mode = null, timeoutMs = 15_000 } = {}) {
    const win = workbenchWindow(page);
    if (await win.isVisible().catch(() => false)) {
        if (mode === 'simple' || mode === 'advanced') {
            await ensureWorkbenchUiMode(page, mode, { timeoutMs });
        }
        return win;
    }

    if (via === 'topbar') {
        const topBtn = page.locator('#workbench_topbar_drawer').first();
        await topBtn.waitFor({ state: 'visible', timeout: timeoutMs });
        await topBtn.click();
    } else if (via === 'pill') {
        const pill = page.locator('.wbench > button.wb-pill').first();
        await pill.waitFor({ state: 'visible', timeout: timeoutMs });
        await pill.click();
    } else if (via === 'wand') {
        await clickWandMenuItem(page, '#luker_workbench_wand_item');
    } else if (via === 'hotkey' || via === 'shortcut') {
        await page.keyboard.press('Alt+w');
    } else if (via === 'preset-ai-button') {
        const btn = page.locator('#workbench_preset_ai_btn').first();
        await btn.scrollIntoViewIfNeeded();
        await expect(btn).toBeVisible({ timeout: timeoutMs });
        await btn.click();
    } else if (via === 'card-ai-button') {
        const btn = page.locator('#workbench_card_ai_btn').first();
        await btn.scrollIntoViewIfNeeded();
        await expect(btn).toBeVisible({ timeout: timeoutMs });
        await btn.click();
    } else if (via === 'world-ai-button') {
        const btn = page.locator('#workbench_world_ai_btn').first();
        await btn.scrollIntoViewIfNeeded();
        await expect(btn).toBeVisible({ timeout: timeoutMs });
        await btn.click();
    } else {
        const topBtn = page.locator('#workbench_topbar_drawer').first();
        const pill = page.locator('.wbench > button.wb-pill').first();
        if (await topBtn.isVisible().catch(() => false)) {
            await topBtn.click();
        } else if (await pill.isVisible().catch(() => false)) {
            await pill.click();
        } else {
            // Wait briefly in case extension activation is finishing, then fall back to wand menu.
            const quickEntry = page.locator('#workbench_topbar_drawer, .wbench > button.wb-pill').first();
            const found = await quickEntry.waitFor({ state: 'visible', timeout: Math.min(3_000, timeoutMs) })
                .then(() => true)
                .catch(() => false);
            if (found) {
                await quickEntry.click();
            } else {
                await clickWandMenuItem(page, '#luker_workbench_wand_item');
            }
        }
    }

    await win.waitFor({ state: 'visible', timeout: timeoutMs });
    if (mode === 'simple' || mode === 'advanced') {
        await ensureWorkbenchUiMode(page, mode, { timeoutMs });
    }
    return win;
}

/**
 * Switch Workbench's quick entry style (`'topbar'`, `'pill'`, `'menu'`) via Settings.
 */
export async function setWorkbenchEntryMode(page, entryMode, { timeoutMs = 15_000 } = {}) {
    const win = await switchWorkbenchTab(page, 'settings', { timeoutMs });
    const sel = win.locator('.wb-setrow select').filter({
        has: page.locator(`option[value="${entryMode}"]`),
    }).first();
    await expect(sel).toBeVisible({ timeout: timeoutMs });
    await sel.selectOption(entryMode);
    await expect(sel).toHaveValue(entryMode);
}

/**
 * Fold the Workbench window back to its collapsed state.
 */
export async function closeWorkbench(page, { via = 'button', timeoutMs = 10_000 } = {}) {
    const win = workbenchWindow(page);
    if (!(await win.isVisible().catch(() => false))) return;
    const alreadyCollapsed = await workbenchLayer(page)
        .evaluate((el) => el.dataset.collapsed === 'true')
        .catch(() => false);
    if (!alreadyCollapsed) {
        if (via === 'shortcut' || via === 'hotkey') {
            await page.keyboard.press('Alt+w');
        } else {
            await win.locator('.wb-titlebar .is-close').first().click();
        }
    }
    await win.waitFor({ state: 'hidden', timeout: timeoutMs });
}

/**
 * Click a left-rail tab inside Workbench (`simple`, `home`, `ask`, `ai`, `hist`,
 * `api`, `plugins`, `settings`, `ws:memory`/`memory`, `ws:orch`/`orch`, `ws:sd`/`sd`).
 * Automatically switches Workbench to `'advanced'` mode (and expands focused chrome)
 * when navigating to an advanced rail tab. For disabled extension workspaces
 * (`ws:memory` / `ws:orch`), opens the workspace via its Extension settings link
 * without changing its enabled state.
 */
export async function switchWorkbenchTab(page, tabId, { timeoutMs = 15_000 } = {}) {
    const win = await openWorkbench(page, { timeoutMs });
    const key = String(tabId || '').trim().toLowerCase();
    if (key === 'simple') {
        await ensureWorkbenchUiMode(page, 'simple', { timeoutMs });
        return win;
    }
    const pattern = TAB_LABELS[key] || TAB_LABELS[tabId];
    if (!pattern) throw new Error(`unknown workbench tab: ${tabId}`);

    await ensureWorkbenchUiMode(page, 'advanced', { timeoutMs });
    await ensureWorkbenchExpandedChrome(page, { timeoutMs });

    const tab = win.locator('.wb-rail .wb-tab').filter({
        has: page.locator('.wb-tab-label', { hasText: pattern }),
    }).first();

    const wsSettingsId = WORKSPACE_SETTINGS_IDS[key];
    if (wsSettingsId && (await tab.count()) === 0) {
        const card = await openExtensionSettingsCard(page, wsSettingsId, { timeoutMs });
        const openLinkBtn = card.locator('.lss-links button').first();
        await expect(openLinkBtn).toBeVisible({ timeout: timeoutMs });
        await openLinkBtn.click();
    } else {
        await tab.waitFor({ state: 'visible', timeout: timeoutMs });
        if ((await tab.getAttribute('aria-selected')) !== 'true') {
            await tab.click();
        }
        await page.waitForFunction(
            ({ source, flags }) => {
                const tabs = Array.from(document.querySelectorAll('.wbench .wb-rail .wb-tab'));
                const re = new RegExp(source, flags);
                return tabs.some((el) => {
                    const label = (el.querySelector('.wb-tab-label')?.textContent || el.textContent || '').trim();
                    return re.test(label) && el.getAttribute('aria-selected') === 'true';
                });
            },
            { source: pattern.source, flags: pattern.flags },
            { timeout: timeoutMs },
        );
    }

    if (key === 'ws:memory' || key === 'memory') {
        await win.locator('.mlens').first().waitFor({ state: 'visible', timeout: timeoutMs });
    } else if (key === 'ws:orch' || key === 'orch') {
        await win.locator('.olens').first().waitFor({ state: 'visible', timeout: timeoutMs });
    } else if (key === 'ws:sd' || key === 'sd') {
        await win.locator('.sdlens').first().waitFor({ state: 'visible', timeout: timeoutMs });
    }
    return win;
}

export async function selectWorkbenchTab(page, tabId, opts = {}) {
    return switchWorkbenchTab(page, tabId, opts);
}

/**
 * Open Workbench -> Extensions (`plugins` tab) and expand the settings-schema
 * card for `settingsId` (e.g. `'tts'`, `'stable-diffusion'`, `'search-tools'`,
 * `'card-app'`, `'memory-graph'`, `'orchestrator'`).
 */
export async function openExtensionSettingsCard(page, settingsId, { timeoutMs = 15_000 } = {}) {
    const win = await switchWorkbenchTab(page, 'plugins', { timeoutMs });
    const card = win.locator(`details.wb-ps-card[data-settings-id="${settingsId}"]`).first();
    await card.waitFor({ state: 'visible', timeout: timeoutMs });
    if ((await card.getAttribute('open')) === null) {
        await card.locator('> summary.wb-ps-head').click();
    }
    await card.locator('.wb-ps-body .lss-root').first().waitFor({ state: 'visible', timeout: timeoutMs });
    return card;
}

/**
 * Ensure a collapsible `.lss-group[data-group-id="<groupId>"]` inside a
 * Workbench settings-schema card is expanded.
 */
export async function ensureSettingsGroupOpen(card, groupId, { timeoutMs = 10_000 } = {}) {
    const group = card.locator(`.lss-group[data-group-id="${groupId}"]`).first();
    await group.waitFor({ state: 'visible', timeout: timeoutMs });
    const isDetails = await group.evaluate((el) => el.tagName === 'DETAILS');
    if (isDetails && (await group.getAttribute('open')) === null) {
        await group.locator('> summary.lss-group-head').click();
        await expect(group).toHaveAttribute('open', '', { timeout: timeoutMs });
    }
    return group;
}

/**
 * Locate the master toggle switch (`button[role="switch"]`) inside a
 * Workbench settings-schema card.
 */
export function getExtensionSettingMasterSwitch(card) {
    return card.locator('.lss-master button[role="switch"]').first();
}

/**
 * Set the master switch of a Workbench settings-schema card to `desired`.
 */
export async function setExtensionSettingMaster(card, desired) {
    const sw = getExtensionSettingMasterSwitch(card);
    await setToggleState(sw, desired);
    return sw;
}

/**
 * Locate `.lss-field[data-field-key="<fieldKey>"]` inside a settings-schema
 * card, automatically expanding its enclosing collapsible group if needed.
 */
export async function getExtensionSettingField(card, fieldKey, { groupId = null, timeoutMs = 10_000 } = {}) {
    if (groupId) {
        await ensureSettingsGroupOpen(card, groupId, { timeoutMs });
    }
    const field = card.locator(`.lss-field[data-field-key="${fieldKey}"]`).first();
    await field.waitFor({ state: 'attached', timeout: timeoutMs });
    const collapsedGroups = field.locator('xpath=ancestor::details[contains(concat(" ", normalize-space(@class), " "), " lss-group ") and not(@open)]');
    for (const grp of await collapsedGroups.all()) {
        await grp.locator('> summary.lss-group-head').click();
        await expect(grp).toHaveAttribute('open', '', { timeout: timeoutMs });
    }
    await field.waitFor({ state: 'visible', timeout: timeoutMs });
    return field;
}

/**
 * Drive a settings-schema field inside a Workbench extension settings card via
 * genuine DOM events (switch click, selectOption, fill + Tab, or segment click).
 */
export async function setExtensionSettingField(card, fieldKey, value, { groupId = null, timeoutMs = 10_000 } = {}) {
    const field = await getExtensionSettingField(card, fieldKey, { groupId, timeoutMs });
    const cls = (await field.getAttribute('class')) || '';
    if (/\blss-type-toggle\b/.test(cls)) {
        const sw = field.locator('button[role="switch"]').first();
        await setToggleState(sw, Boolean(value));
        return sw;
    }
    if (/\blss-type-(select|preset-ref|connection-profile)\b/.test(cls)) {
        const sel = field.locator('select').first();
        await expect(sel).toBeVisible({ timeout: timeoutMs });
        if (value && typeof value === 'object') {
            await sel.selectOption(value);
        } else {
            await sel.selectOption(String(value ?? ''));
        }
        return sel;
    }
    if (/\blss-type-(number|slider)\b/.test(cls)) {
        const num = field.locator('input[type="number"]').first();
        await expect(num).toBeVisible({ timeout: timeoutMs });
        await num.fill(String(value));
        await num.press('Tab');
        return num;
    }
    if (/\blss-type-(text|textarea)\b/.test(cls)) {
        const input = field.locator('input, textarea').first();
        await expect(input).toBeVisible({ timeout: timeoutMs });
        await input.fill(String(value ?? ''));
        await input.press('Tab');
        return input;
    }
    if (/\blss-type-segment\b/.test(cls)) {
        const btn = field.locator('.lw-seg-btn').filter({ hasText: value instanceof RegExp ? value : new RegExp(`^${String(value)}$`, 'i') }).first();
        await expect(btn).toBeVisible({ timeout: timeoutMs });
        if ((await btn.getAttribute('aria-pressed')) !== 'true') {
            await btn.click();
        }
        return btn;
    }
    throw new Error(`Unsupported settings-schema field type for key "${fieldKey}": ${cls}`);
}

/**
 * Click a footer link button (`.lss-links button`) inside a settings-schema card.
 */
export async function clickExtensionSettingLink(card, labelPattern, { timeoutMs = 10_000 } = {}) {
    const btn = card.locator('.lss-links button').filter({ hasText: labelPattern }).first();
    await btn.scrollIntoViewIfNeeded();
    await expect(btn).toBeVisible({ timeout: timeoutMs });
    await btn.click();
    return btn;
}

/**
 * Click an action button field inside a settings-schema card.
 */
export async function clickExtensionSettingButton(card, labelPattern, { groupId = null, timeoutMs = 10_000 } = {}) {
    if (groupId) {
        await ensureSettingsGroupOpen(card, groupId, { timeoutMs });
    }
    const btn = card.locator('.lss-type-button button, .lss-custom button').filter({ hasText: labelPattern }).first();
    await btn.scrollIntoViewIfNeeded();
    await expect(btn).toBeVisible({ timeout: timeoutMs });
    await btn.click();
    return btn;
}

/**
 * Open CardApp Studio through CardApp's Workbench settings card
 * and fold Workbench so the Studio workspace is unobstructed.
 */
export async function openCardAppStudio(page, { timeoutMs = 20_000 } = {}) {
    const cardAppCard = await openExtensionSettingsCard(page, 'card-app', { timeoutMs });
    await clickExtensionSettingLink(cardAppCard, /CardApp Studio/i, { timeoutMs });
    await page.locator('[data-studio-input], [data-studio-code]').first().waitFor({ state: 'visible', timeout: timeoutMs });
    await closeWorkbench(page);
}

/**
 * Switch to unified Workbench AI Assistant (Ask), send a prompt, and wait for the turn to settle.
 */
export async function sendAskPrompt(page, question, { timeoutMs = 60_000, waitForSettle = true, switchTab = true } = {}) {
    if (switchTab) {
        await switchWorkbenchTab(page, 'ask', { timeoutMs });
    }
    const win = workbenchWindow(page);
    const input = win.locator('.wb-chat .wb-input').first();
    await input.waitFor({ state: 'visible', timeout: 10_000 });
    await input.fill(question);
    const sendBtn = win.locator('.wb-chat .wb-send').first();
    await expect(sendBtn).toBeEnabled({ timeout: 10_000 });
    await sendBtn.click();
    if (waitForSettle) {
        await page.waitForFunction(
            () => {
                const btn = document.querySelector('.wbench .wb-chat .wb-send');
                const live = document.querySelector('.wbench .wb-reads.is-live');
                return Boolean(btn) && !btn.disabled && !live;
            },
            null,
            { timeout: timeoutMs },
        );
    }
}

/**
 * Click the Undo button on the latest non-undone inline Unified Diff card in Workbench AI Assistant.
 */
export async function undoLatestAskDiffCard(page, { timeoutMs = 20_000 } = {}) {
    const win = workbenchWindow(page);
    const activeCards = win.locator('.wb-diff-card:not(.is-undone)');
    const card = activeCards.last();
    await expect(card).toBeVisible({ timeout: timeoutMs });
    const undoneBefore = await win.locator('.wb-diff-card.is-undone').count();
    const undoBtn = card.locator('.wb-diff-undo-btn').first();
    await expect(undoBtn).toBeVisible({ timeout: 10_000 });
    await undoBtn.click();
    await expect(win.locator('.wb-diff-card.is-undone')).toHaveCount(undoneBefore + 1, { timeout: timeoutMs });
    return win.locator('.wb-diff-card.is-undone').last();
}

/**
 * Pick an earlier Workbench AI Assistant session from the header's "Earlier chats"
 * luker-select dropdown (`index = 0` selects the most recent saved session).
 */
export async function selectEarlierAskSession(page, { index = 0, timeoutMs = 15_000 } = {}) {
    const win = workbenchWindow(page);
    const histWrapper = win.locator('.wb-chat-hist').first();
    await expect(histWrapper).toBeVisible({ timeout: timeoutMs });
    const nativeSelect = histWrapper.locator('select').first();
    const targetOptIdx = index + 1;
    await expect.poll(() => nativeSelect.locator('option').count(), { timeout: timeoutMs }).toBeGreaterThan(targetOptIdx);
    const sessionId = await nativeSelect.locator('option').nth(targetOptIdx).getAttribute('value');
    await selectLukerOption(page, histWrapper, { value: String(sessionId) }, { timeoutMs });
    return String(sessionId);
}

/**
 * Delete the currently active Workbench AI Assistant conversation via the header trash icon + confirmation dialog.
 */
export async function deleteCurrentAskSession(page, { timeoutMs = 15_000 } = {}) {
    const win = workbenchWindow(page);
    const delBtn = win.locator('.wb-chat-del').first();
    await expect(delBtn).toBeVisible({ timeout: timeoutMs });
    await delBtn.click();
    const dlg = page.getByRole('alertdialog').last();
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    const okBtn = dlg.getByRole('button', { name: /^(Delete|Confirm|删除|刪除|确认|確認)$/i }).first();
    await okBtn.click();
    await expect(dlg).toBeHidden({ timeout: timeoutMs });
}

/**
 * Switch to Change history and optionally select a filter chip.
 */
export async function openChangeHistory(page, { filter = '', timeoutMs = 15_000 } = {}) {
    await switchWorkbenchTab(page, 'hist', { timeoutMs });
    const win = workbenchWindow(page);
    if (filter) {
        const chip = win.locator('.wb-filters .wb-chip').filter({ hasText: filter }).first();
        await chip.waitFor({ state: 'visible', timeout: timeoutMs });
        await chip.click();
    }
    return win;
}

/**
 * Click Undo on the topmost non-undone Change history entry.
 */
export async function undoLatestHistoryEntry(page, { timeoutMs = 15_000 } = {}) {
    const win = workbenchWindow(page);
    const beforeUndone = await win.locator('.wb-hist-item.is-undone').count();
    const item = win.locator('.wb-hist-item:not(.is-undone)').first();
    await item.waitFor({ state: 'visible', timeout: timeoutMs });
    const undoBtn = item.locator('button').filter({ hasText: /^(Undo|撤销|撤銷|復原)$/i }).first();
    await undoBtn.waitFor({ state: 'visible', timeout: timeoutMs });
    await undoBtn.click();
    await page.waitForFunction(
        (prev) => document.querySelectorAll('.wbench .wb-hist-item.is-undone').length > prev,
        beforeUndone,
        { timeout: timeoutMs },
    );
}

/**
 * Open the embedded Memory Lens workspace inside Workbench and optionally select a topbar view.
 */
export async function openMemoryWorkspace(page, view) {
    const win = await switchWorkbenchTab(page, 'memory');
    const lens = win.locator('.mlens').first();
    await expect(lens).toBeVisible({ timeout: 15_000 });

    const resolvedView = typeof view === 'object' ? (view?.subview || view?.view || '') : view;
    if (resolvedView) {
        const matcher = MG_VIEW_MATCHERS[resolvedView];
        if (!matcher) throw new Error(`Unknown Memory Lens view: ${resolvedView}`);
        const btn = lens.locator('.ml-viewswitch .lw-seg-btn').filter({ hasText: matcher }).first();
        await expect(btn).toBeVisible({ timeout: 10_000 });
        if ((await btn.getAttribute('aria-pressed')) !== 'true') {
            await btn.click();
        }
    }
    return lens;
}

/**
 * Open the embedded Orchestra Lens workspace inside Workbench and optionally select a topbar view.
 */
export async function openOrchWorkspace(page, view) {
    const win = await switchWorkbenchTab(page, 'orch');
    const lens = win.locator('.olens.ol-lens, .olens').first();
    await expect(lens).toBeVisible({ timeout: 15_000 });

    const resolvedView = typeof view === 'object' ? (view?.subview || view?.view || '') : view;
    if (resolvedView) {
        const matcher = ORCH_VIEW_MATCHERS[resolvedView];
        if (!matcher) throw new Error(`Unknown Orchestra Lens view: ${resolvedView}`);
        const btn = lens.locator('.ol-viewswitch .lw-seg-btn').filter({ hasText: matcher }).first();
        await expect(btn).toBeVisible({ timeout: 10_000 });
        if ((await btn.getAttribute('aria-pressed')) !== 'true') {
            await btn.click();
        }
    }
    return lens;
}

/**
 * Toggle the topbar Orchestrator enable switch inside Orchestra Lens.
 */
export async function setOrchEnabled(page, desired) {
    const lens = await openOrchWorkspace(page);
    const sw = lens.locator('.ol-enable button[role="switch"]:visible').first();
    await setToggleState(sw, desired);
    return sw;
}

/**
 * Switch the Orchestrator execution mode inside Orchestra Lens topbar (`.ol-modebtn` -> `[role="menuitemradio"]`).
 */
export async function setOrchMode(page, mode) {
    const matcher = ORCH_MODE_MATCHERS[mode];
    if (!matcher) throw new Error(`Unknown Orchestrator mode: ${mode}`);
    const lens = await openOrchWorkspace(page);
    await closeOrchInspectorSheet(lens);
    const modeBtn = lens.locator('.ol-modebtn:visible').first();
    await expect(modeBtn).toBeVisible({ timeout: 10_000 });
    await modeBtn.click();

    const menuItem = lens.locator('.ol-menu:visible [role="menuitemradio"]').filter({
        has: page.locator('.ol-menu-title', { hasText: matcher }),
    }).first();
    await expect(menuItem).toBeVisible({ timeout: 10_000 });
    await menuItem.click();
    await expect(modeBtn.locator('.ol-modebtn-value')).toHaveText(matcher);
}

export async function closeOrchInspectorSheet(lens) {
    if (!/\bsheet-open\b/.test(await lens.getAttribute('class'))) return;
    await lens.locator('aside.ol-inspector').getByRole('button', { name: /^(Close|关闭|關閉)$/ }).click();
    await expect(lens).not.toHaveClass(/\bsheet-open\b/);
}

/**
 * Select an orchestration preset in Orchestra Lens Setup view (`.ol-setup-bar select.ol-select`).
 */
export async function selectOrchPreset(page, nameOrId, opts = {}) {
    const lens = await openOrchWorkspace(page, 'setup');
    const select = lens.locator('.ol-setup-bar select.ol-select').first();
    await expect(select).toBeVisible({ timeout: 10_000 });

    let optionValue;
    await expect.poll(async () => (optionValue = await select.evaluate((sel, arg) => {
        const options = Array.from(sel.options);
        const match = options.find((o) => {
            const sep = o.value.indexOf(':');
            const optScope = sep >= 0 ? o.value.slice(0, sep) : 'global';
            const optId = sep >= 0 ? o.value.slice(sep + 1) : o.value;
            if (arg.scope && optScope !== arg.scope) return false;
            return o.value === arg.target
                || optId === arg.target
                || o.textContent.trim() === arg.target
                || o.textContent.includes(arg.target);
        });
        return match ? match.value : null;
    }, { target: nameOrId, scope: opts.scope || null })), { message: `Orchestrator preset option not found: ${nameOrId}` }).not.toBeNull();
    await select.selectOption(optionValue);
}

/**
 * Save any pending draft inside Orchestra Lens Setup/Flow view via `.ol-savebar`.
 */
export async function saveOrchDraftIfVisible(page) {
    const lens = page.locator('.wbench .olens').first();
    await closeOrchInspectorSheet(lens);
    const saveBar = lens.locator('.ol-savebar').first();
    if (await saveBar.isVisible()) {
        const saveBtn = saveBar.locator('button').filter({ hasText: /^(Save|保存|儲存)$/i }).first();
        await saveBtn.click();
        await expect(saveBar).toBeHidden({ timeout: 10_000 });
    }
}

/**
 * Locate the shared floating Run Dock (`.rpdock.rp-dock`). Optionally open it
 * via its pill (`.rpdock.rp-dock-pill`) or wand menu item (`#orchestra_lens_dock_item`).
 */
export async function getRunDock(page, opts = {}) {
    const dock = page.locator('.rpdock.rp-dock').first();
    if (opts.openIfCollapsed && !(await dock.isVisible().catch(() => false))) {
        const pill = page.locator('.rpdock.rp-dock-pill .rp-dock-pill-main, .rpdock.rp-dock-pill').first();
        if (await pill.isVisible().catch(() => false)) {
            await pill.click();
        } else {
            await clickWandMenuItem(page, '#orchestra_lens_dock_item');
        }
    }
    return dock;
}

/**
 * Wait for the topmost open Simulation Review dialog (`dialog.popup[open]` hosting `.luker-sim-review`),
 * returning a locator pinned to that specific dialog's `data-id` so closing it never races with a
 * subsequent Simulation Review popup opening immediately afterward.
 */
export async function waitForSimulationReview(page, { titlePattern = null, timeoutMs = 60_000 } = {}) {
    const candidate = page.locator('dialog.popup[open]:not([closing]):has(.luker-sim-review)').last();
    await expect(candidate).toBeVisible({ timeout: timeoutMs });
    if (titlePattern) {
        await expect(candidate.locator('.luker-sim-review-title')).toHaveText(titlePattern, { timeout: timeoutMs });
    }
    const dialogId = await candidate.getAttribute('data-id');
    return dialogId
        ? page.locator(`dialog.popup[data-id="${dialogId}"]`).first()
        : candidate;
}

/**
 * Enable Annotation mode in Simulation Review, drag-select a visible text snippet
 * via real mouse events (using read-only DOM geometry lookup), and fill the inline comment.
 */
export async function annotateSimulationReviewText(page, dialog, snippet, comment = '') {
    const toggle = dialog.locator('.sim-review-annot-toggle').first();
    await expect(toggle).toBeVisible({ timeout: 10_000 });
    if ((await toggle.getAttribute('data-state')) !== 'on') {
        await toggle.click();
    }
    await expect(toggle).toHaveAttribute('data-state', 'on');

    const host = dialog.locator('.luker-sim-review').first();
    const target = host.locator('pre.luker-sim-pre').filter({ hasText: snippet }).first();
    await expect(target).toBeVisible({ timeout: 10_000 });
    await target.scrollIntoViewIfNeeded();

    const coords = await target.evaluate((el, text) => {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
            const idx = node.nodeValue.indexOf(text);
            if (idx < 0) continue;
            const startRange = document.createRange();
            startRange.setStart(node, idx);
            startRange.setEnd(node, Math.min(idx + 1, node.nodeValue.length));
            const endRange = document.createRange();
            endRange.setStart(node, Math.max(idx, idx + text.length - 1));
            endRange.setEnd(node, idx + text.length);
            const startRect = startRange.getClientRects()[0] || startRange.getBoundingClientRect();
            const endRect = endRange.getClientRects()[endRange.getClientRects().length - 1] || endRange.getBoundingClientRect();
            return {
                startX: startRect.left + 1,
                startY: startRect.top + startRect.height / 2,
                endX: endRect.right - 1,
                endY: endRect.top + endRect.height / 2,
            };
        }
        return null;
    }, snippet);

    if (!coords) {
        throw new Error(`Simulation review text snippet not found: ${snippet}`);
    }

    const prevMarks = await host.locator('mark.luker-sim-annotation').count();
    await page.mouse.move(coords.startX, coords.startY);
    await page.mouse.down();
    await page.mouse.move(coords.endX, coords.endY, { steps: 6 });
    await page.mouse.up();

    const marks = host.locator('mark.luker-sim-annotation');
    await expect(marks).toHaveCount(prevMarks + 1, { timeout: 10_000 });
    const latestMark = marks.last();
    if (comment) {
        const commentInput = latestMark.locator('input.sim-review-annot-comment');
        await expect(commentInput).toBeVisible({ timeout: 5_000 });
        await commentInput.fill(comment);
    }
    return latestMark;
}

/**
 * Click Re-run simulation in Simulation Review and wait for the review DOM to re-mount.
 */
export async function rerunSimulationReview(dialog, { timeoutMs = 90_000 } = {}) {
    const prevBtn = dialog.locator('.luker-sim-rerun-btn').first();
    await expect(prevBtn).toBeVisible({ timeout: 10_000 });
    await expect(prevBtn).toBeEnabled({ timeout: 10_000 });
    const prevHandle = await dialog.locator('.luker-sim-review').first().elementHandle();
    await prevBtn.click();
    await expect.poll(async () => {
        const isDetached = await prevHandle.evaluate(el => !el.isConnected).catch(() => true);
        if (!isDetached) return false;
        const nextBtn = dialog.locator('.luker-sim-rerun-btn').first();
        return (await nextBtn.isVisible().catch(() => false)) && (await nextBtn.isEnabled().catch(() => false));
    }, { timeout: timeoutMs, intervals: [150, 300, 500] }).toBe(true);
    await prevHandle.dispose();
}

/**
 * Click Submit in Simulation Review and wait for the popup to close.
 */
export async function submitSimulationReview(dialog, { timeoutMs = 30_000 } = {}) {
    const okBtn = dialog.locator('.popup-button-ok').first();
    await expect(okBtn).toBeVisible({ timeout: 10_000 });
    await okBtn.click();
    await expect(dialog).toBeHidden({ timeout: timeoutMs });
}

/**
 * Click Cancel in Simulation Review and wait for the popup to close.
 */
export async function cancelSimulationReview(dialog, { timeoutMs = 30_000 } = {}) {
    const cancelBtn = dialog.locator('.popup-button-cancel').first();
    await expect(cancelBtn).toBeVisible({ timeout: 10_000 });
    await cancelBtn.click();
    await expect(dialog).toBeHidden({ timeout: timeoutMs });
}
