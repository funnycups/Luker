// JITless runtime: the server boots with LUKER_FORCE_JITLESS=1 and every
// WebAssembly-dependent path takes its pure-JS branch. Real server, real
// Playwright, real DOM gestures; only the upstream LLM API is mocked.
//
// True --jitless (no WebAssembly global) is verified separately by the
// child-process unit tests and the manual boot command in the plan; this
// spec drives the branch selection end-to-end with a real Node process.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, selectCharacterByName, sendMessageAndAwaitReply } from '../_lib/page.js';

let server, mock;

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({ scriptedReplies: ['JITless reply from the mock LLM.'] });
    server = await startServer({ scope,
        batchKey: 'regression',
        scenarioId: 'jitless',
        extraEnv: { LUKER_FORCE_JITLESS: '1' },
        extraConfig: { storage: { mode: 'fs' }, thumbnails: { format: 'jpg' } },
    });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
});

test.afterAll(async () => {

    await mock?.stop();
});

test('jitless: streaming chat completes over the zero-WASM outbound fetch transport', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    await selectCharacterByName(page, 'Seraphina');
    const { text } = await sendMessageAndAwaitReply(page, 'Reply with the jitless test line.');
    expect(text).toContain('JITless reply');
});

test('jitless: the character avatar renders from the JS-generated thumbnail', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
    await selectCharacterByName(page, 'Seraphina');

    // Real DOM path: the character-list card's <img> is populated with
    // /thumbnail?type=avatar&... by getCharacterBlock. Assert the browser
    // actually decoded a non-zero image, not just that the endpoint returns
    // bytes.
    const avatarImg = page.locator('#rm_print_characters_block .character_select', { hasText: 'Seraphina' }).locator('.avatar img').first();
    await avatarImg.waitFor({ state: 'attached', timeout: 10_000 });
    await avatarImg.evaluate((el) => el.complete && el.naturalWidth > 0
        ? Promise.resolve()
        : new Promise((resolve, reject) => {
            el.addEventListener('load', resolve, { once: true });
            el.addEventListener('error', () => reject(new Error('avatar thumbnail failed to load')), { once: true });
        }));
    const { src, naturalWidth } = await avatarImg.evaluate((el) => ({ src: el.src, naturalWidth: el.naturalWidth }));
    expect(src).toContain('/thumbnail');
    expect(naturalWidth).toBeGreaterThan(0);
});
