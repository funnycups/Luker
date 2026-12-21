import http from 'node:http';
import { test, expect } from '../harness/frontend.js';
import { testSetup } from './frontent-test-utils.js';

let upstream;
let upstreamUrl;

test.beforeAll(async () => {
    upstream = http.createServer(async (req, res) => {
        await new Promise((resolve) => {
            req.resume();
            req.once('end', resolve);
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }] }));
    });
    upstream.listen(0, '127.0.0.1');
    await new Promise(resolve => upstream.once('listening', resolve));
    upstreamUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
});

test.afterAll(async () => {
    if (upstream) await new Promise(resolve => upstream.close(resolve));
});

/**
 * Sends a background request without a preset, like a connection profile that has none.
 * @param {import('@playwright/test').Page} page
 * @param {object} request Request fields
 * @param {string} [setting] Selected token limit parameter
 * @returns {Promise<object>} What the server gets
 */
async function getSentBody(page, request, setting = 'auto') {
    const sent = page.waitForRequest('**/api/backends/chat-completions/generate');
    const source = request.chat_completion_source ?? 'openai';
    await page.evaluate(async ({ request, setting, proxyUrl }) => {
        const { oai_settings } = await import('./scripts/openai.js');
        oai_settings.openai_token_limit_parameter = setting;
        try {
            await SillyTavern.getContext().ChatCompletionService.processRequest({
                chat_completion_source: 'openai',
                ...(proxyUrl ? { reverse_proxy: proxyUrl } : {}),
                messages: [{ role: 'user', content: 'Hello' }],
                ...request,
            }, {});
        } catch {
            // Non-proxy sources without a configured API key reject server-side after posting the payload.
        }
    }, { request, setting, proxyUrl: source === 'openai' ? upstreamUrl : undefined });
    return (await sent).postDataJSON();
}

test.describe('Token limit of background Chat Completion requests', () => {
    test.beforeEach(testSetup.awaitST);

    test('newer OpenAI models get max_completion_tokens', async ({ page }) => {
        const body = await getSentBody(page, { model: 'gpt-5.6', max_tokens: 300 });
        expect(body.max_completion_tokens).toBe(300);
        expect(body).not.toHaveProperty('max_tokens');
    });

    test('older OpenAI models keep max_tokens', async ({ page }) => {
        const body = await getSentBody(page, { model: 'gpt-4o-mini', max_tokens: 300 });
        expect(body.max_tokens).toBe(300);
        expect(body).not.toHaveProperty('max_completion_tokens');
    });

    test('the selected parameter is used', async ({ page }) => {
        const body = await getSentBody(page, { model: 'gpt-4o-mini', max_tokens: 300 }, 'max_completion_tokens');
        expect(body.max_completion_tokens).toBe(300);
        expect(body).not.toHaveProperty('max_tokens');
    });

    test('other sources are left alone', async ({ page }) => {
        const body = await getSentBody(page, { chat_completion_source: 'openrouter', model: 'openai/gpt-5.6', max_tokens: 300 });
        expect(body.max_tokens).toBe(300);
        expect(body).not.toHaveProperty('max_completion_tokens');
    });

    test('a request without a limit gets none', async ({ page }) => {
        const body = await getSentBody(page, { model: 'gpt-5.6' });
        expect(body).not.toHaveProperty('max_tokens');
        expect(body).not.toHaveProperty('max_completion_tokens');
    });
});
