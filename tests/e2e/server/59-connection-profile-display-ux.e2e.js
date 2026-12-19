// #59 — Connection profile create popup & details view display UX:
// On a mobile viewport in zh-cn with allowKeysExposure enabled and a Vertex AI
// service account JSON secret, creating a profile must show a compact summary
// card (without foreign-provider or default-value noise, and without leaking
// JSON secret payloads), fold non-default overrides inside <details>, keep the
// name input full height without a trailing " -", and render the same clean
// structure in #view_connection_profile.

import { test, expect } from '../../harness/playwright.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, closeAnyOpenTopSettingsDrawer } from '../_lib/page.js';

let server;

const EXCLUDE_BODY_YAML = '- temperature\n- top_p\n- top_k';
const FAKE_SA_JSON = JSON.stringify({
    type: 'service_account',
    project_id: 'winter-demo-project',
    private_key_id: 'abc123456789',
    private_key: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----\n',
    client_email: 'runner@winter-demo-project.iam.gserviceaccount.com',
}, null, 2);

function seedVertexAiState(dataRoot) {
    const userDir = resolve(dataRoot, 'default-user');
    const settingsPath = resolve(userDir, 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    settings.main_api = 'openai';
    settings.oai_settings = {
        ...(settings.oai_settings || {}),
        chat_completion_source: 'vertexai',
        vertexai_region: 'global',
        vertexai_model: 'gemini-2.5-pro',
        vertexai_auth_mode: 'full',
        custom_exclude_body: EXCLUDE_BODY_YAML,
        custom_include_body: '',
        custom_include_headers: '',
        function_calling_plain_text: false,
        function_calling_plain_text_error_retry: true,
        function_calling_plain_text_error_retry_max_attempts: 3,
    };
    settings.power_user = {
        ...(settings.power_user || {}),
        reasoning: {
            ...(settings.power_user?.reasoning || {}),
            name: 'DeepSeek',
            prefix: '<think>\n',
            suffix: '\n</think>',
            separator: '\n\n',
        },
    };
    writeFileSync(settingsPath, JSON.stringify(settings, null, 4));

    const secretsPath = resolve(userDir, 'secrets.json');
    const secrets = {
        _migrated: true,
        vertexai_service_account_json: [
            {
                id: 'sec-vertex-sa-e2e',
                label: 'Vertex SA',
                value: FAKE_SA_JSON,
                active: true,
            },
        ],
    };
    writeFileSync(secretsPath, JSON.stringify(secrets, null, 4));
}

async function openApiPanel(page) {
    const drawer = page.locator('#rm_api_block');
    if (await drawer.evaluate((el) => el.classList.contains('openDrawer')).catch(() => false)) {
        return;
    }
    await closeAnyOpenTopSettingsDrawer(page).catch(() => {});
    const icon = page.locator('#API-status-top');
    await icon.waitFor({ state: 'visible', timeout: 10_000 });
    await icon.click();
    await page.waitForFunction(() => {
        const el = document.querySelector('#rm_api_block');
        return !!el && el.classList.contains('openDrawer');
    }, null, { timeout: 10_000 });
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({
        scope,
        batchKey: 'server',
        scenarioId: 'connection-profile-display-ux',
        extraConfig: { allowKeysExposure: true },
    });
    markOnboarded({ dataRoot: server.dataRoot });
    seedVertexAiState(server.dataRoot);
});

test.describe('#59 — Connection profile create popup and details display UX', () => {
    test('mobile zh-cn create dialog and details view stay compact, localized, and never leak JSON secrets', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.addInitScript(() => {
            localStorage.setItem('language', 'zh-cn');
        });
        await awaitMainUI(page, server.baseURL);
        await page.waitForFunction(() => document.documentElement.lang === 'zh-cn', null, { timeout: 15_000 });

        await openApiPanel(page);
        await page.locator('#create_connection_profile').click();

        const popup = page.locator('dialog.popup[open]').last();
        await expect(popup.locator('.connection_profile_create_dialog')).toBeVisible({ timeout: 10_000 });

        const summaryText = await popup.locator('.connection_profile_summary_card').innerText();
        expect(summaryText).toContain('Google Vertex AI');
        expect(summaryText).toContain('gemini-2.5-pro');
        expect(summaryText).toContain('Vertex AI 区域');
        expect(summaryText).toContain('global');
        expect(summaryText).toContain('密钥');
        expect(summaryText).toContain('Vertex SA');

        const dialogTextBeforeExpand = await popup.locator('.connection_profile_create_dialog').innerText();
        expect(dialogTextBeforeExpand).not.toContain('OpenRouter');
        expect(dialogTextBeforeExpand).not.toContain('Proxy Preset');
        expect(dialogTextBeforeExpand).not.toContain('<Empty>');
        expect(dialogTextBeforeExpand).not.toContain('service_account');
        expect(dialogTextBeforeExpand).not.toContain('PRIVATE KEY');
        expect(dialogTextBeforeExpand).not.toContain('Cache stable Gemini history');

        const extraDetails = popup.locator('details.connection_profile_extra_details');
        await expect(extraDetails).toBeVisible();
        await expect(extraDetails).not.toHaveAttribute('open', '');
        await expect(popup.locator('.connection_profile_extra_count')).toHaveText('2');

        const nameInput = popup.locator('textarea.popup-input');
        await expect(nameInput).toBeVisible();
        await expect(nameInput).toHaveValue('vertexai gemini-2.5-pro');
        const inputBoxCollapsed = await nameInput.boundingBox();
        expect(inputBoxCollapsed?.height ?? 0).toBeGreaterThanOrEqual(32);

        // Expand Additional settings and verify multiline YAML and full-height input
        await popup.locator('.connection_profile_extra_summary').click();
        await expect(extraDetails).toHaveAttribute('open', '');
        const extraText = await popup.locator('.connection_profile_extra_list').innerText();
        expect(extraText).toContain('推理模板');
        expect(extraText).toContain('DeepSeek');
        expect(extraText).toContain('排除主体参数');
        await expect(popup.locator('.connection_profile_code_value')).toHaveText(EXCLUDE_BODY_YAML);

        const inputBoxExpanded = await nameInput.boundingBox();
        expect(inputBoxExpanded?.height ?? 0).toBeGreaterThanOrEqual(32);

        // Accept and save the profile
        await nameInput.fill('Vertex Pro Clean');
        await popup.locator('.popup-button-ok').click();
        await expect(popup).toHaveCount(0, { timeout: 10_000 });

        await expect.poll(() => {
            const s = JSON.parse(readFileSync(resolve(server.dataRoot, 'default-user', 'settings.json'), 'utf8'));
            return s.extension_settings?.connectionManager?.profiles?.some((p) => p.name === 'Vertex Pro Clean');
        }, { timeout: 10_000 }).toBe(true);

        // Open details view via #view_connection_profile
        await page.locator('#view_connection_profile').click();
        const detailsCard = page.locator('#connection_profile_details_content .connection_profile_details_card');
        await expect(detailsCard).toBeVisible({ timeout: 10_000 });

        const detailsText = await detailsCard.innerText();
        expect(detailsText).toContain('Google Vertex AI');
        expect(detailsText).toContain('gemini-2.5-pro');
        expect(detailsText).toContain('Vertex SA');
        expect(detailsText).toContain('附加设置');
        expect(detailsText).toContain('推理模板');
        expect(detailsText).toContain('排除主体参数');
        expect(detailsText).not.toContain('OpenRouter');
        expect(detailsText).not.toContain('service_account');
    });
});
