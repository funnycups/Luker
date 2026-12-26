// tests/e2e/orchestrator/01-director-core-and-run-panel.e2e.js
//
// Consolidated Orchestrator director core runtime & run panel E2E tests:
//   - Director RP roundtrip 1:1 bubble fidelity + server restart persistence
//   - Run Panel auto-open on RUN_STARTED, streaming bytes, final commit 1:1
//   - Critic sub-agent reject vs edit branches via apply_message_patches
//   - Capsule injection helper & main + sub-agent shared capsule propagation
//   - Mid-run abort cancellation + subsequent clean turn
//   - Director read-only llmPresetOverride & same-chat CHAT_CHANGED resilience

import { test, expect } from '../../harness/playwright.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import {
    bootstrapCustomBackend,
    appendConnectionProfile,
    markOnboarded,
    writePreset,
} from '../_lib/fixtures.js';
import { writeEmbeddedCharacter } from '../character/_helpers.js';
import {
    awaitMainUI,
    selectCharacterByName,
    sendMessageAndAwaitReply,
    sendMessageViaUI,
    reloadAndAwait,
    getChatSnapshot,
} from '../_lib/page.js';
import { installMinimalDirectorProfile } from '../_lib/ui-orchestrator.js';
import { selectPresetByName } from '../preset/_helpers.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const DEFAULT_SEED_PATH = resolve(REPO_ROOT, 'default/content/presets/openai/Default.json');

