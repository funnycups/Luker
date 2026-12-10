import { test, expect } from '../../harness/playwright.js';
import { chmodSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startServer } from '../../harness/server.js';
import { awaitMainUI } from '../_lib/page.js';
import { accountWindow, openAccountTab, windowConfirm } from '../_lib/account-window.js';
import {
    clickExtensionSettingButton,
    getExtensionSettingField,
    openExtensionSettingsCard,
    selectWorkbenchTab,
    workbenchWindow,
} from '../_lib/ui-workbench.js';
import { LEGACY_DEFAULT_NATURAL_ILLUSTRATION_PROMPT } from '../../../public/scripts/extensions/stable-diffusion/illustration/presets.js';

let server;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({
        scope,
        batchKey: 'image-illustration',
        scenarioId: 'prompt-settings',
        extraConfig: { enableUserAccounts: false },
    });
});

function readSettings() {
    return JSON.parse(readFileSync(join(server.dataRoot, 'default-user/settings.json'), 'utf8')).extension_settings.sd.illustration;
}

function readCurrentPreset() {
    const settings = readSettings();
    return settings.presets.find(preset => preset.id === settings.currentPresetId);
}

async function uiText(page, text) {
    return page.evaluate(value => window.Luker.getContext().translate(value), text);
}

async function openIllustrationCard(page) {
    return openExtensionSettingsCard(page, 'stable-diffusion');
}

async function openPromptField(page, fieldKey, groupId) {
    const card = await openIllustrationCard(page);
    const row = await getExtensionSettingField(card, fieldKey, { groupId });
    const field = row.locator('textarea').first();
    await expect(field).toBeVisible();
    return { card, row, field };
}

function resetButtonForField(row) {
    return row.locator('xpath=following-sibling::*[contains(concat(" ", normalize-space(@class), " "), " lss-type-button ")][1]//button').first();
}

function presetActionButton(card, index) {
    return card.locator('.sd_illustration_button_row button').nth(index);
}

async function choosePromptStyleDialog(page, style) {
    const popup = page.locator('dialog.popup[open]').last();
    await expect(popup).toBeVisible();
    const label = style === 'natural'
        ? await uiText(page, 'Natural language style')
        : await uiText(page, 'Tag style');
    await popup.locator('.popup-button-custom', { hasText: label }).click();
    await expect(popup).toBeHidden();
}

async function cancelPromptStyleDialog(page) {
    const popup = page.locator('dialog.popup[open]').last();
    await expect(popup).toBeVisible();
    await popup.locator('.popup-button-cancel').click();
    await expect(popup).toBeHidden();
}

async function getDefaults(page, style) {
    return page.evaluate(async value => {
        const presets = await import('/scripts/extensions/stable-diffusion/illustration/presets.js');
        return presets.getDefaultPromptValues(value);
    }, style);
}

const promptFields = [
    { key: 'illustrationPrompt', fieldKey: 'preset.illustrationPrompt', groupId: 'prompts', asksStyle: true },
    { key: 'studioPrompt', fieldKey: 'preset.studioPrompt', groupId: 'prompts', asksStyle: true },
    { key: 'explorationPrompt', fieldKey: 'preset.explorationPrompt', groupId: 'profile-agent', asksStyle: false },
];

for (const entry of promptFields) {
    test(`${entry.key} preserves edits and clears until its explicit reset`, async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        let { row, field } = await openPromptField(page, entry.fieldKey, entry.groupId);
        const custom = 'Use the supplied visual details.\n  Keep the requested format.  \n';
        await field.fill(custom);
        await field.press('Tab');
        await expect.poll(() => readCurrentPreset()[entry.key]).toBe(custom);
        await awaitMainUI(page, server.baseURL);
        ({ row, field } = await openPromptField(page, entry.fieldKey, entry.groupId));
        await expect(field).toHaveValue(custom);
        await field.fill('');
        await field.press('Tab');
        await expect.poll(() => readCurrentPreset()[entry.key]).toBe('');
        await awaitMainUI(page, server.baseURL);
        ({ row, field } = await openPromptField(page, entry.fieldKey, entry.groupId));
        await expect(field).toHaveValue('');
        const resetBtn = resetButtonForField(row);
        if (entry.asksStyle) {
            await resetBtn.click();
            await cancelPromptStyleDialog(page);
            await expect(field).toHaveValue('');
            expect(readCurrentPreset()[entry.key]).toBe('');
        }
        const defaults = await getDefaults(page, 'natural');
        await resetBtn.click();
        if (entry.asksStyle) {
            await choosePromptStyleDialog(page, 'natural');
        }
        await expect(field).toHaveValue(defaults[entry.key]);
        await expect.poll(() => readCurrentPreset()[entry.key]).toBe(defaults[entry.key]);
    });
}

