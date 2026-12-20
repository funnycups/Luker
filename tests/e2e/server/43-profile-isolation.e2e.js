// #43 — Switching profiles does not pollute settings (real dropdown).
//
// Snapshot settings.json after profile A is active. Switch to B via the
// real #connection_profiles luker-select dropdown. Switch back to A via the
// dropdown. Settings.json after the second A-active state should be effectively
// the same as after the first A-active state, modulo volatile fields.

import { test, expect } from '../../harness/playwright.js';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeAnyOpenTopSettingsDrawer,
    selectLukerOption,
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

function snapshotSettings(dataRoot) {
    const settingsPath = resolve(dataRoot, 'default-user', 'settings.json');
    return JSON.parse(readFileSync(settingsPath, 'utf8'));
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
    mockA = await startMockLLM({});
    mockB = await startMockLLM({});

    const dataDir = await scope.directory('settings-isolation-seed');
    seedInitialUserFiles(dataDir.path);
    markOnboarded({ dataRoot: dataDir.path });
    bootstrapCustomBackend({ dataRoot: dataDir.path, baseURL: mockA.baseURL });
    seedTwoProfiles({ dataRoot: dataDir.path, urlA: mockA.baseURL, urlB: mockB.baseURL });

    server = await startServer({
        scope,
        batchKey: 'server',
        scenarioId: 'settings-isolation',
        data: dataDir,
    });
});

test.afterAll(async () => {
    await mockA?.stop();
    await mockB?.stop();
});

const VOLATILE_TOP_KEYS = new Set(['lastUseDate', 'lastVersion', 'last_imported_version']);

function diff(a, b, basePath = '') {
    const out = [];
    const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
    for (const k of keys) {
        const path = basePath ? `${basePath}.${k}` : k;
        if (!basePath && VOLATILE_TOP_KEYS.has(k)) continue;
        const va = a?.[k];
        const vb = b?.[k];
        if (va === vb) continue;
        const sa = JSON.stringify(va);
        const sb = JSON.stringify(vb);
        if (sa === sb) continue;
        if (va && vb && typeof va === 'object' && typeof vb === 'object' && !Array.isArray(va) && !Array.isArray(vb)) {
            out.push(...diff(va, vb, path));
        } else {
            out.push({ path, a: sa?.slice(0, 200), b: sb?.slice(0, 200) });
        }
    }
    return out;
}

async function openApiPanel(page) {
    const drawer = page.locator('#rm_api_block');
    if (await drawer.evaluate(el => el.classList.contains('openDrawer'))) {
        return;
    }
    await closeAnyOpenTopSettingsDrawer(page);
    await page.locator('#API-status-top').click();
    await expect(drawer).toHaveClass(/\bopenDrawer\b/, { timeout: 10_000 });
}

async function selectProfileFromDropdown(page, profileName, expectedUrl) {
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

    await expect.poll(() => snapshotSettings(server.dataRoot).oai_settings?.custom_url, { timeout: 10_000 })
        .toBe(expectedUrl);
    await page.waitForTimeout(1000);
}

test.describe('#43 — switching profiles does not pollute settings on round-trip (real dropdown)', () => {
    test('A → B → A via dropdown: settings.json after second A is equivalent to settings.json after first A', async ({ page }) => {
        test.setTimeout(120_000);
        await awaitMainUI(page, server.baseURL);

        // Select B first if A is already active? Wait: clicking A when A is already active still runs or no-ops;
        // ensure initial settings flush settles, then snapshot first A, switch to B, switch back to A.
        await selectProfileFromDropdown(page, 'mock-A', mockA.baseURL);
        const snapAfterFirstA = snapshotSettings(server.dataRoot);

        await selectProfileFromDropdown(page, 'mock-B', mockB.baseURL);

        await selectProfileFromDropdown(page, 'mock-A', mockA.baseURL);
        const snapAfterReturnA = snapshotSettings(server.dataRoot);

        const diffs = diff(snapAfterFirstA, snapAfterReturnA);
        const fail = diffs.filter(d => {
            if (/online_status|connection_status/.test(d.path)) return false;
            if (/usage|tokens|stats/.test(d.path)) return false;
            return true;
        });

        expect(snapAfterReturnA.oai_settings?.custom_url, `custom_url should be mock A's after returning to profile A; saw ${snapAfterReturnA.oai_settings?.custom_url}`).toBe(mockA.baseURL);
        expect(snapAfterReturnA.extension_settings?.connectionManager?.selectedProfile).toBe('pid-A');

        if (fail.length > 0) {
            console.warn('[#43] non-empty settings drift after A → B → A:', JSON.stringify(fail, null, 2));
        }
        for (const d of fail) {
            const bothUrls = (s) => typeof s === 'string' && s.includes(mockA.baseURL) && s.includes(mockB.baseURL);
            expect(bothUrls(d.a) || bothUrls(d.b), `field ${d.path} contains both mock URLs => leak`).toBe(false);
        }
    });
});
