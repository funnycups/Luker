// tests/e2e/diagnostics-menu/05-startup-reliability.e2e.js
//
// Proves on a real server and real Chromium browser that:
// 1. Core World Info interactions (selecting a lorebook to display entries and
//    clicking #world_button on a character card) work even while an extension
//    hangs during bootstrapExtensions(), and startupDiagnostics identifies the
//    exact hanging extension and step.
// 2. Exporting a debug bundle via the diagnostics menu includes the complete
//    structured startupDiagnostics payload from /api/debug/export.

import { readFileSync } from 'node:fs';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded, writeWorldBook } from '../_lib/fixtures.js';
import { writeEmbeddedCharacter } from '../character/_helpers.js';
import { awaitMainUI } from '../_lib/page.js';

let server;
const BOOK_NAME = 'Bryn Headland Charts';
const ENTRY_COMMENT = 'Salt-Mark Reef Bearings';
const ENTRY_CONTENT = 'Three granite spurs jut north of the gull rocks whenever the spring tide ebbs past midnight.';

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({ scope, batchKey: 'diagnostics', scenarioId: 'startup-reliability' });
    markOnboarded({ dataRoot: server.dataRoot });
    writeWorldBook({
        dataRoot: server.dataRoot,
        name: BOOK_NAME,
        entries: [
            {
                key: ['reef', 'gull rocks'],
                comment: ENTRY_COMMENT,
                content: ENTRY_CONTENT,
                constant: true,
            },
        ],
    });
    writeEmbeddedCharacter({
        dataRoot: server.dataRoot,
        avatarFile: 'ash-the-cartographer.png',
        overrides: {
            extensions: {
                world: BOOK_NAME,
            },
        },
    });
});

async function openUserSettings(page) {
    if (await page.locator('#user-settings-button .drawer-icon.closedIcon').count()) {
        await page.locator('#user-settings-button .drawer-toggle').click();
    }
    await expect(page.locator('#debug-export-btn')).toBeVisible();
}

