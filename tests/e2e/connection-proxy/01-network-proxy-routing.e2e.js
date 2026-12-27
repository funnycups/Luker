// Connection profile network proxy: UI persistence, slash commands, plugin request routing, and Request Inspector sanitization.

import { test, expect } from '../../harness/playwright.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { startRecordingProxy } from '../_lib/recording-proxy.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    selectCharacterByName,
    sendMessageAndAwaitReply,
    closeAnyOpenTopSettingsDrawer,
    openInlineDrawer,
    reloadAndAwait,
} from '../_lib/page.js';

const PROFILE_NAME = 'e2e-network-proxy';
const settingsWrite = /\/api\/settings\/(?:save|patch)$/;

async function openApiConnectionsDrawer(page) {
    const apiBlock = page.locator('#rm_api_block');
    const isApiOpen = await apiBlock.evaluate(el => el.classList.contains('openDrawer')).catch(() => false);
    if (!isApiOpen) {
        await page.locator('#API-status-top').click();
        await page.waitForFunction(() => document.getElementById('rm_api_block')?.classList.contains('openDrawer'), null, { timeout: 10_000 });
    }
}

async function openAdvancedProfileSettings(page) {
    await openApiConnectionsDrawer(page);
    await openInlineDrawer(page, 'rm_api_block');
}

function readSettingsFromDisk(dataRoot) {
    const settingsPath = resolve(dataRoot, 'default-user', 'settings.json');
    return JSON.parse(readFileSync(settingsPath, 'utf8'));
}

function readProfileFromDisk(dataRoot, name = PROFILE_NAME) {
    const settings = readSettingsFromDisk(dataRoot);
    return (settings.extension_settings?.connectionManager?.profiles || []).find(profile => profile.name === name);
}

