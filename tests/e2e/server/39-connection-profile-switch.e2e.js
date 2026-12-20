// #39 — Save connection profile → list → switch → request goes to that backend.
//
// Real UI version: switch active profile via the real
// `#connection_profiles` luker-select dropdown in the API Connections drawer.
// Two mock LLM endpoints, two profiles A→mockA / B→mockB seeded in
// settings.json before server startup. After loading the UI, change selection
// via the visible dropdown and confirm the next sent turn lands at the
// corresponding mock.

import { test, expect } from '../../harness/playwright.js';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeAnyOpenTopSettingsDrawer,
    reloadAndAwait,
    selectCharacterByName,
    selectLukerOption,
    sendMessageAndAwaitReply,
    waitForConnected,
} from '../_lib/page.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

let server, mockA, mockB;

function seedInitialUserFiles(dataRoot) {
    const userDir = resolve(dataRoot, 'default-user');
    const openAiPresetsDir = resolve(userDir, 'OpenAI Settings');
    mkdirSync(openAiPresetsDir, { recursive: true });
    copyFileSync(resolve(REPO_ROOT, 'default/content/settings.json'), resolve(userDir, 'settings.json'));
    copyFileSync(resolve(REPO_ROOT, 'default/content/presets/openai/Default.json'), resolve(openAiPresetsDir, 'Default.json'));
}

function seedTwoProfiles({ dataRoot, urlA, urlB }) {
    const settingsPath = resolve(dataRoot, 'default-user', 'settings.json');
    const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
    s.extension_settings = s.extension_settings || {};
    const profileA = {
        id: 'pid-A',
        name: 'mock-A',
        api: 'custom',
        mode: 'cc',
        preset: '',
        model: 'mock-gpt-4o',
        proxy: '',
        instruct: '',
        context: '',
        sysprompt: '',
        'sysprompt-state': false,
        'instruct-state': false,
        tokenizer: '',
        'stop-strings': '',
        'api-url': urlA,
    };
    const profileB = { ...profileA, id: 'pid-B', name: 'mock-B', 'api-url': urlB };
    s.extension_settings.connectionManager = {
        profiles: [profileA, profileB],
        selectedProfile: 'pid-A',
    };
    writeFileSync(settingsPath, JSON.stringify(s, null, 4));
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mockA = await startMockLLM({ scriptedReplies: [
        '*Ash answers with the chart still open between you.* "Mock A: the lantern is steady; tell me what the gull rocks looked like."',
        '*Ash sets the brass spyglass down.* "Mock A again — keep going, the wind has not yet shifted."',
    ] });
    mockB = await startMockLLM({ scriptedReplies: [
        '*A different voice cuts across the watchpost.* "Mock B speaking now — the reef would not have lit that brightly under the old chart."',
        '*Mock B again.* "Hold the next turn. Something is moving past the breakers."',
    ] });

    const dataDir = await scope.directory('profile-switch-seed');
    seedInitialUserFiles(dataDir.path);
    markOnboarded({ dataRoot: dataDir.path });
    bootstrapCustomBackend({ dataRoot: dataDir.path, baseURL: mockA.baseURL });
    seedTwoProfiles({ dataRoot: dataDir.path, urlA: mockA.baseURL, urlB: mockB.baseURL });

    server = await startServer({
        scope,
        batchKey: 'server',
        scenarioId: 'profile-switch',
        data: dataDir,
    });
});

test.afterAll(async () => {
    await mockA?.stop();
    await mockB?.stop();
});

async function openApiPanel(page) {
    const drawer = page.locator('#rm_api_block');
    if (await drawer.evaluate(el => el.classList.contains('openDrawer'))) {
        return;
    }
    await closeAnyOpenTopSettingsDrawer(page);
    await page.locator('#API-status-top').click();
    await expect(drawer).toHaveClass(/\bopenDrawer\b/, { timeout: 10_000 });
}

async function selectConnectionProfile(page, profileName) {
    await openApiPanel(page);
    const sel = page.locator('#connection_profiles');
    await sel.waitFor({ state: 'attached', timeout: 10_000 });
    await page.waitForFunction((name) => {
        const s = document.querySelector('#connection_profiles');
        return Boolean(s && Array.from(s.options).some(o => o.textContent === name));
    }, profileName, { timeout: 10_000 });

    await selectLukerOption(page, sel, { label: profileName });

    await page.waitForFunction((name) => {
        const ctx = window.Luker?.getContext?.();
        const cm = ctx?.extensionSettings?.connectionManager;
        if (!cm) return false;
        const active = cm.profiles?.find(p => p.id === cm.selectedProfile);
        return active?.name === name;
    }, profileName, { timeout: 10_000 });
    await waitForConnected(page);
    await closeAnyOpenTopSettingsDrawer(page);
}

test.describe('#39 — connection profile switching routes per backend (real dropdown)', () => {
    test('switch via #connection_profiles dropdown flips which mock receives the next turn', async ({ page }) => {
        test.setTimeout(180_000);
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');

        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
        }, { timeout: 10_000 }).catch(() => {});

        // Profile A active by virtue of seed. Send turn 1 → should hit mock A.
        const beforeA1 = mockA.requests.filter(r => r.url.includes('chat/completions')).length;
        const beforeB1 = mockB.requests.filter(r => r.url.includes('chat/completions')).length;
        await sendMessageAndAwaitReply(page, 'I followed the cliff path north of the gull rocks; the tide is restless.');
        const afterA1 = mockA.requests.filter(r => r.url.includes('chat/completions')).length;
        const afterB1 = mockB.requests.filter(r => r.url.includes('chat/completions')).length;
        expect(afterA1 - beforeA1, 'profile A active: mock A should have received the turn').toBeGreaterThanOrEqual(1);
        expect(afterB1 - beforeB1, 'profile A active: mock B should NOT have received the turn').toBe(0);

        // Switch to profile B via the visible luker-select dropdown.
        await selectConnectionProfile(page, 'mock-B');

        const beforeA2 = mockA.requests.filter(r => r.url.includes('chat/completions')).length;
        const beforeB2 = mockB.requests.filter(r => r.url.includes('chat/completions')).length;
        await sendMessageAndAwaitReply(page, 'Three breakers north — they do not move with the moon.');
        const afterA2 = mockA.requests.filter(r => r.url.includes('chat/completions')).length;
        const afterB2 = mockB.requests.filter(r => r.url.includes('chat/completions')).length;
        expect(afterB2 - beforeB2, 'profile B active: mock B should have received the turn').toBeGreaterThanOrEqual(1);
        expect(afterA2 - beforeA2, 'profile B active: mock A should NOT have received the turn').toBe(0);

        // Restart server; both profiles must still be present on disk.
        await server.restart();
        await reloadAndAwait(page, server.baseURL);
        const persisted = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            const cm = ctx.extensionSettings?.connectionManager;
            return {
                count: cm?.profiles?.length || 0,
                names: (cm?.profiles || []).map(p => p.name).sort(),
            };
        });
        expect(persisted.count).toBe(2);
        expect(persisted.names).toEqual(['mock-A', 'mock-B']);
    });
});
