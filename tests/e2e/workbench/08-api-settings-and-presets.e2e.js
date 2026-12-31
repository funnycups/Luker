// tests/e2e/workbench/08-api-settings-and-presets.e2e.js
//
// End-to-end real-browser coverage for Workbench's API & Presets page:
//   - Navigation via sidebar tab and via Settings "Manage in API Settings"
//   - Quick-Add anonymous draft_no_auth probe against a local loopback server
//     under default allowKeysExposure=false (even when secrets exist)
//   - Saving and deleting the created connection profile
//   - Feature preset URL import SSRF error translation and Cancel AbortSignal abort
//   - Built-in preset copy to library with { select: false }

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI } from '../_lib/page.js';
import {
    closeWorkbench,
    openWorkbench,
    switchWorkbenchTab,
} from '../_lib/ui-workbench.js';

let server;
let mock;

function seedDummySecrets({ dataRoot, handle = 'default-user' }) {
    const secretsPath = resolve(dataRoot, handle, 'secrets.json');
    let secrets = {};
    if (existsSync(secretsPath)) {
        try {
            secrets = JSON.parse(readFileSync(secretsPath, 'utf8'));
        } catch {
            secrets = {};
        }
    }
    secrets.api_key_custom = [{
        id: 'e2e-dummy-custom-sec',
        value: 'sk-dummy-must-not-leak',
        label: 'e2e-dummy',
        active: true,
    }];
    secrets.api_key_openai = [{
        id: 'e2e-dummy-openai-sec',
        value: 'sk-dummy-openai-must-not-leak',
        label: 'e2e-dummy-openai',
        active: true,
    }];
    writeFileSync(secretsPath, JSON.stringify(secrets, null, 4));
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({});
    server = await startServer({
        scope,
        batchKey: 'workbench',
        scenarioId: '08-api-settings-and-presets',
        extraConfig: {
            storage: { mode: 'fs' },
            allowKeysExposure: false,
        },
    });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    seedDummySecrets({ dataRoot: server.dataRoot });
});

test.afterAll(async () => {
    await mock?.stop();
});