test.describe('Director core roundtrip, run panel, and abort', () => {
    test('director run commits scripted reply 1:1 to chat bubble + persists across restart', async ({ page, resources }) => {
        const FINAL_REPLY =
            '*Ash lowers the brass spyglass with deliberate care, the lantern light catching the verdigris on its rim.*\n\n'
            + '"The third breaker hasn\'t moved in six minutes. That\'s not the tide — that\'s a hull. Two more like it half a league out."\n\n'
            + '*Her hand closes around your sleeve, fingers cold.* "We move now, or we don\'t move at all."';

        const mock = await startMockLLM({});
        try {
            const server = await startServer({ scope: resources, batchKey: 'orchestrator', scenarioId: '67-bubble-fidelity' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await installMinimalDirectorProfile(page);

            mock.scriptDirectorRun({
                route: ({ role, turn }) => {
                    if (role === 'director-main' && turn === 0) {
                        return { tool: 'write_message', arguments: { text: FINAL_REPLY, mode: 'replace' } };
                    }
                    if (role === 'director-main' && turn === 1) {
                        return { tool: 'finalize', arguments: {} };
                    }
                    return null;
                },
            });

            const { replyId } = await sendMessageAndAwaitReply(
                page,
                '*I cup my hand to the lantern, shielding the flame from the wind, and lean toward Ash.* "What do you read in the reef tonight?"',
                { timeoutMs: 60_000 },
            );

            const committedMes = await page.evaluate((id) => {
                const ctx = window.Luker.getContext();
                return String(ctx.chat?.[id]?.mes ?? '');
            }, replyId);
            expect(committedMes.trim()).toBe(FINAL_REPLY.trim());

            const before = await getChatSnapshot(page);
            await server.restart();
            await reloadAndAwait(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');

            await page.waitForFunction((wantLen) => {
                const ctx = window.Luker?.getContext?.();
                return Array.isArray(ctx?.chat) && ctx.chat.length >= wantLen;
            }, before.length, { timeout: 30_000 });

            const after = await getChatSnapshot(page);
            const lastAssistantBefore = [...before.messages].reverse().find(m => !m.is_user);
            const lastAssistantAfter = [...after.messages].reverse().find(m => !m.is_user);
            expect(lastAssistantAfter?.mes).toBe(lastAssistantBefore?.mes);
            expect(lastAssistantAfter?.mes?.trim()).toBe(FINAL_REPLY.trim());
        } finally {
            await mock?.stop();
        }
    });

    test('run panel auto-opens on RUN_STARTED, accumulates section bytes, commits final 1:1 to chat bubble', async ({ page, resources }) => {
        const FINAL_REPLY =
            '*She does not look up from the chart, but her voice carries.* '
            + '"The reef has answered. Three hulls north. Wind\'s against them — they\'ll take an hour. We have that long, no more."';

        const mock = await startMockLLM({});
        try {
            const server = await startServer({ scope: resources, batchKey: 'orchestrator', scenarioId: '68-run-panel-stream' });
            markOnboarded({ dataRoot: server.dataRoot });
            bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
            appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

            await awaitMainUI(page, server.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await installMinimalDirectorProfile(page);

            await page.evaluate(async () => {
                try {
                    const m = await import('/scripts/extensions/orchestrator/run-state/store.js');
                    m.clearCurrentRun?.();
                } catch { /* not loaded */ }
            });

            mock.scriptDirectorRun({
                route: ({ role, turn }) => {
                    if (role === 'director-main' && turn === 0) {
                        return {
                            text: 'Drafting the reply now.',
                            tool: 'write_message',
                            arguments: { text: FINAL_REPLY, mode: 'replace' },
                        };
                    }
                    if (role === 'director-main' && turn === 1) {
                        return { tool: 'finalize', arguments: {} };
                    }
                    return null;
                },
            });

            await page.evaluate(async (prompt) => {
                const ta = document.getElementById('send_textarea');
                ta.value = prompt;
                ta.dispatchEvent(new Event('input', { bubbles: true }));
                const btn = document.getElementById('send_but');
                btn.click();
            }, '*She steps to the rail, lantern raised against the salt-spray.* "What did the courier see?"');

            const panel = page.locator('.rpdock.rp-dock');
            await expect(panel).toHaveAttribute('data-state', 'open', { timeout: 30_000 });

            await expect.poll(async () => {
                const lens = await panel.locator('.rp-textblock, .rp-final-text').evaluateAll(
                    els => els.map(e => (e.textContent || '').length),
                );
                return lens.reduce((s, n) => s + n, 0);
            }, { timeout: 30_000 }).toBeGreaterThan(0);

            const finalState = await page.evaluate(async () => {
                const m = await import('/scripts/extensions/orchestrator/run-state/store.js');
                const settled = new Set(['committed', 'aborted', 'error']);
                const deadline = 60_000;
                const start = Date.now();
                while (Date.now() - start < deadline) {
                    const s = m.getCurrentRun();
                    if (s && settled.has(String(s.status || ''))) {
                        return JSON.parse(JSON.stringify(s, (k, v) => (k === 'abortFn' ? undefined : v)));
                    }
                    await new Promise(r => setTimeout(r, 200));
                }
                return null;
            });

            expect(finalState).toBeTruthy();
            expect(finalState.status).toBe('committed');
            expect(typeof finalState.finalText).toBe('string');
            expect(finalState.finalText.length).toBeGreaterThan(0);

            const lastMes = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                const chat = ctx.chat || [];
                for (let i = chat.length - 1; i >= 0; i--) {
                    if (!chat[i]?.is_user) return chat[i]?.mes || '';
                }
                return '';
            });
            expect(lastMes.trim()).toBe(String(finalState.finalText).trim());
            expect(lastMes.trim()).toBe(FINAL_REPLY.trim());
        } finally {
            await mock?.stop();
        }
    });

    test('full mid-run abort: director main loop + in-flight sub-agent cancel; runStore transitions to aborted; next turn works', async ({ resources, browser }) => {
        const slowMock = await startMockLLM({ latencyMs: 2000 });
        const slowServer = await startServer({ scope: resources, batchKey: 'orchestrator', scenarioId: '75-abort-full' });
        markOnboarded({ dataRoot: slowServer.dataRoot });
        bootstrapCustomBackend({ dataRoot: slowServer.dataRoot, baseURL: slowMock.baseURL });
        appendConnectionProfile({ dataRoot: slowServer.dataRoot, baseURL: slowMock.baseURL });

        const page = await browser.newPage();
        try {
            await awaitMainUI(page, slowServer.baseURL);
            await selectCharacterByName(page, 'Seraphina');
            await installMinimalDirectorProfile(page, {
                mainSystemPrompt: 'Test director.',
                subAgents: [
                    { id: 'slow_scout', description: 'slow scout', systemPrompt: 'You are slow_scout.' },
                ],
            });

            await page.evaluate(async () => {
                try {
                    const m = await import('/scripts/extensions/orchestrator/run-state/store.js');
                    m.clearCurrentRun?.();
                } catch { /* not loaded */ }
            });

            slowMock.scriptDirectorRun({
                route: ({ role, turn }) => {
                    if (role === 'director-main' && turn === 0) {
                        return { tool: 'dispatch_subagent', arguments: { subagentId: 'slow_scout', task: 'hang' } };
                    }
                    if (role === 'director-main' && turn === 1) {
                        return { tool: 'await_subagents', arguments: { handles: ['subagent-0'] } };
                    }
                    if (role === 'subagent') {
                        return { text: 'I should never reach the main agent — abort caught me first.' };
                    }
                    return null;
                },
            });

            await page.evaluate(async (prompt) => {
                const ta = document.getElementById('send_textarea');
                ta.value = prompt;
                ta.dispatchEvent(new Event('input', { bubbles: true }));
                const btn = document.getElementById('send_but');
                btn.click();
            }, '*She raises the lantern.* "Read the dark."');

            await page.waitForFunction(async () => {
                const m = await import('/scripts/extensions/orchestrator/run-state/store.js');
                const r = m.getCurrentRun();
                return r && r.status === 'running';
            }, null, { timeout: 30_000 });

            await page.evaluate(async () => {
                const m = await import('/script.js');
                m.stopGeneration?.();
            });

            const aborted = await page.evaluate(async () => {
                const m = await import('/scripts/extensions/orchestrator/run-state/store.js');
                const deadline = 30_000;
                const start = Date.now();
                let sawAborted = false;
                let lastStatus = '';
                while (Date.now() - start < deadline) {
                    const s = m.getCurrentRun();
                    const status = String(s?.status || '');
                    if (status) lastStatus = status;
                    if (status === 'aborted' || status === 'error') {
                        sawAborted = true;
                        break;
                    }
                    if (!s) {
                        break;
                    }
                    if (status === 'committed') {
                        break;
                    }
                    await new Promise(r => setTimeout(r, 50));
                }
                return { sawAborted, lastStatus, currentStatus: m.getCurrentRun()?.status || null };
            });

            expect(
                aborted.sawAborted || aborted.currentStatus === null,
                `expected aborted (or cleared) state; got lastStatus=${aborted.lastStatus} currentStatus=${aborted.currentStatus}`,
            ).toBe(true);

            const ok = await page.evaluate(() => {
                const ctx = window.Luker.getContext();
                return Array.isArray(ctx.chat);
            });
            expect(ok).toBe(true);

            slowMock.clearDirectorRun();
            slowMock.scriptDirectorRun({
                route: ({ role, turn }) => {
                    if (role === 'director-main' && turn === 0) {
                        return { tool: 'write_message', arguments: { text: 'After-abort reply.', mode: 'replace' } };
                    }
                    if (role === 'director-main' && turn === 1) {
                        return { tool: 'finalize', arguments: {} };
                    }
                    return null;
                },
            });
            await page.evaluate(async () => {
                const m = await import('/scripts/extensions/orchestrator/run-state/store.js');
                m.clearCurrentRun?.();
            });
            const { text: bubble } = await sendMessageAndAwaitReply(
                page,
                '*Another moment passes.* "Try again."',
                { timeoutMs: 30_000 },
            );
            expect(bubble.trim()).toBe('After-abort reply.');
        } finally {
            await page.close();
            await slowMock.stop();
        }
    });
});

test.describe.serial('Critic sub-agent director branches', () => {
    let scope, server, mock;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'orchestrator-71-critic-regex' });
        mock = await startMockLLM({ scriptedReplies: ['*ack*'] });
        server = await startServer({ scope, batchKey: 'orchestrator', scenarioId: '71-critic-regex' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    test('critic votes reject → main agent keeps original draft (does NOT apply the suggested change)', async ({ page }) => {
        const ORIGINAL_DRAFT =
            '*The lantern guttered once as she set the chart down.* '
            + '"Three breakers, no more no less. We will know by dawn whether they meant to be seen."';
        const CRITIC_VERDICT = 'VOTE: reject. The draft reads in voice; no edits proposed.';

        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');

        await installMinimalDirectorProfile(page, {
            mainSystemPrompt: 'You are the test director. Use write_message, dispatch_subagent, await_subagents, apply_message_patches, finalize.',
            subAgents: [
                {
                    id: 'voice_critic',
                    description: 'Test stub critic. Returns a verdict line.',
                    systemPrompt: 'You are the voice critic. Reply with a single verdict line.',
                },
            ],
        });

        mock.scriptDirectorRun({
            route: ({ role, turn }) => {
                if (role === 'director-main' && turn === 0) {
                    return { toolCalls: [
                        { name: 'write_message', arguments: { text: ORIGINAL_DRAFT, mode: 'replace' } },
                        { name: 'dispatch_subagent', arguments: { subagentId: 'voice_critic', task: 'critique the just-written draft for voice fit' } },
                    ] };
                }
                if (role === 'subagent') {
                    return { text: CRITIC_VERDICT };
                }
                if (role === 'director-main' && turn === 1) {
                    return { tool: 'await_subagents', arguments: { handles: ['subagent-0'] } };
                }
                if (role === 'director-main' && turn === 2) {
                    return { tool: 'finalize', arguments: {} };
                }
                return null;
            },
        });

        const { replyId } = await sendMessageAndAwaitReply(
            page,
            '*Hand on the rail, eyes seaward.* "Read the reef for me."',
            { timeoutMs: 60_000 },
        );

        const committedMes = await page.evaluate((id) => {
            const ctx = window.Luker.getContext();
            return String(ctx.chat?.[id]?.mes ?? '');
        }, replyId);
        expect(committedMes.trim()).toBe(ORIGINAL_DRAFT.trim());

        const reqBodies = mock.requests.map(r => JSON.stringify(r.body));
        expect(reqBodies.some(b => b.includes('VOTE: reject'))).toBe(true);
    });

    test('critic suggests an edit → main agent applies the edit to its draft via apply_message_patches', async ({ page }) => {
        const ORIGINAL_PHRASE = '三个破浪点';
        const REPLACEMENT_PHRASE = '北方的三道暗流';
        const ORIGINAL_DRAFT =
            '*她把图卷在膝上摊开，指尖轻按其中一处。*\n\n'
            + `「今夜${ORIGINAL_PHRASE}都在那里。`
            + '若你愿意，我们可以等到月落再下灯。」';
        const CRITIC_VERDICT = `VOTE: edit. Replace "${ORIGINAL_PHRASE}" with "${REPLACEMENT_PHRASE}".`;

        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');

        await installMinimalDirectorProfile(page, {
            mainSystemPrompt: 'You are the test director. Apply critic suggestions via apply_message_patches before finalize.',
            subAgents: [
                {
                    id: 'voice_critic',
                    description: 'Test stub critic.',
                    systemPrompt: 'You are the voice critic.',
                },
            ],
        });

        mock.scriptDirectorRun({
            route: ({ role, turn }) => {
                if (role === 'director-main' && turn === 0) {
                    return { toolCalls: [
                        { name: 'write_message', arguments: { text: ORIGINAL_DRAFT, mode: 'replace' } },
                        { name: 'dispatch_subagent', arguments: { subagentId: 'voice_critic', task: 'review draft' } },
                    ] };
                }
                if (role === 'subagent') {
                    return { text: CRITIC_VERDICT };
                }
                if (role === 'director-main' && turn === 1) {
                    return { tool: 'await_subagents', arguments: { handles: ['subagent-0'] } };
                }
                if (role === 'director-main' && turn === 2) {
                    return { tool: 'apply_message_patches', arguments: {
                        patches: [{
                            kind: 'context_replace',
                            oldString: ORIGINAL_PHRASE,
                            newString: REPLACEMENT_PHRASE,
                        }],
                    } };
                }
                if (role === 'director-main' && turn === 3) {
                    return { tool: 'finalize', arguments: {} };
                }
                return null;
            },
        });

        const { replyId } = await sendMessageAndAwaitReply(
            page,
            '*她抬手挡风。*「读今夜的暗礁。」',
            { timeoutMs: 60_000 },
        );

        const committedMes = await page.evaluate((id) => {
            const ctx = window.Luker.getContext();
            return String(ctx.chat?.[id]?.mes ?? '');
        }, replyId);
        expect(committedMes).toContain(REPLACEMENT_PHRASE);
        expect(committedMes).not.toContain(ORIGINAL_PHRASE);

        const reqBodies = mock.requests.map(r => JSON.stringify(r.body));
        expect(reqBodies.some(b => b.includes('VOTE: edit'))).toBe(true);
    });
});

test.describe.serial('Capsule injection across main and sub-agents', () => {
    const CAPSULE_TEXT =
        '[Orchestration Capsule from prior turn]\n'
        + 'Established facts: the lantern flame is steady; the salt-mark drifters\' skiffs '
        + 'are visible at 3 leagues out, holding position; Ash has chosen to wait until dawn.\n'
        + 'Open threads: the courier from the northern garrison has not yet arrived.';

    let scope, server, mock;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'orchestrator-74-capsule-inject' });
        mock = await startMockLLM({});
        server = await startServer({ scope, batchKey: 'orchestrator', scenarioId: '74-capsule-inject' });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    test('injectCapsuleToPayload mutates payload regardless of caller; same call works for main + sub-agent payloads', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);

        const results = await page.evaluate(async (capsuleText) => {
            const mod = await import('/scripts/extensions/orchestrator/capsule-injection.js');
            const inj = mod.injectCapsuleToPayload;

            const constants = Luker.getContext().constants;
            const wi = constants.wiPosition;
            const roles = constants.promptRoles;

            const payloadMain = { worldInfoBefore: '', worldInfoAfter: '' };
            const payloadSub1 = { worldInfoBefore: '', worldInfoAfter: '' };
            const payloadSub2 = { worldInfoBefore: '', worldInfoAfter: '' };

            const settingsBefore = {
                capsuleInjectPosition: wi.before,
                capsuleInjectDepth: 0,
                capsuleInjectRole: roles.SYSTEM,
            };
            const retMain = inj(payloadMain, capsuleText, settingsBefore);
            const retSub1 = inj(payloadSub1, capsuleText, settingsBefore);
            const retSub2 = inj(payloadSub2, capsuleText, settingsBefore);

            const payloadDepthMain = {};
            const payloadDepthSub = {};
            const settingsDepth = {
                capsuleInjectPosition: wi.atDepth,
                capsuleInjectDepth: 2,
                capsuleInjectRole: roles.SYSTEM,
            };
            inj(payloadDepthMain, capsuleText, settingsDepth);
            inj(payloadDepthSub, capsuleText, settingsDepth);

            const payloadNoop = { worldInfoBefore: '' };
            const noopReturn = inj(payloadNoop, '   ', settingsBefore);

            return {
                main: payloadMain,
                sub1: payloadSub1,
                sub2: payloadSub2,
                depthMain: payloadDepthMain,
                depthSub: payloadDepthSub,
                noopReturn,
                noopPayload: payloadNoop,
                returns: { main: retMain, sub1: retSub1, sub2: retSub2 },
            };
        }, CAPSULE_TEXT);

        expect(results.returns.main).toBe(true);
        expect(results.returns.sub1).toBe(true);
        expect(results.returns.sub2).toBe(true);
        expect(Array.isArray(results.main.worldInfoBeforeEntries)).toBe(true);
        expect(results.main.worldInfoBeforeEntries).toContain(CAPSULE_TEXT);
        expect(results.sub1.worldInfoBeforeEntries).toContain(CAPSULE_TEXT);
        expect(results.sub2.worldInfoBeforeEntries).toContain(CAPSULE_TEXT);
        expect(results.main.worldInfoBeforeEntries).toEqual(results.sub1.worldInfoBeforeEntries);
        expect(results.sub1.worldInfoBeforeEntries).toEqual(results.sub2.worldInfoBeforeEntries);

        expect(Array.isArray(results.depthMain.worldInfoDepth)).toBe(true);
        expect(Array.isArray(results.depthSub.worldInfoDepth)).toBe(true);
        const mainDepth = results.depthMain.worldInfoDepth[0];
        const subDepth = results.depthSub.worldInfoDepth[0];
        expect(mainDepth.depth).toBe(2);
        expect(subDepth.depth).toBe(2);
        expect(mainDepth.entries).toContain(CAPSULE_TEXT);
        expect(subDepth.entries).toContain(CAPSULE_TEXT);

        expect(results.noopReturn).toBe(false);
        expect(results.noopPayload.worldInfoBeforeEntries).toBeUndefined();
    });

    test('director run dispatches sub-agent and the capsule sentinel appears in BOTH main + sub-agent request payloads', async ({ page }) => {
        const SENTINEL = '[CAPSULE-74-SENTINEL]';
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');

        await installMinimalDirectorProfile(page, {
            mainSystemPrompt: 'Test director.',
            subAgents: [
                { id: 'scout', description: 'noop scout', systemPrompt: 'You are scout. Reply with one line.' },
            ],
        });

        await page.evaluate((sentinel) => {
            const ctx = Luker.getContext();
            if (window.__test74Hook) {
                ctx.eventSource.removeListener(ctx.eventTypes.CHAT_COMPLETION_SETTINGS_READY, window.__test74Hook);
            }
            const hook = (data) => {
                if (!data || !Array.isArray(data.messages)) return;
                data.messages.unshift({ role: 'system', content: sentinel });
            };
            window.__test74Hook = hook;
            ctx.eventSource.on(ctx.eventTypes.CHAT_COMPLETION_SETTINGS_READY, hook);
        }, SENTINEL);

        const requestStartIdx = mock.requests.length;

        mock.scriptDirectorRun({
            route: ({ role, turn }) => {
                if (role === 'director-main' && turn === 0) {
                    return { tool: 'dispatch_subagent', arguments: { subagentId: 'scout', task: 'one-line acknowledgment' } };
                }
                if (role === 'subagent') {
                    return { text: 'acknowledged.' };
                }
                if (role === 'director-main' && turn === 1) {
                    return { tool: 'await_subagents', arguments: { handles: ['subagent-0'] } };
                }
                if (role === 'director-main' && turn === 2) {
                    return { tool: 'write_message', arguments: { text: 'Test reply.', mode: 'replace' } };
                }
                if (role === 'director-main' && turn === 3) {
                    return { tool: 'finalize', arguments: {} };
                }
                return null;
            },
        });

        await sendMessageAndAwaitReply(
            page,
            '*She studies the chart.* "Any movement on the reef?"',
            { timeoutMs: 60_000 },
        );

        const turnRequests = mock.requests.slice(requestStartIdx).filter(r => /chat\/completions/.test(r.url));
        const mainRequests = [];
        const subAgentRequests = [];
        for (const r of turnRequests) {
            const body = r.body || {};
            const msgs = Array.isArray(body.messages) ? body.messages : [];
            const toolDefs = Array.isArray(body.tools) ? body.tools : [];
            const toolNames = toolDefs.map(t => t?.function?.name || '');
            const sysContents = msgs
                .filter(m => m && m.role === 'system')
                .map(m => typeof m.content === 'string' ? m.content : '');
            const isSubagent = sysContents.some(c => c.includes('<orchestration_role>'));
            const isMain = !isSubagent && toolNames.some(n => ['write_message', 'finalize', 'dispatch_subagent'].includes(n));
            if (isMain) mainRequests.push(r);
            else if (isSubagent) subAgentRequests.push(r);
        }

        expect(mainRequests.length, 'at least one main-agent request fired').toBeGreaterThan(0);
        expect(subAgentRequests.length, 'at least one sub-agent request fired').toBeGreaterThan(0);

        expect(mainRequests.every(r => JSON.stringify(r.body).includes(SENTINEL)), 'every main-agent request body contains the capsule sentinel').toBe(true);
        expect(subAgentRequests.every(r => JSON.stringify(r.body).includes(SENTINEL)), 'every sub-agent request body contains the capsule sentinel').toBe(true);

        await page.evaluate(() => {
            const ctx = Luker.getContext();
            if (window.__test74Hook) {
                ctx.eventSource.removeListener(ctx.eventTypes.CHAT_COMPLETION_SETTINGS_READY, window.__test74Hook);
                window.__test74Hook = null;
            }
        });
    });
});

