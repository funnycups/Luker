import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    selectCharacterByName,
    getChatSnapshot,
    abortGenerationViaUI,
    closeAnyOpenTopSettingsDrawer,
    openInlineDrawer,
    reloadAndAwait,
} from '../_lib/page.js';

async function bootTimeoutScenario(scope, {
    scenarioId,
    mockOptions,
    streamStall = null,
    stream = true,
    profileName,
    profileOverrides,
}) {
    const mock = await startMockLLM(mockOptions);
    if (streamStall) mock.setStreamStall(streamStall);
    const server = await startServer({ scope, batchKey: 'generation', scenarioId });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL, stream });
    appendConnectionProfile({
        dataRoot: server.dataRoot,
        baseURL: mock.baseURL,
        name: profileName,
        ...(profileOverrides ? { profileOverrides } : {}),
    });
    return { server, mock };
}

async function openAdvancedProfileSettings(page) {
    const apiBlock = page.locator('#rm_api_block');
    const isApiOpen = await apiBlock.evaluate(el => el.classList.contains('openDrawer')).catch(() => false);
    if (!isApiOpen) {
        await page.locator('#API-status-top').click();
        await page.waitForFunction(() => document.getElementById('rm_api_block')?.classList.contains('openDrawer'), null, { timeout: 10_000 });
    }
    await openInlineDrawer(page, 'rm_api_block');
}

