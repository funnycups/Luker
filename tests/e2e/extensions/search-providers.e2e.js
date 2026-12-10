import { test, expect } from '../../harness/playwright.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI } from '../_lib/page.js';
import {
    ensureSettingsGroupOpen,
    getExtensionSettingField,
    openExtensionSettingsCard,
    setExtensionSettingField,
} from '../_lib/ui-workbench.js';

let server, mock;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({ scriptedReplies: ['ok'] });
    server = await startServer({ scope, batchKey: 'extensions', scenarioId: 'search-providers' });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
});

test.afterAll(async () => {

    await mock?.stop();
});

function readSearchToolsSettings(dataRoot) {
    const path = resolve(dataRoot, 'default-user', 'settings.json');
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    return settings?.extension_settings?.search_tools || {};
}

test.describe('search providers settings panel', () => {
    test('every provider renders its fields and persists a change', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        const searchCard = await openExtensionSettingsCard(page, 'search-tools');

        const providerField = await getExtensionSettingField(searchCard, 'provider');
        const providerSelect = providerField.locator('select').first();
        await providerSelect.waitFor({ state: 'visible' });

        const ids = await providerSelect.locator('option').evaluateAll(options => options.map(o => o.value));
        expect(ids).toEqual(expect.arrayContaining(['ddg', 'searxng', 'brave', 'tavily', 'exa', 'serper', 'serpapi', 'zai']));

        // Providers with a secret key show the API-key row.
        for (const id of ['tavily', 'exa', 'serper', 'serpapi', 'zai', 'brave']) {
            await providerSelect.selectOption(id);
            await expect(searchCard.locator('.lss-field:not([hidden]) .manage-api-keys')).toHaveCount(1);
        }

        // Expand Search engine options group to inspect per-provider fields.
        await ensureSettingsGroupOpen(searchCard, 'engine');

        // Safe search is shown only where supported.
        for (const [id, expected] of [['tavily', 1], ['serper', 0], ['zai', 0]]) {
            await providerSelect.selectOption(id);
            await expect(searchCard.locator(`.lss-field[data-field-key="providers.${id}.safeSearch"]:not([hidden])`)).toHaveCount(expected);
        }

        // Change a field and confirm it persists to settings.json.
        await providerSelect.selectOption('tavily');
        await setExtensionSettingField(searchCard, 'providers.tavily.searchDepth', 'advanced', { groupId: 'engine' });
        await expect.poll(() => readSearchToolsSettings(server.dataRoot)?.providers?.tavily?.searchDepth, { timeout: 10_000 }).toBe('advanced');
    });

    test('POST /api/search/query runs a real DuckDuckGo search', async ({ page }) => {
        // CSRF protection is enabled, so the request carries the same
        // session-bound token the browser client sends on every write.
        const csrfResp = await page.request.get(`${server.baseURL}/csrf-token`);
        const { token } = await csrfResp.json();
        const response = await page.request.post(`${server.baseURL}/api/search/query`, {
            data: { provider: 'ddg', query: 'capybara', max_results: 3 },
            headers: { 'X-CSRF-Token': token },
        });
        expect(response.ok()).toBe(true);
        const payload = await response.json();
        expect(payload.provider).toBe('ddg');
        expect(typeof payload.result_count).toBe('number');
        expect(Array.isArray(payload.results)).toBe(true);
        for (const result of payload.results) {
            expect(typeof result.title).toBe('string');
            expect(result.url).toMatch(/^https?:\/\//);
        }
    });
});
