// Regression — legacy reverse proxy profiles remain unmigrated and keep using
// their preset proxy credential instead of the stored provider API key.
//
// Historical shape: a cc profile names a legacy proxy preset in `profile.proxy`
// and stores only `profile['proxy-url']`, while the password lives in the
// top-level `proxies` preset array. Loading the app must leave the profile and
// `secrets.json` untouched (no automatic migration to `base-url` / `secret-id`),
// and plugin generations routed through that profile must send the preset's
// proxy password upstream rather than the active OpenAI secret.

import { test, expect } from '../../harness/playwright.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI } from '../_lib/page.js';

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
    server = await startServer({ scope, batchKey: 'regression', scenarioId: '132-proxy-migration-key' });
    markOnboarded({ dataRoot: server.dataRoot });

    const settingsPath = resolve(server.dataRoot, 'default-user', 'settings.json');
    const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
    s.main_api = 'openai';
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
    ext.connectionManager = ext.connectionManager || { profiles: [], selectedProfile: null };
    ext.connectionManager.selectedProfile = null;
    ext.connectionManager.profiles = [{
        id: PROFILE_ID,
        name: PROFILE_NAME,
        api: 'openai',
        mode: 'cc',
        preset: '',
        model: 'mock-gpt-4o',
        proxy: PROXY_PRESET_NAME,
        'proxy-url': mock.baseURL,
        // No 'proxy-password' snapshot — historical shape keeps it in the preset.
    }];
    writeFileSync(settingsPath, JSON.stringify(s, null, 4));

    const secretsPath = resolve(server.dataRoot, 'default-user', 'secrets.json');
    let secrets = {};
    try { secrets = JSON.parse(readFileSync(secretsPath, 'utf8')); } catch { /* first seed */ }
    secrets['api_key_openai'] = [{
        id: 'e2e-stored-openai-key',
        value: STORED_KEY,
        label: 'e2e-mock',
        active: true,
    }];
    secrets['api_key_custom'] = [{
        id: 'e2e-stored-custom-key',
        value: CUSTOM_KEY,
        label: 'e2e-custom-mock',
        active: true,
    }];
    writeFileSync(secretsPath, JSON.stringify(secrets, null, 4));
});

test.afterAll(async () => {
    await mock?.stop();
});

test('legacy reverse proxy profile stays unmigrated and plugin requests use its proxy credential', async ({ page }) => {
    test.setTimeout(120_000);
    await awaitMainUI(page, server.baseURL);

    // Verify no migration rewrote the legacy profile or copied its proxy password into secrets.json.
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

    // Real plugin path through the preserved legacy proxy profile.
    const result = await page.evaluate(async ({ profileName }) => {
        const ctx = window.Luker.getContext();
        try {
            const terminal = await ctx.generateTask({
                taskMessages: [{ role: 'user', content: 'Log the crossing.' }],
                includeCharacterCard: false,
                apiPresetName: profileName,
            });
            return { ok: true, text: String(terminal?.assistantText || '') };
        } catch (err) {
            return { ok: false, error: String(err?.message || err) };
        }
    }, { profileName: PROFILE_NAME });

    expect(result.ok, `plugin generateTask must succeed: ${result.error}`).toBe(true);

    const chatCall = mock.requests.find(r => (r.url || '').includes('/chat/completions'));
    expect(chatCall, 'mock upstream must have received the plugin request').toBeTruthy();
    const wireAuth = String(chatCall.headers?.authorization || '');
    expect(wireAuth, 'upstream must receive the legacy proxy credential, not the stored provider secret').toBe(`Bearer ${PROXY_KEY}`);

    // The inspector must fingerprint the same credential that went on the wire.
    const detail = await page.evaluate(async () => {
        const summaries = await (await fetch('/api/request-inspector/list')).json();
        const chat = summaries.find(x => x.type === 'chat');
        if (!chat) return null;
        return await (await fetch(`/api/request-inspector/${chat.id}`)).json();
    });

    expect(detail, 'inspector must have a chat entry').toBeTruthy();
    expect(detail.apiKeyFingerprint).toBe(`${PROXY_KEY.slice(0, 4)}...${PROXY_KEY.slice(-4)} (${PROXY_KEY.length} chars)`);
});

test('custom source status check omits stale proxy_password and authenticates with stored custom secret', async ({ page }) => {
    test.setTimeout(120_000);
    await awaitMainUI(page, server.baseURL);

    await page.locator('#sys-settings-button > .drawer-toggle').click();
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