test.describe.serial('Director read-only preset override & same-chat CHAT_CHANGED guard', () => {
    const CHAR_A = 'Iris the Archivist';
    const CHAR_A_AVATAR = 'iris-archivist.png';
    const CHAR_B = 'Bram the Watchman';
    const CHAR_B_AVATAR = 'bram-watchman.png';
    const USER_PRESET_NAME = 'UserActiveGlobalPreset';
    const USER_LEAK_MARKER = 'USER_GLOBAL_MAIN_PROMPT_MUST_NOT_LEAK_TO_DIRECTOR';
    const QUIET_OVERRIDE_MARKER = 'PER_CALL_QUIET_OVERRIDE_SYSTEM_MARKER';

    let scope, server, mock;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'orchestrator-92-preset-override' });
        mock = await startMockLLM({});
        server = await startServer({
            scope,
            batchKey: 'orchestrator',
            scenarioId: '92-director-preset-override-and-same-chat-reload',
            extraConfig: { storage: { mode: 'fs' } },
        });

        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });
        appendConnectionProfile({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

        const seed = JSON.parse(readFileSync(DEFAULT_SEED_PATH, 'utf8'));
        const customPrompts = structuredClone(seed.prompts).map((entry) => (
            entry?.identifier === 'main'
                ? { ...entry, content: USER_LEAK_MARKER }
                : entry
        ));

        writePreset({
            dataRoot: server.dataRoot,
            name: USER_PRESET_NAME,
            overrides: {
                temperature: 0.42,
                prompts: customPrompts,
                prompt_order: seed.prompt_order,
            },
        });

        writeEmbeddedCharacter({
            dataRoot: server.dataRoot,
            avatarFile: CHAR_A_AVATAR,
            overrides: {
                name: CHAR_A,
                description: 'Archivist of the southern tower.',
                first_mes: 'The lamps in the archive are already lit.',
            },
        });
        writeEmbeddedCharacter({
            dataRoot: server.dataRoot,
            avatarFile: CHAR_B_AVATAR,
            overrides: {
                name: CHAR_B,
                description: 'Watchman at the northern gate.',
                first_mes: 'Snow is falling across the courtyard.',
            },
        });
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    test('director composes with clean override without preset events, unsaved popup, or abort on same-chat CHAT_CHANGED', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, CHAR_A);
        await selectPresetByName(page, USER_PRESET_NAME);

        await expect
            .poll(async () => page.evaluate(() => window.Luker.getContext().chatCompletionSettings?.preset_settings_openai), { timeout: 10_000 })
            .toBe(USER_PRESET_NAME);

        await page.evaluate(() => {
            const el = document.getElementById('temp_openai');
            if (el) {
                el.value = '0.63';
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
            }
        });

        await installMinimalDirectorProfile(page, {
            mainSystemPrompt: 'You are the clean director. Write the reply and finalize.',
        });

        await page.evaluate(async () => {
            const ctx = window.Luker.getContext();
            window.__e2e92 = {
                oaiBefore: 0,
                oaiAfter: 0,
                presetChanged: [],
                popups: [],
            };
            ctx.eventSource.on(ctx.eventTypes.OAI_PRESET_CHANGED_BEFORE, () => {
                window.__e2e92.oaiBefore += 1;
            });
            ctx.eventSource.on(ctx.eventTypes.OAI_PRESET_CHANGED_AFTER, () => {
                window.__e2e92.oaiAfter += 1;
            });
            ctx.eventSource.on(ctx.eventTypes.PRESET_CHANGED, (payload) => {
                window.__e2e92.presetChanged.push(payload?.name || '');
                setTimeout(() => {
                    void ctx.eventSource.emit(ctx.eventTypes.CHAT_CHANGED, ctx.getCurrentChatId());
                }, 50);
            });

            const popupModule = await import('/scripts/popup.js');
            const origShow = popupModule.Popup.prototype.show;
            popupModule.Popup.prototype.show = function patchedShow() {
                const raw = (typeof this.content === 'string')
                    ? this.content
                    : (this?.content?.textContent ?? this?.dlg?.textContent ?? '');
                window.__e2e92.popups.push(String(raw).slice(0, 200));
                return Promise.resolve(0);
            };
            window.__e2e92RestorePopup = () => {
                popupModule.Popup.prototype.show = origShow;
            };
        });

        const beforeSnapshot = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            const s = ctx.chatCompletionSettings;
            const optionLabels = Array.from(document.querySelectorAll('#settings_preset_openai option')).map(o => o.textContent);
            return {
                selectValue: String(document.getElementById('settings_preset_openai')?.value ?? ''),
                presetName: String(s.preset_settings_openai ?? ''),
                temp: s.temp_openai,
                mainContent: s.prompts?.find(p => p?.identifier === 'main')?.content ?? '',
                hasSyntheticOption: optionLabels.includes('orchestrator:director-pure'),
            };
        });
        expect(beforeSnapshot.hasSyntheticOption, 'dropdown must not inject orchestrator:director-pure').toBe(false);
        expect(beforeSnapshot.temp).toBeCloseTo(0.63, 2);
        expect(beforeSnapshot.mainContent).toBe(USER_LEAK_MARKER);

        let releaseTurn0;
        let markTurn0Entered;
        const turn0Entered = new Promise(resolveEntered => { markTurn0Entered = resolveEntered; });
        const turn0Gate = new Promise(resolveGate => { releaseTurn0 = resolveGate; });
        const observedMainBodies = [];

        mock.scriptDirectorRun({
            route: async (req) => {
                if (req.role === 'director-main') {
                    observedMainBodies.push(JSON.stringify(req.body?.messages ?? []));
                    if (req.turn === 0) {
                        markTurn0Entered();
                        await turn0Gate;
                        return {
                            tool: 'write_message',
                            arguments: { text: 'Clean reply despite same-chat refresh.', mode: 'replace' },
                        };
                    }
                    return { tool: 'finalize', arguments: {} };
                }
                return null;
            },
        });

        try {
            const replyPromise = sendMessageAndAwaitReply(page, 'Open the archive ledger.', { timeoutMs: 60_000 });

            await turn0Entered;
            await page.evaluate(async () => {
                const ctx = window.Luker.getContext();
                await ctx.eventSource.emit(ctx.eventTypes.CHAT_CHANGED, ctx.getCurrentChatId());
            });
            releaseTurn0();

            const reply = await replyPromise;
            expect(reply.text).toContain('Clean reply despite same-chat refresh.');
        } finally {
            releaseTurn0?.();
        }

        const afterState = await page.evaluate(() => {
            const ctx = window.Luker.getContext();
            const s = ctx.chatCompletionSettings;
            return {
                events: window.__e2e92,
                selectValue: String(document.getElementById('settings_preset_openai')?.value ?? ''),
                presetName: String(s.preset_settings_openai ?? ''),
                temp: s.temp_openai,
                mainContent: s.prompts?.find(p => p?.identifier === 'main')?.content ?? '',
            };
        });

        expect(afterState.events.popups, 'no unsaved-preset popup may appear').toHaveLength(0);
        expect(afterState.events.oaiBefore, 'OAI_PRESET_CHANGED_BEFORE must not fire').toBe(0);
        expect(afterState.events.oaiAfter, 'OAI_PRESET_CHANGED_AFTER must not fire').toBe(0);
        expect(afterState.events.presetChanged, 'PRESET_CHANGED must not fire').toEqual([]);
        expect(afterState.selectValue).toBe(beforeSnapshot.selectValue);
        expect(afterState.presetName).toBe(USER_PRESET_NAME);
        expect(afterState.temp).toBeCloseTo(0.63, 2);
        expect(afterState.mainContent).toBe(USER_LEAK_MARKER);

        expect(observedMainBodies.length).toBeGreaterThan(0);
        expect(observedMainBodies[0]).not.toContain(USER_LEAK_MARKER);
    });

    test('Generate dryRun with per-call llmPresetOverride composes isolated prompt without mutating global preset', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, CHAR_A);
        await selectPresetByName(page, USER_PRESET_NAME);

        await expect
            .poll(async () => page.evaluate(() => window.Luker.getContext().chatCompletionSettings?.preset_settings_openai), { timeout: 10_000 })
            .toBe(USER_PRESET_NAME);

        const result = await page.evaluate(async ({ marker }) => {
            const ctx = window.Luker.getContext();
            let presetEvents = 0;
            const onPreset = () => { presetEvents += 1; };
            ctx.eventSource.on(ctx.eventTypes.PRESET_CHANGED, onPreset);
            ctx.eventSource.on(ctx.eventTypes.OAI_PRESET_CHANGED_AFTER, onPreset);

            let capturedChat = null;
            const onPromptReady = (payload) => {
                capturedChat = Array.isArray(payload?.chat) ? structuredClone(payload.chat) : null;
            };
            ctx.eventSource.on(ctx.eventTypes.CHAT_COMPLETION_PROMPT_READY, onPromptReady);

            try {
                await ctx.generate('quiet', {
                    quiet_prompt: 'Inspect isolated prompt.',
                    llmPresetOverride: {
                        prompts: [
                            { identifier: 'main', name: 'Main', role: 'system', system_prompt: true, forbid_overrides: true, content: marker },
                            { identifier: 'charPersonality', name: 'Char Personality', system_prompt: true, marker: true },
                            { identifier: 'chatHistory', name: 'Chat History', system_prompt: true, marker: true },
                        ],
                        prompt_order: [
                            {
                                character_id: 100001,
                                order: [
                                    { identifier: 'main', enabled: true },
                                    { identifier: 'charPersonality', enabled: false },
                                    { identifier: 'chatHistory', enabled: true },
                                ],
                            },
                        ],
                    },
                }, true);
            } finally {
                ctx.eventSource.removeListener(ctx.eventTypes.CHAT_COMPLETION_PROMPT_READY, onPromptReady);
                ctx.eventSource.removeListener(ctx.eventTypes.PRESET_CHANGED, onPreset);
                ctx.eventSource.removeListener(ctx.eventTypes.OAI_PRESET_CHANGED_AFTER, onPreset);
            }

            return {
                presetEvents,
                capturedSerialized: JSON.stringify(capturedChat || []),
                globalMainPrompt: ctx.chatCompletionSettings?.prompts?.find(p => p?.identifier === 'main')?.content ?? '',
            };
        }, { marker: QUIET_OVERRIDE_MARKER });

        expect(result.presetEvents).toBe(0);
        expect(result.capturedSerialized).toContain(QUIET_OVERRIDE_MARKER);
        expect(result.capturedSerialized).not.toContain(USER_LEAK_MARKER);
        expect(result.capturedSerialized).not.toContain('Observant, dry-witted');
        expect(result.globalMainPrompt).toBe(USER_LEAK_MARKER);
    });

    test('genuine character switch mid-director-run aborts and clears the active run cleanly', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, CHAR_A);
        await installMinimalDirectorProfile(page, {
            mainSystemPrompt: 'You are a slow director.',
        });

        let markEntered;
        let releaseSlowTurn;
        const entered = new Promise(r => { markEntered = r; });
        const gate = new Promise(r => { releaseSlowTurn = r; });

        mock.scriptDirectorRun({
            route: async (req) => {
                if (req.role === 'director-main' && req.turn === 0) {
                    markEntered();
                    await gate;
                    return { tool: 'write_message', arguments: { text: 'Should never commit.', mode: 'replace' } };
                }
                return { tool: 'finalize', arguments: {} };
            },
        });

        await sendMessageViaUI(page, 'Start slow director turn.');
        await entered;

        await page.evaluate(async () => {
            const storeMod = await import('/scripts/extensions/orchestrator/run-state/store.js');
            window.__e2e92RunEvents = [];
            window.__e2e92Store = storeMod;
            storeMod.subscribe((ev) => {
                const snap = storeMod.getCurrentRun();
                window.__e2e92RunEvents.push({
                    type: ev.type,
                    status: snap?.status ?? ev.status ?? null,
                    error: snap?.error ?? null,
                });
            });
        });

        try {
            const switchPromise = selectCharacterByName(page, CHAR_B);
            const confirmBtn = page.locator('.popup-button-ok').first();
            try {
                await confirmBtn.waitFor({ state: 'visible', timeout: 5_000 });
                await confirmBtn.click();
            } catch {
                // No confirm popup shown; switch proceeded directly.
            }
            await switchPromise;
        } finally {
            releaseSlowTurn?.();
        }

        await expect
            .poll(async () => page.evaluate(() => ({
                activeChar: window.Luker.getContext().characters?.[window.Luker.getContext().characterId]?.name ?? '',
                currentRun: window.__e2e92Store?.getCurrentRun?.() ?? null,
            })), { timeout: 10_000 })
            .toEqual({ activeChar: CHAR_B, currentRun: null });

        const observed = await page.evaluate(() => ({
            events: window.__e2e92RunEvents || [],
            chatTexts: window.Luker.getContext().chat.map(m => m?.mes || ''),
        }));

        expect(
            observed.events.some(e => e.status === 'aborted' || e.type === 'run:cleared'),
            `expected abort or clear event on character switch, got ${JSON.stringify(observed.events)}`,
        ).toBe(true);
        expect(observed.chatTexts.join('\n')).not.toContain('Should never commit.');
    });
});
