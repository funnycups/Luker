// Connection profile routing, empty-URL error handling, and round-trip settings isolation.

import { test, expect } from '../../harness/playwright.js';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    closeAnyOpenTopSettingsDrawer,
    connectViaApiDrawer,
    reloadAndAwait,
    selectCharacterByName,
    selectLukerOption,
    sendMessageAndAwaitReply,
    waitForConnected,
} from '../_lib/page.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const VOLATILE_TOP_KEYS = new Set(['lastUseDate', 'lastVersion', 'last_imported_version']);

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

function diffSettings(a, b, basePath = '') {
    const out = [];
    const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
    for (const k of keys) {
        const keyPath = basePath ? `${basePath}.${k}` : k;
        if (!basePath && VOLATILE_TOP_KEYS.has(k)) continue;
        const va = a?.[k];
        const vb = b?.[k];
        if (va === vb) continue;
        const sa = JSON.stringify(va);
        const sb = JSON.stringify(vb);
        if (sa === sb) continue;
        if (va && vb && typeof va === 'object' && typeof vb === 'object' && !Array.isArray(va) && !Array.isArray(vb)) {
            out.push(...diffSettings(va, vb, keyPath));
        } else {
            out.push({ path: keyPath, a: sa?.slice(0, 200), b: sb?.slice(0, 200) });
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
}

test.describe.serial('connection profiles routing, error handling, and isolation', () => {
    test('switching via #connection_profiles routes turns to the selected backend and persists across restart', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const mockA = await startMockLLM({
            scriptedReplies: [
                '*Ash answers with the chart still open between you.* "Mock A: the lantern is steady; tell me what the gull rocks looked like."',
                '*Ash sets the brass spyglass down.* "Mock A again — keep going, the wind has not yet shifted."',
            ],
        });
        const mockB = await startMockLLM({
            scriptedReplies: [
                '*A different voice cuts across the watchpost.* "Mock B speaking now — the reef would not have lit that brightly under the old chart."',
                '*Mock B again.* "Hold the next turn. Something is moving past the breakers."',
            ],
        });

        try {
            const dataDir = await resources.directory('profile-switch-seed');
            seedInitialUserFiles(dataDir.path);
            markOnboarded({ dataRoot: dataDir.path });
            bootstrapCustomBackend({ dataRoot: dataDir.path, baseURL: mockA.baseURL });
            seedTwoProfiles({ dataRoot: dataDir.path, urlA: mockA.baseURL, urlB: mockB.baseURL });

            const server = await startServer({
                scope: resources,
                batchKey: 'server',
                scenarioId: 'profile-switch',
                data: dataDir,
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.waitForFunction(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
            }, { timeout: 10_000 }).catch(() => {});

            const beforeA1 = mockA.requests.filter(r => r.url.includes('chat/completions')).length;
            const beforeB1 = mockB.requests.filter(r => r.url.includes('chat/completions')).length;
            await sendMessageAndAwaitReply(page, 'I followed the cliff path north of the gull rocks; the tide is restless.');
            const afterA1 = mockA.requests.filter(r => r.url.includes('chat/completions')).length;
            const afterB1 = mockB.requests.filter(r => r.url.includes('chat/completions')).length;
            expect(afterA1 - beforeA1, 'profile A active: mock A should have received the turn').toBeGreaterThanOrEqual(1);
            expect(afterB1 - beforeB1, 'profile A active: mock B should NOT have received the turn').toBe(0);

            await selectConnectionProfile(page, 'mock-B');
            await waitForConnected(page);
            await closeAnyOpenTopSettingsDrawer(page);

            const beforeA2 = mockA.requests.filter(r => r.url.includes('chat/completions')).length;
            const beforeB2 = mockB.requests.filter(r => r.url.includes('chat/completions')).length;
            await sendMessageAndAwaitReply(page, 'Three breakers north — they do not move with the moon.');
            const afterA2 = mockA.requests.filter(r => r.url.includes('chat/completions')).length;
            const afterB2 = mockB.requests.filter(r => r.url.includes('chat/completions')).length;
            expect(afterB2 - beforeB2, 'profile B active: mock B should have received the turn').toBeGreaterThanOrEqual(1);
            expect(afterA2 - beforeA2, 'profile B active: mock A should NOT have received the turn').toBe(0);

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
        } finally {
            await mockA?.stop();
            await mockB?.stop();
        }
    });

    test('empty profile URL surfaces a user-visible failure instead of hanging', async ({ page, resources }) => {
        test.setTimeout(120_000);
        const server = await startServer({ scope: resources, batchKey: 'server', scenarioId: 'no-url' });
        markOnboarded({ dataRoot: server.dataRoot });
        const settingsPath = resolve(server.dataRoot, 'default-user', 'settings.json');
        const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
        s.main_api = 'openai';
        s.firstRun = false;
        s.oai_settings = s.oai_settings || {};
        s.oai_settings.chat_completion_source = 'custom';
        s.oai_settings.custom_url = '';
        s.oai_settings.custom_model = 'no-such-model';
        s.oai_settings.openai_model = 'no-such-model';
        s.oai_settings.stream_openai = false;
        writeFileSync(settingsPath, JSON.stringify(s, null, 4));

        await awaitMainUI(page, server.baseURL);
        await connectViaApiDrawer(page);
        await selectCharacterByName(page, 'Seraphina');

        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Array.isArray(ctx.chat) && ctx.chat.length >= 1;
        }, { timeout: 10_000 }).catch(() => {});

        const chatLenBefore = await page.evaluate(() => window.Luker.getContext().chat.length);

        const textarea = page.locator('#send_textarea');
        await textarea.fill('The reef shifts under the dark.');
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 10_000 });
        await page.locator('#send_but').click();

        const outcome = await page.evaluate(async () => {
            const deadline = Date.now() + 20_000;
            while (Date.now() < deadline) {
                const ctx = window.Luker.getContext();
                const chat = ctx?.chat || [];
                const last = chat[chat.length - 1];
                const isAsst = last && !last.is_user;
                const isGenerating = !!document.querySelector('#mes_stop:not(.displayNone)');
                const toast = document.querySelector('#toast-container .toast, .toast-error, .toast-warning');
                if (isAsst && !isGenerating && last?.mes && last.mes.length > 5) {
                    return { kind: 'asst-bubble', mes: last.mes.slice(0, 200) };
                }
                if (toast) {
                    return { kind: 'toast', text: toast.textContent.trim().slice(0, 200) };
                }
                await new Promise(r => setTimeout(r, 250));
            }
            return { kind: 'timeout' };
        });

        expect(outcome.kind, `expected user-visible failure signal within 20s; got ${JSON.stringify(outcome)}`).not.toBe('timeout');

        const chatLenAfter = await page.evaluate(() => window.Luker.getContext().chat.length);
        if (outcome.kind === 'asst-bubble') {
            expect(outcome.mes.toLowerCase()).toMatch(/error|fail|url|fetch|invalid|400|500/);
        }
        expect(chatLenAfter).toBeLessThanOrEqual(chatLenBefore + 2);
    });

    test('switching profiles A -> B -> A via dropdown does not pollute settings', async ({ page, resources }) => {
        test.setTimeout(120_000);
        const mockA = await startMockLLM({});
        const mockB = await startMockLLM({});

        try {
            const dataDir = await resources.directory('settings-isolation-seed');
            seedInitialUserFiles(dataDir.path);
            markOnboarded({ dataRoot: dataDir.path });
            bootstrapCustomBackend({ dataRoot: dataDir.path, baseURL: mockA.baseURL });
            seedTwoProfiles({ dataRoot: dataDir.path, urlA: mockA.baseURL, urlB: mockB.baseURL });

            const server = await startServer({
                scope: resources,
                batchKey: 'server',
                scenarioId: 'settings-isolation',
                data: dataDir,
            });

            await awaitMainUI(page, server.baseURL);

            const switchAndFlush = async (profileName, expectedUrl) => {
                await selectConnectionProfile(page, profileName);
                await expect.poll(() => snapshotSettings(server.dataRoot).oai_settings?.custom_url, { timeout: 10_000 })
                    .toBe(expectedUrl);
                await page.waitForTimeout(1000);
            };

            await switchAndFlush('mock-A', mockA.baseURL);
            const snapAfterFirstA = snapshotSettings(server.dataRoot);

            await switchAndFlush('mock-B', mockB.baseURL);

            await switchAndFlush('mock-A', mockA.baseURL);
            const snapAfterReturnA = snapshotSettings(server.dataRoot);

            const diffs = diffSettings(snapAfterFirstA, snapAfterReturnA);
            const fail = diffs.filter(d => {
                if (/online_status|connection_status/.test(d.path)) return false;
                if (/usage|tokens|stats/.test(d.path)) return false;
                return true;
            });

            expect(snapAfterReturnA.oai_settings?.custom_url).toBe(mockA.baseURL);
            expect(snapAfterReturnA.extension_settings?.connectionManager?.selectedProfile).toBe('pid-A');

            for (const d of fail) {
                const bothUrls = (s) => typeof s === 'string' && s.includes(mockA.baseURL) && s.includes(mockB.baseURL);
                expect(bothUrls(d.a) || bothUrls(d.b), `field ${d.path} contains both mock URLs => leak`).toBe(false);
            }
        } finally {
            await mockA?.stop();
            await mockB?.stop();
        }
    });
});