test('new presets copy the active preset and prompt for a style when the preset list is empty', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    let card = await openIllustrationCard(page);
    const previous = readCurrentPreset();
    const before = readSettings().presets.length;
    await presetActionButton(card, 0).click();
    await expect.poll(() => readSettings().presets.length).toBe(before + 1);
    const created = readCurrentPreset();
    expect(created.id).not.toBe(previous.id);
    expect(created.promptDefaultsInitialized).toBe(true);
    expect(created.llm).toEqual(previous.llm);
    for (const { key } of promptFields) expect(created[key].trim()).not.toBe('');
    await server.restart();
    await awaitMainUI(page, server.baseURL);
    card = await openIllustrationCard(page);
    const presetSelect = (await getExtensionSettingField(card, 'currentPresetId')).locator('select').first();
    await expect(presetSelect).toHaveValue(created.id);
    expect(readCurrentPreset()).toEqual(created);

    // Delete every preset and verify New asks for a default template style.
    while (readSettings().presets.length > 0) {
        const countBefore = readSettings().presets.length;
        await presetActionButton(card, 2).click();
        const confirmPopup = page.locator('dialog.popup[open]').last();
        await expect(confirmPopup).toBeVisible();
        await confirmPopup.locator('.popup-button-ok').click();
        await expect(confirmPopup).toBeHidden();
        await expect.poll(() => readSettings().presets.length).toBe(countBefore - 1);
    }
    await presetActionButton(card, 0).click();
    await cancelPromptStyleDialog(page);
    expect(readSettings().presets).toHaveLength(0);

    await presetActionButton(card, 0).click();
    await choosePromptStyleDialog(page, 'natural');
    await expect.poll(() => readSettings().presets.length).toBe(1);
    const fresh = readCurrentPreset();
    const naturalDefaults = await getDefaults(page, 'natural');
    expect(fresh.illustrationPrompt).toBe(naturalDefaults.illustrationPrompt);
    expect(fresh.studioPrompt).toBe(naturalDefaults.studioPrompt);
    expect(fresh.explorationPrompt).toBe(naturalDefaults.explorationPrompt);
});

test('the settings shortcut opens image prompt iteration', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    const card = await openIllustrationCard(page);
    await clickExtensionSettingButton(card, /Iterate prompts with AI|用 AI 迭代提示词|用 AI 迭代提示詞/i);
    const win = workbenchWindow(page);
    await expect(win.locator('.wb-ws-seg .lw-seg-btn[aria-pressed="true"]')).toHaveText(/^(Image Generation|图像生成|圖像生成|画室|畫室)$/i);
    await expect(win.locator('.wb-chat .wb-input')).toBeVisible();
});

for (const entry of [
    { name: 'studio', key: 'studioPrompt', fieldKey: 'preset.studioPrompt', groupId: 'prompts', view: 'studio', input: 'studio-input', submit: 'studio-send', stop: 'studio-stop', text: 'Draw a traveler beside a quiet river.' },
    { name: 'exploration', key: 'explorationPrompt', fieldKey: 'preset.explorationPrompt', groupId: 'profile-agent', view: 'characters', openDialog: 'open-ai-builder', dialogRole: 'character-builder-dialog', input: 'builder-input', submit: 'builder-send', closeRole: 'builder-cancel', text: 'A wandering cartographer' },
]) {
    test(`a cleared ${entry.name} prompt reports an error before requesting generation`, async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        const { field } = await openPromptField(page, entry.fieldKey, entry.groupId);
        await field.fill('');
        await field.press('Tab');
        await expect.poll(() => readCurrentPreset()[entry.key]).toBe('');
        await selectWorkbenchTab(page, 'sd');
        const studio = page.locator('.sdlens');
        await studio.locator(`[data-sd-nav="${entry.view}"]`).click();
        let scope = studio;
        if (entry.openDialog) {
            await studio.locator(`[data-sd-role="${entry.openDialog}"]`).first().click();
            scope = page.locator(`[data-sd-role="${entry.dialogRole}"]`).last();
            await expect(scope).toBeVisible();
        }
        const requests = [];
        page.on('request', request => {
            if (request.method() === 'POST' && /\/generate(?:-text)?$/.test(new URL(request.url()).pathname)) requests.push(request.url());
        });
        try {
            await scope.locator(`[data-sd-role="${entry.input}"]`).fill(entry.text);
            await scope.locator(`[data-sd-role="${entry.submit}"]`).click();
            await expect(page.getByText(await uiText(page, 'Fill in the prompt or reset it to the default.')).first()).toBeVisible();
            expect(requests).toEqual([]);
        } finally {
            if (entry.stop) {
                const stop = scope.locator(`[data-sd-role="${entry.stop}"]`);
                if (await stop.isVisible()) await stop.click();
            }
            if (entry.closeRole) {
                const cancel = scope.locator(`[data-sd-role="${entry.closeRole}"]`);
                if (await cancel.isVisible()) await cancel.click();
            }
        }
    });
}