test('World Info entries and character world button work while an extension hangs, and diagnostics pinpoint the hang', async ({ page }) => {
    let releaseStalledStyle = null;
    let markStyleIntercepted = null;
    const styleIntercepted = new Promise((resolve) => {
        markStyleIntercepted = resolve;
    });

    await page.route('**/scripts/extensions/quick-reply/style.css*', async (route) => {
        markStyleIntercepted?.();
        await new Promise((resume) => {
            releaseStalledStyle = resume;
        });
        await route.continue().catch(() => {});
    });

    try {
        await page.goto(server.baseURL, { waitUntil: 'domcontentloaded' });
        await styleIntercepted;

        // Wait until startup diagnostics records core-ui done and quick-reply stalled at style.
        await expect.poll(async () => {
            return page.evaluate(async () => {
                const mod = await import('/scripts/lib/startup-diagnostics.js');
                const snap = mod.getStartupDiagnosticsSnapshot();
                const coreUi = snap.stages.find((p) => p.name === 'core-ui');
                const qr = snap.extensions.items.find((item) => item.name === 'quick-reply');
                return {
                    coreUiStatus: coreUi?.status ?? null,
                    currentStage: snap.currentStage,
                    appReady: snap.appReady,
                    qrStatus: qr?.status ?? null,
                    qrStep: qr?.step ?? null,
                };
            });
        }, { timeout: 15_000 }).toEqual({
            coreUiStatus: 'done',
            currentStage: 'extensions',
            appReady: false,
            qrStatus: 'running',
            qrStep: 'style',
        });

        // 1. Open World Info drawer and pick the lorebook while quick-reply is STILL hung.
        await page.locator('#WI-SP-button .drawer-toggle').click();
        await expect(page.locator('#WorldInfo')).toBeVisible();

        // Pick BOOK_NAME through the real Select2 control rendered on #world_editor_select.
        await page.locator('#world_editor_select + .select2-container').click();
        await page.locator('.select2-results__option', { hasText: BOOK_NAME }).click();

        await expect(page.locator('#world_popup_entries_list .world_entry')).toHaveCount(1, { timeout: 10_000 });
        await expect(page.locator('#world_popup_entries_list .world_entry textarea[name="comment"]')).toHaveValue(ENTRY_COMMENT);

        // Clear the editor selection and close the World Info drawer so #world_button
        // must re-open World Info and load Ash's bound lorebook from scratch.
        await page.locator('#world_editor_select + .select2-container .select2-selection__clear').click();
        await expect(page.locator('#world_popup_entries_list .world_entry')).toHaveCount(0);
        await page.locator('#WI-SP-button .drawer-toggle').click();
        await expect(page.locator('#WorldInfo')).toBeHidden();

        // 2. Open character list, select Ash, and click #world_button while quick-reply is STILL hung.
        await page.locator('#rightNavDrawerIcon').click();
        await page.locator('#rm_print_characters_block .character_select', { hasText: 'Ash the Cartographer' }).click();
        await expect(page.locator('#world_button')).toBeVisible();
        await page.locator('#world_button').click();

        await expect(page.locator('#WorldInfo')).toBeVisible();
        await expect(page.locator('#world_popup_entries_list .world_entry')).toHaveCount(1, { timeout: 10_000 });
        await expect(page.locator('#world_popup_entries_list .world_entry textarea[name="comment"]')).toHaveValue(ENTRY_COMMENT);

        // 3. Release the hung stylesheet and verify startup completes cleanly.
        releaseStalledStyle?.();
        releaseStalledStyle = null;
        await expect.poll(async () => {
            return page.evaluate(async () => {
                const mod = await import('/scripts/lib/startup-diagnostics.js');
                const snap = mod.getStartupDiagnosticsSnapshot();
                return {
                    status: snap.status,
                    appInitialized: snap.appInitialized,
                    appReady: snap.appReady,
                };
            });
        }, { timeout: 15_000 }).toEqual({
            status: 'completed',
            appInitialized: true,
            appReady: true,
        });
    } finally {
        releaseStalledStyle?.();
        await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
    }
});

test('exporting debug logs via the diagnostics menu includes structured startupDiagnostics', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);

    // Wait for firstLoadInit to finish APP_READY.
    await expect.poll(async () => {
        return page.evaluate(async () => {
            const mod = await import('/scripts/lib/startup-diagnostics.js');
            return mod.getStartupDiagnosticsSnapshot().appReady;
        });
    }, { timeout: 15_000 }).toBe(true);

    await openUserSettings(page);
    await page.locator('#debug-export-btn').click();

    const downloadPromise = page.waitForEvent('download');
    await page.locator('[data-debug-action="export-bundle"]').click();
    const download = await downloadPromise;
    const filePath = await download.path();
    expect(filePath).toBeTruthy();

    const bundle = JSON.parse(readFileSync(filePath, 'utf8'));
    expect(bundle.startupDiagnostics).toEqual(expect.objectContaining({
        schemaVersion: 1,
        status: 'completed',
        appInitialized: true,
        appReady: true,
    }));

    const stageNames = bundle.startupDiagnostics.stages.map((p) => p.name);
    expect(stageNames.indexOf('core-ui')).toBeGreaterThanOrEqual(0);
    expect(stageNames.indexOf('extensions')).toBeGreaterThan(stageNames.indexOf('core-ui'));

    expect(bundle.startupDiagnostics.tasks).toEqual(expect.arrayContaining([
        expect.objectContaining({ stage: 'core-ui', name: 'initWorldInfo', status: 'done' }),
        expect.objectContaining({ stage: 'extensions', name: 'bootstrapExtensions', status: 'done' }),
    ]));
    expect(bundle.startupDiagnostics.extensions.items.length).toBeGreaterThan(0);
});
