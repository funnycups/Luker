// #103 — Preset regex import preview keys duplicates by plugin lane.
//
// The reimport popup compares the preset's stored source snapshot against
// the scripts already present in the preset. A request-only rule and a
// reply-only rule must not collapse into the same duplicate signature.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI } from '../_lib/page.js';
import { ensureOaiDrawerOpen, selectPresetByName } from './_helpers.js';

let fileScope;

test.beforeAll(async ({ workerResources }, testInfo) => {
    fileScope = await workerResources.scenario(testInfo.file);
});

const PRESET_NAME = 'LanePreview';
const DEFERRED_PRESET = 'DeferRegexImport';
const LEGACY_PRESET = 'PreviouslyDeferredRegexImport';

const REQUEST_SCRIPT = {
    id: 'lane-preview-request',
    scriptName: 'Request lane',
    findRegex: '/REQUESTLANE/g',
    replaceString: 'REQUESTCOOKED',
    trimStrings: [],
    placement: [1, 2],
    disabled: false,
    markdownOnly: false,
    promptOnly: false,
    pluginLanes: ['request'],
    runOnEdit: false,
    substituteRegex: 0,
    minDepth: null,
    maxDepth: null,
};

const REPLY_SCRIPT = {
    ...REQUEST_SCRIPT,
    id: 'lane-preview-reply',
    pluginLanes: ['reply'],
};

let server, mock;

test.beforeAll(async () => {
    mock = await startMockLLM({});
    server = await startServer({ scope: fileScope,
        batchKey: 'preset',
        scenarioId: '103-regex-lane-preview',
        extraConfig: { storage: { mode: 'fs' } },
    });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

    const presetsDir = resolve(server.dataRoot, 'default-user', 'OpenAI Settings');
    if (!existsSync(presetsDir)) {
        mkdirSync(presetsDir, { recursive: true });
    }
    writeFileSync(resolve(presetsDir, `${PRESET_NAME}.json`), JSON.stringify({
        temperature: 0.7,
        chat_completion_source: 'openai',
        extensions: {
            regex_scripts: [REQUEST_SCRIPT],
            luker: {
                embedded_regex_scripts_source: [REQUEST_SCRIPT, REPLY_SCRIPT],
            },
        },
    }, null, 4));

    for (const [name, legacy] of [[DEFERRED_PRESET, false], [LEGACY_PRESET, true]]) {
        writeFileSync(resolve(presetsDir, `${name}.json`), JSON.stringify({
            temperature: 0.7,
            chat_completion_source: 'openai',
            extensions: legacy
                ? { regex_scripts: [], luker: { embedded_regex_scripts_source: [REQUEST_SCRIPT] } }
                : { regex_scripts: [REQUEST_SCRIPT] },
        }));
    }

    const settingsPath = resolve(server.dataRoot, 'default-user', 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    settings.accountStorage ??= {};
    settings.accountStorage[`AlertRegex_openai_${LEGACY_PRESET}`] = 'true';
    settings.extension_settings = settings.extension_settings || {};
    settings.extension_settings.preset_allowed_regex = { openai: [PRESET_NAME] };
    writeFileSync(settingsPath, JSON.stringify(settings, null, 4));
});

test.afterAll(async () => {
    await mock?.stop();
});

test.describe('#103 — preset regex import preview', () => {
    test('marks only the matching lane as a duplicate', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await ensureOaiDrawerOpen(page);
        await selectPresetByName(page, PRESET_NAME);

        const reimport = page.locator('[data-preset-manager-reimport-regex="openai"]');
        await expect(reimport).toBeVisible();
        await reimport.click();

        const preview = page.locator('.regex-preset-embedded-preview');
        await expect(preview).toBeVisible({ timeout: 10_000 });

        const items = preview.locator('.regex-preset-embedded-preview__item');
        await expect(items).toHaveCount(2);
        await expect(items.nth(0).locator('.regex-preset-embedded-preview__badge--duplicate')).toHaveCount(1);
        await expect(items.nth(1).locator('.regex-preset-embedded-preview__badge--duplicate')).toHaveCount(0);
        await expect(items.nth(0)).toContainText('Plugin Requests');
        await expect(items.nth(1)).toContainText('Plugin Replies');

        await page.locator('.popup:visible .popup-button-cancel').last().click();
    });

    for (const name of [DEFERRED_PRESET, LEGACY_PRESET]) {
        test(`offers preset regex again after cancel for ${name}`, async ({ page }) => {
            await awaitMainUI(page, server.baseURL);
            const popup = page.locator('.popup:visible').filter({ has: page.locator('.regex-preset-embedded-preview') });
            const isAllowed = () => page.evaluate(async (id) => {
                const { getScriptsByType, SCRIPT_TYPES } = await import('/scripts/extensions/regex/engine.js');
                return getScriptsByType(SCRIPT_TYPES.PRESET, { allowedOnly: true }).some(script => script.id === id);
            }, REQUEST_SCRIPT.id);

            await selectPresetByName(page, name);
            await expect(popup).toContainText(name, { timeout: 10_000 });
            await popup.locator('.popup-button-cancel').click();
            await expect(popup).toBeHidden();
            expect(await isAllowed()).toBe(false);

            await selectPresetByName(page, 'Default');
            await selectPresetByName(page, name);
            await expect(popup).toContainText('Request lane', { timeout: 10_000 });
            expect(await isAllowed()).toBe(false);
            await popup.locator('.popup-button-ok').click();
            await expect.poll(isAllowed).toBe(true);

            await selectPresetByName(page, 'Default');
            await selectPresetByName(page, name);
            await expect(popup).toBeHidden();
            expect(await isAllowed()).toBe(true);
        });
    }
});