test.describe('generation-timeout: request timeout, UI persistence, and retry behavior', () => {
    test('streaming chunk gap beyond the profile timeout aborts generation and cancels the server job', async ({ resources, page }) => {
        test.setTimeout(120_000);
        const reply = 'first beacon lantern stays lit while the tide turns and the reef whispers back to us';
        const { server, mock } = await bootTimeoutScenario(resources, {
            scenarioId: 'timeout-stream-gap',
            mockOptions: { scriptedReplies: [reply] },
            streamStall: { afterChunks: 1, stallMs: 30_000 },
            profileName: 'e2e-timeout',
            profileOverrides: { 'request-timeout': 2 },
        });
        try {
            const abortRequests = [];
            const abortResponses = [];
            page.on('request', (req) => {
                const url = req.url();
                if (url.includes('/api/generation/') && url.endsWith('/abort') && req.method() === 'POST') abortRequests.push(url);
            });
            page.on('response', (resp) => {
                const url = resp.url();
                if (url.includes('/api/generation/') && url.endsWith('/abort')) abortResponses.push(resp.status());
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            await page.locator('#send_textarea').fill('The lantern needs another turn before the tide shifts.');
            await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
            await page.locator('#send_but').click();

            await page.waitForFunction(() => {
                const bubbles = document.querySelectorAll('#chat .mes:not([is_user="true"])');
                for (const b of bubbles) {
                    if ((b.querySelector('.mes_text')?.innerText || '').includes('first')) return true;
                }
                return false;
            }, { timeout: 20_000 });

            await expect.poll(() => abortRequests.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
            await expect.poll(() => abortResponses.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);

            expect(abortRequests).toHaveLength(1);
            expect(abortRequests[0]).toMatch(/\/api\/generation\/[0-9a-f-]{8,}\/abort$/i);
            expect(abortResponses.length).toBeGreaterThanOrEqual(1);
            expect(abortResponses[0]).toBeGreaterThanOrEqual(200);
            expect(abortResponses[0]).toBeLessThan(300);

            await page.waitForFunction(() => {
                const el = document.querySelector('#send_but');
                return !!el && !el.classList.contains('displayNone');
            }, { timeout: 15_000 });

            const chatCalls = mock.requests.filter(r => (r.url || '').includes('/chat/completions'));
            expect(chatCalls).toHaveLength(1);

            const snapshot = await getChatSnapshot(page);
            const assistantTexts = (snapshot.messages || []).filter(m => !m.is_user).map(m => String(m.mes || '')).join('\n');
            expect(assistantTexts).not.toContain('whispers');
        } finally {
            await mock.stop();
        }
    });

    test('non-streaming wait beyond the profile timeout aborts before any head frame', async ({ resources, page }) => {
        test.setTimeout(120_000);
        const { server, mock } = await bootTimeoutScenario(resources, {
            scenarioId: 'timeout-nonstream',
            mockOptions: {
                scriptedReplies: ['*Ash checks the chart twice before answering.*'],
                latencyMs: 8_000,
            },
            stream: false,
            profileName: 'e2e-timeout-ns',
            profileOverrides: { 'request-timeout': 2 },
        });
        try {
            const abortRequests = [];
            const generateBodies = [];
            page.on('request', (req) => {
                const url = req.url();
                if (url.includes('/api/generation/') && url.endsWith('/abort') && req.method() === 'POST') abortRequests.push(url);
                if (url.includes('/api/backends/chat-completions/generate') && req.method() === 'POST') {
                    try { generateBodies.push(JSON.parse(req.postData() || '{}')); } catch { generateBodies.push({}); }
                }
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            await page.locator('#send_textarea').fill('Chart the reef line before dawn, no streaming.');
            await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
            await page.locator('#send_but').click();

            await expect.poll(() => abortRequests.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
            expect(abortRequests[0]).toMatch(/\/api\/generation\/[0-9a-f-]{8,}\/abort$/i);

            const withTimeout = generateBodies.filter(b => b?.luker_generation?.request_timeout_ms === 2000);
            expect(withTimeout.length).toBeGreaterThanOrEqual(1);

            const chatCalls = mock.requests.filter(r => (r.url || '').includes('/chat/completions'));
            expect(chatCalls).toHaveLength(1);

            await page.waitForFunction(() => {
                const el = document.querySelector('#send_but');
                return !!el && !el.classList.contains('displayNone');
            }, { timeout: 15_000 });
        } finally {
            await mock.stop();
        }
    });

    test('a profile without request-timeout never times out on its own; manual stop still works', async ({ resources, page }) => {
        test.setTimeout(120_000);
        const { server, mock } = await bootTimeoutScenario(resources, {
            scenarioId: 'timeout-disabled',
            mockOptions: { scriptedReplies: ['first beacon lantern stays lit while the tide turns'] },
            streamStall: { afterChunks: 1, stallMs: 30_000 },
            profileName: 'e2e-no-timeout',
        });
        try {
            const abortRequests = [];
            page.on('request', (req) => {
                const url = req.url();
                if (url.includes('/api/generation/') && url.endsWith('/abort') && req.method() === 'POST') abortRequests.push(url);
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            await page.locator('#send_textarea').fill('Describe the fog bank and take your time.');
            await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
            await page.locator('#send_but').click();

            await page.waitForFunction(() => {
                const bubbles = document.querySelectorAll('#chat .mes:not([is_user="true"])');
                for (const b of bubbles) {
                    if ((b.querySelector('.mes_text')?.innerText || '').includes('first')) return true;
                }
                return false;
            }, { timeout: 20_000 });

            await page.waitForTimeout(5_000);
            expect(abortRequests, 'disabled timeout must not abort').toHaveLength(0);
            const stopVisible = await page.evaluate(() => {
                const stop = document.querySelector('#mes_stop');
                return !!stop && getComputedStyle(stop).display !== 'none';
            });
            expect(stopVisible, 'generation should still be running while stalled').toBe(true);

            await abortGenerationViaUI(page);
            await expect.poll(() => abortRequests.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
            await page.waitForFunction(() => {
                const el = document.querySelector('#send_but');
                return !!el && !el.classList.contains('displayNone');
            }, { timeout: 15_000 });
        } finally {
            await mock.stop();
        }
    });

    test('setting request timeout in the Advanced drawer persists and drives a real abort', async ({ resources, page }) => {
        test.setTimeout(180_000);
        const { server, mock } = await bootTimeoutScenario(resources, {
            scenarioId: 'timeout-ui',
            mockOptions: { scriptedReplies: ['first beacon lantern stays lit while the tide turns'] },
            streamStall: { afterChunks: 1, stallMs: 30_000 },
            profileName: 'e2e-ui-timeout',
        });
        try {
            const abortRequests = [];
            page.on('request', (req) => {
                const url = req.url();
                if (url.includes('/api/generation/') && url.endsWith('/abort') && req.method() === 'POST') abortRequests.push(url);
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await openAdvancedProfileSettings(page);
            const input = page.locator('#connection_profile_request_timeout');
            await input.waitFor({ state: 'attached', timeout: 10_000 });
            await page.locator('#connection_profile_request_timeout_block').scrollIntoViewIfNeeded();
            await input.fill('2');
            await input.dispatchEvent('change');

            const settingsPath = resolve(server.dataRoot, 'default-user', 'settings.json');
            await expect(page.locator('#connection_profile_unsaved_badge')).toBeVisible({ timeout: 5_000 });
            const unsavedDisk = JSON.parse(readFileSync(settingsPath, 'utf8'));
            const unsavedProfile = (unsavedDisk.extension_settings?.connectionManager?.profiles || []).find(p => p.name === 'e2e-ui-timeout');
            expect(unsavedProfile?.['request-timeout']).toBeUndefined();

            await page.locator('#update_connection_profile').click();
            await expect.poll(() => {
                const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
                const profile = (s.extension_settings?.connectionManager?.profiles || []).find(p => p.name === 'e2e-ui-timeout');
                return profile?.['request-timeout'];
            }, { timeout: 10_000 }).toBe(2);
            await expect(page.locator('#connection_profile_unsaved_badge')).toBeHidden({ timeout: 5_000 });

            await closeAnyOpenTopSettingsDrawer(page);
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});
            await page.locator('#send_textarea').fill('Log the fog bank before the turn shifts.');
            await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
            await page.locator('#send_but').click();
            await expect.poll(() => abortRequests.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);

            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await openAdvancedProfileSettings(page);
            const persisted = JSON.parse(readFileSync(settingsPath, 'utf8'));
            const persistedProfile = (persisted.extension_settings?.connectionManager?.profiles || []).find(p => p.name === 'e2e-ui-timeout');
            expect(persistedProfile?.['request-timeout']).toBe(2);
            await expect(page.locator('#connection_profile_request_timeout')).toHaveValue('2');

            await input.fill('0');
            await input.dispatchEvent('change');
            await expect(page.locator('#connection_profile_unsaved_badge')).toBeVisible({ timeout: 5_000 });
            await page.locator('#update_connection_profile').click();
            await expect.poll(() => {
                const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
                const profile = (s.extension_settings?.connectionManager?.profiles || []).find(p => p.name === 'e2e-ui-timeout');
                return profile ? Object.hasOwn(profile, 'request-timeout') : true;
            }, { timeout: 10_000 }).toBe(false);
            await expect(page.locator('#connection_profile_unsaved_badge')).toBeHidden({ timeout: 5_000 });
        } finally {
            await mock.stop();
        }
    });

    test('a timed-out request is retried under the profile retry policy', async ({ resources, page }) => {
        test.setTimeout(180_000);
        const { server, mock } = await bootTimeoutScenario(resources, {
            scenarioId: 'timeout-retry',
            mockOptions: { scriptedReplies: ['*Ash checks the chart twice.*'], latencyMs: 6_000 },
            stream: false,
            profileName: 'e2e-timeout-retry',
            profileOverrides: { 'request-timeout': 1, 'max-request-retries': 1 },
        });
        try {
            const abortRequests = [];
            page.on('request', (req) => {
                const url = req.url();
                if (url.includes('/api/generation/') && url.endsWith('/abort') && req.method() === 'POST') abortRequests.push(url);
            });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            await page.locator('#send_textarea').fill('Chart the reef line before dawn, no streaming.');
            await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
            await page.locator('#send_but').click();

            await expect.poll(
                () => mock.requests.filter(r => (r.url || '').includes('/chat/completions')).length,
                { timeout: 30_000 },
            ).toBe(2);
            await expect.poll(() => abortRequests.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);

            await page.waitForFunction(() => {
                const el = document.querySelector('#send_but');
                return !!el && !el.classList.contains('displayNone');
            }, { timeout: 20_000 });
        } finally {
            await mock.stop();
        }
    });

    test('the retry after a timeout does not replay the previous attempt abort', async ({ resources, page }) => {
        test.setTimeout(180_000);
        const reply = 'the second beacon answers once the tide settles over the reef line';
        let chatCalls = 0;
        const { server, mock } = await bootTimeoutScenario(resources, {
            scenarioId: 'recycled-job-retry',
            mockOptions: {
                scriptedReplies: [reply],
                latencyMs: (req) => {
                    if (!(req.url || '').includes('/chat/completions')) return 0;
                    chatCalls += 1;
                    return chatCalls === 1 ? 600_000 : 0;
                },
            },
            stream: true,
            profileName: 'e2e-recycled-job-retry',
            profileOverrides: { 'request-timeout': 2, 'max-request-retries': 1 },
        });
        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});

            await page.locator('#send_textarea').fill('Chart the reef line before dawn.');
            await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
            await page.locator('#send_but').click();

            await page.waitForFunction((needle) => {
                const bubbles = document.querySelectorAll('#chat .mes:not([is_user="true"])');
                for (const b of bubbles) {
                    if ((b.querySelector('.mes_text')?.innerText || '').includes(needle)) return true;
                }
                return false;
            }, reply, { timeout: 30_000 });

            const normalCalls = mock.requests.filter(r =>
                (r.url || '').includes('/chat/completions')
                && JSON.stringify(r.body?.messages || []).includes('Chart the reef line before dawn.'));
            expect(normalCalls).toHaveLength(2);
        } finally {
            await mock.stop();
        }
    });

    test('a timed-out retry never runs concurrently with the previous attempt upstream', async ({ resources, page }) => {
        test.setTimeout(120_000);
        const { server, mock } = await bootTimeoutScenario(resources, {
            scenarioId: 'no-concurrent-upstream',
            mockOptions: {
                scriptedReplies: ['never used'],
                latencyMs: 600_000,
            },
            stream: true,
            profileName: 'e2e-no-concurrent-upstream',
            profileOverrides: { 'request-timeout': 1, 'max-request-retries': 2 },
        });
        try {
            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 }).catch(() => {});
            await page.locator('#send_textarea').fill('Chart the reef line before dawn.');
            await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
            await page.locator('#send_but').click();

            await expect.poll(
                () => mock.requests.filter(r => (r.url || '').includes('/chat/completions')).length,
                { timeout: 25_000 },
            ).toBe(3);
            await page.waitForFunction(() => {
                const el = document.querySelector('#send_but');
                return !!el && !el.classList.contains('displayNone');
            }, { timeout: 15_000 });

            expect(mock.getMaxConcurrentChatRequests()).toBe(1);
        } finally {
            await mock.stop();
        }
    });
});
