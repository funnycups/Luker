// Regression — legacy reverse proxy profiles remain unmigrated across server
// startup and UI load, and background/plugin requests routed through the
// legacy profile send its preset proxy credential instead of the stored
// provider API key.
//
// Historical shape: a cc profile names a legacy proxy preset in `profile.proxy`
// and stores only `profile['proxy-url']`, while the password lives in the
// top-level `proxies` preset array. Seeding the legacy `settings.json` and
// `secrets.json` BEFORE `startServer(...)` simulates a real upgrade startup.

import { test, expect } from '../../harness/playwright.js';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeAnyOpenTopSettingsDrawer,
    openUserSettingsDrawer,
    selectLukerOption,
} from '../_lib/page.js';
import {
    closeIterStudio,
    openIterStudio,
    sendIterPrompt,
} from '../_lib/ui-iter-studio.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

test.describe.configure({ mode: 'serial' });

let server, mock;

const PROXY_KEY = 'legacy-proxy-secret-key';
const STORED_KEY = 'stored-provider-secret-key';
const CUSTOM_KEY = 'stored-custom-secret-key';
const STALE_MAIN_PROXY_KEY = 'stale-main-proxy-password';
const PROFILE_NAME = 'e2e-legacy-proxy';
const PROFILE_ID = 'e2e-legacy-proxy-id';
const PROXY_PRESET_NAME = 'e2e-legacy-preset';

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({ scriptedReplies: ['legacy proxy reply.'] });

    // Seed historical settings.json and secrets.json BEFORE starting the server.
    const dataDir = await scope.directory('132-proxy-migration-key-seed');
    const userDir = resolve(dataDir.path, 'default-user');
    const openAiPresetsDir = resolve(userDir, 'OpenAI Settings');
    mkdirSync(openAiPresetsDir, { recursive: true });

    const settingsPath = resolve(userDir, 'settings.json');
    copyFileSync(resolve(REPO_ROOT, 'default/content/settings.json'), settingsPath);
    copyFileSync(resolve(REPO_ROOT, 'default/content/presets/openai/Default.json'), resolve(openAiPresetsDir, 'Default.json'));
    markOnboarded({ dataRoot: dataDir.path });

    const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
    s.main_api = 'openai';
    s.power_user = s.power_user || {};
    s.power_user.auto_connect = false;
    s.oai_settings = s.oai_settings || {};
    s.oai_settings.chat_completion_source = 'openai';
    s.oai_settings.openai_model = 'mock-gpt-4o';
    s.oai_settings.stream_openai = false;
    s.oai_settings.reverse_proxy = '';
    s.oai_settings.proxy_password = STALE_MAIN_PROXY_KEY;

    // Top-level proxy preset store — the password lives HERE, matching the
    // historical shape (`profile.proxy` names the preset).
    s.proxies = [
        { name: 'None', url: '', password: '' },
        { name: PROXY_PRESET_NAME, url: mock.baseURL, password: PROXY_KEY },
    ];

    const ext = (s.extension_settings = s.extension_settings || {});
    ext.workbench = { ai: {} };
    ext.connectionManager = {
        profiles: [{
            id: PROFILE_ID,
            name: PROFILE_NAME,
            api: 'openai',
            mode: 'cc',
            preset: '',
            model: 'mock-gpt-4o',
            proxy: PROXY_PRESET_NAME,
            'proxy-url': mock.baseURL,
        }],
        selectedProfile: null,
        auxiliaryProfile: '',
        auxiliaryPreset: '',
    };
    writeFileSync(settingsPath, JSON.stringify(s, null, 4));

    const secretsPath = resolve(userDir, 'secrets.json');
    const secrets = {
        api_key_openai: [{
            id: 'e2e-stored-openai-key',
            value: STORED_KEY,
            label: 'e2e-mock',
            active: true,
        }],
        api_key_custom: [{
            id: 'e2e-stored-custom-key',
            value: CUSTOM_KEY,
            label: 'e2e-custom-mock',
            active: true,
        }],
    };
    writeFileSync(secretsPath, JSON.stringify(secrets, null, 4));

    server = await startServer({
        scope,
        batchKey: 'regression',
        scenarioId: '132-proxy-migration-key',
        data: dataDir,
    });
});

test.afterAll(async () => {
    await mock?.stop();
});

