// tiktoken client tokenizer runs off the main thread via tiktoken/lite WASM.
//
// REAL USER FLOW: load the app, call countMessages() and countBatch() through
// the shipped client-tokenizers module (no shim), assert:
//   (1) worker was actually spawned (Worker ctor URL contains tiktoken-worker.js)
//   (2) main thread was NOT blocked during count (fast completion or rAFs kept firing)
//   (3) count value matches the server-side tokenizer for the same messages,
//       including literal special token markers (<|endoftext|>)
//   (4) when Worker is unavailable, the adapter rejects instead of running on
//       the main thread so clientCountTokens returns null and callers route to
//       the server endpoint.

import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI } from '../_lib/page.js';

let server;

// A message array big enough that a main-thread encode would visibly block.
// bytePairMerge is O(n^2) per token chunk; heavy CJK + long English content
// exercises the merge loop hard. Kept deterministic (same seed, same repeats)
// so the server/worker/fallback three-way compare is byte-exact.
function buildHeavyMessages() {
    const chunks = [
        'The lantern glass fogged as she leaned closer, breath sour with old wine. ',
        '她抬起头,眼里映着灯芯里跳动的火焰,却看不清远处海面上正在缓慢升起的雾。',
        'Every joint in the pier creaked when the tide pulled back — a slow, deliberate withdrawal that left the barnacles clicking. ',
        '灯塔守望人在木梯上停下,把手电筒往上照,光柱里悬着无数细小的、被风带上来的盐粒。',
    ];
    const oneMessage = chunks.join('') .repeat(30); // ~ tens of KB of text
    const messages = [];
    for (let i = 0; i < 40; i++) {
        messages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: oneMessage });
    }
    return messages;
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({ scope, batchKey: 'regression', scenarioId: 'tiktoken-worker', extraConfig: { storage: { mode: 'fs' } } });
    markOnboarded({ dataRoot: server.dataRoot });
});



test.describe('tiktoken client tokenizer runs off the main thread', () => {
    test('countMessages spawns a worker, stays off main thread, matches server counts, and delegates to server when Worker is unavailable', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);

        // Install the Worker-ctor probe BEFORE we import the adapter so the
        // very first ensureWorker() call is captured. The adapter caches its
        // Worker instance module-level, so a probe installed after import
        // could miss the ctor call entirely.
        await page.evaluate(() => {
            const originalWorker = window.Worker;
            const seen = [];
            window.__tiktokenWorkerProbe = { originalWorker, seen };
            window.Worker = class extends originalWorker {
                constructor(url, opts) {
                    seen.push({ url: String(url), type: opts?.type || 'classic' });
                    super(url, opts);
                }
            };
        });

        const messages = buildHeavyMessages();
        const model = 'gpt-4';

        // Run countMessages via the shipped adapter, while counting rAFs
        // on the main thread. If tiktoken ran in-thread, bytePairMerge for
        // this payload keeps the renderer pinned and rAF count drops to
        // near zero for the duration.
        const result = await page.evaluate(async ({ messages, model }) => {
            const mod = await import('/scripts/client-tokenizers/tiktoken-adapter.js');

            // rAF counter — measure over exactly the countMessages call.
            let rafs = 0;
            let stop = false;
            const tick = () => { if (stop) return; rafs++; requestAnimationFrame(tick); };
            requestAnimationFrame(tick);

            const t0 = performance.now();
            const workerCount = await mod.countMessages(model, messages);
            const batchCounts = await mod.countBatch(model, [
                { role: 'user', content: 'prefix <|endoftext|> suffix' },
                { role: 'assistant', content: 'reply <|im_start|> ok' },
            ]);
            const t1 = performance.now();
            stop = true;

            return {
                workerCount,
                batchCounts,
                durationMs: t1 - t0,
                rafs,
                workerProbe: window.__tiktokenWorkerProbe.seen.slice(),
            };
        }, { messages, model });

        // (1) worker was really spawned via the tiktoken-worker.js URL as a module worker.
        const tiktokenSpawn = result.workerProbe.find(w => /tiktoken-worker\.js/.test(w.url));
        expect(tiktokenSpawn,
            'tiktoken-adapter must spawn public/scripts/workers/tiktoken-worker.js; ' +
            `Worker ctor was called with urls=${JSON.stringify(result.workerProbe.map(w => w.url))}`,
        ).toBeTruthy();
        expect(tiktokenSpawn.type,
            'tiktoken-worker.js is a module worker (dynamic import of tiktoken_bg.js); ' +
            'if this regresses to classic, ESM import will fail at construction',
        ).toBe('module');

        // (2) main thread stayed live during count.
        // With tiktoken/lite WASM, the entire heavy payload may complete in
        // just a few frames; if it takes longer than 100ms, rAFs must keep
        // firing rather than pinning the main thread.
        expect(result.durationMs < 100 || result.rafs >= 3,
            'main thread must not be blocked while tiktoken worker computes ' +
            `(durationMs=${result.durationMs.toFixed(1)}, rafs=${result.rafs})`,
        ).toBe(true);

        // (3) matches the server tokenizer for the same messages, and special token literals count cleanly.
        const serverResp = await page.evaluate(async ({ messages, model }) => {
            const mod = await import('/script.js');
            const headers = mod.getRequestHeaders();
            const res = await fetch(`/api/tokenizers/openai/count?model=${encodeURIComponent(model)}`, {
                method: 'POST',
                headers,
                body: JSON.stringify(messages),
            });
            const specialRes = await fetch(`/api/tokenizers/openai/count-batch?model=${encodeURIComponent(model)}`, {
                method: 'POST',
                headers,
                body: JSON.stringify([
                    { role: 'user', content: 'prefix <|endoftext|> suffix' },
                    { role: 'assistant', content: 'reply <|im_start|> ok' },
                ]),
            });
            return {
                status: res.status,
                body: await res.json(),
                specialBody: await specialRes.json(),
            };
        }, { messages, model });
        expect(serverResp.status, `server /api/tokenizers/openai/count must accept the request; body=${JSON.stringify(serverResp.body)}`).toBe(200);
        expect(result.workerCount,
            'worker countMessages must match server /api/tokenizers/openai/count; ' +
            `worker=${result.workerCount} server=${serverResp.body?.token_count}`,
        ).toBe(serverResp.body.token_count);
        expect(result.batchCounts).toEqual(serverResp.specialBody.token_counts);
        expect(result.batchCounts[0]).toBeGreaterThan(5);
        expect(result.batchCounts[1]).toBeGreaterThan(5);

        // (4) when Worker is unavailable, adapter rejects rather than blocking
        // the main thread so clientCountTokens returns null for server fallback.
        const noWorkerOutcome = await page.evaluate(async ({ messages, model }) => {
            window.Worker = undefined;
            const mod = await import('/scripts/client-tokenizers/tiktoken-adapter.js?_noworker=' + Date.now());
            let rejected = false;
            try {
                await mod.countMessages(model, messages.slice(0, 1));
            } catch {
                rejected = true;
            }
            return { rejected };
        }, { messages, model });
        expect(noWorkerOutcome.rejected).toBe(true);
    });
});