test('legacy custom prompts allow on-demand style reset while exact defaults migrate', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    const backupDir = join(server.dataRoot, 'default-user/backups');
    const previousBackups = new Set(readdirSync(backupDir));
    await openAccountTab(page, 'snapshots');
    await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === '/api/settings/make-snapshot' && response.ok()),
        accountWindow(page).locator('[data-act="snap-make"]').click(),
    ]);
    const restore = accountWindow(page).locator('[data-act="snap-restore"]').first();
    await expect.poll(async () => {
        const name = await restore.getAttribute('data-name');
        return Boolean(name) && !previousBackups.has(name);
    }).toBe(true);
    const snapshotPath = join(backupDir, await restore.getAttribute('data-name'));
    const backup = JSON.parse(readFileSync(snapshotPath, 'utf8'));
    const custom = '  Respect the requested visual identity.\n\n';
    const design = '  Keep this earlier appearance instruction.\n';
    const template = backup.extension_settings.sd.illustration.presets[0];
    const presets = [{
        ...template, id: 'unresolved-style', name: 'Tag style',
        illustrationPrompt: custom, studioPrompt: '', explorationPrompt: '', characterDesignPrompt: design,
    }, {
        ...template, id: 'exact-natural', name: 'Tag style',
        illustrationPrompt: LEGACY_DEFAULT_NATURAL_ILLUSTRATION_PROMPT, studioPrompt: '', explorationPrompt: '',
    }];
    for (const preset of presets) {
        delete preset.promptDefaultsInitialized;
    }
    backup.extension_settings.sd.illustration = {
        ...backup.extension_settings.sd.illustration,
        initialized: true, currentPresetId: 'unresolved-style', presets,
    };
    // This is an old-version backup fixture, restored by the actual Account UI.
    writeFileSync(snapshotPath, JSON.stringify(backup));
    await restore.click();
    await Promise.all([
        page.waitForEvent('domcontentloaded'),
        windowConfirm(page).locator('[data-r="1"]').click(),
    ]);
    await page.waitForFunction(() => document.getElementById('preloader') === null && !!window.Luker?.getContext
        && performance.getEntriesByName('[init] complete').length > 0, null, { timeout: 60_000 });
    const card = await openIllustrationCard(page);
    const illPromptRow = await getExtensionSettingField(card, 'preset.illustrationPrompt', { groupId: 'prompts' });
    const studioPromptRow = await getExtensionSettingField(card, 'preset.studioPrompt', { groupId: 'prompts' });
    const illPromptField = illPromptRow.locator('textarea').first();
    const studioPromptField = studioPromptRow.locator('textarea').first();
    const studioResetBtn = resetButtonForField(studioPromptRow);
    const reviewLegacyBtn = card.locator('.lss-type-button button').filter({ hasText: /Review legacy prompts|查看旧版提示词|檢視舊版提示詞/i }).first();
    await expect(illPromptField).toHaveValue(custom);
    await expect(studioPromptField).toHaveValue('');
    await expect(studioResetBtn).toBeEnabled();
    await expect(card.locator('[data-field-key="preset.characterDesignPrompt"]')).toHaveCount(0);
    await expect(reviewLegacyBtn).toBeVisible();
    expect(Object.hasOwn(readCurrentPreset(), 'characterDesignPrompt')).toBe(false);
    expect(readSettings().pendingCharacterDesignPrompts).toEqual([{
        presetId: 'unresolved-style',
        presetName: 'Tag style',
        text: design,
    }]);

    // Review dialog shows full verbatim text; Cancel retains pending migration record.
    await reviewLegacyBtn.click();
    const migrationDialog = page.locator('[data-sd-role="legacy-prompt-migration-dialog"]').last();
    await expect(migrationDialog).toBeVisible();
    await expect(migrationDialog.locator('[data-sd-role="legacy-prompt-text"]')).toHaveValue(design);
    await migrationDialog.locator('[data-sd-role="legacy-prompt-cancel"]').click();
    await expect(migrationDialog).toBeHidden();
    expect(readSettings().pendingCharacterDesignPrompts).toHaveLength(1);

    // Export delivers complete file and clears the pending record only after explicit confirmation.
    await reviewLegacyBtn.click();
    const exportDialog = page.locator('[data-sd-role="legacy-prompt-migration-dialog"]').last();
    await expect(exportDialog).toBeVisible();
    const [download] = await Promise.all([
        page.waitForEvent('download'),
        exportDialog.locator('[data-sd-role="legacy-prompt-export"]').click(),
    ]);
    const exportedPath = await download.path();
    expect(readFileSync(exportedPath, 'utf8')).toContain(design);
    const confirmPopup = page.locator('dialog.popup[open]').last();
    await confirmPopup.locator('.popup-button-ok').click();
    await expect(exportDialog).toBeHidden();
    await expect(reviewLegacyBtn).toBeHidden();
    await expect.poll(() => readSettings().pendingCharacterDesignPrompts).toBeUndefined();

    await studioResetBtn.click();
    await choosePromptStyleDialog(page, 'natural');
    const defaults = await getDefaults(page, 'natural');
    await expect(studioPromptField).toHaveValue(defaults.studioPrompt);
    await expect(illPromptField).toHaveValue(custom);
    await expect.poll(() => readCurrentPreset().studioPrompt).toBe(defaults.studioPrompt);
    expect(Object.hasOwn(readCurrentPreset(), 'characterDesignPrompt')).toBe(false);
    const presetSelect = (await getExtensionSettingField(card, 'currentPresetId')).locator('select').first();
    await presetSelect.selectOption('exact-natural');
    await expect(illPromptField).toHaveValue(defaults.illustrationPrompt);
    await expect.poll(() => readCurrentPreset().id).toBe('exact-natural');
    expect(readCurrentPreset().promptDefaultsInitialized).toBe(true);
});