test('legacy reverse proxy profile stays unmigrated and plugin requests via UI use its proxy credential', async ({ page }) => {
    test.setTimeout(120_000);
    await awaitMainUI(page, server.baseURL);

    // Verify no startup or UI-load migration rewrote the legacy profile or copied its proxy password into secrets.json.
    const settingsPath = resolve(server.dataRoot, 'default-user', 'settings.json');
    const secretsPath = resolve(server.dataRoot, 'default-user', 'secrets.json');

    const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
    const profile = s.extension_settings?.connectionManager?.profiles?.find(x => x.id === PROFILE_ID);
    expect(profile, 'legacy proxy profile must remain present').toBeTruthy();
    expect(profile.proxy).toBe(PROXY_PRESET_NAME);
    expect(profile['proxy-url']).toBe(mock.baseURL);
    expect(profile['base-url']).toBeUndefined();
    expect(profile['secret-id']).toBeUndefined();

    const secrets = JSON.parse(readFileSync(secretsPath, 'utf8'));
    const allSecretValues = Object.values(secrets)
        .flatMap(entries => Array.isArray(entries) ? entries.map(e => e?.value) : [entries]);
    expect(allSecretValues, 'secrets.json must not be mutated with the legacy proxy password').not.toContain(PROXY_KEY);

    // Bind the legacy proxy profile as the global auxiliary model through the visible API Connections UI.
    await page.locator('#API-status-top').click();
    await expect(page.locator('#rm_api_block')).toHaveClass(/\bopenDrawer\b/, { timeout: 5000 });
    await page.locator('#rm_api_block .connection_profile_mode_tab[data-mode="auxiliary"]').click();
    await selectLukerOption(page, page.locator('#connection_auxiliary_profile'), PROFILE_NAME);
    await closeAnyOpenTopSettingsDrawer(page);

    // Drive a real Workbench AI iteration turn so the plugin task pipeline resolves the legacy profile.
    const win = await openIterStudio(page, 'preset', { scope: 'preset', newSession: true });
    await sendIterPrompt(page, 'preset', 'Log the crossing.', { waitForSettle: false });

    // Confirm the real first-time "Connecting To Proxy" security dialog when connecting to the legacy proxy URL.
    const proxyConfirm = page.locator('dialog.popup[open]', { hasText: /Connecting To Proxy|连接代理|連接代理/i });
    await expect(proxyConfirm).toBeVisible({ timeout: 10_000 });
    await proxyConfirm.locator('.popup-button-ok').click();

    await expect(win.locator('.wb-msg-ai')).toContainText('legacy proxy reply.', { timeout: 30_000 });
    await closeIterStudio(page);

    const chatCall = mock.requests.find(r => (r.url || '').includes('/chat/completions'));
    expect(chatCall, 'mock upstream must have received the Workbench plugin request').toBeTruthy();
    const wireAuth = String(chatCall.headers?.authorization || '');
    expect(wireAuth, 'upstream must receive the legacy proxy credential, not the stored provider secret').toBe(`Bearer ${PROXY_KEY}`);

    // Open Request Inspector through the visible User Settings UI and verify the rendered credential fingerprint.
    const expectedFingerprint = `${PROXY_KEY.slice(0, 4)}...${PROXY_KEY.slice(-4)} (${PROXY_KEY.length} chars)`;
    await openUserSettingsDrawer(page);
    await page.locator('#request_inspector_button').click();
    const firstChatRow = page.locator('.ri-container .ri-row').first();
    await expect(firstChatRow).toBeVisible({ timeout: 10_000 });
    await firstChatRow.click();
    await expect(page.locator('.ri-detail')).toContainText(expectedFingerprint, { timeout: 10_000 });
    await page.keyboard.press('Escape');
});

test('custom source status check omits stale proxy_password and authenticates with stored custom secret', async ({ page }) => {
    test.setTimeout(120_000);
    await awaitMainUI(page, server.baseURL);

    await page.locator('#API-status-top').click();
    await expect(page.locator('#rm_api_block')).toHaveClass(/\bopenDrawer\b/, { timeout: 5000 });
    await page.locator('#chat_completion_source').selectOption('custom');
    await page.locator('#custom_api_url_text').fill(mock.baseURL);

    const statusReqPromise = page.waitForRequest(
        req => req.url().includes('/api/backends/chat-completions/status') && req.method() === 'POST',
    );
    const statusResPromise = page.waitForResponse(
        res => res.url().includes('/api/backends/chat-completions/status') && res.request().method() === 'POST',
    );

    await page.locator('#api_button_openai').click();
    const statusReq = await statusReqPromise;
    const statusRes = await statusResPromise;
    expect(statusRes.ok()).toBe(true);

    const statusBody = statusReq.postDataJSON();
    expect(statusBody.chat_completion_source).toBe('custom');
    expect(statusBody.custom_url).toBe(mock.baseURL);
    expect(statusBody).not.toHaveProperty('proxy_password');
    expect(statusBody).not.toHaveProperty('reverse_proxy');
    expect(statusBody).not.toHaveProperty('base_url');

    const statusPayload = await statusRes.json();
    expect(Array.isArray(statusPayload?.data)).toBe(true);
    expect(statusPayload.data.map(m => m.id)).toContain('mock-gpt-4o');

    const modelsCall = [...mock.requests].reverse().find(r => (r.url || '').includes('/models'));
    expect(modelsCall, 'mock upstream must have received the /models status request').toBeTruthy();
    expect(String(modelsCall.headers?.authorization || '')).toBe(`Bearer ${CUSTOM_KEY}`);
});