test.describe.serial('profile network proxy UI, persistence, and slash commands', () => {
    let scope;
    let server;
    let mock;
    let proxy;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'profile-network-proxy-ui' });
        mock = await startMockLLM({
            scriptedReplies: [
                '*Ash checks the line, then nods.* "The proxy kept the lantern lit."',
                '*Ash checks the line again.* "The proxy kept the lantern lit."',
            ],
        });
        proxy = await startRecordingProxy();
        server = await startServer({ scope, batchKey: 'server', scenarioId: 'profile-network-proxy' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL, name: PROFILE_NAME });
    });

    test.afterAll(async () => {
        await proxy?.stop();
        await mock?.stop();
        await scope?.dispose();
    });

    test('Advanced Network Proxy persists on the profile and routes the chat request through it', async ({ page }) => {
        test.setTimeout(180_000);

        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

        await openAdvancedProfileSettings(page);
        const input = page.locator('#connection_profile_network_proxy');
        await input.waitFor({ state: 'attached', timeout: 10_000 });
        await page.locator('#connection_profile_network_proxy_block').scrollIntoViewIfNeeded();
        await expect(input).toHaveValue('');

        await input.fill(proxy.baseURL);
        await input.dispatchEvent('change');

        // Explicit-save contract: unsaved Advanced edits mark the profile dirty without mutating the saved profile on disk.
        await expect(page.locator('#connection_profile_unsaved_badge')).toBeVisible({ timeout: 5_000 });
        await expect(page.locator('#update_connection_profile')).toHaveClass(/\bconnection_profile_dirty\b/);
        expect(readProfileFromDisk(server.dataRoot)?.['network-proxy']).toBeUndefined();

        // Unsaved live edits still take effect immediately for main-chat requests.
        await closeAnyOpenTopSettingsDrawer(page);
        const proxyHitsUnsaved = proxy.requests.length;
        const { text: unsavedText } = await sendMessageAndAwaitReply(page, 'Does the unsaved proxy route hold?');
        expect(unsavedText).toContain('proxy kept the lantern lit');
        await expect.poll(() => proxy.requests.length, { timeout: 10_000 }).toBeGreaterThan(proxyHitsUnsaved);

        // Clicking Save explicitly persists the network proxy onto the profile and clears dirty state.
        await openAdvancedProfileSettings(page);
        await page.locator('#update_connection_profile').click();
        await expect.poll(() => readProfileFromDisk(server.dataRoot)?.['network-proxy'], { timeout: 10_000 }).toBe(proxy.baseURL);
        await expect(page.locator('#connection_profile_unsaved_badge')).toBeHidden({ timeout: 5_000 });

        await closeAnyOpenTopSettingsDrawer(page);
        const proxyHitsBefore = proxy.requests.length;
        const { text } = await sendMessageAndAwaitReply(page, 'The tide turned; did the relay hold?');
        expect(text).toContain('proxy kept the lantern lit');
        await expect.poll(() => proxy.requests.length, { timeout: 10_000 }).toBeGreaterThan(proxyHitsBefore);

        const chatHits = proxy.requests.filter(request => request.url.includes('/v1/chat/completions'));
        expect(chatHits.length, `expected the chat completion to traverse the proxy; observed=${JSON.stringify(proxy.requests)}`).toBeGreaterThan(0);

        await server.restart();
        await reloadAndAwait(page, server.baseURL);
        await openAdvancedProfileSettings(page);
        await expect(page.locator('#connection_profile_network_proxy')).toHaveValue(proxy.baseURL);

        await page.locator('#connection_profile_network_proxy').fill('');
        await page.locator('#connection_profile_network_proxy').dispatchEvent('change');
        await expect(page.locator('#connection_profile_unsaved_badge')).toBeVisible({ timeout: 5_000 });
        expect(readProfileFromDisk(server.dataRoot)?.['network-proxy']).toBe(proxy.baseURL);

        await page.locator('#update_connection_profile').click();
        await expect.poll(() => {
            const profile = readProfileFromDisk(server.dataRoot);
            return profile ? Object.hasOwn(profile, 'network-proxy') : true;
        }, { timeout: 10_000 }).toBe(false);
        await expect(page.locator('#connection_profile_unsaved_badge')).toBeHidden({ timeout: 5_000 });
    });

    test('a profile update shows success after storage confirms the write', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await openApiConnectionsDrawer(page);
        const updatedModel = `e2e-updated-model-${Date.now()}`;
        const modelInput = page.locator('#custom_model_id');
        await modelInput.fill(updatedModel);
        await expect.poll(() => readSettingsFromDisk(server.dataRoot)?.oai_settings?.custom_model, { timeout: 10_000 }).toBe(updatedModel);

        let releaseWrite;
        const writeGate = new Promise(resolvePromise => { releaseWrite = resolvePromise; });
        await page.route(settingsWrite, async route => {
            await writeGate;
            await route.continue();
        });

        const success = page.getByText('Connection profile updated', { exact: true });
        try {
            await Promise.all([
                page.waitForRequest(settingsWrite),
                page.locator('#update_connection_profile').click(),
            ]);
            await expect(success).toBeHidden();
        } finally {
            releaseWrite();
        }
        await expect(success).toBeVisible();
        expect(readProfileFromDisk(server.dataRoot)?.model).toBe(updatedModel);
    });

    test('profile slash commands report success only when the changes are stored', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        const name = `e2e-profile-command-${Date.now()}`;
        const result = await page.evaluate(async profileName => {
            const { pipe } = await window.Luker.getContext().executeSlashCommandsWithOptions(`/profile-create ${profileName}`);
            return pipe;
        }, name);
        expect(result).toBe(name);
        expect(readProfileFromDisk(server.dataRoot, name)?.name).toBe(name);

        await openApiConnectionsDrawer(page);
        const unsavedModel = `e2e-unsaved-model-${Date.now()}`;
        await page.locator('#custom_model_id').fill(unsavedModel);
        await expect.poll(() => readSettingsFromDisk(server.dataRoot)?.oai_settings?.custom_model, { timeout: 10_000 }).toBe(unsavedModel);

        await page.route(settingsWrite, route => route.fulfill({ status: 500, json: { error: 'Test write failure' } }));
        const failedUpdate = await page.evaluate(async () => {
            const { pipe } = await window.Luker.getContext().executeSlashCommandsWithOptions('/profile-update');
            return pipe;
        });
        expect(failedUpdate).toBe('');
        await expect(page.getByText('Settings could not be saved', { exact: true })).toBeVisible();
        expect(readProfileFromDisk(server.dataRoot, name)?.model).not.toBe(unsavedModel);

        await page.unroute(settingsWrite);
        const savedUpdate = await page.evaluate(async () => {
            const { pipe } = await window.Luker.getContext().executeSlashCommandsWithOptions('/profile-update');
            return pipe;
        });
        expect(savedUpdate).toBe(name);
        expect(readProfileFromDisk(server.dataRoot, name)?.model).toBe(unsavedModel);
    });
});