test.describe('Workbench API & Presets page', () => {
    test.setTimeout(120_000);

    test('opens via sidebar & Settings link, probes local endpoint anonymously with draft_no_auth, deletes profile, validates/cancels URL import, and copies built-in preset without selecting it', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);

        const initialPresetState = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            const manager = ctx.getPresetManager('openai');
            return {
                active: String(ctx.chatCompletionSettings?.preset_settings_openai || ''),
                presets: manager?.getAllPresets?.() || [],
            };
        });

        // 1. Open API & Presets via Workbench left-rail sidebar.
        await openWorkbench(page, { via: 'topbar' });
        const win = await switchWorkbenchTab(page, 'api');
        const apiPage = win.locator('.wb-api-page');
        await expect(apiPage).toBeVisible();
        await expect(apiPage.locator('[data-api-section="assign"]')).toBeVisible();
        await expect(apiPage.locator('[data-api-section="profiles"]')).toBeVisible();
        await expect(apiPage.locator('[data-api-section="feature-presets"]')).toBeVisible();

        // 2. Navigate to Settings and jump back via "Manage in API Settings".
        await switchWorkbenchTab(page, 'settings');
        const manageBtn = win.locator('.wb-aux-card button').first();
        await expect(manageBtn).toBeVisible({ timeout: 10_000 });
        await manageBtn.click();
        await expect(apiPage).toBeVisible();
        const apiRailTab = win.locator('.wb-rail .wb-tab').filter({
            has: page.locator('.wb-tab-label', { hasText: /^(API & Presets|API 与预设|API 與預設)$/i }),
        }).first();
        await expect(apiRailTab).toHaveAttribute('aria-selected', 'true');

        // 3. Quick-Add anonymous draft_no_auth probe against local loopback mock HTTP server
        //    under default allowKeysExposure=false (even with dummy secrets present).
        await apiPage.locator('[data-api-add-toggle="true"]').click();
        const quickForm = apiPage.locator('.wb-apiform');
        await expect(quickForm).toBeVisible();

        await quickForm.locator('[data-api-field="provider"]').selectOption('custom');
        await quickForm.locator('[data-api-field="name"]').fill('Bryn Local Relay');
        await quickForm.locator('[data-api-field="apiUrl"]').fill(mock.baseURL);
        await expect(quickForm.locator('[data-api-field="apiKey"]')).toHaveValue('');

        const mockCountBefore = mock.requests.length;
        const [probeReq, probeRes] = await Promise.all([
            page.waitForRequest((req) => req.url().includes('/api/backends/chat-completions/status') && req.method() === 'POST'),
            page.waitForResponse((res) => res.url().includes('/api/backends/chat-completions/status') && res.request().method() === 'POST'),
            quickForm.locator('[data-api-fetch-models="true"]').click(),
        ]);

        const sentBody = probeReq.postDataJSON();
        expect(sentBody).toEqual({
            chat_completion_source: 'custom',
            draft_probe: true,
            draft_no_auth: true,
            custom_url: mock.baseURL,
        });
        expect(probeRes.status()).toBe(200);

        const picker = quickForm.locator('[data-model-picker="ready"]');
        await expect(picker).toBeVisible({ timeout: 10_000 });
        const modelOption = picker.locator('[data-model-option="mock-claude-sonnet"]');
        await expect(modelOption).toBeVisible();
        await modelOption.click();
        await expect(quickForm.locator('[data-api-field="model"]')).toHaveValue('mock-claude-sonnet');

        const upstreamModelHits = mock.requests
            .slice(mockCountBefore)
            .filter((entry) => String(entry.url || '').endsWith('/models'));
        expect(upstreamModelHits.length).toBeGreaterThanOrEqual(1);
        for (const hit of upstreamModelHits) {
            expect(hit.headers.authorization).toBeUndefined();
            expect(hit.headers['x-api-key']).toBeUndefined();
        }

        // Save connection without reassigning main chat.
        await quickForm.locator('input[name="wb_api_assign_after"][value="none"]').check();
        await quickForm.locator('[data-api-form-submit="true"]').click();

        const createdCard = apiPage.locator('.wb-api-card').filter({ hasText: 'Bryn Local Relay' }).first();
        await expect(createdCard).toBeVisible({ timeout: 10_000 });
        await expect(createdCard).toContainText('mock-claude-sonnet');

        // 4. Delete the created connection via confirmation dialog.
        await createdCard.locator('[data-api-delete]').click();
        const confirmDialog = page.locator('.lw-dialog[role="alertdialog"]').last();
        await expect(confirmDialog).toBeVisible();
        await confirmDialog.locator('.lw-dialog-foot button.is-danger').click();
        await expect(apiPage.locator('.wb-api-card').filter({ hasText: 'Bryn Local Relay' })).toHaveCount(0, { timeout: 10_000 });

        // 5. Open Import from link dialog: verify real server SSRF rejection translation, then Cancel abort.
        await apiPage.locator('[data-fp-action="import-url"]').click();
        const urlDialog = page.locator('dialog[data-fp-url-dialog="true"]');
        await expect(urlDialog).toBeVisible();

        const urlInput = urlDialog.locator('.wb-fp-url-input');
        await urlInput.fill('http://169.254.169.254/preset.json');
        const [ssrfRes] = await Promise.all([
            page.waitForResponse((res) => res.url().includes('/api/presets/import-url') && res.request().method() === 'POST'),
            urlDialog.locator('.wb-fp-url-submit').click(),
        ]);
        expect(ssrfRes.status()).toBe(400);
        const ssrfErr = urlDialog.locator('.wb-api-error');
        await expect(ssrfErr).toBeVisible();
        await expect(ssrfErr).toHaveText(/Blocked private or local network address for security\.|出于安全原因，已阻止访问私人或本地网络地址。|基於安全性考量，已封鎖私人或本機網路位址。/);

        // Hold the next import-url fetch so Cancel triggers a genuine browser fetch abort.
        let heldImportRoute = null;
        let markRouteHit;
        const routeHit = new Promise((resolve) => { markRouteHit = resolve; });
        await page.route('**/api/presets/import-url', (route) => {
            heldImportRoute = route;
            markRouteHit();
        });

        try {
            await urlInput.fill('https://presets.example.com/slow-preset.json');
            const abortEventPromise = page.waitForEvent(
                'requestfailed',
                (req) => req.url().includes('/api/presets/import-url'),
            );
            await urlDialog.locator('.wb-fp-url-submit').click();
            await routeHit;
            await expect(urlDialog.locator('.wb-fp-url-submit')).toBeDisabled();

            const cancelBtn = urlDialog.locator('[data-fp-url-cancel="true"]');
            await expect(cancelBtn).toBeEnabled();
            await cancelBtn.click();

            const failedReq = await abortEventPromise;
            expect(failedReq.failure()?.errorText).toBe('net::ERR_ABORTED');
            await expect(urlDialog).toHaveCount(0);
        } finally {
            await heldImportRoute?.abort().catch(() => {});
            await page.unroute('**/api/presets/import-url');
        }

        // 6. Copy a built-in preset to the library with { select: false }.
        const pluginOnlyRow = apiPage.locator('.wb-fp-row[data-preset-id="plugin-only"]');
        await expect(pluginOnlyRow).toBeVisible();
        await pluginOnlyRow.locator('[data-fp-action="import"]').click();
        await expect(pluginOnlyRow.locator('[data-fp-imported="true"]')).toBeVisible({ timeout: 10_000 });

        const afterPresetState = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            const manager = ctx.getPresetManager('openai');
            return {
                active: String(ctx.chatCompletionSettings?.preset_settings_openai || ''),
                presets: manager?.getAllPresets?.() || [],
            };
        });
        expect(afterPresetState.active).toBe(initialPresetState.active);
        expect(afterPresetState.presets.length).toBeGreaterThanOrEqual(initialPresetState.presets.length + 1);
        expect(afterPresetState.presets.some((name) => String(name).startsWith('plugin-only'))).toBe(true);

        await expect(apiPage.locator('[data-assign-field="aux-preset"] .luker-gpselect-trigger')).toBeVisible();
        await expect(apiPage.locator('[data-fp-action="derive-existing"]')).toBeVisible();
        const auxPresetOptions = await apiPage.locator('[data-assign-field="aux-preset"] select option').allTextContents();
        expect(auxPresetOptions.some((text) => text.startsWith('plugin-only'))).toBe(true);

        // 7. Modernized API Key Manager: row-click activation, unused batch deletion, multi-provider view, and Workbench saved-key reuse.
        await apiPage.locator('[data-api-add-toggle="true"]').click();
        await expect(quickForm).toBeVisible();
        await quickForm.locator('[data-api-field="provider"]').selectOption('openai');
        await quickForm.locator('[data-api-manage-keys="true"]').click();

        const keyManagerDialog = page.locator('dialog.popup[open]', { has: page.locator('.secretKeyManager') });
        await expect(keyManagerDialog).toBeVisible();

        for (const [label, secretVal] of [['Harbor Primary', 'sk-harbor-primary-777'], ['Harbor Unused', 'sk-harbor-unused-888']]) {
            await keyManagerDialog.locator('button[data-action="add-secret"]').click();
            const addDialog = page.locator('dialog.popup[open]').filter({ has: page.locator('#newSecretLabel') }).last();
            await expect(addDialog).toBeVisible();
            await addDialog.locator('.popup-input').fill(secretVal);
            await addDialog.locator('#newSecretLabel').fill(label);
            await addDialog.locator('#newSecretActivate').uncheck();
            await addDialog.locator('.popup-button-ok').click();
            await expect(keyManagerDialog.locator('.secretKeyManagerItem', { hasText: label })).toBeVisible();
        }

        // Clicking the row body directly activates "Harbor Primary"
        const harborPrimaryRow = keyManagerDialog.locator('.secretKeyManagerItem', { hasText: 'Harbor Primary' });
        await harborPrimaryRow.locator('.secretKeyManagerItemInfo').click();
        await expect(harborPrimaryRow).toHaveClass(/\bactive\b/);

        // One-click "Select unused" checks both inactive unreferenced keys and deletes them in one batch request
        await keyManagerDialog.locator('button[data-action="select-unused"]').click();
        await expect(keyManagerDialog.locator('button[data-action="bulk-delete"]')).toBeEnabled();
        await keyManagerDialog.locator('button[data-action="bulk-delete"]').click();
        const bulkConfirm = page.locator('dialog.popup[open]').last();
        const [batchDelRes] = await Promise.all([
            page.waitForResponse((res) => res.url().includes('/api/secrets/delete-batch') && res.request().method() === 'POST'),
            bulkConfirm.locator('.popup-button-ok').click(),
        ]);
        expect(batchDelRes.status()).toBe(200);
        await expect(keyManagerDialog.locator('.secretKeyManagerItem')).toHaveCount(1);
        await expect(harborPrimaryRow).toBeVisible();

        // Multi-provider tab displays both OpenAI and Custom buckets
        await keyManagerDialog.locator('[data-action="switch-scope"][data-scope="all"]').click();
        await expect(keyManagerDialog.locator('.secretKeyManagerGroup')).toHaveCount(2);
        await keyManagerDialog.locator('.popup-button-ok').click();
        await expect(keyManagerDialog).toHaveCount(0);

        // Back in Quick-Add: select the saved key from the dropdown without creating a duplicate secret entry
        let secretWritesDuringReuse = 0;
        const trackSecretWrites = (req) => {
            secretWritesDuringReuse += Number(req.url().includes('/api/secrets/write'));
        };
        page.on('request', trackSecretWrites);
        try {
            const secretSelect = quickForm.locator('select[data-api-field="secretId"]');
            const harborOptionVal = await secretSelect.locator('option', { hasText: 'Harbor Primary' }).getAttribute('value');
            expect(Boolean(harborOptionVal)).toBe(true);
            await secretSelect.selectOption(harborOptionVal);
            await expect(quickForm.locator('[data-api-field="apiKey"]')).toHaveCount(0);

            await quickForm.locator('[data-api-field="name"]').fill('Harbor OpenAI Direct');
            await quickForm.locator('[data-api-field="model"]').fill('gpt-5');
            await quickForm.locator('input[name="wb_api_assign_after"][value="none"]').check();
            await quickForm.locator('[data-api-form-submit="true"]').click();

            const reusedCard = apiPage.locator('.wb-api-card').filter({ hasText: 'Harbor OpenAI Direct' }).first();
            await expect(reusedCard).toBeVisible({ timeout: 10_000 });
            expect(secretWritesDuringReuse).toBe(0);
        } finally {
            page.off('request', trackSecretWrites);
        }

        const diskSecretsAfterReuse = JSON.parse(readFileSync(resolve(server.dataRoot, 'default-user', 'secrets.json'), 'utf8'));
        expect(diskSecretsAfterReuse.api_key_openai).toHaveLength(1);
        expect(diskSecretsAfterReuse.api_key_openai[0].label).toBe('Harbor Primary');

        // Header "Manage API keys" button opens global view and displays the connection reference badge
        await apiPage.locator('[data-open-secret-manager="true"]').click();
        const globalKeyDialog = page.locator('dialog.popup[open]', { has: page.locator('.secretKeyManager') });
        await expect(globalKeyDialog).toBeVisible();
        await expect(globalKeyDialog.locator('.secretKeyManagerProfileTag', { hasText: 'Harbor OpenAI Direct' })).toBeVisible();
        await globalKeyDialog.locator('.popup-button-ok').click();
        await expect(globalKeyDialog).toHaveCount(0);

        // 8. Create a Custom main connection via Quick-Add UI, then switch its key via row-click in the Key Manager and verify #custom_credential_select updates live.
        await apiPage.locator('[data-api-add-toggle="true"]').click();
        await expect(quickForm).toBeVisible();
        await quickForm.locator('[data-api-field="provider"]').selectOption('custom');
        await quickForm.locator('[data-api-field="name"]').fill('Harbor Managed Custom');
        await quickForm.locator('[data-api-field="apiUrl"]').fill(mock.baseURL);
        await quickForm.locator('[data-api-field="model"]').fill('mock-claude-sonnet');
        await quickForm.locator('input[name="wb_api_assign_after"][value="main"]').check();
        await quickForm.locator('[data-api-form-submit="true"]').click();
        await expect(apiPage.locator('.wb-api-card').filter({ hasText: 'Harbor Managed Custom' })).toBeVisible({ timeout: 10_000 });

        await closeWorkbench(page);

        const harborSecretId = diskSecretsAfterReuse.api_key_openai[0].id;
        await page.locator('#sys-settings-button .drawer-toggle').click();
        await expect(page.locator('#custom_form')).toBeVisible();
        await page.locator('.manage-api-keys[data-key="api_key_custom"]').click();
        const customKeyDialog = page.locator('dialog.popup[open]', { has: page.locator('.secretKeyManager') });
        await expect(customKeyDialog).toBeVisible();
        await customKeyDialog.locator('[data-action="switch-scope"][data-scope="all"]').click();
        await customKeyDialog.locator('.secretKeyManagerItem', { hasText: 'Harbor Primary' }).locator('.secretKeyManagerItemInfo').click();
        const httpConfirm = page.locator('dialog.popup[open]').filter({ hasText: /HTTP/i });
        await expect(httpConfirm).toBeVisible();
        await httpConfirm.locator('.popup-button-ok').click();
        await expect(customKeyDialog.locator('.secretKeyManagerItem', { hasText: 'Harbor Primary' })).toHaveClass(/\bactive\b/);
        await customKeyDialog.locator('.popup-button-ok').click();

        await expect(page.locator('#custom_credential_select')).toHaveValue(JSON.stringify(['api_key_openai', harborSecretId]));
    });
});