test('failed preset creation restores the previous selection and permits retry', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    const card = await openIllustrationCard(page);
    const presetSelect = (await getExtensionSettingField(card, 'currentPresetId')).locator('select').first();
    const previous = readCurrentPreset();
    const before = readSettings().presets.length;
    const directory = join(server.dataRoot, 'default-user');
    const mode = statSync(directory).mode & 0o777;
    chmodSync(directory, 0o555);
    try {
        const [response] = await Promise.all([
            page.waitForResponse(value => new URL(value.url()).pathname === '/api/settings/save' && value.request().method() === 'POST'),
            presetActionButton(card, 0).click(),
        ]);
        expect(response.status()).toBe(500);
        await expect(page.locator('.toast-error').first()).toBeVisible();
        await expect(presetSelect.locator('option')).toHaveCount(before);
        await expect(presetSelect).toHaveValue(previous.id);
        const cached = await page.evaluate(() => {
            const settings = window.Luker.getContext().extensionSettings.sd.illustration;
            return { count: settings.presets.length, current: settings.currentPresetId };
        });
        expect(cached).toEqual({ count: before, current: previous.id });
        expect(readSettings().presets).toHaveLength(before);
    } finally {
        chmodSync(directory, mode);
    }
    await presetActionButton(card, 0).click();
    await expect.poll(() => readSettings().presets.length).toBe(before + 1);
    await expect(presetSelect).toHaveValue(readCurrentPreset().id);
});

test('a failed prompt reset retains saved text and permits retry', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    const { row, field } = await openPromptField(page, 'preset.illustrationPrompt', 'prompts');
    const custom = '  Describe the requested scene.\n\n';
    await field.fill(custom);
    await field.press('Tab');
    await expect.poll(() => readCurrentPreset().illustrationPrompt).toBe(custom);
    const before = readCurrentPreset();
    const defaults = await getDefaults(page, 'tag');
    const reset = resetButtonForField(row);
    const directory = join(server.dataRoot, 'default-user');
    const mode = statSync(directory).mode & 0o777;
    chmodSync(directory, 0o555);
    try {
        await reset.click();
        const [response] = await Promise.all([
            page.waitForResponse(value => value.request().method() === 'POST'
                && new URL(value.url()).pathname === '/api/settings/save'),
            choosePromptStyleDialog(page, 'tag'),
        ]);
        expect(response.status()).toBe(500);
        await expect(reset).toBeEnabled();
        await expect(field).toHaveValue(custom);
        expect(readCurrentPreset()).toEqual(before);
        const cached = await page.evaluate(() => {
            const settings = window.Luker.getContext().extensionSettings.sd.illustration;
            return settings.presets.find(preset => preset.id === settings.currentPresetId);
        });
        expect(cached).toEqual(before);
    } finally {
        chmodSync(directory, mode);
    }
    await reset.click();
    await choosePromptStyleDialog(page, 'tag');
    await expect.poll(() => readCurrentPreset().illustrationPrompt).toBe(defaults.illustrationPrompt);
    await expect(field).toHaveValue(defaults.illustrationPrompt);
});