test.describe.serial('plugin and inspector network proxy routing', () => {
    test('ConnectionManagerRequestService carries the profile network proxy', async ({ page, resources }) => {
        test.setTimeout(120_000);
        const pluginProfile = 'e2e-plugin-network-proxy';
        const mock = await startMockLLM({ scriptedReplies: ['The plugin relay reached the far lantern.'] });
        const proxy = await startRecordingProxy();

        try {
            const server = await startServer({ scope: resources, batchKey: 'generation', scenarioId: 'plugin-network-proxy' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({
                dataRoot: server.dataRoot,
                baseURL: mock.baseURL,
                name: pluginProfile,
                api: 'custom',
                profileOverrides: { 'network-proxy': proxy.baseURL },
            });

            await awaitMainUI(page, server.baseURL);

            const result = await page.evaluate(async ({ profileName }) => {
                const { ConnectionManagerRequestService } = await import('/scripts/extensions/shared.js');
                const profile = window.Luker.getContext().extensionSettings.connectionManager.profiles
                    .find(candidate => candidate.name === profileName);
                if (!profile) return { ok: false, error: `profile not found: ${profileName}` };

                try {
                    const response = await ConnectionManagerRequestService.sendRequest(
                        profile.id,
                        [{ role: 'user', content: 'Relay the tide reading.' }],
                        128,
                        { stream: false, extractData: true },
                    );
                    return { ok: true, content: response?.content || '' };
                } catch (error) {
                    return { ok: false, error: String(error?.message || error) };
                }
            }, { profileName: pluginProfile });

            expect(result.ok, `plugin call failed: ${result.error}`).toBe(true);
            expect(result.content).toContain('plugin relay reached the far lantern');

            const chatHits = proxy.requests.filter(request => request.url.includes('/v1/chat/completions'));
            expect(chatHits.length, `expected the plugin request to traverse the proxy; observed=${JSON.stringify(proxy.requests)}`).toBeGreaterThan(0);
        } finally {
            await proxy?.stop();
            await mock?.stop();
        }
    });

    test('inspector reports the profile network proxy without credentials', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const inspectorProfile = 'e2e-inspector-proxy';
        const proxyUser = 'relay-user';
        const proxySecret = 'relay-secret';
        const mock = await startMockLLM({
            scriptedReplies: ['*Ash taps the lantern frame.* "The relay held, and the log shows the route."'],
        });
        const proxy = await startRecordingProxy();

        try {
            const server = await startServer({ scope: resources, batchKey: 'regression', scenarioId: 'inspector-network-proxy' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({
                dataRoot: server.dataRoot,
                baseURL: mock.baseURL,
                name: inspectorProfile,
                api: 'custom',
                profileOverrides: {
                    'network-proxy': proxy.baseURL.replace('http://', `http://${proxyUser}:${proxySecret}@`),
                },
            });

            const settingsPath = resolve(server.dataRoot, 'default-user', 'settings.json');
            const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
            settings.extension_settings = settings.extension_settings || {};
            settings.extension_settings.memory_graph = {
                ...(settings.extension_settings.memory_graph || {}),
                enabled: false,
            };
            writeFileSync(settingsPath, JSON.stringify(settings, null, 4));

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            const proxyHitsBefore = proxy.requests.length;
            await sendMessageAndAwaitReply(page, 'Log which relay carried this tide report.');
            expect(proxy.requests.length, 'the chat turn must go through the profile proxy').toBeGreaterThan(proxyHitsBefore);

            await page.locator('#user-settings-button .drawer-toggle').click();
            await page.waitForFunction(() => {
                const el = document.getElementById('user-settings-block');
                return el && !el.classList.contains('closedDrawer');
            }, { timeout: 5000 });
            await page.locator('#request_inspector_button').click();
            const chatRow = page.locator('.ri-row').first();
            await chatRow.waitFor({ state: 'visible', timeout: 10_000 });
            await chatRow.click();

            const proxyRow = page.locator('.ri-kv tr', { hasText: 'Network Proxy' }).first();
            await proxyRow.waitFor({ state: 'visible', timeout: 10_000 });
            const displayed = (await proxyRow.locator('td').nth(1).innerText()).trim();

            expect(displayed).toBe(`Profile proxy \u00B7 ${proxy.baseURL}`);
            expect(displayed).not.toContain(proxySecret);
            expect(displayed).not.toContain(proxyUser);
        } finally {
            await proxy?.stop();
            await mock?.stop();
        }
    });
});
