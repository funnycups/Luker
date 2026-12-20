// #148 — Message code blocks soft-wrap by default on mobile viewports, expose a
// per-block word-wrap toggle that stays anchored during horizontal scroll, and
// keep oversized single-line blocks horizontally scrollable by default.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, appendConnectionProfile, markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    selectCharacterByName,
    sendMessageAndAwaitReply,
} from '../_lib/page.js';

let server;
let mock;

const YAML_REPLY = [
    '```yaml',
    'name: Eno',
    'role: 创作助手',
    'output_preferences:',
    '  format:',
    '    - 结构清晰',
    '    - 适配手机阅读',
    '  principle: "少空话，多细节"',
    'current_task_status:',
    '  attachment: "未提供"',
    '  analysis_stage: "尚未开始"',
    '  next_step: "等待用户提供附件或创作需求，并在此基础上持续细化设定与叙事节奏"',
    '```',
].join('\n');

const OVERSIZED_SINGLE_LINE_REPLY = [
    '```json',
    '{',
    `  "blob": "${'A'.repeat(10_000)}"`,
    '}',
    '```',
].join('\n');

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({
        scriptedReplies: [YAML_REPLY, OVERSIZED_SINGLE_LINE_REPLY],
    });
    server = await startServer({ scope, batchKey: 'regression', scenarioId: 'code-wrap-toggle' });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL, stream: false });
    appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
});

test.afterAll(async () => {
    await mock?.stop();
});

test.describe('#148 — code block soft-wrap and toggle', () => {
    test('soft-wraps standard YAML blocks on narrow mobile viewports, toggles cleanly, and guards oversized single lines', async ({ page }) => {
        await page.setViewportSize({ width: 375, height: 812 });
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await page.waitForFunction(() => document.querySelectorAll('#chat .mes').length >= 1, { timeout: 10_000 });

        // Turn 1: Standard YAML block soft-wraps automatically on narrow mobile screen
        const { replyId: yamlReplyId } = await sendMessageAndAwaitReply(page, '以yaml格式介绍你自己');
        const yamlCode = page.locator(`.mes[mesid="${yamlReplyId}"] .mes_text pre code`);
        const yamlPre = page.locator(`.mes[mesid="${yamlReplyId}"] .mes_text pre`);
        const yamlToggle = yamlPre.locator('.code-wrap-toggle');
        const yamlActions = yamlPre.locator('.code-actions');

        await expect(yamlCode).toBeVisible();
        await expect(yamlToggle).toBeVisible();
        await expect(yamlCode).toHaveAttribute('data-code-wrap', 'on');
        await expect(yamlToggle).toHaveAttribute('aria-pressed', 'true');

        const wrappedMetrics = await yamlCode.evaluate((el) => {
            const style = getComputedStyle(el);
            return {
                whiteSpace: style.whiteSpace,
                scrollWidth: el.scrollWidth,
                clientWidth: el.clientWidth,
            };
        });
        expect(wrappedMetrics.whiteSpace).toBe('pre-wrap');
        expect(wrappedMetrics.scrollWidth).toBeLessThanOrEqual(wrappedMetrics.clientWidth + 1);

        // Toggle off: switches to horizontal scroll while .code-actions remains pinned in view
        await yamlToggle.click();
        await expect(yamlCode).toHaveAttribute('data-code-wrap', 'off');
        await expect(yamlToggle).toHaveAttribute('aria-pressed', 'false');

        const unwrappedMetrics = await yamlCode.evaluate((el) => {
            const style = getComputedStyle(el);
            el.scrollLeft = 80;
            const preRect = el.parentElement.getBoundingClientRect();
            const actionsRect = el.parentElement.querySelector('.code-actions').getBoundingClientRect();
            return {
                whiteSpace: style.whiteSpace,
                scrollWidth: el.scrollWidth,
                clientWidth: el.clientWidth,
                scrollLeft: el.scrollLeft,
                actionsInsidePreRight: actionsRect.right <= preRect.right + 1 && actionsRect.left >= preRect.left,
            };
        });
        expect(unwrappedMetrics.whiteSpace).toBe('pre');
        expect(unwrappedMetrics.scrollWidth).toBeGreaterThan(unwrappedMetrics.clientWidth);
        expect(unwrappedMetrics.scrollLeft).toBeGreaterThan(0);
        expect(unwrappedMetrics.actionsInsidePreRight).toBe(true);

        // Toggle back on: returns to soft wrapping without horizontal overflow
        await yamlToggle.click();
        await expect(yamlCode).toHaveAttribute('data-code-wrap', 'on');
        await expect(yamlToggle).toHaveAttribute('aria-pressed', 'true');
        const rewrapped = await yamlCode.evaluate((el) => ({
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
        }));
        expect(rewrapped.scrollWidth).toBeLessThanOrEqual(rewrapped.clientWidth + 1);

        // Turn 2: Oversized single-line block stays unwrapped by default but can be toggled manually
        const { replyId: longReplyId } = await sendMessageAndAwaitReply(page, '发送超长单行代码块');
        const longCode = page.locator(`.mes[mesid="${longReplyId}"] .mes_text pre code`);
        const longToggle = page.locator(`.mes[mesid="${longReplyId}"] .mes_text pre .code-wrap-toggle`);

        await expect(longCode).toBeVisible();
        await expect(longCode).toHaveAttribute('data-code-wrap', 'off');
        await expect(longToggle).toHaveAttribute('aria-pressed', 'false');

        const longMetrics = await longCode.evaluate((el) => ({
            whiteSpace: getComputedStyle(el).whiteSpace,
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
        }));
        expect(longMetrics.whiteSpace).toBe('pre');
        expect(longMetrics.scrollWidth).toBeGreaterThan(longMetrics.clientWidth);

        await longToggle.click();
        await expect(longCode).toHaveAttribute('data-code-wrap', 'on');
        await expect(longToggle).toHaveAttribute('aria-pressed', 'true');
        await expect(yamlActions).toBeVisible();
    });
});
